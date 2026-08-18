/**
 * Deterministic replay — the path a production agent triggers.
 *
 * No model is consulted. Every decision comes from the artifact plus the
 * evaluated state of the screen. The engine's whole job is to be *deliberate*
 * about the three ways a step can not-succeed, because collapsing them is the
 * failure mode the brief calls out:
 *
 *   business outcome   the app answered, and the answer is not the happy path.
 *                      "No member record found" is a result, exit code 10, and the
 *                      caller branches on it. It is never an exception.
 *
 *   recoverable        a known, enumerated condition with a bounded, recorded fix.
 *                      Interstitial, transient 5xx, session expiry. We apply the
 *                      fix, count the attempt, and re-assert. Never open-ended.
 *
 *   hard failure       we cannot proceed safely: the control is gone or ambiguous,
 *                      a checkpoint did not hold, policy said no. We stop, we do
 *                      NOT skip ahead, and we surface step / expected / observed.
 *
 * Anything in the third bucket that a human could plausibly clear is offered to a
 * human first (onEscalate) before it becomes a failure.
 */

import type {
  Capability, Checkpoint, Condition, EvidenceRef, ReplayFailure, ReplayResult, RiskClass,
  Step, StepTrace, Surface, UINode, UISnapshot, ValueRef,
} from '../core/types.ts';
import { EXIT_CODE } from '../core/types.ts';
import { evaluate } from '../core/checkpoint.ts';
import { resolve as resolveTarget } from '../surface/resolve.ts';
import { SessionLease } from '../core/lease.ts';
import { PolicyGuard } from '../core/policy.ts';
import { EvidenceStore, newRunId } from '../core/evidence.ts';
import { sensitiveRefs } from '../core/mask.ts';
import { applyTransform, readFrom } from '../agent/recorder.ts';
import type { OpenInterventionInput, Resolution } from '../escalation/intervention.ts';

export interface EscalationHook {
  (req: OpenInterventionInput): Promise<{ interventionId: string; resolution: Resolution; notes?: string }>;
}

export interface ReplayDeps {
  surface: Surface;
  lease: SessionLease;
  guard: PolicyGuard;
  evidence: EvidenceStore;
  /** Absent => escalation is unavailable and blocked states become hard failures. */
  onEscalate?: EscalationHook;
}

export interface ReplayOptions {
  capability: Capability;
  inputs: Record<string, string>;
  /** Resolved at call time from the environment/secret store. Never persisted. */
  secrets?: Record<string, string>;
  baseUrl: string;
  /** Which override layer to apply, e.g. "tenant:westside". */
  variant?: string;
  /** Step ids a human has pre-approved for irreversible actuation. */
  approvals?: string[];
}

export class InputValidationError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`invalid inputs: ${problems.join('; ')}`);
    this.name = 'InputValidationError';
    this.problems = problems;
  }
}

/** Fail before the browser opens. Cheapest possible failure. */
export function validateInputs(cap: Capability, inputs: Record<string, string>): string[] {
  const problems: string[] = [];
  for (const [name, spec] of Object.entries(cap.inputs)) {
    const raw = inputs[name];
    if (raw === undefined || raw === '') {
      if (spec.required !== false && spec.default === undefined) {
        problems.push(`"${name}" is required (${spec.type}): ${spec.description}`);
      }
      continue;
    }
    if (spec.pattern && !new RegExp(spec.pattern).test(raw)) {
      problems.push(`"${name}" = "${spec.sensitive ? '[redacted]' : raw}" does not match ${spec.pattern}`);
    }
    if (spec.enum && !spec.enum.includes(raw)) {
      problems.push(`"${name}" must be one of ${spec.enum.join(', ')}`);
    }
    if ((spec.type === 'number' || spec.type === 'money') && !/^-?[\d,]*\.?\d+$/.test(raw)) {
      problems.push(`"${name}" must be a ${spec.type}`);
    }
  }
  const unknown = Object.keys(inputs).filter((k) => !(k in cap.inputs));
  if (unknown.length) problems.push(`unknown inputs: ${unknown.join(', ')}`);
  return problems;
}

/** Apply a tenant/variant override layer on top of the base recording. */
export function specialise(cap: Capability, variant?: string): Capability {
  if (!variant) return cap;
  const ov = cap.overrides?.[variant];
  if (!ov) return cap;
  return {
    ...cap,
    target: { ...cap.target, variant, entryUrlPattern: ov.entryUrlPattern ?? cap.target.entryUrlPattern },
    steps: cap.steps.map((s) => {
      const patch = ov.steps?.[s.id];
      return patch ? respecialiseDerived({ ...s, ...patch }, s, patch) : s;
    }),
    recoveries: [...cap.recoveries, ...(ov.extraRecoveries ?? [])],
  };
}

/**
 * The recorder derives a step's precondition *and* a type step's postcondition from
 * that step's target, storing each as an independent copy. A shallow merge therefore
 * leaves an overridden step asserting that the *base* tenant's control is on screen
 * and that the *base* tenant's field accepted the value, so a correct override
 * defeats itself: the target says "Customer Number" while both conditions still
 * demand "Member ID".
 *
 * Regenerate them from the new target — but only while each is still recognisably
 * the recorder's derived shape. Anything a reviewer wrote by hand, anything the
 * override restates itself, and conditions that do not reference a target at all
 * (a click's urlMatches, say) are left exactly as authored.
 */
