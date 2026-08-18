/**
 * Checkpoint evaluation.
 *
 * Every assertion in the system — step preconditions, step postconditions, the
 * final success condition, outcome detectors, recovery triggers — is the same
 * Checkpoint type evaluated by this one function. That is deliberate: it means
 * "did the click work?", "is this a not-found page?" and "should we dismiss this
 * interstitial?" are all answered by the same deterministic, LLM-free predicate.
 */

import type { Checkpoint, Condition, UISnapshot } from './types.ts';
import { matchDescriptor } from '../surface/resolve.ts';

export interface CheckResult {
  ok: boolean;
  /** Human-readable, ready to drop into a failure report. */
  expected: string;
  observed: string;
  failed: string[];
}

function rx(pattern: string, flags?: string): RegExp {
  return new RegExp(pattern, flags ?? 'i');
}

function describeCondition(c: Condition): string {
  switch (c.kind) {
    case 'nodeExists':
      return `node exists role=${c.target.role}${c.target.name ? ` name="${c.target.name}"` : ''}`;
    case 'nodeAbsent':
      return `node absent role=${c.target.role}${c.target.name ? ` name="${c.target.name}"` : ''}`;
    case 'textMatches':
      return `page text matches /${c.pattern}/`;
    case 'textAbsent':
      return `page text does not match /${c.pattern}/`;
    case 'urlMatches':
      return `url matches /${c.pattern}/`;
    case 'titleMatches':
      return `title matches /${c.pattern}/`;
    case 'valueMatches':
      return `value of ${c.target.role}"${c.target.name ?? ''}" matches /${c.pattern}/`;
  }
}

function evalCondition(c: Condition, snap: UISnapshot): boolean {
  switch (c.kind) {
    case 'nodeExists':
      return matchDescriptor(c.target, snap).length > 0;
    case 'nodeAbsent':
      return matchDescriptor(c.target, snap).length === 0;
    case 'textMatches':
      return rx(c.pattern, c.flags).test(snap.text);
    case 'textAbsent':
      return !rx(c.pattern, c.flags).test(snap.text);
    case 'urlMatches':
      return rx(c.pattern).test(snap.url);
    case 'titleMatches':
      return rx(c.pattern).test(snap.title);
    case 'valueMatches': {
      const hits = matchDescriptor(c.target, snap);
      if (hits.length === 0) return false;
      return hits.some((n) => rx(c.pattern).test(n.value ?? n.text ?? ''));
    }
  }
}

export function evaluate(cp: Checkpoint | undefined, snap: UISnapshot): CheckResult {
  if (!cp) return { ok: true, expected: '(no checkpoint)', observed: 'skipped', failed: [] };

  const failed: string[] = [];
  const wants: string[] = [];

  for (const c of cp.all ?? []) {
    wants.push(describeCondition(c));
    if (!evalCondition(c, snap)) failed.push(describeCondition(c));
  }

  const anyList = cp.any ?? [];
  if (anyList.length > 0) {
    wants.push(`any of [${anyList.map(describeCondition).join(' | ')}]`);
    if (!anyList.some((c) => evalCondition(c, snap))) {
      failed.push(`none of [${anyList.map(describeCondition).join(' | ')}]`);
    }
  }

  for (const c of cp.not ?? []) {
    wants.push(`NOT ${describeCondition(c)}`);
    if (evalCondition(c, snap)) failed.push(`NOT ${describeCondition(c)}`);
  }

  const ok = failed.length === 0;
  return {
    ok,
    expected: cp.description ?? (wants.join(' AND ') || '(empty checkpoint)'),
    observed: ok
      ? 'all conditions held'
      : `unmet: ${failed.join('; ')} | url=${snap.url} title="${snap.title}"`,
    failed,
  };
}

/** True when the checkpoint has nothing to assert — used to warn at record time. */
export function isEmpty(cp: Checkpoint | undefined): boolean {
  if (!cp) return true;
  return (cp.all?.length ?? 0) + (cp.any?.length ?? 0) + (cp.not?.length ?? 0) === 0;
}
