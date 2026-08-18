/**
 * The demo runbook.
 *
 * One command that walks the whole thesis end to end and leaves the required
 * evidence behind in /evidence:
 *
 *   1. discover  — a model drives a live legacy UI and the run is recorded
 *   2. replay    — the same flow, no model, deterministic
 *   3. parameter — the same artifact, a different member
 *   4. business  — a definitive institutional "no", which is not a failure
 *   5-7. recover — interstitial, transient 5xx, session expiry
 *   8. drift     — the artifact run against a tenant it was not recorded on: fails loudly
 *   9. override  — the same run with the tenant layer applied: succeeds
 *  10. stability — repeat runs, then approval, then the agent-facing tool schema
 *
 * Every scene writes a numbered log to /evidence and its own run directory.
 *
 *   node --experimental-strip-types scripts/demo.ts
 *   node --experimental-strip-types scripts/demo.ts --llm mock     # no API key needed
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync, appendFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadCapability, saveCapability } from '../src/core/artifactStore.ts';
import { loadEnvFile } from '../src/core/env.ts';

// Before anything reads process.env. Child processes inherit the result, so the
// scenes below see the same key and credentials this process does.
loadEnvFile();

const EV = 'evidence';
const ARTIFACT = 'artifacts/demo.member_savings_lookup.json';
const BASE = 'http://localhost:8080';
const WEST = 'http://localhost:8081';

const argv = process.argv.slice(2);
const flag = (n: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const hasKey = Boolean(process.env.ANTHROPIC_API_KEY);
const llmFlag = flag('llm');
const llm = llmFlag ?? (hasKey ? 'anthropic' : 'mock');
const keep = argv.includes('--keep');

const servers: ChildProcess[] = [];
let sceneNo = 0;
const summary: { scene: string; expected: string; got: string; ok: boolean }[] = [];

/* ------------------------------- helpers ------------------------------- */

function node(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--experimental-strip-types', ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const cap = (b: Buffer) => {
      const s = b.toString();
      out += s;
      process.stdout.write(s);
    };
    p.stdout.on('data', cap);
    p.stderr.on('data', cap);
    p.on('close', (code) => resolve({ code: code ?? 0, out }));
  });
}

