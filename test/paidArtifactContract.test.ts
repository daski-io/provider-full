import { afterAll, describe, expect, it } from "vitest";
import { checkPaidArtifacts, enforcePaidArtifactContract } from "../src/core/engine/paidArtifactContract.js";
import type { AdapterArtifact } from "../src/core/serviceRegistry/adapterTypes.js";
import {
  GATEWAY_DELIVERABLES_PART_KEY,
  GatewayResultRefusal,
  projectGatewayResult,
} from "../src/core/standardRail/gatewayResultProjection.js";
import { DELIVERABLES_PART_KEY } from "../src/core/standardRail/orderDeliverables.js";

// The paid-artifact contract and its mirror of the gateway's result
// projection. The task view here is a completed task with one data part per
// artifact, as an artifact read builds it.

const schema = { type: "object", properties: { orderReference: { type: "string" }, status: { type: "string" } } };
const paid = (id = "task-1") => ({ id, standard_order_id: "ord_1" });
const completedTask = (artifacts: readonly AdapterArtifact[]) => ({
  id: "task", status: { state: "TASK_STATE_COMPLETED" },
  artifacts: artifacts.map((artifact) => ({
    name: artifact.name,
    parts: artifact.url
      ? [{ kind: "file", file: { url: artifact.url, mimeType: artifact.mimeType ?? "application/json" } }]
      : [{ kind: "data", data: artifact.data }],
  })),
});
const context = (schemas: Record<string, unknown>[]) => ({ resultSchemas: () => schemas, taskView: completedTask });

// Every other test file runs with the contract switched on (test/setup.ts).
afterAll(() => enforcePaidArtifactContract(true));

describe("paid-artifact contract", () => {
  it("checks nothing when switched off, for unpaid tasks, failed results or skills without a paid contract", () => {
    enforcePaidArtifactContract(false);
    const stray = { status: "working" as const, artifacts: [{ name: "fulfillment_status", data: { state: "placed" } }] };
    expect(checkPaidArtifacts(paid(), stray, context([schema]))).toBeNull();
    enforcePaidArtifactContract(true);
    expect(checkPaidArtifacts({ ...paid(), standard_order_id: null }, stray, context([schema]))).toBeNull();
    expect(checkPaidArtifacts(paid(), { ...stray, status: "failed" }, context([schema]))).toBeNull();
    expect(checkPaidArtifacts(paid(), stray, context([]))).toBeNull();
    expect(checkPaidArtifacts(paid(), { status: "working" }, context([schema]))).toBeNull();
  });

  it("refuses a progress artifact with a field the paid result schema does not declare", () => {
    enforcePaidArtifactContract(true);
    expect(() => checkPaidArtifacts(paid(), { status: "working",
      artifacts: [{ name: "fulfillment_status", data: { orderReference: "ord_1", state: "placed" } }] }, context([schema])))
      .toThrow(new GatewayResultRefusal("Undeclared provider artifact data", "fulfillment_status", "state"));
  });

  it("refuses a completion that contradicts an artifact the task already committed", () => {
    enforcePaidArtifactContract(true);
    const progress = { status: "working" as const, artifacts: [{ name: "fulfillment_status", data: { status: "placed" } }] };
    const completion = { status: "completed" as const,
      artifacts: [{ name: "delivery", data: { orderReference: "ord_1", status: "delivered" } }] };
    const remember = checkPaidArtifacts(paid(), progress, context([schema]));
    // A transaction that rolled back leaves nothing behind to conflict with.
    expect(checkPaidArtifacts(paid(), completion, context([schema]))).toEqual(expect.any(Function));
    remember!();
    expect(() => checkPaidArtifacts(paid(), completion, context([schema])))
      .toThrow(new GatewayResultRefusal("Conflicting provider result artifacts", "delivery", "status"));
    expect(checkPaidArtifacts(paid("task-2"), completion, context([schema]))).toEqual(expect.any(Function));
  });

  it("accepts artifacts any retained contract version serves, and reports the first version's refusal", () => {
    enforcePaidArtifactContract(true);
    const retained = { type: "object", properties: { state: { type: "string" } } };
    expect(checkPaidArtifacts(paid(), { status: "completed", artifacts: [{ name: "legacy", data: { state: "done" } }] },
      context([schema, retained]))).toEqual(expect.any(Function));
    expect(() => checkPaidArtifacts(paid("task-3"), { status: "completed", artifacts: [{ name: "x", data: { other: 1 } }] },
      context([schema, retained]))).toThrow(new GatewayResultRefusal("Undeclared provider artifact data", "x", "other"));
  });

  it("checks the artifacts as stored, as JSON", () => {
    enforcePaidArtifactContract(true);
    const seen: unknown[] = [];
    const date = new Date("2026-12-09T00:00:00Z");
    checkPaidArtifacts(paid("task-4"), { status: "completed", artifacts: [{ name: "r", data: { orderReference: date } }] }, {
      resultSchemas: () => [schema],
      taskView: (artifacts) => { seen.push(...artifacts); return completedTask(artifacts); },
    });
    expect(seen).toEqual([{ name: "r", data: { orderReference: "2026-12-09T00:00:00.000Z" } }]);
  });
});

describe("the gateway's result projection", () => {
  it("merges every artifact's data under a flat schema and adds the signed terminal status", () => {
    expect(projectGatewayResult(schema, completedTask([
      { name: "placement", data: { orderReference: "ord_1" } },
      { name: "receipt", data: { orderReference: "ord_1" } },
    ]))).toEqual({ orderReference: "ord_1", status: "completed" });
  });

  it("refuses a part that is not data, a task that is not completed, and malformed artifacts", () => {
    expect(() => projectGatewayResult(schema, completedTask([{ name: "pdf", url: "https://example.com/a.pdf", mimeType: "application/pdf" }])))
      .toThrow(new GatewayResultRefusal("Undeclared provider artifact part", "pdf", "file"));
    expect(() => projectGatewayResult(schema, { ...completedTask([]), status: { state: "TASK_STATE_WORKING" } }))
      .toThrow(new GatewayResultRefusal("Projected provider task is not completed"));
    expect(() => projectGatewayResult(schema, { ...completedTask([]), artifacts: [{ name: "x" }] }))
      .toThrow(new GatewayResultRefusal("Invalid provider artifact envelope"));
    expect(() => projectGatewayResult(schema, { ...completedTask([]), artifacts: [{ name: "x", parts: [{ kind: "data", data: [] }] }] }))
      .toThrow(new GatewayResultRefusal("Invalid provider artifact data", "x"));
  });

  it("lifts the standard deliverables part before the schema sees the task", () => {
    expect(GATEWAY_DELIVERABLES_PART_KEY).toBe(DELIVERABLES_PART_KEY);
    const task = completedTask([{ name: "receipt", data: { orderReference: "ord_1" } }]);
    const withDeliverables = {
      ...task,
      artifacts: [...task.artifacts, { name: "deliverables", parts: [{ kind: "data", data: { [DELIVERABLES_PART_KEY]: { items: [] } } }] }],
    };
    expect(projectGatewayResult(schema, withDeliverables)).toEqual({ orderReference: "ord_1", status: "completed" });
  });

  it("passes through a schema that describes the task itself, and a task with no data", () => {
    const envelope = { type: "object", properties: { id: { type: "string" }, status: { type: "object" } } };
    const task = completedTask([{ name: "x", data: { anything: true } }]);
    expect(projectGatewayResult(envelope, task)).toBe(task);
    const empty = completedTask([]);
    expect(projectGatewayResult(schema, empty)).toBe(empty);
  });
});
