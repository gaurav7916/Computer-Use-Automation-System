#!/usr/bin/env node
/**
 * Replay: artifact + inputs in, structured result out. No model involved.
 *
 *   node --experimental-strip-types src/cli/replay.ts \
 *     artifacts/member_savings_lookup.json --input memberId=12345
 *
 * Exit codes are part of the contract, so a calling agent can branch without
 * parsing anything:  0 success · 10 business outcome · 20 escalated · 30 failure
 */

import { writeFileSync } from 'node:fs';
import { parseArgs, kvFlag, buildRuntime, loadCapability, secretsFromEnv, printResultTable, saveCapability } from './common.ts';
import { replay } from '../replay/engine.ts';
import { EXIT_CODE, type ReplayResult } from '../core/types.ts';
import { loadEnvFile } from '../core/env.ts';

loadEnvFile();

const USAGE = `
replay — run a saved capability deterministically

  <artifact.json>            path to the capability                    (required)
  --input k=v                input parameter; repeatable
  --base-url <url>           app entry point         (default http://localhost:8080)
  --variant <key>            apply a tenant override layer, e.g. tenant:westside
  --approve <stepId>         pre-approve an irreversible step; repeatable
  --repeat <n>               replay n times and report a stability signal
  --result <path>            also write the result JSON here
  --update-stability         write the observed pass rate back into the artifact
  --headed                   show the browser
  --no-escalation            treat blocked states as failures instead of paging a human
  --auto-resolve <res>       auto-answer interventions (test affordance)
  --escalation-timeout <s>   how long to wait for a human            (default 300)
`;

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const artifactPath = args.positional[0];
  if (args.bools.has('help') || !artifactPath) {
    process.stdout.write(USAGE);
    return artifactPath ? 0 : 2;
  }

  const cap = loadCapability(artifactPath);
  const inputs = kvFlag(args, 'input');
  const baseUrl = args.flags['base-url'] ?? 'http://localhost:8080';
  const secrets = { APP_USERNAME: 'svc.automation', APP_PASSWORD: 'not-a-real-passcode', ...secretsFromEnv() };
  const repeat = Number(args.flags['repeat'] ?? 1);
  const approvals = (args.flags['approve'] ?? '').split('\u0000').filter(Boolean);

  const rt = await buildRuntime({ runPrefix: 'replay', args, secrets });
  const results: ReplayResult[] = [];

  try {
    for (let i = 0; i < repeat; i++) {
      const result = await replay(
        {
          surface: rt.surface, lease: rt.lease, guard: rt.guard, evidence: rt.evidence,
          onEscalate: rt.onEscalate,
        },
        {
          capability: cap,
          inputs,
          secrets,
          baseUrl,
          variant: args.flags['variant'],
          approvals,
        },
      );
      results.push(result);
      report(result, repeat > 1 ? `run ${i + 1}/${repeat}` : undefined);
    }

    const last = results[results.length - 1]!;
    rt.evidence.finish(last);
    if (args.flags['result']) writeFileSync(args.flags['result'], JSON.stringify(last, null, 2) + '\n');

    if (repeat > 1) {
      const passes = results.filter((r) => r.status === 'success').length;
      printResultTable('Stability', [
        ['runs', String(repeat)],
        ['success', `${passes}/${repeat}`],
        ['statuses', results.map((r) => r.status).join(', ')],
        ['verdict', passes === repeat ? 'stable' : 'FLAKY — do not approve for unattended replay'],
      ]);
      if (args.bools.has('update-stability')) {
        cap.stability = {
          replays: (cap.stability?.replays ?? 0) + repeat,
          successes: (cap.stability?.successes ?? 0) + passes,
          lastVerifiedAt: new Date().toISOString(),
        };
        saveCapability(cap, artifactPath);
        process.stdout.write(`  stability written back to ${artifactPath}\n\n`);
      }
    }

    return EXIT_CODE[last.status];
  } finally {
    await rt.shutdown();
  }
}

function report(r: ReplayResult, label?: string): void {
  const rows: [string, string][] = [
    ['status', r.status.toUpperCase()],
    ['capability', `${r.capabilityId} v${r.capabilityVersion}`],
    ['duration', `${r.durationMs}ms`],
    ['steps', r.steps.map((s) => `${s.stepId}:${s.status}`).join(' ')],
  ];
  if (Object.keys(r.outputs).length) {
    rows.push(['outputs', JSON.stringify(r.outputs)]);
  }
  if (r.outcome) {
    rows.push(['outcome', `${r.outcome.code} (${r.outcome.kind})`]);
    rows.push(['message', r.outcome.message]);
  }
  if (r.failure) {
    rows.push(['failure', r.failure.class]);
    rows.push(['at step', r.failure.stepId ?? '—']);
    rows.push(['expected', r.failure.expected]);
    rows.push(['observed', r.failure.observed]);
    if (r.failure.hint) rows.push(['hint', r.failure.hint]);
  }
  if (r.intervention) {
    rows.push(['intervention', `${r.intervention.id} → ${r.intervention.resolution ?? 'unresolved'}`]);
  }
  rows.push(['exit code', String(EXIT_CODE[r.status])]);
  printResultTable(label ? `Replay result (${label})` : 'Replay result', rows);

  if (r.warnings.length) {
    process.stdout.write('Warnings:\n');
    for (const w of r.warnings) process.stdout.write(`  ! ${w}\n`);
    process.stdout.write('\n');
  }
}

main().then((code) => process.exit(code)).catch((e) => {
  process.stderr.write(`\nfatal: ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
  process.exit(30);
});