async function startServer(port: number, tenant: string): Promise<void> {
  const p = spawn(process.execPath, ['--experimental-strip-types', 'mock-app/server.ts', '--port', String(port), '--tenant', tenant], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  servers.push(p);
  const log = join(EV, `app-${tenant}-${port}.log`);
  p.stdout.on('data', (b) => appendFileSync(log, b));
  p.stderr.on('data', (b) => appendFileSync(log, b));
  for (let i = 0; i < 60; i++) {
    try {
      await fetch(`http://localhost:${port}/`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error(`mock app on :${port} never came up`);
}

const arm = (mode: string, count = 1, port = 8080) =>
  fetch(`http://localhost:${port}/_control/arm?mode=${mode}&count=${count}`).then(() => undefined);
const resetApp = (port = 8080) => fetch(`http://localhost:${port}/_control/reset`).then(() => undefined);

async function scene(
  title: string,
  why: string,
  args: string[],
  expect: { code: number; contains?: string[] },
): Promise<string> {
  sceneNo += 1;
  const tag = String(sceneNo).padStart(2, '0');
  const banner =
    `\n${'═'.repeat(78)}\n` +
    `  SCENE ${tag}  ${title}\n` +
    `  ${why}\n` +
    `  $ node ${args.join(' ')}\n` +
    `${'═'.repeat(78)}\n`;
  process.stdout.write(banner);

  const { code, out } = await node(args);
  const missing = (expect.contains ?? []).filter((c) => !out.includes(c));
  const ok = code === expect.code && missing.length === 0;

  const verdict = ok
    ? `PASS  (exit ${code})`
    : `UNEXPECTED  (exit ${code}, wanted ${expect.code}${missing.length ? `; missing: ${missing.join(', ')}` : ''})`;
  process.stdout.write(`  → ${verdict}\n`);

  writeFileSync(join(EV, `${tag}-${title.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.log`), banner + out + `\n→ ${verdict}\n`);
  summary.push({ scene: `${tag} ${title}`, expected: `exit ${expect.code}`, got: `exit ${code}`, ok });
  return out;
}

/* -------------------------------- main -------------------------------- */

async function main(): Promise<void> {
  if (!keep && existsSync(EV)) rmSync(EV, { recursive: true, force: true });
  mkdirSync(EV, { recursive: true });

  process.stdout.write(
    `\nCapability demo\n` +
    `  model provider : ${llm}${llm === 'mock' ? '  (offline planner — this is NOT a real discovery run)' : ''}\n` +
    `  evidence       : ./${EV}\n`,
  );
  if (llm === 'mock') {
    // Two different reasons land here, and conflating them sends you looking for a
    // key problem you do not have.
    process.stdout.write(
      llmFlag === 'mock'
        ? `\n  ! --llm mock was requested, so scene 01 uses a scripted offline planner\n` +
          `    (${hasKey ? 'the ANTHROPIC_API_KEY that is set is ignored' : 'no ANTHROPIC_API_KEY needed'}). Drop the flag for a real discovery run.\n`
        : `\n  ! ANTHROPIC_API_KEY is not set — checked the environment and ./.env — so\n` +
          `    scene 01 uses a scripted offline planner. Set the key and re-run for a\n` +
          `    real discovery run.\n`,
    );
    process.stdout.write(
      `    Either way the scripted planner exercises the same loop, the same tools,\n` +
      `    the same recorder and the same guard — but it is a test double, not a model.\n`,
    );
  }

  await startServer(8080, 'base');
  await startServer(8081, 'westside');
  await resetApp(8080);

  /* 1 — discovery */
  await scene(
    'discovery',
    'A model is given a goal and a live legacy UI. Everything it does is recorded.',
    ['src/cli/discover.ts',
      '--goal', 'sign in, look up member 12345, and read their current savings balance',
      '--param', 'memberId=12345',
      '--id', 'demo.member_savings_lookup',
      '--name', 'Read a member’s current savings balance',
      '--out', ARTIFACT,
      '--llm', llm,
      '--no-escalation'],
    { code: 0, contains: ['Discovery complete'] },
  );

  if (!existsSync(ARTIFACT)) {
    process.stdout.write(`\nDiscovery produced no artifact — stopping. See ${EV}/01-discovery.log\n`);
    return finish(1);
  }

  /* A human reviewer adds the second-tenant layer. Overrides are authored, not
     discovered: no amount of watching tenant A tells you what tenant B renamed. */
  addWestsideOverride();

  /* 2 — deterministic replay */
  await scene(
    'replay (deterministic)',
    'Same flow, no model in the loop. This is the path that runs ten thousand times a day.',
    ['src/cli/replay.ts', ARTIFACT, '--input', 'memberId=12345'],
    { code: 0, contains: ['SUCCESS', '18340.72'] },
  );

  /* 3 — the artifact is a function, not a script */
  await scene(
    'replay with a different member',
    'Proves the recording was parameterised rather than memorised — including the balance cell, which is targeted by its row rather than by the value seen at record time.',
    ['src/cli/replay.ts', ARTIFACT, '--input', 'memberId=23456'],
    { code: 0, contains: ['SUCCESS'] },
  );

  /* 4 — a definitive business answer is not a failure */
  await scene(
    'business outcome (permission denied)',
    'The core answers definitively. Retrying will not change it and neither will a human, so it returns as a typed outcome on exit 10 — not an incident.',
    ['src/cli/replay.ts', ARTIFACT, '--input', 'memberId=99999'],
    { code: 10, contains: ['BUSINESS_OUTCOME', 'PERMISSION_DENIED'] },
  );

  /* 5 — recoverable: modal interstitial */
  await arm('notice', 1);
  await scene(
    'recoverable (system notice)',
    'A modal advisory lands mid-flow. It belongs to the product, not to this recording, so the fix lives in the app-family recovery library and every capability inherits it.',
    ['src/cli/replay.ts', ARTIFACT, '--input', 'memberId=12345'],
    { code: 0, contains: ['SUCCESS'] },
  );

  /* 6 — recoverable: transient 5xx */
  await arm('error', 1);
  await scene(
    'recoverable (transient backend error)',
    'A 5xx from the servicing tier. Bounded retry with backoff; the attempt is recorded either way.',
    ['src/cli/replay.ts', ARTIFACT, '--input', 'memberId=12345'],
    { code: 0, contains: ['SUCCESS'] },
  );

  /* 7 — recoverable: session expiry */
  await arm('expire', 1);
  await scene(
    'recoverable (session expiry)',
    'The session is dropped to the sign-in screen mid-run. Credentials come from the secret store at call time; they are not in the artifact.',
    ['src/cli/replay.ts', ARTIFACT, '--input', 'memberId=12345'],
    { code: 0, contains: ['SUCCESS'] },
  );

  await resetApp(8080);

  /* 8 — the required failing replay: drift */
  await scene(
    'hard failure (unannounced tenant drift)',
    'The base recording is pointed at a tenant that renamed two labels. The ladder exhausts, nothing is clicked speculatively, and the failure names the expected control and what was on screen instead.',
    ['src/cli/replay.ts', ARTIFACT, '--input', 'memberId=12345',
      '--base-url', WEST, '--policy', 'config/policy.multitenant.json', '--no-escalation'],
    { code: 30, contains: ['FAILED'] },
  );

  /* 9 — same tenant, with the override layer */
  await scene(
    'multi-tenant (override applied)',
    'The identical artifact plus a two-step override layer. The flow is inherited; only what actually differs is restated.',
    ['src/cli/replay.ts', ARTIFACT, '--input', 'memberId=12345',
      '--base-url', WEST, '--policy', 'config/policy.multitenant.json',
      '--variant', 'tenant:westside'],
    { code: 0, contains: ['SUCCESS'] },
  );

  /* 10 — stability, approval, and the agent-facing contract */
  await scene(
    'stability signal',
    'Three consecutive replays. A capability that is not reproducible must not be promoted for unattended use.',
    ['src/cli/replay.ts', ARTIFACT, '--input', 'memberId=12345', '--repeat', '3', '--update-stability'],
    { code: 0, contains: ['Stability'] },
  );

  await scene(
    'approval gate',
    'Approval requires evidence of a verified replay. Without it the catalog refuses, by design.',
    ['src/cli/catalog.ts', 'approve', 'demo.member_savings_lookup'],
    { code: 0, contains: ['approved'] },
  );

  await scene(
    'agent-facing catalog',
    'The artifact’s own typed contract, projected into a model tool schema. This is what makes a recording callable by an agent rather than merely re-runnable.',
    ['src/cli/catalog.ts', 'tools'],
    { code: 0, contains: ['input_schema'] },
  );

  writeSummary();
  finish(summary.every((s) => s.ok) ? 0 : 1);
}

/** Overrides are authored by a reviewer, so the demo authors one explicitly. */
function addWestsideOverride(): void {
  const cap = loadCapability(ARTIFACT);
  const idOf = (role: string, name: string) =>
    cap.steps.find((s) => s.target?.primary.role === role && s.target.primary.name === name)?.id;

  const idField = idOf('textbox', 'Member ID');
  const goButton = idOf('button', 'Look Up');
  if (!idField || !goButton) {
    process.stdout.write('  (could not locate the lookup steps to override — skipping the tenant layer)\n');
    return;
  }

  cap.overrides = {
    ...(cap.overrides ?? {}),
    'tenant:westside': {
      note: 'Westside FCU runs the same Meridian Core build with two configured labels changed. Authored by review, not by discovery.',
      steps: {
        [idField]: {
          target: {
            primary: { role: 'textbox', name: 'Customer Number', nameMatch: 'exact' },
            fallbacks: [
              { role: 'textbox', name: 'Customer Number', nameMatch: 'normalized' },
              { role: 'textbox', name: 'Member ID', nameMatch: 'normalized' },
            ],
            confidence: 0.95,
            rationale: 'Tenant renames the member identifier field; the base label is kept as a lower rung so a partial rollback still replays.',
          },
        },
        [goButton]: {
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
  saveCapability(cap, ARTIFACT);
  process.stdout.write(`\n  + authored tenant:westside override on ${idField} and ${goButton}\n`);
}

function writeSummary(): void {
  const w = Math.max(...summary.map((s) => s.scene.length), 8);
  const lines = [
    '# Demo run summary',
    '',
    `Generated ${new Date().toISOString()} · model provider: \`${llm}\``,
    llm === 'mock'
      ? '\n> Scene 01 used the offline scripted planner, not a model. See README for the real-run command.\n'
      : '',
    '| scene | expected | observed | |',
    '|---|---|---|---|',
    ...summary.map((s) => `| ${s.scene.padEnd(w)} | ${s.expected} | ${s.got} | ${s.ok ? 'ok' : '**unexpected**'} |`),
    '',
    'Each scene has a numbered `.log` here, plus its own run directory containing',
    '`run.jsonl`, snapshots, masked screenshots and `result.json`.',
    '',
  ];
  writeFileSync(join(EV, 'SUMMARY.md'), lines.join('\n'));
  process.stdout.write(`\n${'─'.repeat(78)}\n`);
  for (const s of summary) process.stdout.write(`  ${s.ok ? 'ok  ' : 'HUH '} ${s.scene.padEnd(w)}  ${s.got}\n`);
  process.stdout.write(`${'─'.repeat(78)}\n  wrote ${EV}/SUMMARY.md\n\n`);
}

function finish(code: number): void {
  for (const s of servers) s.kill();
  setTimeout(() => process.exit(code), 150);
}

process.on('SIGINT', () => finish(130));

main().catch((e) => {
  process.stderr.write(`\ndemo failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
  finish(1);
});
