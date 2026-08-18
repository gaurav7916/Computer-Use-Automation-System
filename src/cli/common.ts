/**
 * CLI wiring. Everything here is composition — no policy decisions live in this file.
 *
 * Architecture note: this is a single process. Discovery, replay, the operator
 * console and the lease all share one address space and one browser. That is a
 * deliberate choice for a system whose defining constraint is that a human must
 * be able to grab the *same live session* the automation was using. Splitting
 * into services first would have meant inventing session-affinity plumbing before
 * the interesting problem was solved. The seams that would need to move
 * (EvidenceStore, InterventionStore, the escalation hook) are already interfaces.
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
export { loadCapability, saveCapability } from '../core/artifactStore.ts';
import { SessionLease } from '../core/lease.ts';
import { PolicyGuard, loadPolicy, DEFAULT_POLICY, type Policy } from '../core/policy.ts';
import { EvidenceStore, newRunId } from '../core/evidence.ts';
import { Redactor } from '../core/redact.ts';
import type { WebSurface } from '../surface/web/webSurface.ts';
import { InterventionStore, type OpenInterventionInput, type Resolution } from '../escalation/intervention.ts';
import type { OperatorConsole } from '../escalation/operatorConsole.ts';

export interface Args {
  flags: Record<string, string>;
  bools: Set<string>;
  positional: string[];
}

export function parseArgs(argv: string[]): Args {
  const flags: Record<string, string> = {};
  const bools = new Set<string>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        bools.add(key);
      } else {
        // repeated flags accumulate as "a=1,b=2" for --param style options
        flags[key] = flags[key] === undefined ? next : `${flags[key]}\u0000${next}`;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, bools, positional };
}

/** `--param memberId=12345 --param foo=bar` -> { memberId: '12345', foo: 'bar' } */
export function kvFlag(args: Args, name: string): Record<string, string> {
  const raw = args.flags[name];
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const pair of raw.split('\u0000')) {
    const eq = pair.indexOf('=');
    if (eq < 0) continue;
    out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
}

export function loadPolicyFile(path?: string): Policy {
  const file = path ?? 'config/policy.json';
  if (!existsSync(file)) return DEFAULT_POLICY;
  return loadPolicy(JSON.parse(readFileSync(file, 'utf8')));
}



export interface Runtime {
  lease: SessionLease;
  guard: PolicyGuard;
  evidence: EvidenceStore;
  surface: WebSurface;
  store: InterventionStore;
  console?: OperatorConsole;
  onEscalate?: (req: OpenInterventionInput) => Promise<{ interventionId: string; resolution: Resolution; notes?: string }>;
  shutdown: () => Promise<void>;
}

export interface RuntimeOptions {
  runPrefix: string;
  args: Args;
  /** Secrets registered with the redactor up front so they can never be logged. */
  secrets?: Record<string, string>;
}

export async function buildRuntime(opts: RuntimeOptions): Promise<Runtime> {
  const { args } = opts;
  const policy = loadPolicyFile(args.flags['policy']);
  const guard = new PolicyGuard(policy);
  const redactor = new Redactor();
  for (const [k, v] of Object.entries(opts.secrets ?? {})) redactor.register(v, k);

  const runId = args.flags['run-id'] ?? newRunId(opts.runPrefix);
  const evidence = new EvidenceStore({
    runId,
    root: args.flags['evidence'] ?? 'evidence',
    redactor,
    echo: !args.bools.has('quiet'),
  });

  const lease = new SessionLease();
  // Deferred on purpose: `catalog list`, artifact review and the whole test suite
  // must run on a machine that has never installed a browser.
  const { WebSurface } = await import('../surface/web/webSurface.ts');
  const surface = await WebSurface.launch(lease, {
    headless: !args.bools.has('headed'),
    slowMo: args.flags['slow-mo'] ? Number(args.flags['slow-mo']) : 0,
  });

  const store = new InterventionStore((i) => {
    evidence.saveJson(`intervention-${i.id}.json`, i);
  });

  let consoleServer: OperatorConsole | undefined;
  let onEscalate: Runtime['onEscalate'];

  if (!args.bools.has('no-escalation')) {
    const port = Number(args.flags['operator-port'] ?? 8787);
    const { OperatorConsole } = await import('../escalation/operatorConsole.ts');
    consoleServer = new OperatorConsole({ surface, lease, guard, store, redactor, port });
    await consoleServer.start();
    evidence.info('operator.console_ready', { url: consoleServer.url });

    const waitSeconds = Number(args.flags['escalation-timeout'] ?? 300);
    const autoResolve = args.flags['auto-resolve'] as Resolution | undefined;

    onEscalate = async (req) => {
      const iv = store.open(req);
      evidence.warn('intervention.open', { id: iv.id, reason: iv.reason, step: iv.stepId });

      // --auto-resolve exists so the escalation path can be exercised in CI and in
      // the recorded demo without a human sitting at the console. It is not a
      // production affordance and it is logged as an automated resolution.
      if (autoResolve) {
        evidence.warn('intervention.auto_resolved', { id: iv.id, resolution: autoResolve });
        store.resolve(iv.id, autoResolve, 'auto-resolved by --auto-resolve (non-production test affordance)');
        return { interventionId: iv.id, resolution: autoResolve };
      }

      process.stderr.write(
        `\n  ── HUMAN NEEDED ────────────────────────────────────────────\n` +
        `     ${iv.reason}${iv.stepId ? ` at step ${iv.stepId}` : ''}\n` +
        `     expected: ${iv.expected ?? '—'}\n` +
        `     observed: ${iv.observed ?? '—'}\n` +
        `     take control: ${consoleServer!.url}/i/${iv.id}\n` +
        `     waiting up to ${waitSeconds}s…\n` +
        `  ────────────────────────────────────────────────────────────\n\n`,
      );

      const resolved = await store.wait(iv.id, waitSeconds * 1000);
      return {
        interventionId: iv.id,
        resolution: resolved.resolution ?? 'abort',
        notes: resolved.operatorNotes,
      };
    };
  }

  const shutdown = async (): Promise<void> => {
    await consoleServer?.stop();
    await surface.close();
  };

  return { lease, guard, evidence, surface, store, console: consoleServer, onEscalate, shutdown };
}

export function secretsFromEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ['APP_USERNAME', 'APP_PASSWORD']) {
    const v = process.env[k];
    if (v) out[k] = v;
  }
  return out;
}

export function printResultTable(title: string, rows: [string, string][]): void {
  const w = Math.max(...rows.map(([k]) => k.length));
  process.stdout.write(`\n${title}\n`);
  for (const [k, v] of rows) process.stdout.write(`  ${k.padEnd(w)}  ${v}\n`);
  process.stdout.write('\n');
}

export function outPath(...parts: string[]): string {
  return join(...parts);
}
