/**
 * Artifact persistence.
 *
 * Lives in core, not in the CLI layer, so that reading a capability never drags
 * in a browser driver. Anything that reasons *about* artifacts — the catalog, a
 * review tool, a schema migration, a test — should be runnable without Playwright
 * installed at all.
 *
 * The version check is intentionally strict. A capability is a contract that
 * something else will execute unattended against a banking system; silently
 * best-effort-parsing an artifact written by a different build is exactly the
 * kind of convenience that turns into an incident report.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Capability } from './types.ts';
import { SCHEMA_VERSION } from './types.ts';

export function loadCapability(path: string): Capability {
  const cap = JSON.parse(readFileSync(path, 'utf8')) as Capability;
  if (cap.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(
      `artifact "${path}" declares schema ${cap.schemaVersion}, this build speaks ${SCHEMA_VERSION}. ` +
        `Migrate the artifact rather than loosening the check.`,
    );
  }
  return cap;
}

export function saveCapability(cap: Capability, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(cap, null, 2) + '\n');
}
