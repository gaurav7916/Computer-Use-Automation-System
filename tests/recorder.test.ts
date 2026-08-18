import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Recorder, applyTransform, readFrom } from '../src/agent/recorder.ts';
import { homeSnapshot, memberDetailSnapshot } from './fixtures.ts';
import { SCHEMA_VERSION } from '../src/core/types.ts';

function newRecorder(): Recorder {
  return new Recorder({
    goal: 'look up member 12345 and read their current savings balance',
    params: { memberId: '12345' },
    appFamily: 'meridian-core',
    baseUrl: 'http://localhost:8080',
    runId: 'test-run',
    capabilityId: 'member.savings_lookup',
    capabilityName: 'Look up savings balance',
  });
}

test('a typed value matching a declared param is recorded as a parameter, not a literal', () => {
  const r = newRecorder();
  const home = homeSnapshot();
  const detail = memberDetailSnapshot();
  const step = r.recordStep({
    action: 'type',
    node: home.nodes.find((n) => n.role === 'textbox')!,
    snapBefore: home,
    snapAfter: home,
    text: '12345',
    risk: 'state_changing',
  });
  assert.deepEqual(step.value, { kind: 'param', param: 'memberId' });

  const literal = r.recordStep({
    action: 'type',
    node: home.nodes.find((n) => n.role === 'textbox')!,
    snapBefore: home,
    snapAfter: detail,
    text: 'SAV',
    risk: 'state_changing',
  });
  assert.deepEqual(literal.value, { kind: 'literal', literal: 'SAV' });
});

test('a credential placeholder becomes a secret reference and never a literal', () => {
  const r = newRecorder();
  const home = homeSnapshot();
  const step = r.recordStep({
    action: 'type',
    node: home.nodes.find((n) => n.role === 'textbox')!,
    snapBefore: home,
    snapAfter: home,
    text: '{{secret:APP_PASSWORD}}',
    risk: 'state_changing',
  });
  assert.deepEqual(step.value, { kind: 'secret', secretRef: 'APP_PASSWORD' });
  assert.ok(!JSON.stringify(step).includes('passcode'));
});

test('an undeclared identifier-looking literal raises a review warning', () => {
  const r = newRecorder();
  const home = homeSnapshot();
  r.recordStep({
    action: 'type',
    node: home.nodes.find((n) => n.role === 'textbox')!,
    snapBefore: home,
    snapAfter: home,
    text: '98765',
    risk: 'state_changing',
  });
  assert.ok(r.warningList.some((w) => /not declared as a parameter/.test(w)));
});

test('navigation derives a route-pattern postcondition with the id generalised', () => {
  const r = newRecorder();
  const home = homeSnapshot();
  const detail = memberDetailSnapshot();
  const step = r.recordStep({
    action: 'click',
    node: home.nodes.find((n) => n.role === 'button')!,
    snapBefore: home,
    snapAfter: detail,
    risk: 'state_changing',
  });
  const cond = step.postcondition!.all![0]!;
  assert.equal(cond.kind, 'urlMatches');
  if (cond.kind === 'urlMatches') {
    assert.match(cond.pattern, /member/);
    assert.ok(!cond.pattern.includes('12345'), 'the recorded member id must not be baked into the route check');
    assert.match('/member?mid=99999', new RegExp(cond.pattern));
  }
});

test('a step with no observable effect is recorded but flagged', () => {
  const r = newRecorder();
  const home = homeSnapshot();
  const step = r.recordStep({
    action: 'click',
    node: home.nodes.find((n) => n.role === 'button')!,
    snapBefore: home,
    snapAfter: home,
    risk: 'state_changing',
  });
  assert.equal(step.postcondition, undefined);
  assert.ok(r.warningList.some((w) => /no observable change/.test(w)));
});

test('extract declares a typed output and targets by row, not by value', () => {
  const r = newRecorder();
  const detail = memberDetailSnapshot();
  const balance = detail.nodes.find((n) => n.name === '18,340.72')!;
  const step = r.recordStep({
    action: 'extract',
    node: balance,
    snapBefore: detail,
    snapAfter: detail,
    risk: 'safe',
    extract: { output: 'savingsBalance', from: 'text', transform: 'money', description: 'Current savings balance' },
  });
  assert.equal(step.extract!.output, 'savingsBalance');
  assert.equal(step.target!.primary.name, undefined);
  assert.equal(step.target!.primary.anchor!.name, 'Savings');
});

test('finish produces a complete, versioned contract', () => {
  const r = newRecorder();
  const home = homeSnapshot();
  const detail = memberDetailSnapshot();
  r.recordStep({
    action: 'type', node: home.nodes.find((n) => n.role === 'textbox')!,
    snapBefore: home, snapAfter: home, text: '12345', risk: 'state_changing',
  });
  r.recordStep({
    action: 'click', node: home.nodes.find((n) => n.role === 'button')!,
    snapBefore: home, snapAfter: detail, risk: 'state_changing',
  });
  r.recordStep({
    action: 'extract', node: detail.nodes.find((n) => n.name === '18,340.72')!,
    snapBefore: detail, snapAfter: detail, risk: 'safe',
    extract: { output: 'savingsBalance', from: 'text', transform: 'money', description: 'balance' },
  });
  r.recordOutcome({
    code: 'MEMBER_NOT_FOUND', kind: 'business',
    message: 'No member record matches the supplied id',
    when: { all: [{ kind: 'textMatches', pattern: 'No member record found' }] },
  });

  const cap = r.finish({
    finalSnapshot: detail,
    summary: 'Reads the savings balance for a member.',
    checkpointPattern: 'Deposit Accounts',
    entryUrl: 'http://localhost:8080/',
  });

  assert.equal(cap.schemaVersion, SCHEMA_VERSION);
  assert.equal(cap.status, 'draft', 'a fresh recording is never auto-approved');
  assert.equal(cap.target.entryUrlPattern, '{{baseUrl}}/');
  assert.deepEqual(Object.keys(cap.inputs), ['memberId']);
  assert.equal(cap.inputs.memberId!.pattern, '^\\d{5}$');
  assert.deepEqual(Object.keys(cap.outputs), ['savingsBalance']);
  assert.equal(cap.outputs.savingsBalance!.type, 'money');
  assert.equal(cap.outcomes[0]!.code, 'MEMBER_NOT_FOUND');
  assert.equal(cap.steps.length, 3);
  assert.ok(cap.checkpoint.all!.length >= 2);
  // The transcript is evidence; only its digest may appear in the contract.
  assert.ok(!JSON.stringify(cap).includes('assistant'));
});

test('transforms normalise what the screen shows into what the caller wants', () => {
  assert.equal(applyTransform('$18,340.72', 'money'), '18340.72');
  assert.equal(applyTransform('  Open  ', 'trim'), 'Open');
  assert.equal(applyTransform('001-4471', 'digits'), '0014471');
  assert.equal(applyTransform('Confirmation number SA-482913', 'trim', 'number (SA-\\d+)'), 'SA-482913');
});

test('readFrom respects the declared source', () => {
  const detail = memberDetailSnapshot();
  const cell = detail.nodes.find((n) => n.name === '18,340.72')!;
  assert.equal(readFrom(cell, 'name'), '18,340.72');
  assert.equal(readFrom(cell, 'value'), '');
});
