/**
 * Projection of a capability's contract into a model tool schema.
 *
 * This lives in core rather than in the CLI because it is the load-bearing idea
 * behind the artifact being *typed* at all: a saved recording is only useful to
 * an AI agent if the agent can see what it takes, what it returns, and what it
 * might say instead of returning. Everything here is read off the artifact —
 * nothing is invented, and there is no second source of truth to drift.
 */

import type { Capability } from './types.ts';

export interface ToolSchema {
  name: string;
  description: string;
  input_schema: { type: 'object'; properties: Record<string, unknown>; required: string[] };
}

export function toToolSchema(cap: Capability): ToolSchema {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const [name, spec] of Object.entries(cap.inputs)) {
    properties[name] = {
      // money and date are strings on the wire: a caller must not be able to
      // hand us 18340.72 as a float and have a cent rounded off in transit.
      type: spec.type === 'number' ? 'number' : spec.type === 'boolean' ? 'boolean' : 'string',
      description: spec.description + (spec.pattern ? ` (must match ${spec.pattern})` : ''),
      ...(spec.enum ? { enum: spec.enum } : {}),
    };
    if (spec.required !== false) required.push(name);
  }

  const returns = Object.entries(cap.outputs).map(([n, s]) => `${n}: ${s.type}`).join(', ');
  const business = cap.outcomes.filter((o) => o.kind === 'business').map((o) => o.code);
  const blocked = cap.outcomes.filter((o) => o.kind === 'blocked').map((o) => o.code);

  const description = [
    cap.description,
    `Returns: { ${returns || 'nothing'} }.`,
    // Naming the outcomes matters: an agent that does not know PERMISSION_DENIED
    // is a possible answer will treat it as a tool failure and retry forever.
    business.length ? `May instead return a business outcome: ${business.join(', ')}.` : '',
    blocked.length ? `May report blocked: ${blocked.join(', ')}.` : '',
    `App: ${cap.target.appFamily}${cap.target.appVersion ? ` ${cap.target.appVersion}` : ''} (variant ${cap.target.variant}). Status: ${cap.status}.`,
  ].filter(Boolean).join('\n');

  return {
    name: cap.id.replace(/[^a-zA-Z0-9_-]/g, '_'),
    description,
    input_schema: { type: 'object', properties, required },
  };
}
