/**
 * Human-in-the-loop escalation.
 *
 * "Stuck" is not one thing, and treating it as one is why escalation usually
 * degrades into a TODO. We detect four distinct conditions and they carry
 * different context to the operator:
 *
 *   target_unresolvable  the ladder found nothing, or found several things.
 *                        Operator needs: what we looked for, what is on screen.
 *   checkpoint_failed    we acted but the world did not change as recorded.
 *                        Operator needs: expected vs observed, the screenshot.
 *   risky_action         policy says a human must decide before this actuation.
 *                        Operator needs: the control, the values, the step.
 *   agent_stuck          the discovery loop asked for help or hit its budget.
 *                        Operator needs: the goal and the transcript so far.
 *
 * The request carries enough to act on without opening a terminal, and the
 * resolution is a typed decision, not free text: resume / complete / abort.
 */

import { randomUUID } from 'node:crypto';
import type { Controller } from '../core/types.ts';

export type InterventionReason =
  | 'target_unresolvable'
  | 'checkpoint_failed'
  | 'risky_action'
  | 'agent_stuck'
  | 'session_expired';

export type InterventionStatus = 'open' | 'taken' | 'resolved' | 'expired';

/** What the human decided. Drives what the engine does next. */
export type Resolution =
  /** Human fixed the screen; re-verify the step precondition and re-run the step. */
  | 'retry_step'
  /** Human performed the step themselves; skip it and continue from the next. */
  | 'step_done_continue'
  /** Human finished the whole task manually; treat the run as complete and verify. */
  | 'complete'
  /** Stop. The run fails with an operator-supplied reason. */
  | 'abort';

export interface HumanAction {
  at: string;
  kind: string;
  targetRole?: string;
  targetName?: string;
  /** Redacted before persistence. */
  text?: string;
  ok: boolean;
  detail?: string;
  flagged?: string;
}

export interface Intervention {
  id: string;
  runId: string;
  phase: 'discovery' | 'replay';
  reason: InterventionReason;
  capabilityId?: string;
  capabilityVersion?: string;
  goal: string;
  stepId?: string;
  stepDescription?: string;
  expected?: string;
  observed?: string;
  /** Candidate names we saw, so the operator can spot a renamed control fast. */
  nearest?: string[];
  screenshot?: string;
  url?: string;
  createdAt: string;
  status: InterventionStatus;
  takenBy?: string;
  takenAt?: string;
  resolution?: Resolution;
  operatorNotes?: string;
  resolvedAt?: string;
  humanActions: HumanAction[];
  leaseHistory?: { at: string; from: Controller; to: Controller; epoch: number; reason: string }[];
}

export interface OpenInterventionInput {
  runId: string;
  phase: 'discovery' | 'replay';
  reason: InterventionReason;
  goal: string;
  capabilityId?: string;
  capabilityVersion?: string;
  stepId?: string;
  stepDescription?: string;
  expected?: string;
  observed?: string;
  nearest?: string[];
  screenshot?: string;
  url?: string;
}

type Waiter = (i: Intervention) => void;

export class InterventionStore {
  private readonly items = new Map<string, Intervention>();
  private readonly waiters = new Map<string, Waiter[]>();
  private readonly onChange: (i: Intervention) => void;

  constructor(onChange: (i: Intervention) => void = () => {}) {
    this.onChange = onChange;
  }

  open(input: OpenInterventionInput): Intervention {
    const i: Intervention = {
      id: `iv-${randomUUID().slice(0, 8)}`,
      createdAt: new Date().toISOString(),
      status: 'open',
      humanActions: [],
      ...input,
    };
    this.items.set(i.id, i);
    this.onChange(i);
    return i;
  }

  get(id: string): Intervention | undefined {
    return this.items.get(id);
  }

  list(): Intervention[] {
    return [...this.items.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  take(id: string, who: string): Intervention {
    const i = this.require(id);
    if (i.status === 'resolved') throw new Error('intervention already resolved');
    i.status = 'taken';
    i.takenBy = who;
    i.takenAt = new Date().toISOString();
    this.onChange(i);
    return i;
  }

  recordHumanAction(id: string, action: HumanAction): void {
    const i = this.require(id);
    i.humanActions.push(action);
    this.onChange(i);
  }

  resolve(id: string, resolution: Resolution, notes?: string): Intervention {
    const i = this.require(id);
    i.status = 'resolved';
    i.resolution = resolution;
    i.operatorNotes = notes;
    i.resolvedAt = new Date().toISOString();
    this.onChange(i);
    for (const w of this.waiters.get(id) ?? []) w(i);
    this.waiters.delete(id);
    return i;
  }

  expire(id: string, why: string): Intervention {
    const i = this.require(id);
    if (i.status === 'resolved') return i;
    i.status = 'expired';
    i.operatorNotes = why;
    i.resolvedAt = new Date().toISOString();
    this.onChange(i);
    for (const w of this.waiters.get(id) ?? []) w(i);
    this.waiters.delete(id);
    return i;
  }

  /** Block the run until a human decides, or until the wait budget runs out. */
  wait(id: string, timeoutMs: number): Promise<Intervention> {
    const existing = this.require(id);
    if (existing.status === 'resolved' || existing.status === 'expired') {
      return Promise.resolve(existing);
    }
    return new Promise((resolve) => {
      const list = this.waiters.get(id) ?? [];
      const timer = setTimeout(() => {
        resolve(this.expire(id, `no operator responded within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      list.push((i) => {
        clearTimeout(timer);
        resolve(i);
      });
      this.waiters.set(id, list);
    });
  }

  private require(id: string): Intervention {
    const i = this.items.get(id);
    if (!i) throw new Error(`unknown intervention ${id}`);
    return i;
  }
}
