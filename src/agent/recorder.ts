/**
 * Recorder — the piece that makes this a capability system rather than an agent demo.
 *
 * Key decision: the artifact is built from the *executed action stream*, not from
 * asking the model to emit JSON at the end. The model's job is to find the path;
 * the recorder's job is to describe it. That separation buys three things:
 *   - the artifact can never reference a control the agent did not actually touch,
 *   - postconditions are derived from observed before/after state rather than the
 *     model's belief about what should have happened,
 *   - the artifact is decoupled from the transcript (§3.2), so a change of model
 *     or prompt does not change the schema.
 *
 * Parameterisation is declared, not inferred. The operator running discovery says
 * `--param memberId=12345`; anything typed that equals a declared param value is
 * recorded as a parameter reference. Guessing which literals are "really"
 * parameters is exactly the kind of cleverness that produces a capability that
 * silently transfers the wrong amount.
 */

import { createHash } from 'node:crypto';
import type {
  Capability, Checkpoint, ExtractSpec, OutcomeRule, OutputSpec, ParamSpec, RecoveryRule,
  RiskClass, Step, StepAction, TargetLadder, UINode, UISnapshot, ValueRef,
} from '../core/types.ts';
import { SCHEMA_VERSION } from '../core/types.ts';
import { buildLadder } from '../surface/resolve.ts';

export interface RecordStepInput {
  action: StepAction;
  node?: UINode;
  snapBefore: UISnapshot;
  snapAfter: UISnapshot;
  /** Raw text as typed (may contain a secret placeholder). */
  text?: string;
  key?: string;
  url?: string;
  extract?: { output: string; from: 'text' | 'value' | 'name'; pattern?: string; transform?: ExtractSpec['transform']; description?: string };
  risk: RiskClass;
  note?: string;
}

export interface RecorderOptions {
  goal: string;
  /** Declared inputs: name -> the concrete value used during discovery. */
  params: Record<string, string>;
  paramSpecs?: Record<string, Partial<ParamSpec>>;
  appFamily: string;
  appVersion?: string;
  variant?: string;
  baseUrl: string;
  runId: string;
  model?: string;
  discoveredBy?: 'llm' | 'mock' | 'human';
  capabilityId: string;
  capabilityName: string;
}

export class Recorder {
  private readonly steps: Step[] = [];
  private readonly outcomes: OutcomeRule[] = [];
  private readonly outputs: Record<string, OutputSpec> = {};
  private readonly extractLadders = new Map<string, TargetLadder>();
  private seq = 0;
  private readonly warnings: string[] = [];

  private readonly opts: RecorderOptions;

  constructor(opts: RecorderOptions) {
    this.opts = opts;
  }

  get warningList(): string[] {
    return [...this.warnings];
  }

  private nextId(): string {
    this.seq += 1;
    return `s${String(this.seq).padStart(2, '0')}`;
  }

  /** Map a typed literal back to a declared parameter or a secret reference. */
  private valueRef(text: string): ValueRef {
    const secret = text.match(/^\{\{secret:([A-Z0-9_]+)\}\}$/);
    if (secret) return { kind: 'secret', secretRef: secret[1]! };
    for (const [name, val] of Object.entries(this.opts.params)) {
      if (val === text) return { kind: 'param', param: name };
    }
    return { kind: 'literal', literal: text };
  }

  recordStep(input: RecordStepInput): Step {
    const id = this.nextId();
    const nameIsData =
      input.action === 'extract' &&
      input.node !== undefined &&
      readFrom(input.node, input.extract?.from ?? 'text') === input.node.name;
    const target = input.node
      ? buildLadder(input.node, input.snapBefore, { nameIsData })
      : undefined;

    if (target && target.confidence < 0.5) {
      this.warnings.push(
        `${id}: low-confidence target (${target.confidence.toFixed(2)}) — ${target.rationale}`,
      );
    }

    const step: Step = {
      id,
      action: input.action,
      risk: input.risk,
      note: input.note,
    };

    if (target) {
      step.target = target;
      step.precondition = {
        all: [{ kind: 'nodeExists', target: target.primary }],
        description: `control "${target.primary.name ?? target.primary.role}" is present before acting`,
      };
    }

    if (input.action === 'type' || input.action === 'select') {
      step.value = this.valueRef(input.text ?? '');
      if (step.value.kind === 'literal' && looksLikeIdentifier(step.value.literal)) {
        this.warnings.push(
          `${id}: typed literal "${step.value.literal}" was not declared as a parameter — ` +
            `it will be hard-coded on every replay. Re-record with --param if it should vary.`,
        );
      }
    }
    if (input.action === 'press') step.key = input.key ?? 'Enter';
    if (input.action === 'navigate') {
      step.urlTemplate = this.templatiseUrl(input.url ?? input.snapAfter.url);
    }

    if (input.extract && input.node) {
      const spec: ExtractSpec = {
        output: input.extract.output,
        from: input.extract.from,
        pattern: input.extract.pattern,
        transform: input.extract.transform,
      };
      step.extract = spec;
      const observed = readFrom(input.node, spec.from);
      this.outputs[input.extract.output] = {
        type: input.extract.transform === 'money' ? 'money' : inferType(observed, input.node.name),
        description: input.extract.description ?? `Value read from "${input.node.name}"`,
        sensitive: false,
      };
      this.extractLadders.set(input.extract.output, target!);
    }

    step.postcondition = this.derivePostcondition(input, target);
    step.waitMs = 6000;
    step.onFail = input.risk === 'safe' ? 'fail' : 'escalate';

    this.steps.push(step);
    return step;
  }

