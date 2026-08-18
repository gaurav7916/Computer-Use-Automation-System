#!/usr/bin/env node
/**
 * Capability catalog — the agent-facing surface (stretch goal).
 *
 * This is the whole point of the artifact having a typed contract: a saved
 * recording is not a script, it is a *function* an AI agent can discover by name
 * and call with typed arguments. `tools` emits the catalog in Anthropic
 * tool-schema form directly from the artifacts, so the agent-facing product does
 * not need to know anything about this system beyond the JSON.
 *
 *   catalog list
 *   catalog tools                       # tool schemas for a model
 *   catalog describe <id>
 *   catalog approve <id>                # draft -> approved
 *   catalog invoke <id> --input k=v
 */

import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs, kvFlag, buildRuntime, secretsFromEnv } from './common.ts';
import { loadCapability, saveCapability } from '../core/artifactStore.ts';
import { toToolSchema } from '../core/toolSchema.ts';
import { replay, validateInputs } from '../replay/engine.ts';
import { EXIT_CODE, type Capability } from '../core/types.ts';
import { loadEnvFile } from '../core/env.ts';

loadEnvFile();

const DIR = process.env.CAPABILITY_DIR ?? 'artifacts';

function loadAll(): { path: string; cap: Capability }[] {
  if (!existsSync(DIR)) return [];
  return readdirSync(DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => join(DIR, f))
    .flatMap((p) => {
      try {
        return [{ path: p, cap: loadCapability(p) }];
      } catch (e) {
        process.stderr.write(`  skipping ${p}: ${e instanceof Error ? e.message : String(e)}\n`);
        return [];
      }
    });
}

function find(id: string): { path: string; cap: Capability } {
  const hit = loadAll().find((c) => c.cap.id === id || c.path.endsWith(`${id}.json`));
  if (!hit) throw new Error(`no capability "${id}" in ${DIR}`);
  return hit;
}


