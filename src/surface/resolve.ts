/**
 * Locator resolution.
 *
 * Deliberately surface-agnostic: it takes a UISnapshot and a TargetDescriptor and
 * knows nothing about browsers. A desktop driver that emits the same UINode shape
 * gets this whole strategy for free.
 *
 * Two rules that matter more than the matching itself:
 *
 *  1. A rung that matches *more than one* node is a MISS, not a coin flip. We fall
 *     through to the next rung. Silently clicking the first of three "Submit"
 *     buttons is how automation posts a duplicate transaction.
 *  2. Rungs are ordered most-semantic first. The DOM hint is last and is reported
 *     in the trace, so "we had to fall back to the structural hint" becomes a
 *     visible drift signal rather than an invisible near-miss.
 */

import type { TargetDescriptor, TargetLadder, UINode, UISnapshot } from '../core/types.ts';

export interface ResolveOk {
  ok: true;
  node: UINode;
  /** Which rung matched: 0 = primary. */
  rung: number;
  strategy: string;
  candidates: number;
}

export interface ResolveErr {
  ok: false;
  reason: 'not_found' | 'ambiguous';
  /** Best diagnostic we can give a human: what we looked for, what we saw. */
  expected: string;
  observed: string;
  /** Node names of near misses, to make debugging cheap. */
  nearest: string[];
}

export type ResolveResult = ResolveOk | ResolveErr;

export function normalizeName(s: string | undefined | null): string {
  return (s ?? '')
    .replace(/[\u00a0\s]+/g, ' ')
    .replace(/[:*\u2022]+\s*$/, '')
    .trim()
    .toLowerCase();
}

function nameMatches(node: UINode, desc: TargetDescriptor): boolean {
  if (desc.name === undefined) return true;
  const want = desc.name;
  const got = node.name;
  switch (desc.nameMatch ?? 'exact') {
    case 'exact':
      return got === want;
    case 'normalized':
      return normalizeName(got) === normalizeName(want);
    case 'contains':
      return normalizeName(got).includes(normalizeName(want));
    case 'regex':
      try {
        return new RegExp(want, 'i').test(got);
      } catch {
        return false;
      }
    default:
      return false;
  }
}

function scopeMatches(node: UINode, desc: TargetDescriptor): boolean {
  const scope = desc.scope;
  if (!scope) return true;
  if (scope.frame !== undefined && node.frame !== scope.frame) return false;
  if (scope.section !== undefined) {
    const want = normalizeName(scope.section);
    if (!node.scope.some((s) => normalizeName(s) === want)) return false;
  }
  if (scope.rowContains !== undefined) {
    const want = normalizeName(scope.rowContains);
    const row = (node.rowContext ?? []).map(normalizeName);
    if (!row.some((c) => c.includes(want))) return false;
  }
  return true;
}

function anchorMatches(node: UINode, desc: TargetDescriptor, snap: UISnapshot): boolean {
  const a = desc.anchor;
  if (!a) return true;
  const wantName = normalizeName(a.name);
  if (a.relation === 'sameRow') {
    const row = (node.rowContext ?? []).map(normalizeName);
    return row.some((c) => c.includes(wantName));
  }
  // sameSection: an anchor node with that role+name must share a scope entry.
  const anchors = snap.nodes.filter(
    (n) => n.role === a.role && normalizeName(n.name) === wantName,
  );
  return anchors.some((an) => an.scope.some((s) => node.scope.includes(s)));
}

function describe(desc: TargetDescriptor): string {
  const bits = [`role=${desc.role}`];
  if (desc.name !== undefined) bits.push(`name${desc.nameMatch === 'regex' ? '~' : '='}"${desc.name}"`);
  if (desc.scope?.frame) bits.push(`frame=${desc.scope.frame}`);
  if (desc.scope?.section) bits.push(`section="${desc.scope.section}"`);
  if (desc.scope?.rowContains) bits.push(`row~"${desc.scope.rowContains}"`);
  if (desc.anchor) bits.push(`anchor=${desc.anchor.role}"${desc.anchor.name}"/${desc.anchor.relation}`);
  if (desc.ordinal !== undefined) bits.push(`ordinal=${desc.ordinal}`);
  if (desc.domHint) bits.push(`domHint=${desc.domHint}`);
  return bits.join(' ');
}

function strategyName(desc: TargetDescriptor): string {
  if (desc.domHint && desc.name === undefined) return 'dom_hint';
  const parts: string[] = ['role'];
  if (desc.name !== undefined) parts.push(`name:${desc.nameMatch ?? 'exact'}`);
  if (desc.anchor) parts.push('anchor');
  if (desc.scope?.rowContains) parts.push('row');
  if (desc.scope?.section) parts.push('section');
  if (desc.ordinal !== undefined) parts.push('ordinal');
  return parts.join('+');
}

