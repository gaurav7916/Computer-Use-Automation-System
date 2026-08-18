/**
 * Core type system.
 *
 * Three contracts live here and nothing else does:
 *   1. Surface        - how we perceive and act on *any* UI (web today, desktop tomorrow)
 *   2. Capability     - the recorded, replayable artifact
 *   3. ReplayResult   - what a calling agent gets back
 *
 * The deliberate rule: the Capability never mentions CSS, Playwright, HWNDs or
 * pixel coordinates. It is expressed purely in terms a screen reader would use
 * (role + accessible name + scope). That is the seam that lets the same artifact
 * shape describe a modern web app, a frameset-era web app, or a Win32 dialog.
 */

/* ------------------------------------------------------------------ *
 * 1. Surface abstraction
 * ------------------------------------------------------------------ */

/** Roles are an intentionally small, cross-platform vocabulary (ARIA-ish). */
export type UIRole =
  | 'button' | 'link' | 'textbox' | 'password' | 'combobox' | 'option'
  | 'checkbox' | 'radio' | 'heading' | 'cell' | 'row' | 'table'
  | 'dialog' | 'alert' | 'text' | 'image' | 'list' | 'listitem'
  | 'tab' | 'menuitem' | 'form' | 'region' | 'frame' | 'unknown';

export interface UINodeState {
  disabled?: boolean;
  readonly?: boolean;
  checked?: boolean;
  selected?: boolean;
  focused?: boolean;
  hidden?: boolean;
}

/**
 * One perceivable control. `ref` is ephemeral — valid only for the snapshot it
 * came from — which is what stops the recorder from ever baking a handle into
 * an artifact.
 */
export interface UINode {
  ref: string;
  role: UIRole;
  /** Accessible name, normalised (collapsed whitespace, trimmed). */
  name: string;
  /** Raw name before normalisation; kept for display/evidence only. */
  rawName?: string;
  value?: string;
  text?: string;
  state: UINodeState;
  bounds: { x: number; y: number; w: number; h: number };
  /** Frame path, e.g. "main" or "main>content". Empty string == top document. */
  frame: string;
  /** Ancestor landmark / fieldset / heading names, outermost first. */
  scope: string[];
  /** For legacy table layouts: the other cell texts in the same row. */
  rowContext?: string[];
  /** Low-trust structural hint. Recorded, used last, never used alone. */
  domHint?: string;
  /** How the accessible name was derived — surfaces name fragility to reviewers. */
  nameSource?: 'aria' | 'label' | 'placeholder' | 'text' | 'value' | 'title' | 'rowLabel' | 'attr';
}

export interface UISnapshot {
  url: string;
  title: string;
  frames: string[];
  nodes: UINode[];
  /** Normalised visible text, used by checkpoint/outcome detectors. Redacted before persisting. */
  text: string;
  capturedAt: string;
}

export type SurfaceActionKind =
  | 'click' | 'type' | 'press' | 'navigate' | 'select' | 'clear' | 'wait' | 'scroll';

export interface SurfaceAction {
  kind: SurfaceActionKind;
  /** Snapshot-scoped ref. Required for click/type/select/clear/scroll. */
  ref?: string;
  text?: string;
  key?: string;
  url?: string;
  ms?: number;
  /**
   * 'human' drives real input events at coordinates (works on legacy apps whose
   * handlers are wired to mousedown/keyup). 'dom' is the fallback that dispatches
   * programmatically when the coordinate path is blocked.
   */
  mode?: 'human' | 'dom';
}

export interface ActResult {
  ok: boolean;
  detail?: string;
  navigated?: boolean;
}

/** Everything the rest of the system needs from a UI, and nothing more. */
export interface Surface {
  readonly kind: 'web' | 'desktop';
  snapshot(): Promise<UISnapshot>;
  act(action: SurfaceAction, lease: LeaseToken): Promise<ActResult>;
  screenshot(opts?: { maskRefs?: string[] }): Promise<Uint8Array>;
  location(): Promise<{ url: string; title: string }>;
  close(): Promise<void>;
}

/* ------------------------------------------------------------------ *
 * 2. Control transfer (who is allowed to touch the session)
 * ------------------------------------------------------------------ */

export type Controller = 'automation' | 'operator' | 'none';

/**
 * A lease is required for every mutating surface action. The epoch increments on
 * every transfer so a paused automation holding a stale token cannot act after a
 * human has taken over.
 */
export interface LeaseToken {
  holder: Controller;
  epoch: number;
}