function respecialiseDerived(merged: Step, base: Step, patch: Partial<Step>): Step {
  const next = patch.target?.primary;
  const basePrimary = base.target?.primary;
  if (!next || !basePrimary) return merged;

  const derivedFrom = (cp: Checkpoint | undefined, kind: Condition['kind']): Condition | undefined => {
    const only = cp?.all?.length === 1 && !cp.any && !cp.not ? cp.all[0] : undefined;
    if (!only || only.kind !== kind) return undefined;
    if (!('target' in only) || JSON.stringify(only.target) !== JSON.stringify(basePrimary)) return undefined;
    return only;
  };

  const out = { ...merged };

  if (!patch.precondition && derivedFrom(base.precondition, 'nodeExists')) {
    out.precondition = {
      all: [{ kind: 'nodeExists', target: next }],
      description: `control "${next.name ?? next.role}" is present before acting`,
    };
  }

  const post = patch.postcondition ? undefined : derivedFrom(base.postcondition, 'valueMatches');
  if (post && post.kind === 'valueMatches') {
    out.postcondition = {
      all: [{ kind: 'valueMatches', target: next, pattern: post.pattern }],
      description: base.postcondition?.description,
    };
  }

  return out;
}

interface Ctx {
  deps: ReplayDeps;
  cap: Capability;
  opts: ReplayOptions;
  outputs: Record<string, unknown>;
  traces: StepTrace[];
  warnings: string[];
  evidenceRefs: EvidenceRef[];
  deadline: number;
  recoveryCounts: Map<string, number>;
  /** Bounds re-entry after a recovery so a flapping screen cannot loop forever. */
  resumes: number;
  token: { holder: 'automation'; epoch: number };
  interventionId?: string;
}

