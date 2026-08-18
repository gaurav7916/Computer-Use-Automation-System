/**
 * Observability.
 *
 * One run == one directory under /evidence. Everything about that run — the
 * structured log, snapshots, screenshots, the model transcript, intervention
 * records, and the final result — lands in it. That makes "show me what happened"
 * a single `ls`, and makes redaction reviewable in one place.
 *
 * Redaction happens *here*, on the way out, not at the call sites.
 */

import { mkdirSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { EvidenceRef, UISnapshot } from './types.ts';
import { Redactor } from './redact.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  ts: string;
  level: LogLevel;
  event: string;
  [k: string]: unknown;
}

export function newRunId(prefix: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '');
  return `${prefix}-${stamp}-${randomUUID().slice(0, 8)}`;
}

export class EvidenceStore {
  readonly runId: string;
  readonly dir: string;
  readonly redactor: Redactor;
  private readonly logPath: string;
  private readonly refs: EvidenceRef[] = [];
  private counter = 0;
  private readonly echo: boolean;

  constructor(opts: {
    runId: string;
    root?: string;
    redactor?: Redactor;
    /** Mirror log lines to stderr. On by default so the CLI is watchable. */
    echo?: boolean;
  }) {
    this.runId = opts.runId;
    this.dir = join(opts.root ?? 'evidence', opts.runId);
    this.redactor = opts.redactor ?? new Redactor();
    this.echo = opts.echo ?? true;
    mkdirSync(this.dir, { recursive: true });
    this.logPath = join(this.dir, 'run.jsonl');
    if (!existsSync(this.logPath)) writeFileSync(this.logPath, '');
    this.refs.push({ kind: 'log', path: this.logPath });
  }

  log(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
    const entry: LogEntry = {
      ts: new Date().toISOString(),
      level,
      event,
      ...(this.redactor.value(fields) as Record<string, unknown>),
    };
    appendFileSync(this.logPath, JSON.stringify(entry) + '\n');
    if (this.echo) {
      const tag = level === 'error' ? 'ERR ' : level === 'warn' ? 'WARN' : level === 'debug' ? 'dbg ' : 'info';
      const extras = Object.entries(fields)
        .filter(([k]) => !['snapshot', 'nodes', 'transcript'].includes(k))
        .map(([k, v]) => `${k}=${short(v)}`)
        .join(' ');
      process.stderr.write(`[${tag}] ${event} ${extras}\n`);
    }
  }

  info(event: string, f?: Record<string, unknown>): void { this.log('info', event, f); }
  warn(event: string, f?: Record<string, unknown>): void { this.log('warn', event, f); }
  error(event: string, f?: Record<string, unknown>): void { this.log('error', event, f); }
  debug(event: string, f?: Record<string, unknown>): void { this.log('debug', event, f); }

  private next(name: string): string {
    this.counter += 1;
    return join(this.dir, `${String(this.counter).padStart(3, '0')}-${name}`);
  }

  /** Persist a UI snapshot. Page text is dropped unless policy opts in. */
  saveSnapshot(snap: UISnapshot, label: string, persistText: boolean): EvidenceRef {
    const path = this.next(`${label}.snapshot.json`);
    const body = {
      ...snap,
      text: persistText ? this.redactor.text(snap.text) : `[omitted: ${snap.text.length} chars]`,
      nodes: snap.nodes.map((n) => this.redactor.value(n)),
    };
    writeFileSync(path, JSON.stringify(body, null, 2));
    const ref: EvidenceRef = { kind: 'snapshot', path, atStep: label };
    this.refs.push(ref);
    return ref;
  }

  saveScreenshot(png: Uint8Array, label: string): EvidenceRef {
    const path = this.next(`${label}.png`);
    writeFileSync(path, png);
    const ref: EvidenceRef = { kind: 'screenshot', path, atStep: label };
    this.refs.push(ref);
    return ref;
  }

  saveJson(name: string, value: unknown, redact = true): EvidenceRef {
    const path = join(this.dir, name);
    writeFileSync(path, JSON.stringify(redact ? this.redactor.value(value) : value, null, 2));
    const ref: EvidenceRef = { kind: 'log', path };
    this.refs.push(ref);
    return ref;
  }

  /**
   * The model transcript is evidence, never contract. We store it redacted and
   * keep only its digest in the artifact.
   */
  saveTranscript(transcript: unknown): { ref: EvidenceRef; digest: string } {
    const text = this.redactor.text(JSON.stringify(transcript, null, 2));
    const path = join(this.dir, 'transcript.json');
    writeFileSync(path, text);
    const digest = 'sha256:' + createHash('sha256').update(text).digest('hex').slice(0, 32);
    const ref: EvidenceRef = { kind: 'transcript', path };
    this.refs.push(ref);
    return { ref, digest };
  }

  list(): EvidenceRef[] {
    return [...this.refs];
  }

  finish(summary: Record<string, unknown>): void {
    this.saveJson('result.json', summary);
    this.log('info', 'run.finished', {
      runId: this.runId,
      dir: this.dir,
      redactions: this.redactor.summary(),
    });
  }
}

function short(v: unknown): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  if (s === undefined) return 'undefined';
  return s.length > 90 ? s.slice(0, 87) + '...' : s;
}
