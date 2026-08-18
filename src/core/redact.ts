/**
 * Redaction.
 *
 * Position: nothing sensitive should ever *reach* storage, so redaction is applied
 * at the two chokepoints where data leaves the process — the logger and the
 * evidence writer — rather than being sprinkled at call sites. A call site that
 * forgets to redact is a bug; a chokepoint that forgets is a review finding.
 *
 * Two mechanisms, because they catch different things:
 *   1. Registered values   — exact secrets we handed in (credentials, sensitive
 *                            input params). Deterministic, no false negatives.
 *   2. Pattern scanning    — regulated shapes we did not supply and cannot enumerate
 *                            (SSNs, PANs, long account numbers) that the *app* shows us.
 */

export interface RedactionConfig {
  patterns: { name: string; pattern: string; flags?: string }[];
  /** Keys whose values are always masked in structured logs. */
  keys: string[];
}

export const DEFAULT_REDACTION: RedactionConfig = {
  patterns: [
    { name: 'ssn', pattern: '\\b\\d{3}-\\d{2}-\\d{4}\\b' },
    { name: 'pan', pattern: '\\b(?:\\d[ -]?){13,19}\\b' },
    { name: 'email', pattern: '\\b[\\w.+-]+@[\\w-]+\\.[\\w.]{2,}\\b' },
    { name: 'bearer', pattern: '(?:Bearer|Basic)\\s+[A-Za-z0-9._~+/=-]{12,}' },
    { name: 'apiKey', pattern: 'sk-[A-Za-z0-9_-]{16,}' },
  ],
  keys: ['password', 'passwd', 'secret', 'token', 'apiKey', 'api_key', 'authorization', 'cookie', 'ssn'],
};

export class Redactor {
  private readonly values = new Set<string>();
  private readonly compiled: { name: string; re: RegExp }[];
  private readonly keys: Set<string>;
  /** Counts by rule name, reported at end of run so redaction is auditable. */
  readonly hits = new Map<string, number>();

  constructor(cfg: RedactionConfig = DEFAULT_REDACTION) {
    this.compiled = cfg.patterns.map((p) => ({
      name: p.name,
      re: new RegExp(p.pattern, p.flags ?? 'gi'),
    }));
    this.keys = new Set(cfg.keys.map((k) => k.toLowerCase()));
  }

  /** Register an exact secret. Short values are ignored to avoid nuking the log. */
  register(value: string | undefined | null, _label = 'secret'): void {
    if (!value) return;
    if (value.length < 4) return;
    this.values.add(value);
  }

  private bump(name: string): void {
    this.hits.set(name, (this.hits.get(name) ?? 0) + 1);
  }

  text(input: string): string {
    let out = input;
    for (const v of this.values) {
      if (out.includes(v)) {
        this.bump('registered');
        out = out.split(v).join('[REDACTED]');
      }
    }
    for (const { name, re } of this.compiled) {
      re.lastIndex = 0;
      out = out.replace(re, (m) => {
        this.bump(name);
        return `[REDACTED:${name}]`;
      });
    }
    return out;
  }

  /** Deep-redact a structured value: masks by key name and scrubs every string. */
  value<T>(input: T): T {
    return this.walk(input) as T;
  }

  private walk(v: unknown, key?: string): unknown {
    if (key !== undefined && this.keys.has(key.toLowerCase())) {
      this.bump(`key:${key.toLowerCase()}`);
      return '[REDACTED]';
    }
    if (typeof v === 'string') return this.text(v);
    if (Array.isArray(v)) return v.map((x) => this.walk(x));
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[k] = this.walk(val, k);
      }
      return out;
    }
    return v;
  }

  summary(): Record<string, number> {
    return Object.fromEntries(this.hits);
  }
}