export async function replay(deps: ReplayDeps, options: ReplayOptions): Promise<ReplayResult> {
  const started = Date.now();
  const cap = specialise(options.capability, options.variant);
  const runId = deps.evidence.runId;
  const base = {
    capabilityId: cap.id,
    capabilityVersion: cap.version,
    runId,
    outputs: {} as Record<string, unknown>,
    steps: [] as StepTrace[],
    evidence: [] as EvidenceRef[],
    warnings: [] as string[],
  };

  // ---- 0. contract checks before we touch anything ----
  const problems = validateInputs(cap, options.inputs);
  if (problems.length) {
    deps.evidence.error('replay.invalid_input', { problems });
    return {
      ...base,
      status: 'failed',
      durationMs: Date.now() - started,
      failure: {
        class: 'invalid_input',
        expected: `inputs satisfying ${Object.keys(cap.inputs).join(', ')}`,
        observed: problems.join('; '),
        hint: 'Fix the call site; nothing was executed.',
      },
    };
  }

  if (cap.status !== 'approved') {
    base.warnings.push(
      `capability "${cap.id}" is status=draft. Production callers should gate unattended ` +
        `replay on approved artifacts; running anyway because this is an explicit CLI invocation.`,
    );
  }

  const token = deps.lease.acquire('automation', `replay ${cap.id}@${cap.version}`);
  const ctx: Ctx = {
    deps, cap, opts: options,
    outputs: {}, traces: [], warnings: base.warnings, evidenceRefs: [],
    deadline: started + Math.min(cap.policy.maxDurationMs, deps.guard.policy.limits.maxDurationMs),
    recoveryCounts: new Map(),
    resumes: 0,
    token: token as { holder: 'automation'; epoch: number },
  };

  deps.evidence.info('replay.start', {
    capability: cap.id, version: cap.version, variant: cap.target.variant,
    inputs: redactInputs(cap, options.inputs), steps: cap.steps.length,
  });

  try {
    // ---- 1. entry ----
    const entryUrl = renderTemplate(cap.target.entryUrlPattern, {
      baseUrl: options.baseUrl.replace(/\/$/, ''),
      ...options.inputs,
    });
    const entryVerdict = deps.guard.check({ action: 'navigate', url: entryUrl, phase: 'replay' });
    if (!entryVerdict.allow) {
      return finish(ctx, started, {
        status: 'failed',
        failure: {
          class: 'policy_violation',
          expected: `entry url within the allowlist`,
          observed: entryVerdict.reason,
          hint: 'Update config/policy.json if this target is legitimately in scope.',
        },
      });
    }
    await deps.surface.act({ kind: 'navigate', url: entryUrl }, ctx.token);

    // ---- 2. steps ----
    let index = 0;
    while (index < cap.steps.length) {
      if (Date.now() > ctx.deadline) {
        return finish(ctx, started, {
          status: 'failed',
          failure: {
            class: 'timeout',
            stepId: cap.steps[index]!.id,
            expected: `whole run under ${cap.policy.maxDurationMs}ms`,
            observed: `exceeded at step ${cap.steps[index]!.id}`,
          },
        });
      }

      const step = cap.steps[index]!;
      const outcome = await runStep(ctx, step);

      if (outcome.kind === 'ok') { index += 1; continue; }
      if (outcome.kind === 'skip') { index += 1; continue; }
      if (outcome.kind === 'business') {
        return finish(ctx, started, {
          status: 'business_outcome',
          outcome: outcome.outcome,
        });
      }
      if (outcome.kind === 'jump_to_end') { index = cap.steps.length; break; }
      if (outcome.kind === 'restart_step') { continue; }
      if (outcome.kind === 'resume_at') { index = outcome.index; continue; }
      return finish(ctx, started, { status: outcome.status, failure: outcome.failure, intervention: outcome.intervention });
    }

    // ---- 3. final checkpoint ----
    const snap = await deps.surface.snapshot();
    const check = evaluate(cap.checkpoint, snap);
    if (!check.ok) {
      const shot = await capture(ctx, snap, 'final-checkpoint-failed');
      ctx.evidenceRefs.push(shot);
      const esc = await tryEscalate(ctx, {
        reason: 'checkpoint_failed',
        stepDescription: 'final success checkpoint',
        expected: check.expected,
        observed: check.observed,
        screenshot: shot.path,
        url: snap.url,
      });
      if (esc?.resolution === 'complete') {
        const re = evaluate(cap.checkpoint, await deps.surface.snapshot());
        if (re.ok) {
          ctx.warnings.push('final checkpoint satisfied only after human intervention');
        } else {
          return finish(ctx, started, {
            status: 'failed',
            intervention: { id: esc.interventionId, reason: 'checkpoint_failed', resolution: esc.resolution },
            failure: {
              class: 'checkpoint_failed',
              expected: re.expected, observed: re.observed,
              hint: 'Operator marked the task complete but the recorded success condition still does not hold.',
            },
          });
        }
      } else if (esc && esc.resolution !== 'retry_step' && esc.resolution !== 'step_done_continue') {
        return finish(ctx, started, {
          status: 'failed',
          intervention: { id: esc.interventionId, reason: 'checkpoint_failed', resolution: esc.resolution },
          failure: { class: 'checkpoint_failed', expected: check.expected, observed: check.observed },
        });
      } else if (!esc) {
        return finish(ctx, started, {
          status: 'failed',
          failure: {
            class: 'checkpoint_failed',
            expected: check.expected,
            observed: check.observed,
            hint: 'The flow ran to the end but the recorded success condition did not hold.',
          },
        });
      }
    }

    // ---- 4. outputs contract ----
    const missing = Object.entries(cap.outputs)
      .filter(([name, spec]) => !spec.optional && ctx.outputs[name] === undefined)
      .map(([name]) => name);
    if (missing.length) {
      return finish(ctx, started, {
        status: 'failed',
        failure: {
          class: 'unexpected_state',
          expected: `declared outputs ${Object.keys(cap.outputs).join(', ')}`,
          observed: `missing: ${missing.join(', ')}`,
          hint: 'The screen matched the checkpoint but a declared output could not be read.',
        },
      });
    }

    const ok = await capture(ctx, snap, 'final');
    ctx.evidenceRefs.push(ok);
    return finish(ctx, started, { status: 'success' });
  } catch (e) {
    const detail = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    deps.evidence.error('replay.driver_error', { detail });
    try {
      const snap = await deps.surface.snapshot();
      ctx.evidenceRefs.push(await capture(ctx, snap, 'driver-error'));
    } catch { /* surface may be gone */ }
    return finish(ctx, started, {
      status: 'failed',
      failure: { class: 'driver_error', expected: 'the surface to respond', observed: detail },
    });
  }
}

/* ------------------------------------------------------------------ *
 * Step execution
 * ------------------------------------------------------------------ */

type StepOutcome =
  | { kind: 'ok' }
  | { kind: 'skip' }
  | { kind: 'restart_step' }
  | { kind: 'resume_at'; index: number }
  | { kind: 'jump_to_end' }
  | { kind: 'business'; outcome: { code: string; kind: 'business' | 'blocked'; message: string } }
  | { kind: 'stop'; status: 'failed' | 'escalated'; failure?: ReplayFailure; intervention?: ReplayResult['intervention'] };

