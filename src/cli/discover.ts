#!/usr/bin/env node
/**
 * Discovery: goal in, capability artifact out.
 *
 *   node --experimental-strip-types src/cli/discover.ts \
 *     --goal "look up member 12345 and read their current savings balance" \
 *     --param memberId=12345 \
 *     --out artifacts/member_savings_lookup.json
 */

import { parseArgs, kvFlag, buildRuntime, saveCapability, secretsFromEnv, printResultTable } from './common.ts';
import { discover } from '../agent/loop.ts';
import { AnthropicLlm, MockLlm, type LlmClient } from '../agent/llm.ts';
import { loadEnvFile } from '../core/env.ts';

loadEnvFile();

const USAGE = `
discover — run an LLM against a live surface and record the result as a capability

  --goal <text>              natural language goal                        (required)
  --base-url <url>           app entry point            (default http://localhost:8080)
  --param k=v                declared input parameter; repeatable
  --id <capability-id>       artifact id                (default derived from --out)
  --name <text>              human name for the capability
  --app-family <name>        vendor product id          (default meridian-core)
  --variant <name>           tenant variant of the recording      (default base)
  --out <path>               where to write the artifact  (default artifacts/<id>.json)
  --llm <anthropic|mock>     model provider                    (default anthropic)
  --model <name>             overrides ANTHROPIC_MODEL
  --max-steps <n>            step budget                                (default 25)
  --headed                   show the browser
  --no-escalation            do not start the operator console
  --auto-resolve <res>       auto-answer interventions (test affordance)
  --policy <path>            policy file                (default config/policy.json)
`;

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.bools.has('help') || !args.flags['goal']) {
    process.stdout.write(USAGE);
    return args.flags['goal'] ? 0 : 2;
  }

  const goal = args.flags['goal']!;
  const baseUrl = args.flags['base-url'] ?? 'http://localhost:8080';
  const params = kvFlag(args, 'param');
  const capabilityId = args.flags['id'] ?? slug(goal);
  const out = args.flags['out'] ?? `artifacts/${capabilityId}.json`;
  const secrets = { APP_USERNAME: 'svc.automation', APP_PASSWORD: 'not-a-real-passcode', ...secretsFromEnv() };

  const llm: LlmClient =
    (args.flags['llm'] ?? 'anthropic') === 'mock'
      ? new MockLlm()
      : new AnthropicLlm({ model: args.flags['model'] });

  const rt = await buildRuntime({ runPrefix: 'discovery', args, secrets });
  rt.evidence.info('discovery.config', {
    goal, baseUrl, params, llm: llm.name, capabilityId,
    operatorConsole: rt.console?.url,
  });

  try {
    const result = await discover(
      { surface: rt.surface, lease: rt.lease, guard: rt.guard, evidence: rt.evidence, llm, onEscalate: rt.onEscalate },
      {
        goal,
        entryUrl: baseUrl,
        baseUrl,
        params,
        secrets,
        appFamily: args.flags['app-family'] ?? 'meridian-core',
        appVersion: args.flags['app-version'] ?? '8.4',
        variant: args.flags['variant'] ?? 'base',
        capabilityId,
        capabilityName: args.flags['name'] ?? goal,
        maxSteps: args.flags['max-steps'] ? Number(args.flags['max-steps']) : 25,
      },
    );

    if (result.status === 'success' && result.capability) {
      saveCapability(result.capability, out);
      rt.evidence.saveJson('capability.json', result.capability, false);
      printResultTable('Discovery complete', [
        ['capability', `${result.capability.id} v${result.capability.version}`],
        ['status', result.capability.status],
        ['steps', String(result.capability.steps.length)],
        ['inputs', Object.keys(result.capability.inputs).join(', ') || '(none)'],
        ['outputs', Object.keys(result.capability.outputs).join(', ') || '(none)'],
        ['outcomes', result.capability.outcomes.map((o) => o.code).join(', ') || '(none)'],
        ['recoveries', result.capability.recoveries.map((r) => r.id).join(', ') || '(none)'],
        ['model turns', String(result.turns)],
        ['artifact', out],
        ['evidence', rt.evidence.dir],
      ]);
      if (result.warnings.length) {
        process.stdout.write('Review before approving:\n');
        for (const w of result.warnings) process.stdout.write(`  ! ${w}\n`);
        process.stdout.write('\n');
      }
      rt.evidence.finish({ status: 'success', capability: result.capability.id, warnings: result.warnings });
      return 0;
    }

    printResultTable('Discovery did not complete', [
      ['status', result.status],
      ['reason', result.reason ?? '—'],
      ['turns', String(result.turns)],
      ['evidence', rt.evidence.dir],
    ]);
    rt.evidence.finish({ status: result.status, reason: result.reason });
    return result.status === 'escalated' ? 20 : 30;
  } finally {
    await rt.shutdown();
  }
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 48);
}

main().then((code) => process.exit(code)).catch((e) => {
  process.stderr.write(`\nfatal: ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
  process.exit(30);
});
