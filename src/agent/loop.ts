/**
 * Discovery loop — observe, decide, act, record.
 *
 * The model's only job is to find a path through the UI. It never writes the
 * artifact, never chooses a locator, and never sees a secret. Every tool call it
 * makes is checked by the same PolicyGuard replay uses, executed through the same
 * Surface replay uses, and handed to the Recorder, which is what actually
 * produces the capability.
 *
 * The observation is the accessibility snapshot, not HTML. That is a deliberate
 * cost: the model gets less context than a DOM dump would give it, in exchange
 * for the guarantee that everything it can refer to is something a desktop
 * surface could also express.
 */

import type {
  Capability, RecoveryRule, RiskClass, StepAction, UINode, UISnapshot,
} from '../core/types.ts';
import { PolicyGuard } from '../core/policy.ts';
import { SessionLease } from '../core/lease.ts';
import { EvidenceStore } from '../core/evidence.ts';
import { sensitiveRefs } from '../core/mask.ts';
import type { Surface } from '../core/types.ts';
import { Recorder, digestOf } from './recorder.ts';
import { toObservation, type LlmClient, type LlmMessage, type ToolCall } from './llm.ts';
import type { OpenInterventionInput, Resolution } from '../escalation/intervention.ts';
import { recoveriesFor } from '../replay/recoveryLibrary.ts';
import { outcomesFor } from '../replay/outcomeLibrary.ts';

export const TOOLS = [
  {
    name: 'click',
    description: 'Click a control. Use the ref from the observation, never a guess.',
    input_schema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'ref from the current observation' },
        why: { type: 'string', description: 'one line: what you expect to happen' },
      },
      required: ['ref', 'why'],
    },
  },
  {
    name: 'type',
    description:
      'Type into a text control. To supply a credential, use the literal placeholder ' +
      '{{secret:APP_USERNAME}} or {{secret:APP_PASSWORD}} — you are never given the real value.',
    input_schema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        text: { type: 'string' },
        why: { type: 'string' },
      },
      required: ['ref', 'text', 'why'],
    },
  },
  {
    name: 'select',
    description: 'Choose an option in a dropdown by its visible label.',
    input_schema: {
      type: 'object',
      properties: { ref: { type: 'string' }, option: { type: 'string' }, why: { type: 'string' } },
      required: ['ref', 'option', 'why'],
    },
  },
  {
    name: 'press',
    description: 'Press a key, e.g. Enter or Tab.',
    input_schema: {
      type: 'object',
      properties: { key: { type: 'string' }, why: { type: 'string' } },
      required: ['key', 'why'],
    },
  },
  {
    name: 'extract',
    description:
      'Declare a value on screen as a typed output of this capability. Do this for every ' +
      'piece of data the goal asks you to read back.',
    input_schema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        output: { type: 'string', description: 'camelCase output name, e.g. savingsBalance' },
        from: { type: 'string', enum: ['text', 'value', 'name'] },
        pattern: { type: 'string', description: 'optional regex; capture group 1 is used' },
        transform: { type: 'string', enum: ['trim', 'money', 'digits'] },
        description: { type: 'string' },
      },
      required: ['ref', 'output', 'from', 'description'],
    },
  },
  {
    name: 'declare_outcome',
    description:
      'Record a legitimate non-happy-path result the caller must be told about, e.g. ' +
      '"no such member" or "permission denied". Provide a text pattern that identifies it. ' +
      'Use this instead of treating the screen as a failure.',
    input_schema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'SCREAMING_SNAKE code, e.g. MEMBER_NOT_FOUND' },
        kind: { type: 'string', enum: ['business', 'blocked'] },
        message: { type: 'string' },
        pattern: { type: 'string', description: 'regex that matches the page text in this state' },
      },
      required: ['code', 'kind', 'message', 'pattern'],
    },
  },
  {
    name: 'escalate',
    description: 'Hand the session to a human operator because you cannot safely proceed.',
    input_schema: {
      type: 'object',
      properties: { reason: { type: 'string' } },
      required: ['reason'],
    },
  },
  {
    name: 'done',
    description: 'The goal is met. Provide a short summary and a distinctive phrase visible on the final screen.',
    input_schema: {
      type: 'object',
      properties: {
        summary: { type: 'string' },
        checkpointPattern: { type: 'string', description: 'text visible only when the goal is met' },
      },
      required: ['summary', 'checkpointPattern'],
    },
  },
];