async function runStep(ctx: Ctx, step: Step): Promise<StepOutcome> {
  const t0 = Date.now();
  const trace: StepTrace = {
    stepId: step.id,
    action: step.action,
    startedAt: new Date().toISOString(),
    durationMs: 0,
    status: 'ok',
    recoveriesApplied: [],
  };
  const done = (o: StepOutcome, status: StepTrace['status'], detail?: string): StepOutcome => {
    trace.durationMs = Date.now() - t0;
    trace.status = status;
    if (detail) trace.detail = detail;
    ctx.traces.push(trace);
    return o;
  };

  let snap = await ctx.deps.surface.snapshot();

  // (a) enumerated conditions first — an interstitial is not a failure of this step
  const rec = await applyRecoveries(ctx, snap, trace);
  if (rec.applied) snap = rec.snapshot;
  if (rec.exhausted) {
    return done(
      await stopOrEscalate(ctx, step, {
        class: 'unexpected_state',
        stepId: step.id,
        expected: 'a recoverable condition to clear',
        observed: `recovery "${rec.exhausted}" hit its attempt limit`,
      }, snap),
      'failed',
    );
  }

  // (b) declared business outcomes — the app answered, just not the happy answer
  const oc = matchOutcome(ctx, snap, step.id);
  if (oc) {
    collectOutcomeOutputs(ctx, oc.rule.extract, snap);
    ctx.deps.evidence.info('replay.business_outcome', { code: oc.rule.code, atStep: step.id });
    ctx.evidenceRefs.push(await capture(ctx, snap, `outcome-${oc.rule.code}`));
    return done(
      { kind: 'business', outcome: { code: oc.rule.code, kind: oc.rule.kind, message: oc.rule.message } },
      'ok',
      `business outcome ${oc.rule.code}`,
    );
  }

  // (c) precondition
  if (step.precondition) {
    const pre = evaluate(step.precondition, snap);
    if (!pre.ok) {
      const shot = await capture(ctx, snap, `${step.id}-precondition-failed`);
      ctx.evidenceRefs.push(shot);
      const esc = await tryEscalate(ctx, {
        reason: 'target_unresolvable',
        stepId: step.id,
        stepDescription: describeStep(step),
        expected: pre.expected,
        observed: pre.observed,
        screenshot: shot.path,
        url: snap.url,
      });
      const handled = await handleResolution(ctx, esc, step);
      if (handled) return done(handled, handled.kind === 'ok' ? 'recovered' : 'failed');
      return done(
        {
          kind: 'stop', status: 'failed',
          failure: {
            class: 'precondition_failed', stepId: step.id,
            expected: pre.expected, observed: pre.observed,
            hint: 'The screen was not in the state this step was recorded against.',
          },
          intervention: esc ? { id: esc.interventionId, reason: 'target_unresolvable', stepId: step.id, resolution: esc.resolution } : undefined,
        },
        'failed',
      );
    }
  }

  // (d) resolve the control
  let node: UINode | undefined;
  if (step.target) {
    const r = resolveTarget(step.target, snap);
    if (!r.ok) {
      const shot = await capture(ctx, snap, `${step.id}-${r.reason}`);
      ctx.evidenceRefs.push(shot);
      ctx.deps.evidence.warn('replay.target_unresolved', {
        step: step.id, reason: r.reason, expected: r.expected, observed: r.observed, nearest: r.nearest,
      });
      const esc = await tryEscalate(ctx, {
        reason: 'target_unresolvable',
        stepId: step.id,
        stepDescription: describeStep(step),
        expected: r.expected,
        observed: r.observed,
        nearest: r.nearest,
        screenshot: shot.path,
        url: snap.url,
      });
      const handled = await handleResolution(ctx, esc, step);
      if (handled) return done(handled, handled.kind === 'ok' ? 'recovered' : 'failed');
      return done(
        {
          kind: 'stop', status: 'failed',
          failure: {
            class: r.reason === 'ambiguous' ? 'ambiguous_target' : 'target_not_found',
            stepId: step.id, expected: r.expected, observed: r.observed,
            hint: r.nearest.length ? `Nearest controls on screen: ${r.nearest.join(', ')}` : undefined,
          },
          intervention: esc ? { id: esc.interventionId, reason: 'target_unresolvable', stepId: step.id, resolution: esc.resolution } : undefined,
        },
        'failed',
      );
    }
    node = r.node;
    trace.resolvedBy = r.strategy;
    trace.resolvedRung = r.rung;
    trace.candidates = r.candidates;
    if (r.rung > 0) {
      const msg = `${step.id}: resolved on fallback rung ${r.rung} (${r.strategy}) — the primary ` +
        `identity for this control no longer matches. This is the drift early-warning signal.`;
      ctx.warnings.push(msg);
      ctx.deps.evidence.warn('replay.fallback_rung', { step: step.id, rung: r.rung, strategy: r.strategy });
    }
  }

  // (e) policy
  const verdict = ctx.deps.guard.check({
    action: step.action,
    node,
    url: step.action === 'navigate' ? renderTemplate(step.urlTemplate ?? '', templateVars(ctx)) : undefined,
    phase: 'replay',
    approved: ctx.opts.approvals?.includes(step.id),
  });
  if (!verdict.allow) {
    const shot = await capture(ctx, snap, `${step.id}-policy-blocked`);
    ctx.evidenceRefs.push(shot);
    ctx.deps.evidence.warn('replay.policy_block', { step: step.id, reason: verdict.reason, risk: verdict.risk });

    // An irreversible control is exactly the case a human should decide.
    if (verdict.risk === 'irreversible') {
      const esc = await tryEscalate(ctx, {
        reason: 'risky_action',
        stepId: step.id,
        stepDescription: describeStep(step),
        expected: `approval to actuate "${node?.name ?? step.target?.primary.name ?? '(unnamed)'}"`,
        observed: verdict.reason,
        screenshot: shot.path,
        url: snap.url,
      });
      if (esc?.resolution === 'step_done_continue') return done({ kind: 'skip' }, 'recovered', 'operator performed the risky step');
      if (esc?.resolution === 'retry_step') {
        ctx.opts.approvals = [...(ctx.opts.approvals ?? []), step.id];
        return done({ kind: 'restart_step' }, 'recovered', 'operator approved the risky step');
      }
      if (esc?.resolution === 'complete') return done({ kind: 'jump_to_end' }, 'recovered', 'operator completed the task');
      return done(
        {
          kind: 'stop',
          status: esc ? 'failed' : 'escalated',
          failure: { class: 'policy_violation', stepId: step.id, expected: 'human approval', observed: verdict.reason },
          intervention: esc ? { id: esc.interventionId, reason: 'risky_action', stepId: step.id, resolution: esc.resolution } : ctx.interventionId ? { id: ctx.interventionId, reason: 'risky_action', stepId: step.id } : undefined,
        },
        'failed',
      );
    }

    return done(
      {
        kind: 'stop', status: 'failed',
        failure: {
          class: 'policy_violation', stepId: step.id,
          expected: 'an action permitted by policy', observed: verdict.reason,
        },
      },
      'failed',
    );
  }

  // (f) act
  const actResult = await actForStep(ctx, step, node, snap);
  if (!actResult.ok) {
    return done(
      {
        kind: 'stop', status: 'failed',
        failure: {
          class: 'driver_error', stepId: step.id,
          expected: `${step.action} to be delivered`, observed: actResult.detail ?? 'driver reported failure',
        },
      },
      'failed',
    );
  }

  // (g) extract
  if (step.extract) {
    const after = await ctx.deps.surface.snapshot();
    const r = step.target ? resolveTarget(step.target, after) : undefined;
    if (!r || !r.ok) {
      return done(
        {
          kind: 'stop', status: 'failed',
          failure: {
            class: 'target_not_found', stepId: step.id,
            expected: `the control holding output "${step.extract.output}"`,
            observed: r && !r.ok ? r.observed : 'no target recorded for an extract step',
          },
        },
        'failed',
      );
    }
    const raw = readFrom(r.node, step.extract.from);
    const value = applyTransform(raw, step.extract.transform, step.extract.pattern);
    if (value === '') {
      return done(
        {
          kind: 'stop', status: 'failed',
          failure: {
            class: 'unexpected_state', stepId: step.id,
            expected: `a non-empty value for "${step.extract.output}"`,
            observed: `control resolved but read "${raw}"`,
          },
        },
        'failed',
      );
    }
    ctx.outputs[step.extract.output] = value;
    ctx.deps.evidence.info('replay.extracted', { step: step.id, output: step.extract.output });
  }

  // (h) postcondition, with outcome detection *inside* the wait
  if (step.postcondition) {
    const waited = await waitFor(ctx, step, step.postcondition);
    if (waited.outcome) {
      collectOutcomeOutputs(ctx, waited.outcome.extract, waited.snapshot);
      ctx.evidenceRefs.push(await capture(ctx, waited.snapshot, `outcome-${waited.outcome.code}`));
      return done(
        { kind: 'business', outcome: { code: waited.outcome.code, kind: waited.outcome.kind, message: waited.outcome.message } },
        'ok',
        `business outcome ${waited.outcome.code}`,
      );
    }
    if (!waited.ok) {
      // one bounded retry through the programmatic path before we call it stuck
      if (step.action === 'click' && node) {
        ctx.deps.evidence.warn('replay.click_retry_dom', { step: step.id });
        trace.recoveriesApplied!.push('dom_click_retry');
        const retrySnap = await ctx.deps.surface.snapshot();
        const rr = step.target ? resolveTarget(step.target, retrySnap) : undefined;
        if (rr?.ok) {
          await ctx.deps.surface.act({ kind: 'click', ref: rr.node.ref, mode: 'dom' }, ctx.token);
          const again = await waitFor(ctx, step, step.postcondition);
          if (again.ok) return done({ kind: 'ok' }, 'recovered', 'succeeded via programmatic click');
          if (again.outcome) {
            return done(
              { kind: 'business', outcome: { code: again.outcome.code, kind: again.outcome.kind, message: again.outcome.message } },
              'ok',
            );
          }
        }
      }

      // An enumerated condition can arrive *with* the response rather than before
      // the action: a session drop, an interstitial or a 5xx lands as the result of
      // the click. Recoveries used to be consulted only ahead of a step, which made
      // every mid-flight condition unrecoverable by construction no matter what the
      // recovery library declared. Bounded by the same per-rule maxAttempts.
      if (ctx.resumes < ctx.cap.steps.length * 2) {
        const post = await applyRecoveries(ctx, waited.snapshot, trace);
        if (post.applied && !post.exhausted) {
          // The action may simply have landed once the interstitial was cleared.
          const settled = await waitFor(ctx, step, step.postcondition);
          if (settled.ok) return done({ kind: 'ok' }, 'recovered', 'postcondition met after recovery');
          if (settled.outcome) {
            return done(
              { kind: 'business', outcome: { code: settled.outcome.code, kind: settled.outcome.kind, message: settled.outcome.message } },
              'ok',
            );
          }
          const at = reentryIndex(ctx, settled.snapshot);
          if (at !== undefined) {
            ctx.resumes += 1;
            ctx.deps.evidence.warn('replay.resuming', { step: step.id, at: ctx.cap.steps[at]!.id });
            return done(
              { kind: 'resume_at', index: at },
              'recovered',
              `recovered, re-entering the flow at ${ctx.cap.steps[at]!.id}`,
            );
          }
        }
      }

      const shot = await capture(ctx, waited.snapshot, `${step.id}-postcondition-failed`);
      ctx.evidenceRefs.push(shot);
      if (step.onFail === 'escalate') {
        const esc = await tryEscalate(ctx, {
          reason: 'checkpoint_failed',
          stepId: step.id,
          stepDescription: describeStep(step),
          expected: waited.expected,
          observed: waited.observed,
          screenshot: shot.path,
          url: waited.snapshot.url,
        });
        const handled = await handleResolution(ctx, esc, step);
        if (handled) return done(handled, handled.kind === 'ok' ? 'recovered' : 'failed');
        return done(
          {
            kind: 'stop', status: esc ? 'failed' : 'escalated',
            failure: {
              class: 'checkpoint_failed', stepId: step.id,
              expected: waited.expected, observed: waited.observed,
              hint: 'The action was delivered but the screen did not reach the recorded state.',
            },
            intervention: esc ? { id: esc.interventionId, reason: 'checkpoint_failed', stepId: step.id, resolution: esc.resolution } : undefined,
          },
          'failed',
        );
      }
      return done(
        {
          kind: 'stop', status: 'failed',
          failure: {
            class: 'checkpoint_failed', stepId: step.id,
            expected: waited.expected, observed: waited.observed,
          },
        },
        'failed',
      );
    }
  }

  return done({ kind: 'ok' }, 'ok');
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

async function actForStep(ctx: Ctx, step: Step, node: UINode | undefined, _snap: UISnapshot) {
  switch (step.action) {
    case 'navigate':
      return ctx.deps.surface.act(
        { kind: 'navigate', url: renderTemplate(step.urlTemplate ?? '', templateVars(ctx)) },
        ctx.token,
      );
    case 'press':
      return ctx.deps.surface.act({ kind: 'press', key: step.key ?? 'Enter' }, ctx.token);
    case 'wait':
      return ctx.deps.surface.act({ kind: 'wait', ms: step.ms ?? 500 }, ctx.token);
    case 'click':
      return ctx.deps.surface.act({ kind: 'click', ref: node!.ref }, ctx.token);
    case 'type':
      return ctx.deps.surface.act(
        { kind: 'type', ref: node!.ref, text: resolveValue(ctx, step.value) },
        ctx.token,
      );
    case 'select':
      return ctx.deps.surface.act(
        { kind: 'select', ref: node!.ref, text: resolveValue(ctx, step.value) },
        ctx.token,
      );
    case 'extract':
    case 'assert':
      return { ok: true };
  }
}

function resolveValue(ctx: Ctx, v: ValueRef | undefined): string {
  if (!v) return '';
  if (v.kind === 'literal') return v.literal;
  if (v.kind === 'param') {
    const spec = ctx.cap.inputs[v.param];
    return ctx.opts.inputs[v.param] ?? String(spec?.default ?? '');
  }
  const s = ctx.opts.secrets?.[v.secretRef] ?? process.env[v.secretRef];
  if (!s) {
    throw new Error(
      `secret "${v.secretRef}" is not available. Provide it in the environment; ` +
        `it is intentionally not stored in the artifact.`,
    );
  }
  ctx.deps.evidence.redactor.register(s, v.secretRef);
  return s;
}

function templateVars(ctx: Ctx): Record<string, string> {
  return { baseUrl: ctx.opts.baseUrl.replace(/\/$/, ''), ...ctx.opts.inputs };
}

export function renderTemplate(tpl: string, vars: Record<string, string>): string {
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? '');
}