/** Match a single descriptor. Exported for tests and for checkpoint conditions. */
export function matchDescriptor(desc: TargetDescriptor, snap: UISnapshot): UINode[] {
  let pool = snap.nodes.filter((n) => !n.state.hidden);

  if (desc.role !== 'unknown') pool = pool.filter((n) => n.role === desc.role);
  pool = pool.filter((n) => nameMatches(n, desc));
  pool = pool.filter((n) => scopeMatches(n, desc));
  pool = pool.filter((n) => anchorMatches(n, desc, snap));

  if (desc.domHint !== undefined && desc.name === undefined) {
    pool = pool.filter((n) => n.domHint === desc.domHint);
  }

  if (desc.ordinal !== undefined) {
    const picked = pool[desc.ordinal];
    return picked ? [picked] : [];
  }
  return pool;
}

function nearestNames(desc: TargetDescriptor, snap: UISnapshot, limit = 6): string[] {
  const sameRole = snap.nodes.filter((n) => n.role === desc.role && !n.state.hidden);
  const pool = sameRole.length > 0 ? sameRole : snap.nodes.filter((n) => !n.state.hidden);
  return pool
    .slice(0, 60)
    .map((n) => `${n.role}:"${n.name}"`)
    .filter((v, i, arr) => arr.indexOf(v) === i)
    .slice(0, limit);
}

/**
 * Walk the ladder. Returns the first rung with exactly one candidate.
 * A rung with >1 candidate is recorded but skipped.
 */
export function resolve(ladder: TargetLadder, snap: UISnapshot): ResolveResult {
  const rungs = [ladder.primary, ...ladder.fallbacks];
  let sawAmbiguous = false;
  let ambiguousAt = '';
  let ambiguousCount = 0;

  for (let i = 0; i < rungs.length; i++) {
    const desc = rungs[i]!;
    const hits = matchDescriptor(desc, snap);
    if (hits.length === 1) {
      return {
        ok: true,
        node: hits[0]!,
        rung: i,
        strategy: strategyName(desc),
        candidates: 1,
      };
    }
    if (hits.length > 1 && !sawAmbiguous) {
      sawAmbiguous = true;
      ambiguousAt = describe(desc);
      ambiguousCount = hits.length;
    }
  }

  if (sawAmbiguous) {
    return {
      ok: false,
      reason: 'ambiguous',
      expected: `exactly one node matching ${describe(rungs[0]!)}`,
      observed: `${ambiguousCount} nodes matched ${ambiguousAt}, and no fallback rung disambiguated`,
      nearest: nearestNames(rungs[0]!, snap),
    };
  }

  return {
    ok: false,
    reason: 'not_found',
    expected: `a node matching ${describe(rungs[0]!)} (${rungs.length} rungs tried)`,
    observed: `no node matched any rung on ${snap.url}`,
    nearest: nearestNames(rungs[0]!, snap),
  };
}

/**
 * Build a ladder from a node the agent actually acted on.
 *
 * Ordering rationale (this is the whole robustness story, so it is explicit):
 *   0. role + exact accessible name, scoped to the frame
 *      -> survives restyling, renaming of ids/classes, markup churn
 *   1. role + normalised name (case/whitespace/punctuation insensitive)
 *      -> survives "Member ID:" -> "Member ID" and casing changes between tenant builds
 *   2. role + name + row context
 *      -> legacy table layouts where the same control repeats per row
 *   3. role + section scope + ordinal
 *      -> unnamed controls (icon buttons); positional but bounded to a named section
 *   4. dom hint
 *      -> last resort; if this rung is the one that matches, we warn, because it
 *         means the semantic identity of the control changed
 */
