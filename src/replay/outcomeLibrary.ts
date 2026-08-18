/**
 * Business-outcome library.
 *
 * The same argument as the recovery library, applied to the other half of the
 * error taxonomy. "No member record found" is not a property of *this* recording
 * — it is a property of the Meridian Core product. Every capability against that
 * product can return it, for every tenant. So it is curated once per app family
 * and attached at record time, rather than being rediscovered (or, more likely,
 * *not* rediscovered) by each individual exploration run.
 *
 * This matters because a model only sees the states it happens to walk into. A
 * happy-path discovery run will never encounter a permission-denied screen, so
 * an artifact built purely from observation would classify that screen as a hard
 * failure on the first replay that hits it — paging a human for something the
 * business already has an answer for.
 *
 * The model can still add outcomes it *does* observe via `declare_outcome`, and
 * those take precedence: observation beats the library on a code collision.
 */

import type { OutcomeRule } from '../core/types.ts';

const MERIDIAN_CORE: OutcomeRule[] = [
  {
    code: 'MEMBER_NOT_FOUND',
    kind: 'business',
    message: 'No member record matches the supplied id.',
    when: { any: [{ kind: 'textMatches', pattern: 'No member record found' }] },
    extract: { searchedId: { pattern: 'No member record found for ([A-Za-z0-9-]+)' } },
  },
  {
    code: 'PERMISSION_DENIED',
    kind: 'business',
    message: 'The service account is not entitled to view this record.',
    when: {
      any: [
        { kind: 'textMatches', pattern: 'Access denied' },
        { kind: 'textMatches', pattern: 'not authori[sz]ed to view' },
      ],
    },
    // Deliberately a *business* outcome, not a failure: the caller asked a
    // question and the system gave a definitive institutional answer. Retrying
    // will never change it, and paging a human will not either — the operator
    // has the same entitlements as the service account.
  },
  {
    code: 'VALIDATION_REJECTED',
    kind: 'business',
    message: 'The application rejected the submitted values.',
    when: { any: [{ kind: 'nodeExists', target: { role: 'alert', name: 'correct the following', nameMatch: 'contains' } }] },
    extract: { validationMessage: { pattern: '(?:correct the following[^A-Za-z]*)(.{5,200})' } },
    // Only meaningful after the form has been filled, so it is scoped: an empty
    // form on the first screen must not be read as a rejection.
    afterSteps: 1,
  },
  {
    code: 'ACCOUNT_INELIGIBLE',
    kind: 'blocked',
    message: 'The member is not eligible for this product.',
    when: { any: [{ kind: 'textMatches', pattern: 'not eligible' }] },
  },
];

const LIBRARY: Record<string, OutcomeRule[]> = {
  'meridian-core': MERIDIAN_CORE,
};

export function outcomesFor(appFamily: string): OutcomeRule[] {
  // Structured-clone so a caller mutating a rule cannot poison the library for
  // the next recording in the same process.
  return structuredClone(LIBRARY[appFamily] ?? []);
}

export function knownAppFamilies(): string[] {
  return Object.keys(LIBRARY);
}
