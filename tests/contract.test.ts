import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, isEmpty } from '../src/core/checkpoint.ts';
import { PolicyGuard, DEFAULT_POLICY } from '../src/core/policy.ts';
import { Redactor } from '../src/core/redact.ts';
import { isSensitiveNode, sensitiveRefs } from '../src/core/mask.ts';
import { validateInputs, specialise, renderTemplate } from '../src/replay/engine.ts';
import { SessionLease, LeaseError } from '../src/core/lease.ts';
import { memberDetailSnapshot, homeSnapshot, snapshot, node } from './fixtures.ts';
import type { Capability } from '../src/core/types.ts';
import { SCHEMA_VERSION } from '../src/core/types.ts';

/* ----------------------------- checkpoints ----------------------------- */

test('checkpoint reports which condition failed, not just false', () => {
  const snap = homeSnapshot();
  const r = evaluate(
    {
      all: [
        { kind: 'nodeExists', target: { role: 'button', name: 'Look Up' } },
        { kind: 'textMatches', pattern: 'Confirmation number' },
      ],
    },
    snap,
  );
  assert.equal(r.ok, false);
  assert.match(r.observed, /Confirmation number/);
  assert.equal(r.failed.length, 1);
});

test('any / not combinators', () => {
  const snap = memberDetailSnapshot();
  assert.equal(
    evaluate({ any: [{ kind: 'textMatches', pattern: 'nope' }, { kind: 'textMatches', pattern: 'Savings' }] }, snap).ok,
    true,
  );
  assert.equal(evaluate({ not: [{ kind: 'textMatches', pattern: 'Savings' }] }, snap).ok, false);
  assert.equal(isEmpty({}), true);
  assert.equal(isEmpty(undefined), true);
});

/* ------------------------------- policy ------------------------------- */

test('allowlist denies foreign origins and unlisted routes', () => {
  const g = new PolicyGuard(DEFAULT_POLICY);
  assert.equal(g.urlAllowed('http://localhost:8080/member?mid=1').ok, true);
  assert.equal(g.urlAllowed('https://evil.example.com/member').ok, false);
  assert.equal(g.urlAllowed('http://localhost:8080/_control/arm?mode=error').ok, false);
});

test('irreversible controls are classified by the name a human reads', () => {
  const g = new PolicyGuard(DEFAULT_POLICY);
  // The screen itself warns this cannot be undone; the guard must agree.
  assert.equal(g.classify({ role: 'button', name: 'Confirm and Open Account' }, 'click'), 'irreversible');
  assert.equal(g.classify({ role: 'button', name: 'Continue to Review' }, 'click'), 'state_changing');
  assert.equal(g.classify({ role: 'button', name: 'Transfer Funds' }, 'click'), 'irreversible');
  assert.equal(g.classify({ role: 'button', name: 'Close Account' }, 'click'), 'irreversible');
  assert.equal(g.classify({ role: 'link', name: 'Back' }, 'click'), 'safe');
  // An unnamed button on a legacy screen is assumed to change something.
  assert.equal(g.classify({ role: 'button', name: '' }, 'click'), 'state_changing');
});

test('discovery blocks irreversible actions; replay escalates them', () => {
  const g = new PolicyGuard(DEFAULT_POLICY);
  const risky = { role: 'button' as const, name: 'Wire Transfer' };
  const d = g.check({ action: 'click', node: risky, phase: 'discovery' });
  assert.equal(d.allow, false);
  const r = g.check({ action: 'click', node: risky, phase: 'replay' });
  assert.equal(r.allow, false);
  assert.match(r.allow === false ? r.reason : '', /human decision/);
  // A human who has been shown the context may proceed, and it is flagged.
  const o = g.check({ action: 'click', node: risky, phase: 'operator' });
  assert.equal(o.allow, true);
  assert.equal(o.allow === true ? o.flag : '', 'irreversible_action_by_operator');
  // Explicit approval unblocks replay.
  const a = g.check({ action: 'click', node: risky, phase: 'replay', approved: true });
  assert.equal(a.allow, true);
});

/* ------------------------------ redaction ----------------------------- */

test('registered secrets and regulated shapes never survive the logger', () => {
  const r = new Redactor();
  r.register('hunter2-not-a-real-passcode', 'APP_PASSWORD');
  const out = r.text('login as svc.automation / hunter2-not-a-real-passcode, ssn 512-88-4417');
  assert.ok(!out.includes('hunter2-not-a-real-passcode'));
  assert.ok(!out.includes('512-88-4417'));
  assert.match(out, /\[REDACTED:ssn\]/);
});

test('redaction walks structured values and masks by key name', () => {
  const r = new Redactor();
  const out = r.value({ user: 'ops', password: 'swordfish', nested: [{ token: 'abc123456789' }] }) as Record<string, unknown>;
  assert.equal(out.password, '[REDACTED]');
  assert.equal((out.nested as { token: string }[])[0]!.token, '[REDACTED]');
  assert.equal(out.user, 'ops');
});

