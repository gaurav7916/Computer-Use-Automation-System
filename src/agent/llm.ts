/**
 * LLM boundary.
 *
 * Kept behind a one-method interface for two reasons:
 *  - the discovery loop should not know which vendor it is talking to;
 *  - there must be a way to exercise the whole pipeline in CI with no API key
 *    and no network, which is what MockLlm is for.
 *
 * MockLlm is a TEST DOUBLE, not a substitute for the real run. It is a
 * hand-written policy over the same snapshot the model sees, so it produces the
 * same action stream shape and the recorder/replayer can be tested offline.
 * The assignment's required real discovery run uses AnthropicLlm.
 */

import type { UISnapshot } from '../core/types.ts';

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface LlmTurn {
  /** The model's visible reasoning for this step. Logged as evidence. */
  text: string;
  calls: ToolCall[];
}

export interface LlmMessage {
  role: 'user' | 'assistant';
  content: unknown;
}

export interface LlmClient {
  readonly name: string;
  complete(input: {
    system: string;
    messages: LlmMessage[];
    tools: unknown[];
  }): Promise<{ turn: LlmTurn; raw: unknown }>;
}

/* ------------------------------------------------------------------ */

export class AnthropicLlm implements LlmClient {
  readonly name: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly maxTokens: number;

  constructor(opts: { apiKey?: string; model?: string; maxTokens?: number } = {}) {
    const key = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (!key) {
      throw new Error(
        'ANTHROPIC_API_KEY is not set. Export it, or run discovery with --llm mock ' +
          'to exercise the pipeline offline (see README "Running without a key").',
      );
    }
    this.apiKey = key;
    this.model = opts.model ?? process.env.ANTHROPIC_MODEL ?? 'claude-sonnet-4-5';
    this.maxTokens = opts.maxTokens ?? 2048;
    this.name = `anthropic:${this.model}`;
  }

