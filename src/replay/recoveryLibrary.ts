/**
 * Recovery library.
 *
 * A recording captures one path through the app. The exceptional states a replay
 * meets — maintenance banners, transient 503s, session expiry — are properties of
 * the *application family*, not of the individual flow, and every tenant running
 * that vendor product hits the same ones.
 *
 * So recoveries live here, keyed by app family, and are attached to a capability
 * at record time rather than re-discovered per capability. One team fixes the
 * "new interstitial after the 8.4 upgrade" once and every capability for that
 * product picks it up. Capability-local recoveries remain possible via
 * `Capability.recoveries`, and tenant-specific ones via
 * `overrides[tenant].extraRecoveries`.
 *
 * Everything here is bounded and deterministic. There is no open-ended repair —
 * if none of these match, we escalate to a human rather than improvise.
 */

import type { RecoveryRule } from '../core/types.ts';

export const RECOVERY_LIBRARY: Record<string, RecoveryRule[]> = {
  'meridian-core': [
    {
      id: 'dismiss_system_notice',
      description:
        'The core posts an advisory interstitial over the working screen after batch ' +
        'windows. It is modal, it is harmless, and it is not part of any recorded flow.',
      when: {
        all: [
          { kind: 'textMatches', pattern: 'system notice|scheduled maintenance|advisory' },
          { kind: 'nodeExists', target: { role: 'button', name: 'Acknowledge', nameMatch: 'contains' } },
        ],
      },
      do: [
        {
          id: 'r_ack',
          action: 'click',
          risk: 'safe',
          target: {
            primary: { role: 'button', name: 'Acknowledge', nameMatch: 'contains' },
            fallbacks: [
              { role: 'button', name: 'OK', nameMatch: 'exact' },
              { role: 'button', name: 'Dismiss', nameMatch: 'contains' },
            ],
            confidence: 0.9,
            rationale: 'Interstitial buttons are named consistently across builds of this product.',
          },
          postcondition: {
            not: [{ kind: 'textMatches', pattern: 'system notice|scheduled maintenance' }],
            description: 'the notice is gone',
          },
          waitMs: 4000,
        },
      ],
      maxAttempts: 2,
    },
    {
      id: 'transient_backend_error',
      description:
        'A 5xx from the servicing tier renders an in-app error page with a Retry link. ' +
        'Bounded retry with backoff; three failures means the tier is actually down.',
      when: {
        any: [
          { kind: 'textMatches', pattern: 'temporarily unavailable|please try again|service error' },
          { kind: 'nodeExists', target: { role: 'link', name: 'Retry', nameMatch: 'contains' } },
        ],
      },
      do: [
        { id: 'r_wait', action: 'wait', risk: 'safe', ms: 900 },
        {
          id: 'r_retry',
          action: 'click',
          risk: 'safe',
          target: {
            primary: { role: 'link', name: 'Retry', nameMatch: 'contains' },
            fallbacks: [{ role: 'button', name: 'Retry', nameMatch: 'contains' }],
            confidence: 0.85,
            rationale: 'Retry affordance on the vendor error page.',
          },
          waitMs: 6000,
        },
      ],
      maxAttempts: 3,
      backoffMs: 900,
    },
    {
      id: 'session_expired_reauth',
      description:
        'Idle sessions are dropped back to the sign-in screen. Re-authenticate with the ' +
        'run credentials and return to the step that was interrupted. Credentials come ' +
        'from the secret store at call time and are never part of the artifact.',
      when: {
        all: [
          { kind: 'nodeExists', target: { role: 'password' } },
          // Must name an *interrupted* session. A bare 'sign in' also matched the
          // ordinary sign-in screen — which is where every replay legitimately
          // starts — so this rule fired on step 1, authenticated, and left the
          // sign-in step with no field to fill.
          { kind: 'textMatches', pattern: 'session (has )?(expired|timed out)|(sign|log) in again' },
        ],
      },
      do: [
        {
          id: 'r_user',
          action: 'type',
          risk: 'state_changing',
          value: { kind: 'secret', secretRef: 'APP_USERNAME' },
          target: {
            primary: { role: 'textbox', name: 'Operator ID', nameMatch: 'contains' },
            fallbacks: [
              { role: 'textbox', name: 'User', nameMatch: 'contains' },
              { role: 'textbox', ordinal: 0 },
            ],
            confidence: 0.8,
            rationale: 'Sign-in field naming varies by tenant branding; ordinal is the floor.',
          },
        },
        {
          id: 'r_pass',
          action: 'type',
          risk: 'state_changing',
          value: { kind: 'secret', secretRef: 'APP_PASSWORD' },
          target: {
            primary: { role: 'password' },
            fallbacks: [],
            confidence: 0.95,
            rationale: 'Exactly one password control on a sign-in screen.',
          },
        },
        {
          id: 'r_signin',
          action: 'click',
          risk: 'state_changing',
          target: {
            primary: { role: 'button', name: 'Sign In', nameMatch: 'contains' },
            fallbacks: [
              { role: 'button', name: 'Log In', nameMatch: 'contains' },
              { role: 'button', name: 'Continue', nameMatch: 'contains' },
            ],
            confidence: 0.85,
            rationale: 'Submit affordance on the sign-in screen.',
          },
          postcondition: {
            not: [{ kind: 'nodeExists', target: { role: 'password' } }],
            description: 'no longer on the sign-in screen',
          },
          waitMs: 8000,
        },
      ],
      maxAttempts: 1,
    },
  ],
};

export function recoveriesFor(appFamily: string): RecoveryRule[] {
  return RECOVERY_LIBRARY[appFamily] ?? [];
}
