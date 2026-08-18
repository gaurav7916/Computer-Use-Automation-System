import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { toToolSchema } from '../src/core/toolSchema.ts';
import { loadCapability } from '../src/core/artifactStore.ts';
import { outcomesFor } from '../src/replay/outcomeLibrary.ts';
import { recoveriesFor } from '../src/replay/recoveryLibrary.ts';
import { evaluate } from '../src/core/checkpoint.ts';
import { snapshot, node } from './fixtures.ts';
import { SCHEMA_VERSION } from '../src/core/types.ts';

const REFERENCE = 'artifacts/member.savings_lookup.json';

test('the shipped reference artifact still parses under the current schema', { skip: !existsSync(REFERENCE) }, () => {
  const cap = loadCapability(REFERENCE);
  assert.equal(cap.schemaVersion, SCHEMA_VERSION);
  assert.equal(cap.status, 'draft');
  // A member id is an identifier, not a quantity. Typing it as a number is how a
  // leading zero silently disappears between the caller and the form.
  assert.equal(cap.inputs.memberId!.type, 'string');
  assert.equal(cap.outputs.savingsBalance!.type, 'money');
  // No credential may ever reach an artifact on disk.
  const raw = JSON.stringify(cap);
  assert.ok(!/passcode|password"\s*:\s*"[^"]/i.test(raw) || raw.includes('secretRef'));
  assert.ok(raw.includes('"kind": "secret"') || raw.includes('"kind":"secret"'));
});

test('the tool schema exposes inputs, outputs and possible business answers', () => {
  const cap = loadCapability(REFERENCE);
  const t = toToolSchema(cap);
  assert.equal(t.name, 'member_savings_lookup');
  assert.deepEqual(t.input_schema.required, ['memberId']);
  assert.equal((t.input_schema.properties.memberId as { type: string }).type, 'string');
  assert.match((t.input_schema.properties.memberId as { description: string }).description, /must match/);
  assert.match(t.description, /savingsBalance: money/);
  // An agent that cannot see PERMISSION_DENIED is a possible answer will treat it
  // as a tool failure and retry it forever.
  assert.match(t.description, /PERMISSION_DENIED/);
  assert.match(t.description, /MEMBER_NOT_FOUND/);
  assert.match(t.description, /Status: draft/);
});

test('money is carried as a string so no cent is rounded off in transit', () => {
  const cap = loadCapability(REFERENCE);
  const t = toToolSchema({ ...cap, inputs: { amount: { type: 'money', description: 'amount', required: true } } });
  assert.equal((t.input_schema.properties.amount as { type: string }).type, 'string');
});

test('library outcomes actually fire against the screens they describe', () => {
  const rules = outcomesFor('meridian-core');
  const notFound = rules.find((r) => r.code === 'MEMBER_NOT_FOUND')!;
  const denied = rules.find((r) => r.code === 'PERMISSION_DENIED')!;

  const notFoundScreen = snapshot([node({ role: 'alert', name: 'No member record found for 00000' })], {
    text: 'Member Services No member record found for 00000',
  });
  const deniedScreen = snapshot([node({ role: 'alert', name: 'Access denied' })], {
    text: 'Access denied — you are not authorised to view this record.',
  });
  const normalScreen = snapshot([node({ role: 'cell', name: 'Savings' })], { text: 'Deposit Accounts Savings' });

  assert.equal(evaluate(notFound.when, notFoundScreen).ok, true);
  assert.equal(evaluate(notFound.when, normalScreen).ok, false);
  assert.equal(evaluate(denied.when, deniedScreen).ok, true);
  assert.equal(evaluate(denied.when, normalScreen).ok, false);
  // A permission refusal is a definitive institutional answer, not a fault to retry.
  assert.equal(denied.kind, 'business');
});

test('a recovery only fires on the condition it was written for', () => {
  const recoveries = recoveriesFor('meridian-core');
  const notice = recoveries.find((r) => r.id === 'dismiss_system_notice')!;
  const noticeScreen = snapshot([node({ role: 'button', name: 'Acknowledge' })], {
    text: 'System Notice — scheduled maintenance window',
  });
  const plainScreen = snapshot([node({ role: 'button', name: 'Acknowledge' })], { text: 'Deposit Accounts' });
  assert.equal(evaluate(notice.when, noticeScreen).ok, true);
  assert.equal(evaluate(notice.when, plainScreen).ok, false, 'a stray button must not trigger a recovery');
  assert.ok(notice.maxAttempts >= 1 && notice.maxAttempts <= 3, 'recoveries must be bounded');
});

test('the library is per app family and is handed out as a copy', () => {
  assert.equal(outcomesFor('some-other-vendor').length, 0);
  const a = outcomesFor('meridian-core');
  a[0]!.code = 'MUTATED';
  assert.equal(outcomesFor('meridian-core')[0]!.code, 'MEMBER_NOT_FOUND');
});