const SYSTEM = `You operate back-office banking software through an accessibility layer, the way a screen reader user would. You are performing a DISCOVERY run: you find a working path once, and the system records it as a deterministic capability that will be replayed thousands of times without you.

What you see
- Each turn gives you <observation> JSON: the current url, and a list of controls with { ref, role, name, value, frame, row }.
- "name" is the accessible name. On legacy screens it is often derived from an adjacent table cell, so it may read like a form label.
- "row" is the other cell text in the same table row. Use it to tell repeated controls apart.
- refs are valid for THIS observation only. Never reuse a ref from an earlier turn. Never invent one.

How to work
- One tool call per turn. Look at the observation before every call.
- Prefer the control whose name matches what a human operator would look for. A control you can only find by position will produce a fragile recording.
- If the screen shows a legitimate business answer that is not the happy path (no such record, permission denied, account closed), call declare_outcome instead of trying to work around it, then stop.
- Call extract for every value the goal asks you to read. Outputs are the capability's return contract.
- When the goal is met, call done with a phrase that appears on the final screen ONLY when it is met.

Rules
- Never type a real credential. Use {{secret:APP_USERNAME}} / {{secret:APP_PASSWORD}}.
- Never take an irreversible action (transfer, delete, close, post) — it will be blocked. Call escalate instead.
- If you are stuck, or two turns produce no change, call escalate rather than guessing.`;

export interface DiscoveryDeps {
  surface: Surface;
  lease: SessionLease;
  guard: PolicyGuard;
  evidence: EvidenceStore;
  llm: LlmClient;
  onEscalate?: (req: OpenInterventionInput) => Promise<{ interventionId: string; resolution: Resolution; notes?: string }>;
}

export interface DiscoveryOptions {
  goal: string;
  entryUrl: string;
  baseUrl: string;
  params: Record<string, string>;
  secrets: Record<string, string>;
  appFamily: string;
  appVersion?: string;
  variant?: string;
  capabilityId: string;
  capabilityName: string;
  maxSteps?: number;
}

export interface DiscoveryResult {
  status: 'success' | 'escalated' | 'failed';
  capability?: Capability;
  reason?: string;
  turns: number;
  warnings: string[];
}

