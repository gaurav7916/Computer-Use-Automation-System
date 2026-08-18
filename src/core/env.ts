/**
 * `.env` loading.
 *
 * The README tells you to put `ANTHROPIC_API_KEY` in `.env`, so something has to
 * read it. Nothing did: every entry point went straight to `process.env`, which
 * meant a key sitting on disk was invisible and the demo silently downgraded to
 * the offline planner while claiming the key was not set.
 *
 * Real environment variables win over the file — `process.loadEnvFile` leaves an
 * already-set variable alone — so `ANTHROPIC_API_KEY=… npm run demo` still beats
 * a stale value on disk, which is the same precedence Node's own `--env-file`
 * uses.
 */

import { existsSync } from 'node:fs';

let done = false;

/**
 * Merge `.env` into `process.env`, once per process. The path is resolved
 * against the working directory, like every other relative path in this project
 * (`artifacts/`, `config/policy.json`, `evidence/`) — commands are expected to
 * run from the repo root.
 *
 * A missing file is not an error: everything it can hold is optional here, and
 * CI supplies these variables directly. Call this before any module-level
 * `process.env` read.
 */
export function loadEnvFile(path = '.env'): void {
  if (done) return;
  done = true;
  if (!existsSync(path)) return;
  try {
    process.loadEnvFile(path);
  } catch (e) {
    // A malformed .env should not take down a replay run that needs nothing from it.
    process.stderr.write(
      `  ! could not read ${path}: ${e instanceof Error ? e.message : String(e)}\n` +
      `    continuing with the ambient environment only.\n`,
    );
  }
}