  async complete(input: {
    system: string;
    messages: LlmMessage[];
    tools: unknown[];
  }): Promise<{ turn: LlmTurn; raw: unknown }> {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: this.maxTokens,
        system: input.system,
        messages: input.messages,
        tools: input.tools,
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Anthropic API ${res.status}: ${body.slice(0, 400)}`);
    }
    const data = (await res.json()) as {
      content: { type: string; text?: string; id?: string; name?: string; input?: unknown }[];
    };

    const text = data.content
      .filter((c) => c.type === 'text')
      .map((c) => c.text ?? '')
      .join('\n')
      .trim();

    const calls: ToolCall[] = data.content
      .filter((c) => c.type === 'tool_use')
      .map((c) => ({
        id: c.id ?? 'call',
        name: c.name ?? '',
        input: (c.input ?? {}) as Record<string, unknown>,
      }));

    return { turn: { text, calls }, raw: data };
  }
}

/* ------------------------------------------------------------------ */

/**
 * Offline planner. Reads the same observation the model reads and picks the next
 * action from a small rule set keyed on accessible names. It knows the goal
 * shape ("look up member N and read the savings balance") but not the DOM.
 */
export class MockLlm implements LlmClient {
  readonly name = 'mock:scripted';
  private turn = 0;
  private declared = false;

  async complete(input: {
    system: string;
    messages: LlmMessage[];
    tools: unknown[];
  }): Promise<{ turn: LlmTurn; raw: unknown }> {
    this.turn += 1;
    const last = input.messages[input.messages.length - 1];
    const obs = extractObservation(last);
    const goal = extractGoal(input.messages[0]);
    const memberId = (goal.match(/\b(\d{4,6})\b/) ?? [])[1] ?? '12345';

    const call = (name: string, args: Record<string, unknown>, text: string): { turn: LlmTurn; raw: unknown } => ({
      turn: { text, calls: [{ id: `mock-${this.turn}`, name, input: args }] },
      raw: { mock: true, turn: this.turn },
    });

    const find = (role: string, re: RegExp) =>
      obs.nodes.find((n) => n.role === role && re.test(n.name));

    // 1. Log in when a password field is on screen.
    const pwd = obs.nodes.find((n) => n.role === 'password');
    if (pwd) {
      const user = find('textbox', /user|operator|login/i);
      if (user && !user.value) {
        return call('type', { ref: user.ref, text: '{{secret:APP_USERNAME}}' },
          'A sign-in screen. Filling the operator id first.');
      }
      if (!pwd.value) {
        return call('type', { ref: pwd.ref, text: '{{secret:APP_PASSWORD}}' },
          'Now the passcode. Using the injected secret placeholder so it never enters the transcript.');
      }
      const signIn = find('button', /sign in|log ?in|submit|continue/i);
      if (signIn) return call('click', { ref: signIn.ref }, 'Submitting the sign-in form.');
    }

    // 2. Dismiss a known interstitial.
    const dismiss = find('button', /^(ok|acknowledge|dismiss|close)$/i);
    if (dismiss && /notice|maintenance|advisory/i.test(obs.text)) {
      return call('click', { ref: dismiss.ref }, 'A system notice is covering the screen; acknowledging it.');
    }

    // 3. Search for the member.
    const search = find('textbox', /member|customer|account id|number/i);
    if (search && !search.value) {
      return call('type', { ref: search.ref, text: memberId },
        `Entering member id ${memberId} into the lookup field.`);
    }
    if (search && search.value === memberId) {
      const go = find('button', /look ?up|search|find|go/i);
      if (go) return call('click', { ref: go.ref }, 'Running the lookup.');
    }

    // 4. Goal met — stop before doing anything a second time.
    if (obs.extracted.includes('savingsBalance')) {
      return call('done', {
        summary: 'Read the savings balance from the member detail screen.',
        checkpointPattern: 'Savings',
      }, 'The declared output is populated and the checkpoint text is on screen. Done.');
    }

    // 5. Declare a business answer rather than treating it as a failure. Once.
    if (/no member (record )?found|not found/i.test(obs.text)) {
      if (this.declared) {
        return call('escalate', { reason: 'flow terminates at a business outcome; nothing further to record' },
          'Already declared this outcome. Handing off rather than looping.');
      }
      this.declared = true;
      return call('declare_outcome', {
        code: 'MEMBER_NOT_FOUND', kind: 'business',
        message: 'No member record matches the supplied id',
        pattern: 'No member record found',
      }, 'This is a legitimate business answer, not a failure. Declaring it.');
    }

    // 6. On the member page, read the savings balance.
    if (/savings/i.test(obs.text)) {
      const cell = obs.nodes.find(
        (n) => n.role === 'cell' && /^\$?[\d,]+\.\d{2}$/.test(n.name) &&
          (n.row ?? []).some((c) => /savings/i.test(c)),
      );
      if (cell) {
        return call('extract', {
          ref: cell.ref, output: 'savingsBalance', from: 'text', transform: 'money',
          description: 'Current savings balance',
        }, 'Found the savings row; recording the balance cell as a declared output.');
      }
    }

    return call('escalate', { reason: 'no rule matched the current screen' },
      'The offline planner has no rule for this screen.');
  }
}

interface ObsNode {
  /* Wire-format node, not a snapshot node: toObservation renames rowContext to
     "row", which is the name the system prompt documents. Reading rowContext here
     silently yielded undefined and the savings cell was never matched. */
  ref: string; role: string; name: string; value?: string; row?: string[];
}
interface Obs { nodes: ObsNode[]; text: string; url: string; extracted: string[] }

function extractObservation(msg: LlmMessage | undefined): Obs {
  const empty: Obs = { nodes: [], text: '', url: '', extracted: [] };
  if (!msg) return empty;
  const blocks = Array.isArray(msg.content) ? msg.content : [msg.content];
  for (const b of blocks as { type?: string; content?: unknown; text?: string }[]) {
    const raw = typeof b === 'string' ? b : (b.text ?? asText(b.content));
    if (!raw) continue;
    const m = raw.match(/<observation>([\s\S]*?)<\/observation>/);
    if (m) {
      try {
        return { ...empty, ...(JSON.parse(m[1]!) as Partial<Obs>) };
      } catch { /* fall through */ }
    }
  }
  return empty;
}

function asText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (typeof c === 'string' ? c : (c as { text?: string }).text ?? '')).join('\n');
  }
  return '';
}

function extractGoal(msg: LlmMessage | undefined): string {
  if (!msg) return '';
  const raw = asText(msg.content as unknown);
  const m = raw.match(/<goal>([\s\S]*?)<\/goal>/);
  return m ? m[1]!.trim() : raw;
}

/** Snapshot -> the compact observation both clients consume. */
export function toObservation(
  snap: UISnapshot,
  extracted: string[],
  maxNodes = 120,
): string {
  const nodes = snap.nodes
    .filter((n) => !n.state.hidden)
    .filter((n) => n.role !== 'cell' || n.name.length > 0)
    .slice(0, maxNodes)
    .map((n) => ({
      ref: n.ref,
      role: n.role,
      name: n.name,
      value: n.role === 'password' ? (n.value ? '[set]' : '') : n.value,
      frame: n.frame,
      row: n.rowContext,
      disabled: n.state.disabled || undefined,
    }));
  return `<observation>${JSON.stringify({
    url: snap.url,
    title: snap.title,
    frames: snap.frames,
    nodes,
    text: snap.text.slice(0, 3000),
    extracted,
  })}</observation>`;
}