export function buildLadder(
  node: UINode,
  snap: UISnapshot,
  opts: { nameIsData?: boolean } = {},
): TargetLadder {
  // Special case that matters a lot in practice: the control we want to READ is
  // usually identified by its own contents ("4,182.55"), and those contents are
  // exactly what changes between invocations. Targeting it by name would produce
  // a capability that only ever works for the member it was recorded against.
  // So when the name is the data, we target by the row it lives in instead.
  if (opts.nameIsData) return dataLadder(node, snap);

  const fallbacks: TargetDescriptor[] = [];
  const named = node.name.length > 0;

  const primary: TargetDescriptor = named
    ? { role: node.role, name: node.name, nameMatch: 'exact', scope: { frame: node.frame } }
    : { role: node.role, scope: { frame: node.frame }, ordinal: ordinalOf(node, snap) };

  if (named) {
    fallbacks.push({ role: node.role, name: node.name, nameMatch: 'normalized' });

    const rowLabel = (node.rowContext ?? []).find((c) => c.trim().length > 0 && c !== node.name);
    if (rowLabel) {
      fallbacks.push({
        role: node.role,
        name: node.name,
        nameMatch: 'contains',
        scope: { rowContains: rowLabel },
      });
      fallbacks.push({
        role: node.role,
        anchor: { role: 'cell', name: rowLabel, relation: 'sameRow' },
      });
    }

    const section = node.scope[node.scope.length - 1];
    if (section) {
      fallbacks.push({
        role: node.role,
        name: node.name,
        nameMatch: 'contains',
        scope: { section },
      });
    }
  }

  const section = node.scope[node.scope.length - 1];
  if (section) {
    fallbacks.push({ role: node.role, scope: { section }, ordinal: ordinalOf(node, snap, section) });
  }

  if (node.domHint) fallbacks.push({ role: node.role, domHint: node.domHint });

  const confidence = named
    ? node.nameSource === 'aria' || node.nameSource === 'label'
      ? 0.95
      : node.nameSource === 'rowLabel' || node.nameSource === 'text'
        ? 0.85
        : 0.6
    : 0.4;

  const rationale = named
    ? `Accessible name "${node.name}" derived from ${node.nameSource ?? 'text'}; ` +
      `targeted by role+name first because that is the one identity a legacy app is ` +
      `unlikely to change without also changing what the operator sees. ` +
      `${fallbacks.length} fallback rungs recorded; the DOM hint is last and only ` +
      `used to keep a replay alive long enough to report drift.`
    : `Control has no accessible name (${node.role}); falling back to ordinal within ` +
      `section "${section ?? node.frame}". This is the weakest kind of target — flagged ` +
      `low confidence so a reviewer can add a name or an anchor before approval.`;

  return { primary, fallbacks: dedupe(fallbacks), confidence, rationale };
}

/**
 * Ladder for a value-bearing cell. Identity comes from the row label (which is
 * stable) plus the column position within that row (which is stable), never from
 * the value itself.
 */
function dataLadder(node: UINode, snap: UISnapshot): TargetLadder {
  const row = node.rowContext ?? [];
  const label = row.find(
    (c) => c !== node.name && c.trim().length > 0 && !/^[$\d,.\-\s]+$/.test(c),
  );

  if (!label) {
    const section = node.scope[node.scope.length - 1];
    const desc: TargetDescriptor = { role: node.role, scope: { frame: node.frame, section } };
    return {
      primary: { ...desc, ordinal: ordinalFor(desc, node, snap) },
      fallbacks: node.domHint ? [{ role: node.role, domHint: node.domHint }] : [],
      confidence: 0.45,
      rationale:
        `Value control with no usable row label; falling back to position within ` +
        `"${section ?? node.frame}". Low confidence — a reviewer should add an anchor.`,
    };
  }

  const anchored: TargetDescriptor = {
    role: node.role,
    scope: { frame: node.frame },
    anchor: { role: 'cell', name: label, relation: 'sameRow' },
  };
  const anchoredNoFrame: TargetDescriptor = {
    role: node.role,
    anchor: { role: 'cell', name: label, relation: 'sameRow' },
  };
  const rowScoped: TargetDescriptor = { role: node.role, scope: { rowContains: label } };

  return {
    primary: { ...anchored, ordinal: ordinalFor(anchored, node, snap) },
    fallbacks: [
      { ...anchoredNoFrame, ordinal: ordinalFor(anchoredNoFrame, node, snap) },
      { ...rowScoped, ordinal: ordinalFor(rowScoped, node, snap) },
      ...(node.domHint ? [{ role: node.role, domHint: node.domHint }] : []),
    ],
    confidence: 0.8,
    rationale:
      `This control's accessible name ("${node.name}") is the value we are reading, not its ` +
      `identity — it changes on every invocation. Targeted instead by the row labelled ` +
      `"${label}" plus column position, which is what a human operator actually uses to find it. ` +
      `If the vendor reorders columns this breaks loudly at the checkpoint rather than ` +
      `silently returning the wrong figure.`,
  };
}

/** Ordinal computed against the exact pool the resolver will build, so record and replay agree. */
function ordinalFor(desc: TargetDescriptor, node: UINode, snap: UISnapshot): number {
  const pool = matchDescriptor({ ...desc, ordinal: undefined }, snap);
  const idx = pool.findIndex((n) => n.ref === node.ref);
  return idx < 0 ? 0 : idx;
}

function ordinalOf(node: UINode, snap: UISnapshot, section?: string): number {
  const pool = snap.nodes.filter(
    (n) =>
      n.role === node.role &&
      !n.state.hidden &&
      (section === undefined || n.scope.includes(section)),
  );
  const idx = pool.findIndex((n) => n.ref === node.ref);
  return idx < 0 ? 0 : idx;
}

function dedupe(list: TargetDescriptor[]): TargetDescriptor[] {
  const seen = new Set<string>();
  const out: TargetDescriptor[] = [];
  for (const d of list) {
    const key = JSON.stringify(d);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  return out;
}