interface WaitResult {
  ok: boolean;
  snapshot: UISnapshot;
  expected: string;
  observed: string;
  outcome?: { code: string; kind: 'business' | 'blocked'; message: string; extract?: Capability['outcomes'][number]['extract'] };
}

/**
 * Poll for the postcondition. Crucially this also polls the *outcome* detectors:
 * when a lookup returns "no such member", the recorded postcondition will never
 * hold, and waiting the full budget before reporting a failure would be both slow
 * and wrong. The declared outcome wins immediately.
 */
async function waitFor(ctx: Ctx, step: Step, cp: Checkpoint): Promise<WaitResult> {
  const budget = Math.min(step.waitMs ?? ctx.deps.guard.policy.limits.stepTimeoutMs, 30_000);
  const until = Date.now() + budget;
  let snap = await ctx.deps.surface.snapshot();
  let last = evaluate(cp, snap);

  while (Date.now() < until) {
    const oc = matchOutcome(ctx, snap, step.id);
    if (oc) {
      return {
        ok: false, snapshot: snap, expected: last.expected, observed: last.observed,
        outcome: { code: oc.rule.code, kind: oc.rule.kind, message: oc.rule.message, extract: oc.rule.extract },
      };
    }
    if (last.ok) return { ok: true, snapshot: snap, expected: last.expected, observed: 'held' };
    await sleep(300);
    snap = await ctx.deps.surface.snapshot();
    last = evaluate(cp, snap);
  }

  const oc = matchOutcome(ctx, snap, step.id);
  if (oc) {
    return {
      ok: false, snapshot: snap, expected: last.expected, observed: last.observed,
      outcome: { code: oc.rule.code, kind: oc.rule.kind, message: oc.rule.message, extract: oc.rule.extract },
    };
  }
  return {
    ok: last.ok, snapshot: snap, expected: last.expected,
    observed: last.ok ? 'held' : `${last.observed} (waited ${budget}ms)`,
  };
}