  /**
   * Postconditions are derived from what actually changed, in priority order:
   *   1. navigation      -> assert the destination route pattern
   *   2. new controls     -> assert one distinctive control appeared
   *   3. new text         -> assert a distinctive phrase appeared
   *   4. typing           -> assert the field is non-empty
   * If none of these fire we record no postcondition and warn, because a step we
   * cannot verify is a step that will fail silently in production.
   */
  private derivePostcondition(
    input: RecordStepInput,
    target: TargetLadder | undefined,
  ): Checkpoint | undefined {
    const before = input.snapBefore;
    const after = input.snapAfter;

    if (routeOf(before.url) !== routeOf(after.url)) {
      return {
        all: [{ kind: 'urlMatches', pattern: this.routePattern(after.url) }],
        description: `navigated to ${routeOf(after.url)}`,
      };
    }

    const beforeKeys = new Set(before.nodes.map(nodeKey));
    const appeared = after.nodes.filter(
      (n) => !beforeKeys.has(nodeKey(n)) && !n.state.hidden && n.name.length > 1,
    );
    const distinctive = appeared.find(
      (n) => ['heading', 'alert', 'dialog', 'button'].includes(n.role) && n.name.length <= 60,
    );
    if (distinctive) {
      return {
        all: [{ kind: 'nodeExists', target: { role: distinctive.role, name: distinctive.name, nameMatch: 'normalized' } }],
        description: `"${distinctive.name}" appeared`,
      };
    }

    const newText = distinctiveNewText(before.text, after.text);
    if (newText) {
      return {
        all: [{ kind: 'textMatches', pattern: escapeRx(newText) }],
        description: `page now shows "${newText}"`,
      };
    }

    if (input.action === 'type' && target) {
      return {
        all: [{ kind: 'valueMatches', target: target.primary, pattern: '.+' }],
        description: 'field accepted the value',
      };
    }

    if (input.action !== 'extract' && input.action !== 'assert' && input.action !== 'wait') {
      this.warnings.push(
        `${this.steps.length + 1 <= this.seq ? `s${String(this.seq).padStart(2, '0')}` : 'step'}: ` +
          `no observable change after ${input.action}; recorded without a postcondition, so replay ` +
          `cannot verify it. Consider adding an explicit assertion.`,
      );
    }
    return undefined;
  }

  recordOutcome(rule: OutcomeRule): void {
    if (!this.outcomes.some((o) => o.code === rule.code)) this.outcomes.push(rule);
  }

  /** Turn a concrete URL into an entry template. */
  private templatiseUrl(url: string): string {
    let out = url.replace(this.opts.baseUrl.replace(/\/$/, ''), '{{baseUrl}}');
    for (const [name, val] of Object.entries(this.opts.params)) {
      if (val && out.includes(val)) out = out.split(val).join(`{{${name}}}`);
    }
    return out;
  }

  /** Turn a concrete URL into a route *regex* for checkpoints. */
  private routePattern(url: string): string {
    const path = routeOf(url);
    const segs = path.split('/').map((seg) => {
      if (!seg) return seg;
      if (Object.values(this.opts.params).includes(seg)) return '[^/]+';
      if (/^\d+$/.test(seg)) return '\\d+';
      return escapeRx(seg);
    });
    const query = new URL(url).search;
    const qPattern = query
      ? '\\?' +
        query
          .slice(1)
          .split('&')
          .map((kv) => {
            const [k, v = ''] = kv.split('=');
            const value = Object.values(this.opts.params).includes(decodeURIComponent(v))
              ? '[^&]+'
              : /^\d+$/.test(v)
                ? '\\d+'
                : escapeRx(v);
            return `${escapeRx(k ?? '')}=${value}`;
          })
          .join('&')
      : '';
    return `${segs.join('/')}${qPattern}$`;
  }