test('screenshot masking covers tax ids but not balances', () => {
  const snap = memberDetailSnapshot();
  const refs = sensitiveRefs(snap);
  const masked = snap.nodes.filter((n) => refs.includes(n.ref)).map((n) => n.name);
  assert.ok(masked.includes('512-88-4417'), 'the tax id must be painted over');
  assert.ok(!masked.includes('18,340.72'), 'the balance is the answer; masking it destroys the evidence');
  assert.equal(isSensitiveNode(node({ role: 'password', name: 'Passcode' })), true);
});

/* ---------------------------- replay contract --------------------------- */

function capability(over: Partial<Capability> = {}): Capability {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: 'member.savings_lookup',
    version: '1.0.0',
    name: 'Look up savings balance',
    description: 'test',
    status: 'draft',
    target: {
      appFamily: 'meridian-core', variant: 'base', surface: 'web',
      entryUrlPattern: '{{baseUrl}}/',
    },
    inputs: {
      memberId: { type: 'string', description: 'member id', required: true, pattern: '^\\d{5}$' },
    },
    outputs: { savingsBalance: { type: 'money', description: 'balance' } },
    steps: [
      { id: 's01', action: 'type', risk: 'state_changing', target: { primary: { role: 'textbox', name: 'Member ID' }, fallbacks: [], confidence: 0.9, rationale: '' } },
      { id: 's02', action: 'click', risk: 'state_changing', target: { primary: { role: 'button', name: 'Look Up' }, fallbacks: [], confidence: 0.9, rationale: '' } },
    ],
    outcomes: [],
    recoveries: [],
    checkpoint: { all: [{ kind: 'textMatches', pattern: 'Savings' }] },
    policy: { maxDurationMs: 60000, requiresApproval: ['irreversible'] },
    provenance: { discoveredBy: 'llm', runId: 'r1', recordedAt: '2026-01-01T00:00:00Z', goal: 'test' },
    ...over,
  };
}

test('bad inputs fail before the browser opens', () => {
  const cap = capability();
  assert.deepEqual(validateInputs(cap, { memberId: '12345' }), []);
  assert.match(validateInputs(cap, {})[0]!, /required/);
  assert.match(validateInputs(cap, { memberId: 'abc' })[0]!, /does not match/);
  assert.match(validateInputs(cap, { memberId: '12345', nope: '1' })[0]!, /unknown inputs/);
});

test('a tenant override specialises only the steps it names', () => {
  const cap = capability({
    overrides: {
      'tenant:westside': {
        steps: {
          s01: { target: { primary: { role: 'textbox', name: 'Customer Number' }, fallbacks: [], confidence: 0.9, rationale: 'westside label' } },
        },
        note: 'same vendor build, different configured labels',
      },
    },
  });
  const w = specialise(cap, 'tenant:westside');
  assert.equal(w.steps[0]!.target!.primary.name, 'Customer Number');
  assert.equal(w.steps[1]!.target!.primary.name, 'Look Up', 'untouched steps must be inherited, not copied');
  assert.equal(w.target.variant, 'tenant:westside');
  // The base artifact is not mutated.
  assert.equal(cap.steps[0]!.target!.primary.name, 'Member ID');
});

test('unknown variant falls back to the base recording rather than failing', () => {
  const cap = capability();
  assert.equal(specialise(cap, 'tenant:nobody').steps[0]!.target!.primary.name, 'Member ID');
});

test('url templates render from inputs', () => {
  assert.equal(
    renderTemplate('{{baseUrl}}/member?mid={{memberId}}', { baseUrl: 'http://x:1', memberId: '12345' }),
    'http://x:1/member?mid=12345',
  );
});

/* -------------------------------- lease -------------------------------- */

test('a stale lease token is refused after a handoff', () => {
  const lease = new SessionLease();
  const auto = lease.acquire('automation', 'run');
  lease.assert(auto);

  // Human pre-empts a wedged automation.
  const op = lease.acquire('operator', 'taking over', true);
  assert.throws(() => lease.assert(auto), LeaseError, 'the automation token must now be dead');
  lease.assert(op);

  lease.release(op, 'handing back');
  const resumed = lease.acquire('automation', 'resume');
  assert.throws(() => lease.assert(auto), LeaseError, 'still dead after resume — epoch moved on');
  lease.assert(resumed);
  assert.equal(lease.history.length, 4);
});

test('control cannot be taken silently while automation holds it', () => {
  const lease = new SessionLease();
  lease.acquire('automation', 'run');
  assert.throws(() => lease.acquire('operator', 'sneaky'), LeaseError);
});