function matchOutcome(ctx: Ctx, snap: UISnapshot, stepId: string) {
  for (const rule of ctx.cap.outcomes) {
    if (rule.afterSteps?.length && !rule.afterSteps.includes(stepId)) continue;
    if (evaluate(rule.when, snap).ok) return { rule };
  }
  return undefined;
}

function collectOutcomeOutputs(ctx: Ctx, specs: Capability['outcomes'][number]['extract'], snap: UISnapshot) {
  for (const s of specs ?? []) {
    const value = applyTransform(snap.text, s.transform, s.pattern);
    if (value) ctx.outputs[s.output] = value;
  }
}

/**
 * Where the recorded flow can be re-entered after a recovery moved the screen: the
 * earliest step that is performable right now (its precondition holds) and not
 * already satisfied (its postcondition does not).
 *
 * For a re-authentication that lands back on the home screen this skips the sign-in
 * steps — they cannot run on a signed-in screen — and resumes at the first step
 * whose effect the drop discarded, which is what "return to the step that was
 * interrupted" has to mean when the interruption also cleared the form.
 */
function reentryIndex(ctx: Ctx, snap: UISnapshot): number | undefined {
  for (let i = 0; i < ctx.cap.steps.length; i++) {
    const s = ctx.cap.steps[i]!;
    if (s.precondition && !evaluate(s.precondition, snap).ok) continue;
    if (s.postcondition && evaluate(s.postcondition, snap).ok) continue;
    return i;
  }
  return undefined;
}