  finish(input: {
    finalSnapshot: UISnapshot;
    summary: string;
    checkpointPattern?: string;
    transcriptDigest?: string;
    recoveries?: RecoveryRule[];
    entryUrl: string;
  }): Capability {
    const conds: Checkpoint['all'] = [
      { kind: 'urlMatches', pattern: this.routePattern(input.finalSnapshot.url) },
    ];
    if (input.checkpointPattern) {
      conds.push({ kind: 'textMatches', pattern: escapeRx(input.checkpointPattern) });
    }
    for (const ladder of this.extractLadders.values()) {
      conds.push({ kind: 'nodeExists', target: ladder.primary });
    }

    const inputs: Record<string, ParamSpec> = {};
    for (const [name, val] of Object.entries(this.opts.params)) {
      const override = this.opts.paramSpecs?.[name] ?? {};
      inputs[name] = {
        type: override.type ?? inferType(val, name),
        description: override.description ?? `Input "${name}" (recorded with value of length ${val.length})`,
        required: override.required ?? true,
        pattern: override.pattern ?? shapePattern(val),
        sensitive: override.sensitive ?? false,
      };
    }

    if (Object.keys(this.outputs).length === 0) {
      this.warnings.push(
        'capability declares no outputs — a calling agent gets back only a success flag.',
      );
    }

    const cap: Capability = {
      schemaVersion: SCHEMA_VERSION,
      id: this.opts.capabilityId,
      version: '1.0.0',
      name: this.opts.capabilityName,
      description: input.summary,
      status: 'draft',
      target: {
        appFamily: this.opts.appFamily,
        appVersion: this.opts.appVersion,
        variant: this.opts.variant ?? 'base',
        surface: 'web',
        entryUrlPattern: this.templatiseUrl(input.entryUrl),
      },
      inputs,
      outputs: this.outputs,
      steps: this.steps,
      outcomes: this.outcomes,
      recoveries: input.recoveries ?? [],
      checkpoint: {
        all: conds,
        description: input.checkpointPattern
          ? `final screen shows "${input.checkpointPattern}" with the declared outputs present`
          : 'final screen matches the recorded route with the declared outputs present',
      },
      policy: { maxDurationMs: 120_000, requiresApproval: ['irreversible'] },
      provenance: {
        discoveredBy: this.opts.discoveredBy ?? 'llm',
        model: this.opts.model,
        runId: this.opts.runId,
        recordedAt: new Date().toISOString(),
        goal: this.opts.goal,
        transcriptDigest: input.transcriptDigest,
      },
      stability: { replays: 0, successes: 0 },
    };
    return cap;
  }
}

/* ---------------------------- helpers ---------------------------- */

export function readFrom(node: UINode, from: 'text' | 'value' | 'name'): string {
  if (from === 'value') return node.value ?? '';
  if (from === 'name') return node.name;
  return node.text ?? node.name ?? '';
}

export function applyTransform(raw: string, t: ExtractSpec['transform'], pattern?: string): string {
  let v = raw;
  if (pattern) {
    const m = new RegExp(pattern).exec(v);
    v = m ? (m[1] ?? m[0]) : '';
  }
  switch (t) {
    case 'money':
      return v.replace(/[^0-9.\-]/g, '');
    case 'digits':
      return v.replace(/\D/g, '');
    case 'trim':
    default:
      return v.trim();
  }
}

function nodeKey(n: UINode): string {
  return `${n.frame}|${n.role}|${n.name}`;
}

function routeOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

function escapeRx(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Longest new sentence-ish fragment, used as a postcondition when nothing else changed. */
function distinctiveNewText(before: string, after: string): string | undefined {
  const b = new Set(before.split(/\n|\.\s|\s{2,}/).map((s) => s.trim()).filter(Boolean));
  const candidates = after
    .split(/\n|\.\s|\s{2,}/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 8 && s.length <= 70 && !b.has(s));
  candidates.sort((x, y) => y.length - x.length);
  return candidates[0];
}

function inferType(v: string, fieldName = ''): ParamSpec['type'] {
  const t = v.trim();
  if (/^\$?-?[\d,]+\.\d{2}$/.test(t)) return 'money';
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return 'date';
  if (/^(true|false)$/i.test(t)) return 'boolean';
  if (/^-?\d+\.\d+$/.test(t)) return 'number';
  // An all-digit value is only a *number* if the field is quantitative. Member
  // ids, account numbers and routing numbers are digit strings, and typing one
  // as a number is how a leading zero disappears between the caller and the
  // form. Identifiers stay strings; the shape constraint carries the validation.
  if (/^-?\d+$/.test(t) && /\b(amount|qty|quantity|count|total|term|months|days|rate)\b/i.test(fieldName)) {
    return 'number';
  }
  return 'string';
}

/** A conservative shape constraint so bad inputs fail before the browser opens. */
function shapePattern(v: string): string | undefined {
  if (/^\d+$/.test(v)) return `^\\d{${v.length}}$`;
  return undefined;
}

function looksLikeIdentifier(v: string): boolean {
  return /^\d{4,}$/.test(v.trim());
}

export function digestOf(value: unknown): string {
  return 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
}
