import type { AdapterArtifact, AdapterResult } from "../serviceRegistry/adapterTypes.js";
import { GatewayResultRefusal, projectGatewayResult } from "../standardRail/gatewayResultProjection.js";

// The paid-artifact contract: a paid order never records an artifact that
// would make the gateway refuse its result, as a progress artifact with a
// field its paid result schema does not declare does: the gateway merges
// every artifact of a completed order and refuses the whole result.
//
// It is enforced at test time, not at run time. A service may record its
// supplier's completion before core persists the result, so a refusal here
// in production would strand a paid order whose supplier work is done.
// Instead test/setup.ts switches it on for every test file: each service's
// scenarios that persist results through processAdapterResult fail on the
// first artifact the gateway would refuse. Production never switches it on,
// and the check returns at once. This module imports nothing that touches
// the database, so the test setup can load it before any test file's mocks.

let enforced = false;
// Artifacts already committed for each checked task, oldest first.
const recorded = new Map<string, AdapterArtifact[]>();

/** Tests only (test/setup.ts): enforce the contract, or stop. */
export function enforcePaidArtifactContract(on: boolean): void {
  enforced = on;
  recorded.clear();
}

/** What the check needs from the caller: the skill's paid result schemas, and the task the gateway would read. */
export interface PaidArtifactContext {
  /** The result schemas the skill's paid orders may carry: its current contract and every retained one. */
  resultSchemas(): readonly Record<string, unknown>[];
  /** The completed task the gateway would read with these artifacts. */
  taskView(artifacts: readonly AdapterArtifact[]): unknown;
}

/**
 * Throws GatewayResultRefusal when the task's committed artifacts plus these
 * would be refused under every schema its skill's orders may carry. Returns
 * the step that remembers them once their transaction commits, or null when
 * nothing was checked: the contract is not enforced, no paid order, no
 * artifacts, a failed result (the gateway serves a failed order's recovery
 * instead) or a skill without a paid contract.
 */
export function checkPaidArtifacts(
  task: { id: string; standard_order_id?: string | null },
  result: Pick<AdapterResult, "status" | "artifacts">,
  context: PaidArtifactContext,
): (() => void) | null {
  if (!enforced || !task.standard_order_id || !result.artifacts?.length || result.status === "failed") return null;
  const schemas = context.resultSchemas();
  if (schemas.length === 0) return null;
  const artifacts = [...(recorded.get(task.id) ?? []), ...result.artifacts];
  // The artifacts as stored (JSON), so the parts are the ones the gateway receives.
  const view = context.taskView(JSON.parse(JSON.stringify(artifacts)) as AdapterArtifact[]);
  let refusal: GatewayResultRefusal | null = null;
  for (const schema of schemas) {
    try {
      projectGatewayResult(schema, view);
      return () => { recorded.set(task.id, artifacts); };
    } catch (error) {
      if (!(error instanceof GatewayResultRefusal)) throw error;
      refusal ??= error;
    }
  }
  throw refusal!;
}