async function applyRecoveries(
  ctx: Ctx, snap: UISnapshot, trace: StepTrace,
): Promise<{ applied: boolean; snapshot: UISnapshot; exhausted?: string }> {
  let current = snap;
  let applied = false;

  for (const rule of ctx.cap.recoveries) {
    if ('kind' in rule.when && rule.when.kind === 'stepTimeout') continue;
    if (!evaluate(rule.when as Checkpoint, current).ok) continue;

    const used = ctx.recoveryCounts.get(rule.id) ?? 0;
    if (used >= rule.maxAttempts) return { applied, snapshot: current, exhausted: rule.id };

    ctx.recoveryCounts.set(rule.id, used + 1);
    trace.recoveriesApplied!.push(rule.id);
    ctx.deps.evidence.info('replay.recovery', { rule: rule.id, attempt: used + 1, description: rule.description });
    ctx.warnings.push(`recovery "${rule.id}" applied (attempt ${used + 1}/${rule.maxAttempts})`);

    if (rule.backoffMs) await sleep(rule.backoffMs * (used + 1));

    for (const rstep of rule.do) {
      const s = await ctx.deps.surface.snapshot();
      if (rstep.action === 'wait') {
        await ctx.deps.surface.act({ kind: 'wait', ms: rstep.ms ?? 500 }, ctx.token);
        continue;
      }
      const rr = rstep.target ? resolveTarget(rstep.target, s) : undefined;
      if (rstep.target && (!rr || !rr.ok)) {
        ctx.deps.evidence.warn('replay.recovery_target_missing', { rule: rule.id, step: rstep.id });
        break;
      }
      const verdict = ctx.deps.guard.check({ action: rstep.action, node: rr?.ok ? rr.node : undefined, phase: 'replay' });
      if (!verdict.allow) {
        ctx.deps.evidence.warn('replay.recovery_blocked', { rule: rule.id, reason: verdict.reason });
        break;
      }
      await actForStep(ctx, rstep, rr?.ok ? rr.node : undefined, s);
      if (rstep.postcondition) await waitFor(ctx, rstep, rstep.postcondition);
    }

    applied = true;
    current = await ctx.deps.surface.snapshot();
  }
  return { applied, snapshot: current };
}

/**
 * Escalation seam. The engine does not know what a console is; it hands a
 * request out and waits for a typed decision. Control transfer is enforced by
 * the lease: we release before handing over and re-acquire on the way back,
 * which bumps the epoch and invalidates any token the automation still holds.
 */
