import { canonicalJson } from "./canonical.js";

// The gateway's reading of a paid order's result, mirrored from daski-io/gateway
// src/standardRail/resultProjection.ts (projectContractResult) and the
// deliverables lift in src/standardRail/deliverables.ts (both last changed in
// gateway 797d609). The gateway is the authority: when it changes, change this
// file to match, never the other way round.
//
// A flat paid result schema sees the merge of every data part of every
// artifact the task carries, from its first progress update to completion.
// The gateway refuses the whole result when one artifact holds a key the
// schema does not declare, a part that is not data, or two artifacts disagree
// on a key, so one stray progress artifact makes a completed order unreadable.
//
// The gateway also keeps fixed allowances for a few named artifacts of paid
// handlers that predate this rule: extra metadata keys, a passive PDF beside
// the data, a string for one array field. A new service never relies on
// them, so they are left out here: this check is stricter than the gateway
// only for those names.

/** The standard deliverables data part (orderDeliverables.ts), kept local so this module stays pure. */
export const GATEWAY_DELIVERABLES_PART_KEY = "https://daski.io/deliverables/v1";

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The gateway's refusal, with the artifact and key that caused it. */
export class GatewayResultRefusal extends Error {
  constructor(readonly reason: string, readonly artifact?: string, readonly key?: string) {
    super(`${reason}${artifact ? ` (artifact ${artifact}${key ? `, key ${key}` : ""})` : ""}`);
    this.name = "GatewayResultRefusal";
  }
}

/**
 * The gateway removes the deliverables part before any listing schema sees
 * the task; null when no artifact carries it (the gateway keeps the task as is).
 */
function withoutDeliverablesPart(artifacts: unknown[]): unknown[] | null {
  const kept: unknown[] = [];
  let found = false;
  for (const artifact of artifacts) {
    if (!object(artifact) || !Array.isArray(artifact.parts)) {
      kept.push(artifact);
      continue;
    }
    const parts: unknown[] = [];
    let lifted = false;
    for (const part of artifact.parts) {
      if (object(part) && part.kind === "data" && object(part.data) &&
          Object.hasOwn(part.data, GATEWAY_DELIVERABLES_PART_KEY)) {
        lifted = true;
        const { [GATEWAY_DELIVERABLES_PART_KEY]: _lifted, ...rest } = part.data;
        if (Object.keys(rest).length > 0) parts.push({ ...part, data: rest });
        continue;
      }
      parts.push(part);
    }
    found ||= lifted;
    if (!lifted) kept.push(artifact);
    else if (parts.length > 0) kept.push({ ...artifact, parts });
  }
  return found ? kept : null;
}

/**
 * The result the gateway checks against a paid listing's schema for this task,
 * or a GatewayResultRefusal where the gateway's projection refuses it. A
 * schema that describes the task envelope itself (`id` and `status`) and a
 * value that is not a task with artifacts pass through as the gateway passes
 * them (without the deliverables part). Missing required fields and value
 * types are left to the schema check that follows, never invented.
 */
export function projectGatewayResult(schema: Record<string, unknown>, value: unknown): unknown {
  const lifted = object(value) && Array.isArray(value.artifacts) ? withoutDeliverablesPart(value.artifacts) : null;
  const result = lifted ? { ...(value as Record<string, unknown>), artifacts: lifted } : value;
  const properties = schema.properties;
  if (!object(properties) || ("id" in properties && "status" in properties) ||
      !object(result) || typeof result.id !== "string" || !object(result.status) ||
      !Array.isArray(result.artifacts)) return result;
  if (result.status.state !== "TASK_STATE_COMPLETED") throw new GatewayResultRefusal("Projected provider task is not completed");
  const projected: Record<string, unknown> = {};
  let found = false;
  for (const artifact of result.artifacts) {
    if (!object(artifact) || !Array.isArray(artifact.parts)) throw new GatewayResultRefusal("Invalid provider artifact envelope");
    const name = typeof artifact.name === "string" ? artifact.name : undefined;
    for (const part of artifact.parts) {
      if (!object(part)) throw new GatewayResultRefusal("Invalid provider artifact part", name);
      if (part.kind !== "data") throw new GatewayResultRefusal("Undeclared provider artifact part", name, String(part.kind));
      if (!object(part.data)) throw new GatewayResultRefusal("Invalid provider artifact data", name);
      for (const [key, value] of Object.entries(part.data)) {
        if (!Object.hasOwn(properties, key)) throw new GatewayResultRefusal("Undeclared provider artifact data", name, key);
        if (Object.hasOwn(projected, key) && canonicalJson(projected[key]) !== canonicalJson(value)) {
          throw new GatewayResultRefusal("Conflicting provider result artifacts", name, key);
        }
        projected[key] = value;
        found = true;
      }
    }
  }
  // A lifecycle task already signs its terminal state; flat lifecycle
  // contracts expose it as a string beside their artifact fields.
  if (found && !Object.hasOwn(projected, "status") && object(properties.status) && properties.status.type === "string") {
    projected.status = "completed";
  }
  return found ? projected : result;
}