/* ------------------------------------------------------------------ *
 * 3. Targeting
 * ------------------------------------------------------------------ */

export type NameMatch = 'exact' | 'normalized' | 'contains' | 'regex';

export interface TargetScope {
  frame?: string;
  /** Ancestor landmark / fieldset / heading name. */
  section?: string;
  /** Legacy tables: pick the control sitting in the row containing this text. */
  rowContains?: string;
}

/**
 * One rung of the locator ladder. Resolution walks `primary` then `fallbacks`
 * in order and stops at the first rung that yields exactly one candidate.
 * Ambiguity is never resolved by guessing — see resolve.ts.
 */
export interface TargetDescriptor {
  role: UIRole;
  name?: string;
  nameMatch?: NameMatch;
  scope?: TargetScope;
  /** 0-based position among equal candidates. Only honoured when explicitly set. */
  ordinal?: number;
  /** "the textbox in the same row as the cell 'Savings'" */
  anchor?: { role: UIRole; name: string; relation: 'sameRow' | 'sameSection' };
  domHint?: string;
  /** Human-readable justification. Reviewed by people, not by code. */
  rationale?: string;
}

export interface TargetLadder {
  primary: TargetDescriptor;
  fallbacks: TargetDescriptor[];
  /** Recorder's confidence 0..1 that this survives a UI refresh. */
  confidence: number;
  rationale: string;
}

/* ------------------------------------------------------------------ *
 * 4. Checkpoints (deterministic assertions)
 * ------------------------------------------------------------------ */

export type Condition =
  | { kind: 'nodeExists'; target: TargetDescriptor }
  | { kind: 'nodeAbsent'; target: TargetDescriptor }
  | { kind: 'textMatches'; pattern: string; flags?: string }
  | { kind: 'textAbsent'; pattern: string; flags?: string }
  | { kind: 'urlMatches'; pattern: string }
  | { kind: 'titleMatches'; pattern: string }
  | { kind: 'valueMatches'; target: TargetDescriptor; pattern: string };

/** Boolean combinator. `all` and `any` and `not` are ANDed together. */
export interface Checkpoint {
  all?: Condition[];
  any?: Condition[];
  not?: Condition[];
  description?: string;
}

/* ------------------------------------------------------------------ *
 * 5. Capability artifact
 * ------------------------------------------------------------------ */

export const SCHEMA_VERSION = 'cua.capability/v1' as const;

export type ParamType = 'string' | 'number' | 'boolean' | 'money' | 'date';

export interface ParamSpec {
  type: ParamType;
  description: string;
  required?: boolean;
  pattern?: string;
  enum?: string[];
  default?: string | number | boolean;
  /**
   * Sensitive values are supplied at call time, never written to artifacts,
   * logs, transcripts or screenshots. See core/redact.ts.
   */
  sensitive?: boolean;
}

export interface OutputSpec {
  type: ParamType;
  description: string;
  sensitive?: boolean;
  /** Present when this output is only produced on some branches. */
  optional?: boolean;
}

export type RiskClass = 'safe' | 'state_changing' | 'irreversible';

export type ValueRef =
  | { kind: 'literal'; literal: string }
  | { kind: 'param'; param: string }
  | { kind: 'secret'; secretRef: string };

export interface ExtractSpec {
  output: string;
  /** Where in the resolved node to read from. */
  from: 'text' | 'value' | 'name';
  /** Optional capture-group extraction, e.g. "\\$([0-9,.]+)". Group 1 wins. */
  pattern?: string;
  /** Normalise numeric/money strings before typing them. */
  transform?: 'trim' | 'money' | 'digits';
}

export type StepAction =
  | 'navigate' | 'click' | 'type' | 'select' | 'press' | 'extract' | 'assert' | 'wait';

export interface Step {
  id: string;
  action: StepAction;
  target?: TargetLadder;
  value?: ValueRef;
  key?: string;
  urlTemplate?: string;
  ms?: number;
  extract?: ExtractSpec;
  risk: RiskClass;
  /** Asserted *before* acting. Re-verified after a human handoff before resuming. */
  precondition?: Checkpoint;
  /** Asserted *after* acting, with bounded waiting. This is what makes replay honest. */
  postcondition?: Checkpoint;
  waitMs?: number;
  /** What to do when postcondition never holds and no recovery matched. */
  onFail?: 'fail' | 'escalate';
  note?: string;
}

export type OutcomeKind = 'business' | 'blocked';