export async function discover(deps: DiscoveryDeps, opts: DiscoveryOptions): Promise<DiscoveryResult> {
  const { surface, lease, guard, evidence, llm } = deps;
  for (const [k, v] of Object.entries(opts.secrets)) evidence.redactor.register(v, k);

  const token = lease.acquire('automation', `discovery: ${opts.goal}`);
  const recorder = new Recorder({
    goal: opts.goal,
    params: opts.params,
    appFamily: opts.appFamily,
    appVersion: opts.appVersion,
    variant: opts.variant,
    baseUrl: opts.baseUrl,
    runId: evidence.runId,
    model: llm.name,
    discoveredBy: llm.name.startsWith('mock') ? 'mock' : 'llm',
    capabilityId: opts.capabilityId,
    capabilityName: opts.capabilityName,
  });

  const entryCheck = guard.check({ action: 'navigate', url: opts.entryUrl, phase: 'discovery' });
  if (!entryCheck.allow) {
    return { status: 'failed', reason: `entry blocked by policy: ${entryCheck.reason}`, turns: 0, warnings: [] };
  }
  await surface.act({ kind: 'navigate', url: opts.entryUrl }, token);

  const transcript: unknown[] = [];
  const messages: LlmMessage[] = [];
  const extracted: string[] = [];
  const maxSteps = opts.maxSteps ?? guard.policy.limits.maxSteps;
  let snap = await surface.snapshot();
  let turns = 0;
  let noChange = 0;

  messages.push({
    role: 'user',
    content: [
      {
        type: 'text',
        text:
          `<goal>${opts.goal}</goal>\n` +
          `<inputs>${JSON.stringify(opts.params)}</inputs>\n` +
          `<entry>${opts.entryUrl}</entry>\n` +
          toObservation(snap, extracted),
      },
    ],
  });

  while (turns < maxSteps) {
    turns += 1;
    if (turns > guard.policy.limits.maxLlmCalls) {
      return await bail(deps, opts, recorder, snap, `exceeded the model-call budget (${guard.policy.limits.maxLlmCalls})`, turns);
    }

    const { turn, raw } = await llm.complete({ system: SYSTEM, messages, tools: TOOLS });
    transcript.push(raw);
    evidence.info('agent.turn', { n: turns, thought: turn.text.slice(0, 400), calls: turn.calls.map((c) => c.name) });

    if (turn.calls.length === 0) {
      messages.push({ role: 'assistant', content: [{ type: 'text', text: turn.text || '(no output)' }] });
      messages.push({
        role: 'user',
        content: [{ type: 'text', text: `You made no tool call. Make exactly one now.\n${toObservation(snap, extracted)}` }],
      });
      continue;
    }

    const call = turn.calls[0]!;
    const assistantContent: unknown[] = [];
    if (turn.text.trim()) assistantContent.push({ type: 'text', text: turn.text });
    assistantContent.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input });
    messages.push({ role: 'assistant', content: assistantContent });

    /* ---------------- terminal tools ---------------- */

    if (call.name === 'done') {
      const summary = String(call.input.summary ?? opts.goal);
      const checkpointPattern = call.input.checkpointPattern ? String(call.input.checkpointPattern) : undefined;
      const finalSnap = await surface.snapshot();
      evidence.saveSnapshot(finalSnap, 'discovery-final', guard.policy.data.persistPageText);
      evidence.saveScreenshot(await surface.screenshot({ maskRefs: sensitiveRefs(finalSnap) }), 'discovery-final');
      const { digest } = evidence.saveTranscript(transcript);
      const recoveries: RecoveryRule[] = recoveriesFor(opts.appFamily);
      // Model-declared outcomes were recorded as they were observed and win on a
      // code collision; the library fills in the states this run never walked into.
      for (const o of outcomesFor(opts.appFamily)) recorder.recordOutcome(o);
      const cap = recorder.finish({
        finalSnapshot: finalSnap,
        summary,
        checkpointPattern,
        transcriptDigest: digest,
        recoveries,
        entryUrl: opts.entryUrl,
      });
      lease.release(token, 'discovery complete');
      evidence.info('agent.done', { turns, outputs: Object.keys(cap.outputs), recoveries: recoveries.length });
      return { status: 'success', capability: cap, turns, warnings: recorder.warningList };
    }

    if (call.name === 'escalate') {
      const reason = String(call.input.reason ?? 'agent asked for help');
      const res = await escalateFromDiscovery(deps, opts, snap, reason);
      if (res?.resolution === 'complete') {
        const finalSnap = await surface.snapshot();
        const { digest } = evidence.saveTranscript(transcript);
        for (const o of outcomesFor(opts.appFamily)) recorder.recordOutcome(o);
        const cap = recorder.finish({
          finalSnapshot: finalSnap,
          summary: `Completed with human assistance: ${opts.goal}`,
          transcriptDigest: digest,
          recoveries: recoveriesFor(opts.appFamily),
          entryUrl: opts.entryUrl,
        });
        return { status: 'success', capability: cap, turns, warnings: [...recorder.warningList, 'flow was completed by a human operator; review before approving'] };
      }
      if (res?.resolution === 'retry_step' || res?.resolution === 'step_done_continue') {
        snap = await surface.snapshot();
        messages.push({
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: call.id,
              content: `A human operator took the session, acted on it, and handed control back (${res.resolution}). Continue from the current screen.`,
            },
            { type: 'text', text: toObservation(snap, extracted) },
          ],
        });
        continue;
      }
      return { status: 'escalated', reason, turns, warnings: recorder.warningList };
    }

    /* ---------------- acting tools ---------------- */

    const before = snap;
    let node: UINode | undefined;
    let action: StepAction = 'click';
    let text: string | undefined;
    let resultText = '';
    let failed = false;

    if (call.name === 'declare_outcome') {
      recorder.recordOutcome({
        code: String(call.input.code),
        kind: (call.input.kind === 'blocked' ? 'blocked' : 'business'),
        message: String(call.input.message),
        when: { all: [{ kind: 'textMatches', pattern: String(call.input.pattern) }] },
      });
      evidence.info('agent.outcome_declared', { code: call.input.code });
      resultText = `Recorded outcome ${call.input.code}. If this is where the flow ends, call done or escalate.`;
      messages.push(toolResult(call, resultText, toObservation(snap, extracted)));
      continue;
    }

    if (call.name === 'press') {
      action = 'press';
    } else {
      const ref = String(call.input.ref ?? '');
      node = snap.nodes.find((n) => n.ref === ref);
      if (!node) {
        messages.push(toolResult(call, `No control with ref "${ref}" in the current observation. Use a ref from the observation below.`, toObservation(snap, extracted)));
        continue;
      }
      action = call.name === 'type' ? 'type' : call.name === 'select' ? 'select' : call.name === 'extract' ? 'extract' : 'click';
    }

    const verdict = guard.check({ action, node, phase: 'discovery' });
    if (!verdict.allow) {
      evidence.warn('agent.policy_block', { action, control: node?.name, reason: verdict.reason });
      messages.push(toolResult(call, `BLOCKED by policy: ${verdict.reason}. Do not retry this control. Choose a different route or call escalate.`, toObservation(snap, extracted)));
      continue;
    }

    if (call.name === 'extract') {
      const outputName = String(call.input.output);
      recorder.recordStep({
        action: 'extract',
        node,
        snapBefore: before,
        snapAfter: before,
        risk: 'safe',
        extract: {
          output: outputName,
          from: (call.input.from as 'text' | 'value' | 'name') ?? 'text',
          pattern: call.input.pattern ? String(call.input.pattern) : undefined,
          transform: call.input.transform as 'trim' | 'money' | 'digits' | undefined,
          description: String(call.input.description ?? ''),
        },
        note: String(call.input.why ?? ''),
      });
      extracted.push(outputName);
      evidence.info('agent.extract', { output: outputName, control: node!.name });
      messages.push(toolResult(call, `Recorded output "${outputName}" from ${node!.role} "${node!.name}".`, toObservation(snap, extracted)));
      continue;
    }

    if (call.name === 'type' || call.name === 'select') {
      text = resolveSecrets(String(call.input.text ?? call.input.option ?? ''), opts.secrets);
    }

    try {
      const r = await surface.act(
        {
          kind: call.name === 'type' ? 'type' : call.name === 'select' ? 'select' : call.name === 'press' ? 'press' : 'click',
          ref: node?.ref,
          text,
          key: call.input.key ? String(call.input.key) : 'Enter',
        },
        token,
      );
      if (!r.ok) { failed = true; resultText = `The action did not land: ${r.detail ?? 'driver reported failure'}`; }
    } catch (e) {
      failed = true;
      resultText = `Driver error: ${e instanceof Error ? e.message : String(e)}`;
    }

    const after = await surface.snapshot();
    if (!failed) {
      recorder.recordStep({
        action,
        node,
        snapBefore: before,
        snapAfter: after,
        text: call.name === 'type' || call.name === 'select' ? String(call.input.text ?? call.input.option ?? '') : undefined,
        key: call.input.key ? String(call.input.key) : undefined,
        risk: verdict.risk as RiskClass,
        note: String(call.input.why ?? ''),
      });
      resultText = describeChange(before, after);
    }

    if (sameScreen(before, after)) {
      noChange += 1;
      if (noChange >= 3) {
        return await bail(deps, opts, recorder, after, 'three consecutive actions produced no observable change', turns);
      }
    } else {
      noChange = 0;
    }

    snap = after;
    messages.push(toolResult(call, resultText, toObservation(snap, extracted)));
  }

  return await bail(deps, opts, recorder, snap, `hit the step budget (${maxSteps}) without reaching the goal`, turns);
}