async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args.positional[0] ?? 'list';

  if (cmd === 'list') {
    const all = loadAll();
    if (!all.length) {
      process.stdout.write(`No capabilities in ${DIR}. Run a discovery first.\n`);
      return 0;
    }
    process.stdout.write(`\n${all.length} capability(ies) in ${DIR}\n\n`);
    for (const { cap, path } of all) {
      const stab = cap.stability?.replays
        ? `${cap.stability.successes}/${cap.stability.replays} replays`
        : 'unverified';
      process.stdout.write(
        `  ${cap.id}  v${cap.version}  [${cap.status}]  ${stab}\n` +
        `    ${cap.name}\n` +
        `    app: ${cap.target.appFamily}/${cap.target.variant}   in(${Object.keys(cap.inputs).join(', ') || '—'})` +
        ` -> out(${Object.keys(cap.outputs).join(', ') || '—'})\n` +
        `    outcomes: ${cap.outcomes.map((o) => o.code).join(', ') || '—'}\n` +
        `    ${path}\n\n`,
      );
    }
    return 0;
  }

  if (cmd === 'tools') {
    const approvedOnly = !args.bools.has('include-drafts');
    const tools = loadAll()
      .filter(({ cap }) => !approvedOnly || cap.status === 'approved')
      .map(({ cap }) => toToolSchema(cap));
    process.stdout.write(JSON.stringify(tools, null, 2) + '\n');
    if (!tools.length && approvedOnly) {
      process.stderr.write(
        `\n  (no approved capabilities — unattended invocation is gated on approval.\n` +
        `   run "catalog approve <id>" or pass --include-drafts)\n\n`,
      );
    }
    return 0;
  }

  if (cmd === 'describe') {
    const { cap, path } = find(args.positional[1] ?? '');
    process.stdout.write(`\n${cap.name}\n${'-'.repeat(cap.name.length)}\n${cap.description}\n\n`);
    process.stdout.write(`  id/version   ${cap.id} v${cap.version} [${cap.status}]\n`);
    process.stdout.write(`  app          ${cap.target.appFamily} ${cap.target.appVersion ?? ''} variant=${cap.target.variant}\n`);
    process.stdout.write(`  recorded     ${cap.provenance.recordedAt} by ${cap.provenance.discoveredBy} (${cap.provenance.model ?? '—'})\n`);
    process.stdout.write(`  goal         ${cap.provenance.goal}\n\n`);
    process.stdout.write(`  inputs\n`);
    for (const [n, s] of Object.entries(cap.inputs)) {
      process.stdout.write(`    ${n}: ${s.type}${s.required === false ? '?' : ''}${s.pattern ? ` /${s.pattern}/` : ''} — ${s.description}\n`);
    }
    process.stdout.write(`  outputs\n`);
    for (const [n, s] of Object.entries(cap.outputs)) {
      process.stdout.write(`    ${n}: ${s.type} — ${s.description}\n`);
    }
    process.stdout.write(`  outcomes\n`);
    for (const o of cap.outcomes) process.stdout.write(`    ${o.code} (${o.kind}) — ${o.message}\n`);
    process.stdout.write(`  steps\n`);
    for (const s of cap.steps) {
      const t = s.target?.primary;
      // A target with no name is the interesting case, not a formatting edge case:
      // it means the control is identified by its neighbours instead of its label.
      const how = !t
        ? (s.urlTemplate ?? '')
        : t.name
          ? `${t.role} "${t.name}"`
          : t.anchor
            ? `${t.role} in the row labelled "${t.anchor.name}", column ${t.ordinal ?? 0}`
            : `${t.role} #${t.ordinal ?? 0}`;
      process.stdout.write(
        `    ${s.id} ${s.action.padEnd(8)} ${how}` +
        `  risk=${s.risk}${s.target ? ` conf=${s.target.confidence.toFixed(2)}` : ''}\n`,
      );
    }
    process.stdout.write(`\n  tool schema\n${JSON.stringify(toToolSchema(cap), null, 2).split('\n').map((l) => '    ' + l).join('\n')}\n`);
    process.stdout.write(`\n  file: ${path}\n\n`);
    return 0;
  }

  if (cmd === 'approve') {
    const { cap, path } = find(args.positional[1] ?? '');
    const verified = cap.stability?.replays ?? 0;
    if (verified < 1 && !args.bools.has('force')) {
      process.stderr.write(
        `\n  refusing to approve "${cap.id}": it has never been verified by a replay.\n` +
        `  run:  replay ${path} --input ... --repeat 3 --update-stability\n` +
        `  or pass --force if you have another basis for approval.\n\n`,
      );
      return 30;
    }
    cap.status = 'approved';
    saveCapability(cap, path);
    process.stdout.write(`  ${cap.id} v${cap.version} is now approved for unattended replay.\n`);
    return 0;
  }

  if (cmd === 'invoke') {
    const { cap } = find(args.positional[1] ?? '');
    const inputs = kvFlag(args, 'input');

    const problems = validateInputs(cap, inputs);
    if (problems.length) {
      process.stdout.write(JSON.stringify({ status: 'failed', failure: { class: 'invalid_input', problems } }, null, 2) + '\n');
      return 30;
    }
    if (cap.status !== 'approved' && !args.bools.has('allow-draft')) {
      process.stdout.write(JSON.stringify({
        status: 'failed',
        failure: {
          class: 'policy_violation',
          expected: 'an approved capability',
          observed: `"${cap.id}" is a draft`,
          hint: 'Approve it, or pass --allow-draft for a supervised run.',
        },
      }, null, 2) + '\n');
      return 30;
    }

    const secrets = { APP_USERNAME: 'svc.automation', APP_PASSWORD: 'not-a-real-passcode', ...secretsFromEnv() };
    const rt = await buildRuntime({ runPrefix: 'invoke', args, secrets });
    try {
      const result = await replay(
        { surface: rt.surface, lease: rt.lease, guard: rt.guard, evidence: rt.evidence, onEscalate: rt.onEscalate },
        { capability: cap, inputs, secrets, baseUrl: args.flags['base-url'] ?? 'http://localhost:8080', variant: args.flags['variant'] },
      );
      rt.evidence.finish(result);
      // Agent-shaped: exactly what a tool_result would carry back.
      process.stdout.write(JSON.stringify({
        status: result.status,
        outputs: result.outputs,
        outcome: result.outcome,
        failure: result.failure,
        evidenceDir: rt.evidence.dir,
      }, null, 2) + '\n');
      return EXIT_CODE[result.status];
    } finally {
      await rt.shutdown();
    }
  }

  process.stdout.write(`unknown command "${cmd}". try: list | tools | describe <id> | approve <id> | invoke <id>\n`);
  return 2;
}

main().then((c) => process.exit(c)).catch((e) => {
  process.stderr.write(`\nfatal: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(30);
});
