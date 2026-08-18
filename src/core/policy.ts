/**
 * Policy guard.
 *
 * The single most important property here: discovery and replay call the *same*
 * guard. A guardrail that only exists on the exploratory path is theatre — the
 * production path is the one that runs ten thousand times a day.
 *
 * Enforcement is deny-by-default on origins and action kinds. A violation is a
 * hard stop with a `policy_violation` failure, never a silent skip, because a
 * skipped step in a multi-step banking flow produces a *worse* outcome than a
 * halt (half-completed account opening, orphaned records).
 */

import type { RiskClass, StepAction, UINode } from './types.ts';

export interface Policy {
  allowlist: {
    /** Exact origins, e.g. "http://localhost:8080". No wildcards, on purpose. */
    origins: string[];
    /** Path regexes. A URL must match at least one to be navigable. */
    routes: string[];
    actions: StepAction[];
  };
  risk: {
    /** Accessible-name patterns that mark a control as irreversible. */
    irreversibleNamePatterns: string[];
    /** Accessible-name patterns that mark a control as state-changing. */
    stateChangingNamePatterns: string[];
    /** What to do when an irreversible control is about to be actuated. */
    onIrreversible: 'block' | 'escalate' | 'allow_with_flag';
    /** During discovery the model is held to a stricter line than replay. */
    discoveryOnIrreversible: 'block' | 'escalate';
  };
  limits: {
    maxSteps: number;
    maxDurationMs: number;
    maxLlmCalls: number;
    stepTimeoutMs: number;
  };
  data: {
    maskScreenshots: boolean;
    /** Persist normalised page text into snapshots? Off by default for PII reasons. */
    persistPageText: boolean;
  };
}

export const DEFAULT_POLICY: Policy = {
  allowlist: {
    origins: ['http://localhost:8080', 'http://127.0.0.1:8080'],
    routes: ['^/$', '^/login$', '^/home$', '^/member.*', '^/subaccount.*', '^/notice$', '^/chrome/.*', '^/logout$'],
    actions: ['navigate', 'click', 'type', 'select', 'press', 'extract', 'assert', 'wait'],
  },
  risk: {
    irreversibleNamePatterns: [
      '\\b(transfer|wire|delete|remove|close account|post transaction|disburse|charge off)\\b',
      '\\bconfirm (transfer|payment|wire|closure)\\b',
      '\\bconfirm and (open|create|submit)\\b',
      '\\bopen account\\b',
    ],
    stateChangingNamePatterns: [
      '\\b(submit|save|create|apply|update|confirm|continue to review|look ?up|search|sign in)\\b',
    ],
    onIrreversible: 'escalate',
    discoveryOnIrreversible: 'block',
  },
  limits: {
    maxSteps: 40,
    maxDurationMs: 300_000,
    maxLlmCalls: 30,
    stepTimeoutMs: 10_000,
  },
  data: { maskScreenshots: true, persistPageText: false },
};

export type GuardVerdict =
  | { allow: true; risk: RiskClass; flag?: string }
  | { allow: false; risk: RiskClass; reason: string };

export class PolicyGuard {
  readonly policy: Policy;
  private readonly irreversible: RegExp[];
  private readonly stateChanging: RegExp[];

  constructor(policy: Policy = DEFAULT_POLICY) {
    this.policy = policy;
    this.irreversible = policy.risk.irreversibleNamePatterns.map((p) => new RegExp(p, 'i'));
    this.stateChanging = policy.risk.stateChangingNamePatterns.map((p) => new RegExp(p, 'i'));
  }

  /** Classify a control by what it is called. Names are what an operator sees. */
  classify(node: Pick<UINode, 'role' | 'name'> | undefined, action: StepAction): RiskClass {
    if (action === 'extract' || action === 'assert' || action === 'wait') return 'safe';
    if (action === 'navigate') return 'safe';
    if (action === 'type' || action === 'select' || action === 'press') return 'state_changing';
    const name = node?.name ?? '';
    if (this.irreversible.some((r) => r.test(name))) return 'irreversible';
    if (this.stateChanging.some((r) => r.test(name))) return 'state_changing';
    // An unnamed button on a legacy screen could be anything. Treat clicks as
    // state-changing by default rather than safe.
    return node?.role === 'link' ? 'safe' : 'state_changing';
  }

  urlAllowed(url: string): { ok: boolean; reason?: string } {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, reason: `unparseable url: ${url}` };
    }
    if (!this.policy.allowlist.origins.includes(parsed.origin)) {
      return {
        ok: false,
        reason: `origin ${parsed.origin} is not in the allowlist [${this.policy.allowlist.origins.join(', ')}]`,
      };
    }
    const path = parsed.pathname;
    const routeOk = this.policy.allowlist.routes.some((r) => new RegExp(r).test(path));
    if (!routeOk) {
      return { ok: false, reason: `route ${path} is not in the allowlist` };
    }
    return { ok: true };
  }

  /**
   * The one call every actuation goes through.
   * `phase` lets discovery be stricter than replay about irreversible controls.
   */
  check(input: {
    action: StepAction;
    node?: Pick<UINode, 'role' | 'name'>;
    url?: string;
    phase: 'discovery' | 'replay' | 'operator';
    /** Set when a human has already approved this specific step. */
    approved?: boolean;
  }): GuardVerdict {
    const risk = this.classify(input.node, input.action);

    if (!this.policy.allowlist.actions.includes(input.action)) {
      return { allow: false, risk, reason: `action "${input.action}" is not permitted by policy` };
    }

    if (input.url !== undefined) {
      const u = this.urlAllowed(input.url);
      if (!u.ok) return { allow: false, risk, reason: u.reason! };
    }

    if (risk === 'irreversible' && !input.approved) {
      // Operators are humans who have already been shown the context; they may
      // proceed, but the action is flagged into the audit trail.
      if (input.phase === 'operator') {
        return { allow: true, risk, flag: 'irreversible_action_by_operator' };
      }
      const mode =
        input.phase === 'discovery'
          ? this.policy.risk.discoveryOnIrreversible
          : this.policy.risk.onIrreversible;
      if (mode === 'block') {
        return {
          allow: false,
          risk,
          reason:
            `control "${input.node?.name ?? '(unnamed)'}" is classified irreversible and ` +
            `policy blocks it during ${input.phase}`,
        };
      }
      if (mode === 'escalate') {
        return {
          allow: false,
          risk,
          reason:
            `control "${input.node?.name ?? '(unnamed)'}" is classified irreversible and ` +
            `requires a human decision`,
        };
      }
      return { allow: true, risk, flag: 'irreversible_allowed_by_policy' };
    }

    return { allow: true, risk };
  }
}

export function loadPolicy(raw: unknown): Policy {
  const p = raw as Partial<Policy>;
  return {
    allowlist: { ...DEFAULT_POLICY.allowlist, ...(p.allowlist ?? {}) },
    risk: { ...DEFAULT_POLICY.risk, ...(p.risk ?? {}) },
    limits: { ...DEFAULT_POLICY.limits, ...(p.limits ?? {}) },
    data: { ...DEFAULT_POLICY.data, ...(p.data ?? {}) },
  };
}
