/**
 * Screenshot masking policy.
 *
 * Evidence is only useful if we are willing to keep it, and we are only willing
 * to keep it if it cannot leak regulated data. So masking is conservative and
 * name-driven: if a control is *called* something that implies PII, it gets
 * painted over before the pixels are captured.
 *
 * We deliberately do NOT mask balances. A balance is usually the thing the
 * capability exists to read, and evidence that omits the checked value cannot
 * prove the run succeeded. Account *identifiers* are masked; account *amounts*
 * are not. That line is a policy choice and belongs in review.
 */

import type { UINode, UISnapshot } from './types.ts';

const SENSITIVE_NAME = new RegExp(
  [
    'ssn', 'social security', 'tax id', 'tin\\b',
    'account (number|no|#)', 'acct (number|no|#)', 'card (number|no|#)',
    'routing', 'date of birth', '\\bdob\\b', 'password', 'pin\\b',
    'security (question|answer)', 'mother.s maiden',
  ].join('|'),
  'i',
);

const SENSITIVE_VALUE = [
  /\b\d{3}-\d{2}-\d{4}\b/,
  /\b(?:\d[ -]?){13,19}\b/,
];

export function isSensitiveNode(n: UINode): boolean {
  if (n.role === 'password') return true;
  const haystack = [n.name, ...(n.rowContext ?? []), ...n.scope].join(' ');
  if (SENSITIVE_NAME.test(haystack)) return true;
  const v = n.value ?? n.text ?? '';
  return SENSITIVE_VALUE.some((re) => re.test(v));
}

/** Refs to paint over before a screenshot is taken. */
export function sensitiveRefs(snap: UISnapshot): string[] {
  return snap.nodes.filter(isSensitiveNode).map((n) => n.ref);
}