/* ------------------------------------------------------------------ */

function toolResult(call: ToolCall, text: string, observation: string): LlmMessage {
  return {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: call.id, content: text },
      { type: 'text', text: observation },
    ],
  };
}

function resolveSecrets(text: string, secrets: Record<string, string>): string {
  return text.replace(/\{\{secret:([A-Z0-9_]+)\}\}/g, (_, k: string) => {
    const v = secrets[k] ?? process.env[k];
    if (!v) throw new Error(`the model asked for secret "${k}" but it is not configured`);
    return v;
  });
}

function sameScreen(a: UISnapshot, b: UISnapshot): boolean {
  return a.url === b.url && a.text.slice(0, 2000) === b.text.slice(0, 2000);
}

function describeChange(before: UISnapshot, after: UISnapshot): string {
  if (before.url !== after.url) return `Navigated to ${after.url}. Title: "${after.title}".`;
  const beforeNames = new Set(before.nodes.map((n) => `${n.role}|${n.name}`));
  const appeared = after.nodes
    .filter((n) => !beforeNames.has(`${n.role}|${n.name}`) && n.name)
    .slice(0, 6)
    .map((n) => `${n.role} "${n.name}"`);
  if (appeared.length) return `Screen updated. New on screen: ${appeared.join(', ')}.`;
  return 'The action was delivered but the screen looks unchanged.';
}