/**
 * A declared, expected non-happy-path result. "No such member" is an answer, not
 * a crash — conflating those is the mistake this type exists to prevent.
 */
export interface OutcomeRule {
  code: string;
  kind: OutcomeKind;
  when: Checkpoint;
  message: string;
  /** Only evaluated after these step ids (empty = after every step). */
  afterSteps?: string[];
  /** Outputs that can still be filled in on this branch. */
  extract?: ExtractSpec[];
}

/** A known, bounded, deterministic repair. Never open-ended. */
export interface RecoveryRule {
  id: string;
  when: Checkpoint | { kind: 'stepTimeout' };
  do: Step[];
  maxAttempts: number;
  backoffMs?: number;
  description: string;
}

export interface CapabilityOverride {
  /** Steps whose target ladder or value differs for this variant. */
  steps?: Record<string, Partial<Pick<Step, 'target' | 'value' | 'postcondition' | 'waitMs'>>>;
  entryUrlPattern?: string;
  extraRecoveries?: RecoveryRule[];
  note?: string;
}

export interface Capability {
  schemaVersion: typeof SCHEMA_VERSION;
  id: string;
  version: string;
  name: string;
  description: string;
  status: 'draft' | 'approved';
  target: {
    /** The vendor product, NOT the tenant. This is what makes cross-tenant reuse possible. */
    appFamily: string;
    appVersion?: string;
    /** 'base' for the canonical recording; tenant variants live in `overrides`. */
    variant: string;
    surface: 'web' | 'desktop';
    /** May contain {{baseUrl}} and input params. */
    entryUrlPattern: string;
  };
  inputs: Record<string, ParamSpec>;
  outputs: Record<string, OutputSpec>;
  steps: Step[];
  outcomes: OutcomeRule[];
  recoveries: RecoveryRule[];
  /** Final success condition. Replay fails if this does not hold. */
  checkpoint: Checkpoint;
  policy: {
    maxDurationMs: number;
    /** Risk classes that require a human decision before replay proceeds unattended. */
    requiresApproval: RiskClass[];
  };
  overrides?: Record<string, CapabilityOverride>;
  provenance: {
    discoveredBy: 'llm' | 'human' | 'mock';
    model?: string;
    runId: string;
    recordedAt: string;
    goal: string;
    /** Hash only. The raw transcript is evidence, not part of the contract. */
    transcriptDigest?: string;
  };
  stability?: {
    replays: number;
    successes: number;
    lastVerifiedAt?: string;
  };
}

/* ------------------------------------------------------------------ *
 * 6. Replay result contract
 * ------------------------------------------------------------------ */

export type FailureClass =
  | 'target_not_found'
  | 'ambiguous_target'
  | 'checkpoint_failed'
  | 'precondition_failed'
  | 'policy_violation'
  | 'timeout'
  | 'driver_error'
  | 'invalid_input'
  | 'unexpected_state';

export interface StepTrace {
  stepId: string;
  action: StepAction;
  startedAt: string;
  durationMs: number;
  /** Which rung of the ladder actually matched — the drift early-warning signal. */
  resolvedBy?: string;
  resolvedRung?: number;
  candidates?: number;
  status: 'ok' | 'recovered' | 'failed' | 'skipped';
  recoveriesApplied?: string[];
  detail?: string;
}

export interface EvidenceRef {
  kind: 'screenshot' | 'snapshot' | 'log' | 'transcript' | 'intervention';
  path: string;
  atStep?: string;
}

export interface ReplayFailure {
  class: FailureClass;
  stepId?: string;
  expected: string;
  observed: string;
  hint?: string;
}

export type ReplayStatus = 'success' | 'business_outcome' | 'escalated' | 'failed';

export interface ReplayResult {
  status: ReplayStatus;
  capabilityId: string;
  capabilityVersion: string;
  runId: string;
  durationMs: number;
  outputs: Record<string, unknown>;
  outcome?: { code: string; kind: OutcomeKind; message: string };
  failure?: ReplayFailure;
  intervention?: { id: string; reason: string; stepId?: string; resolution?: string };
  steps: StepTrace[];
  evidence: EvidenceRef[];
  /** Non-fatal signals worth surfacing: fallback rungs used, slow steps, retries. */
  warnings: string[];
}

/** Process exit codes, so a calling agent can branch without parsing JSON. */
export const EXIT_CODE: Record<ReplayStatus, number> = {
  success: 0,
  business_outcome: 10,
  escalated: 20,
  failed: 30,
};
