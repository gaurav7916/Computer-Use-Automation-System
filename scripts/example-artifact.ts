/**
 * Generates the reference capability artifact in /artifacts.
 *
 * This is deliberately built by driving the *real* Recorder over synthetic
 * snapshots rather than by hand-writing JSON. A hand-written example drifts away
 * from the code the moment the schema changes and then quietly lies to whoever
 * reads it. This one cannot: if the recorder changes shape, this file changes
 * with it, and `npm test` fails if the contract breaks.
 *
 * It is a schema illustration and a fixture for the catalog commands. It is NOT
 * evidence of a live run — that comes from `npm run demo`, which writes to
 * /evidence.
 *
 *   node --experimental-strip-types scripts/example-artifact.ts
 */

import { Recorder } from '../src/agent/recorder.ts';
import { outcomesFor } from '../src/replay/outcomeLibrary.ts';
import { recoveriesFor } from '../src/replay/recoveryLibrary.ts';
import { saveCapability } from '../src/core/artifactStore.ts';
import { homeSnapshot, memberDetailSnapshot, snapshot, node } from '../tests/fixtures.ts';

const loginSnap = snapshot(
  [
    node({ role: 'heading', name: 'Operator Sign In', scope: [] }),
    node({ role: 'textbox', name: 'Operator ID', nameSource: 'rowLabel', rowContext: ['Operator ID'], scope: ['Operator Sign In'] }),
    node({ role: 'password', name: 'Passcode', nameSource: 'rowLabel', rowContext: ['Passcode'], scope: ['Operator Sign In'] }),
    node({ role: 'button', name: 'Sign In', scope: ['Operator Sign In'] }),
  ],
  { url: 'http://localhost:8080/', title: 'Meridian Core — Sign In', text: 'Operator Sign In Operator ID Passcode Sign In' },
);

const loggedIn = { ...loginSnap, nodes: loginSnap.nodes.map((n) => (n.role === 'textbox' ? { ...n, value: 'svc.automation' } : n.role === 'password' ? { ...n, value: '[set]' } : n)) };
const home = homeSnapshot();
const homeFilled = { ...home, nodes: home.nodes.map((n) => (n.role === 'textbox' ? { ...n, value: '12345' } : n)) };
const detail = memberDetailSnapshot('18,340.72');

const r = new Recorder({
  goal: 'look up member 12345 and read their current savings balance',
  params: { memberId: '12345' },
  appFamily: 'meridian-core',
  baseUrl: 'http://localhost:8080',
  runId: 'reference-fixture',
  capabilityId: 'member.savings_lookup',
  capabilityName: 'Read a member’s current savings balance',
});

r.recordStep({ action: 'type', node: loginSnap.nodes[1]!, snapBefore: loginSnap, snapAfter: loggedIn, text: '{{secret:APP_USERNAME}}', risk: 'state_changing' });
r.recordStep({ action: 'type', node: loginSnap.nodes[2]!, snapBefore: loginSnap, snapAfter: loggedIn, text: '{{secret:APP_PASSWORD}}', risk: 'state_changing' });
r.recordStep({ action: 'click', node: loginSnap.nodes[3]!, snapBefore: loggedIn, snapAfter: home, risk: 'state_changing' });
r.recordStep({ action: 'type', node: home.nodes.find((n) => n.role === 'textbox')!, snapBefore: home, snapAfter: homeFilled, text: '12345', risk: 'state_changing' });
r.recordStep({ action: 'click', node: home.nodes.find((n) => n.role === 'button')!, snapBefore: homeFilled, snapAfter: detail, risk: 'state_changing' });
r.recordStep({
  action: 'extract',
  node: detail.nodes.find((n) => n.name === '18,340.72')!,
  snapBefore: detail, snapAfter: detail, risk: 'safe',
  extract: { output: 'savingsBalance', from: 'text', transform: 'money', description: 'Current savings balance, digits only' },
});

for (const o of outcomesFor('meridian-core')) r.recordOutcome(o);

const cap = r.finish({
  finalSnapshot: detail,
  summary: 'Signs in, looks up a member by id, and reads the balance from the Savings row of the deposit-accounts grid.',
  checkpointPattern: 'Deposit Accounts',
  recoveries: recoveriesFor('meridian-core'),
  entryUrl: 'http://localhost:8080/',
  transcriptDigest: 'sha256:reference-fixture-no-transcript',
});

cap.provenance.discoveredBy = 'fixture';
cap.provenance.goal = 'reference artifact — schema illustration, not a live recording';

// A second tenant runs the same vendor build with different configured labels.
// Only the steps whose targets actually differ are overridden; everything else
// is inherited, so a fix to the base recording reaches every tenant at once.
cap.overrides = {
  'tenant:westside': {
    note: 'Westside FCU relabels the lookup form. Same product, same flow, two words differ.',
    steps: {
      s04: {
        target: {
          primary: { role: 'textbox', name: 'Customer Number', nameMatch: 'exact' },
          fallbacks: [
            { role: 'textbox', name: 'Customer Number', nameMatch: 'normalized' },
            { role: 'textbox', name: 'Member ID', nameMatch: 'normalized' },
          ],
          confidence: 0.95,
          rationale: 'Tenant renames the member identifier field; base label kept as a fallback rung.',
        },
      },
      s05: {
        target: {
          primary: { role: 'button', name: 'Search', nameMatch: 'exact' },
          fallbacks: [{ role: 'button', name: 'Look Up', nameMatch: 'normalized' }],
          confidence: 0.95,
          rationale: 'Tenant renames the submit control.',
        },
      },
    },
  },
};

const out = 'artifacts/member.savings_lookup.json';
saveCapability(cap, out);
process.stdout.write(`wrote ${out}  (${cap.steps.length} steps, ${cap.outcomes.length} outcomes, ${cap.recoveries.length} recoveries)\n`);