async function escalateFromDiscovery(
  deps: DiscoveryDeps,
  opts: DiscoveryOptions,
  snap: UISnapshot,
  reason: string,
): Promise<{ interventionId: string; resolution: Resolution } | undefined> {
  if (!deps.onEscalate) return undefined;
  const png = await deps.surface.screenshot({ maskRefs: sensitiveRefs(snap) });
  const shot = deps.evidence.saveScreenshot(png, 'discovery-escalation');
  try {
    deps.lease.release({ holder: 'automation', epoch: deps.lease.epoch }, `discovery escalation: ${reason}`);
  } catch { /* fine */ }
  const res = await deps.onEscalate({
    runId: deps.evidence.runId,
    phase: 'discovery',
    reason: 'agent_stuck',
    goal: opts.goal,
    observed: reason,
    expected: 'a path toward the goal',
    screenshot: shot.path,
    url: snap.url,
  });
  deps.lease.acquire('automation', `resumed after ${res.interventionId}`, true);
  return res;
}

async function bail(
  deps: DiscoveryDeps,
  opts: DiscoveryOptions,
  recorder: Recorder,
  snap: UISnapshot,
  reason: string,
  turns: number,
): Promise<DiscoveryResult> {
  deps.evidence.warn('agent.stuck', { reason, turns, url: snap.url });
  deps.evidence.saveSnapshot(snap, 'discovery-stuck', deps.guard.policy.data.persistPageText);
  try {
    deps.evidence.saveScreenshot(await deps.surface.screenshot({ maskRefs: sensitiveRefs(snap) }), 'discovery-stuck');
  } catch { /* surface may be gone */ }
  const res = await escalateFromDiscovery(deps, opts, snap, reason);
  if (res?.resolution === 'complete') {
    for (const o of outcomesFor(opts.appFamily)) recorder.recordOutcome(o);
    const cap = recorder.finish({
      finalSnapshot: await deps.surface.snapshot(),
      summary: `Completed with human assistance: ${opts.goal}`,
      recoveries: recoveriesFor(opts.appFamily),
      entryUrl: opts.entryUrl,
      transcriptDigest: digestOf({ assisted: true }),
    });
    return { status: 'success', capability: cap, turns, warnings: [...recorder.warningList, 'human completed the flow'] };
  }
  return { status: 'escalated', reason, turns, warnings: recorder.warningList };
}