async function tryEscalate(
  ctx: Ctx,
  req: Omit<OpenInterventionInput, 'runId' | 'phase' | 'goal' | 'capabilityId' | 'capabilityVersion'>,
): Promise<{ interventionId: string; resolution: Resolution; notes?: string } | undefined> {
  if (!ctx.deps.onEscalate) return undefined;

  ctx.deps.evidence.warn('replay.escalating', { reason: req.reason, step: req.stepId });
  try {
    ctx.deps.lease.release(ctx.token, `escalation: ${req.reason}`);
  } catch { /* already released */ }

  const res = await ctx.deps.onEscalate({
    ...req,
    runId: ctx.deps.evidence.runId,
    phase: 'replay',
    goal: ctx.cap.provenance.goal,
    capabilityId: ctx.cap.id,
    capabilityVersion: ctx.cap.version,
  });
  ctx.interventionId = res.interventionId;

  // Re-take the session. New epoch => any stale token is now refused.
  ctx.token = ctx.deps.lease.acquire('automation', `resumed after ${res.interventionId}`, true) as { holder: 'automation'; epoch: number };
  ctx.deps.evidence.info('replay.resumed', {
    intervention: res.interventionId, resolution: res.resolution, epoch: ctx.token.epoch, notes: res.notes,
  });
  ctx.warnings.push(`human intervention ${res.interventionId}: ${res.resolution}`);
  return res;
}

/** Turn an operator decision into control flow. */
async function handleResolution(
  ctx: Ctx,
  esc: { interventionId: string; resolution: Resolution } | undefined,
  step: Step,
): Promise<StepOutcome | undefined> {
  if (!esc) return undefined;
  switch (esc.resolution) {
    case 'retry_step': {
      // Re-verify the precondition the human was supposed to restore. We do not
      // trust "I fixed it" — we check.
      const snap = await ctx.deps.surface.snapshot();
      const pre = evaluate(step.precondition, snap);
      if (!pre.ok) {
        return {
          kind: 'stop', status: 'failed',
          failure: {
            class: 'precondition_failed', stepId: step.id,
            expected: pre.expected, observed: pre.observed,
            hint: `Operator handed control back with "retry_step" but the step precondition still does not hold.`,
          },
          intervention: { id: esc.interventionId, reason: 'target_unresolvable', stepId: step.id, resolution: esc.resolution },
        };
      }
      return { kind: 'restart_step' };
    }
    case 'step_done_continue':
      return { kind: 'skip' };
    case 'complete':
      return { kind: 'jump_to_end' };
    case 'abort':
      return {
        kind: 'stop', status: 'failed',
        failure: {
          class: 'unexpected_state', stepId: step.id,
          expected: 'the run to continue', observed: 'operator aborted the run',
        },
        intervention: { id: esc.interventionId, reason: 'agent_stuck', stepId: step.id, resolution: esc.resolution },
      };
  }
}

async function stopOrEscalate(ctx: Ctx, step: Step, failure: ReplayFailure, snap: UISnapshot): Promise<StepOutcome> {
  const shot = await capture(ctx, snap, `${step.id}-stuck`);
  ctx.evidenceRefs.push(shot);
  const esc = await tryEscalate(ctx, {
    reason: 'agent_stuck',
    stepId: step.id,
    stepDescription: describeStep(step),
    expected: failure.expected,
    observed: failure.observed,
    screenshot: shot.path,
    url: snap.url,
  });
  const handled = await handleResolution(ctx, esc, step);
  return handled ?? { kind: 'stop', status: 'failed', failure };
}

async function capture(ctx: Ctx, snap: UISnapshot, label: string): Promise<EvidenceRef> {
  ctx.deps.evidence.saveSnapshot(snap, label, ctx.deps.guard.policy.data.persistPageText);
  try {
    const png = await ctx.deps.surface.screenshot({
      maskRefs: ctx.deps.guard.policy.data.maskScreenshots ? sensitiveRefs(snap) : [],
    });
    return ctx.deps.evidence.saveScreenshot(png, label);
  } catch {
    return { kind: 'snapshot', path: `${ctx.deps.evidence.dir}/${label}.snapshot.json`, atStep: label };
  }
}

function describeStep(step: Step): string {
  const t = step.target?.primary;
  const who = t ? `${t.role}${t.name ? ` "${t.name}"` : ''}` : (step.urlTemplate ?? step.key ?? '');
  return `${step.action} ${who}`.trim();
}

function redactInputs(cap: Capability, inputs: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(inputs)) {
    out[k] = cap.inputs[k]?.sensitive ? '[redacted]' : v;
  }
  return out;
}

function finish(
  ctx: Ctx,
  started: number,
  partial: Pick<ReplayResult, 'status'> & Partial<ReplayResult>,
): ReplayResult {
  try {
    ctx.deps.lease.release(ctx.token, `replay finished: ${partial.status}`);
  } catch { /* already released via escalation */ }

  const result: ReplayResult = {
    capabilityId: ctx.cap.id,
    capabilityVersion: ctx.cap.version,
    runId: ctx.deps.evidence.runId,
    durationMs: Date.now() - started,
    outputs: ctx.outputs,
    steps: ctx.traces,
    evidence: [...ctx.evidenceRefs, ...ctx.deps.evidence.list()],
    warnings: ctx.warnings,
    ...partial,
  };
  ctx.deps.evidence.info('replay.result', {
    status: result.status,
    outcome: result.outcome?.code,
    failure: result.failure?.class,
    exitCode: EXIT_CODE[result.status],
    outputs: Object.keys(result.outputs),
  });
  return result;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
