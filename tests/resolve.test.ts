import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, buildLadder, matchDescriptor, normalizeName } from '../src/surface/resolve.ts';
import { memberDetailSnapshot, homeSnapshot, snapshot, node } from './fixtures.ts';
import type { TargetLadder } from '../src/core/types.ts';

test('resolves a named control on the primary rung', () => {
  const snap = homeSnapshot();
  const target = snap.nodes.find((n) => n.role === 'textbox')!;
  const ladder = buildLadder(target, snap);
  const r = resolve(ladder, snap);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.rung, 0);
    assert.equal(r.node.name, 'Member ID');
  }
});

test('falls through to a fallback rung when the label is reworded', () => {
  const recorded = buildLadder(homeSnapshot().nodes.find((n) => n.role === 'textbox')!, homeSnapshot());

  // Same product, different tenant build: "Member ID" rendered as "Member ID:"
  const drifted = snapshot([
    node({ role: 'textbox', name: 'Member ID:', rowContext: ['Member ID:'], scope: ['Member Services'] }),
    node({ role: 'button', name: 'Look Up', scope: ['Member Services'] }),
  ]);

  const r = resolve(recorded, drifted);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.ok(r.rung > 0, 'should have needed a fallback');
    assert.equal(r.node.name, 'Member ID:');
  }
});

test('ambiguity is a miss, never a coin flip', () => {
  // Two identically named submit buttons: picking one at random is how a
  // duplicate transaction gets posted.
  const snap = snapshot([
    node({ role: 'button', name: 'Submit', scope: ['Panel A'] }),
    node({ role: 'button', name: 'Submit', scope: ['Panel B'] }),
  ]);
  const ladder: TargetLadder = {
    primary: { role: 'button', name: 'Submit', nameMatch: 'exact' },
    fallbacks: [{ role: 'button', name: 'Submit', nameMatch: 'normalized' }],
    confidence: 0.5,
    rationale: 'test',
  };
  const r = resolve(ladder, snap);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.reason, 'ambiguous');
    assert.match(r.observed, /2 nodes matched/);
  }
});

test('a scoped fallback disambiguates identical names', () => {
  const snap = snapshot([
    node({ role: 'button', name: 'Submit', scope: ['Panel A'] }),
    node({ role: 'button', name: 'Submit', scope: ['Panel B'] }),
  ]);
  const ladder: TargetLadder = {
    primary: { role: 'button', name: 'Submit', nameMatch: 'exact' },
    fallbacks: [{ role: 'button', name: 'Submit', nameMatch: 'exact', scope: { section: 'Panel B' } }],
    confidence: 0.5,
    rationale: 'test',
  };
  const r = resolve(ladder, snap);
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.node.scope, ['Panel B']);
});

test('a value cell is targeted by its row, not by its value', () => {
  const recorded = memberDetailSnapshot('18,340.72');
  const balanceNode = recorded.nodes.find(
    (n) => n.name === '18,340.72' && (n.rowContext ?? []).includes('Savings'),
  )!;
  const ladder = buildLadder(balanceNode, recorded, { nameIsData: true });

  // Primary must not encode the value itself.
  assert.equal(ladder.primary.name, undefined);
  assert.equal(ladder.primary.anchor?.name, 'Savings');

  // Replay against a *different member* whose savings balance differs.
  const other = memberDetailSnapshot('2,750.00');
  const r = resolve(ladder, other);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.node.name, '2,750.00', 'must read the new member’s savings balance');
    assert.equal(r.rung, 0);
  }
});

test('a value-named ladder built the naive way would return the wrong row', () => {
  // Guard against regressing the nameIsData special case.
  const recorded = memberDetailSnapshot('18,340.72');
  const balanceNode = recorded.nodes.find((n) => n.name === '18,340.72')!;
  const naive = buildLadder(balanceNode, recorded); // no nameIsData
  const other = memberDetailSnapshot('2,750.00');
  const r = resolve(naive, other);
  // It either misses or lands somewhere by ordinal — what it must never do is
  // silently resolve by the recorded value. Assert the value-keyed rung is gone.
  if (r.ok) {
    assert.notEqual(r.rung, 0, 'the value-keyed primary rung must not match a different member');
  }
});

test('row context distinguishes repeated controls in a table', () => {
  const snap = snapshot([
    node({ role: 'button', name: 'View', rowContext: ['Checking', '001-4471', 'View'] }),
    node({ role: 'button', name: 'View', rowContext: ['Savings', '002-4471', 'View'] }),
  ]);
  const hits = matchDescriptor({ role: 'button', name: 'View', scope: { rowContains: 'Savings' } }, snap);
  assert.equal(hits.length, 1);
  assert.ok(hits[0]!.rowContext!.includes('Savings'));
});

test('hidden nodes are never targetable', () => {
  const snap = snapshot([node({ role: 'button', name: 'Confirm', state: { hidden: true } })]);
  assert.equal(matchDescriptor({ role: 'button', name: 'Confirm' }, snap).length, 0);
});

test('name normalisation collapses the differences tenants actually introduce', () => {
  assert.equal(normalizeName('  Member   ID: '), 'member id');
  assert.equal(normalizeName('Member\u00a0ID'), 'member id');
  assert.equal(normalizeName('Member ID *'), 'member id');
});

test('missing target reports what was on screen instead', () => {
  const ladder = buildLadder(homeSnapshot().nodes.find((n) => n.role === 'button')!, homeSnapshot());
  const r = resolve(ladder, snapshot([node({ role: 'button', name: 'Search' })]));
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.reason, 'not_found');
    assert.ok(r.nearest.some((s) => s.includes('Search')), 'diagnostics should list what we did see');
  }
});
