/**
 * Session lease — the control-transfer model.
 *
 * The problem this solves: "pause the automation" implemented as a boolean is a
 * race. An in-flight step finishes after the human has taken the keyboard and
 * types into a form the human is already editing. In a banking back office that
 * is a duplicated posting, not a flaky test.
 *
 * So control is a *lease*, not a flag:
 *   - exactly one holder at a time: automation | operator | none
 *   - every mutating surface action must present a token
 *   - the epoch increments on every transfer, so a token minted before the
 *     handoff is refused after it, even if the caller still holds a reference
 *
 * Reads (snapshot, screenshot) are deliberately lease-free: watching is always
 * safe, and the operator console needs to see the screen it does not yet own.
 */

import type { Controller, LeaseToken } from './types.ts';

export class LeaseError extends Error {
  readonly code = 'LEASE_DENIED';
  constructor(message: string) {
    super(message);
    this.name = 'LeaseError';
  }
}

export interface LeaseEvent {
  at: string;
  from: Controller;
  to: Controller;
  epoch: number;
  reason: string;
}

export class SessionLease {
  private currentHolder: Controller = 'none';
  private currentEpoch = 0;
  readonly history: LeaseEvent[] = [];

  get holder(): Controller {
    return this.currentHolder;
  }

  get epoch(): number {
    return this.currentEpoch;
  }

  /**
   * Take control. Succeeds if the lease is free, or if `force` is set — which is
   * how a human pre-empts a wedged automation. Every transfer is recorded.
   */
  acquire(who: Controller, reason: string, force = false): LeaseToken {
    if (this.currentHolder !== 'none' && this.currentHolder !== who && !force) {
      throw new LeaseError(
        `${who} cannot take control: held by ${this.currentHolder} (epoch ${this.currentEpoch})`,
      );
    }
    const from = this.currentHolder;
    this.currentEpoch += 1;
    this.currentHolder = who;
    this.history.push({
      at: new Date().toISOString(),
      from,
      to: who,
      epoch: this.currentEpoch,
      reason,
    });
    return { holder: who, epoch: this.currentEpoch };
  }

  release(token: LeaseToken, reason: string): void {
    this.assert(token);
    const from = this.currentHolder;
    this.currentEpoch += 1;
    this.currentHolder = 'none';
    this.history.push({
      at: new Date().toISOString(),
      from,
      to: 'none',
      epoch: this.currentEpoch,
      reason,
    });
  }

  /** Throws unless the token is the live one. Called by the surface on every act(). */
  assert(token: LeaseToken | undefined): void {
    if (!token) throw new LeaseError('no lease token presented');
    if (token.holder !== this.currentHolder) {
      throw new LeaseError(
        `stale lease: token holder=${token.holder} but control is held by ${this.currentHolder}`,
      );
    }
    if (token.epoch !== this.currentEpoch) {
      throw new LeaseError(
        `stale lease epoch: token epoch=${token.epoch}, current epoch=${this.currentEpoch}`,
      );
    }
  }

  isHeldBy(who: Controller): boolean {
    return this.currentHolder === who;
  }
}
