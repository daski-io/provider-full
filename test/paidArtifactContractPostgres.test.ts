import { randomBytes } from "node:crypto";
import type pg from "pg";
import type { Hex } from "viem";
import { baseSepolia } from "viem/chains";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdapterResult, FulfillmentAdapter } from "../src/core/serviceRegistry/types.js";
import { paidOrderHarness } from "./paidOrderHarness.js";
import { createMigratedDatabase, DATABASE_HOOK_TIMEOUT_MS, type DisposableDatabase } from "./postgresHarness.js";
import { CHAIN_ID, fixedOutcome, fixtureConfig, seedFixtureService } from "./standardRailFixture.js";

// The paid-artifact contract through the real result persistence of a paid
// order on the migrated schema: an artifact the gateway would refuse is never
// recorded, and nothing else about that update is either. test/setup.ts
// switches the contract on; the skill's paid result schema comes from the
// registered contracts, stubbed here to one flat schema.

vi.setConfig({ testTimeout: 30_000 });
const schema = {
  type: "object",
  required: ["orderReference", "status"],
  properties: { orderReference: { type: "string" }, status: { type: "string" }, deliveredAt: { type: "string" } },
  additionalProperties: false,
};
const h = vi.hoisted(() => ({
  pool: null as pg.Pool | null,
  execute: null as unknown as FulfillmentAdapter["execute"],
}));
vi.mock("../src/core/db/pool.js", () => ({
  pool: {
    query: (...args: unknown[]) => (h.pool!.query as (...a: unknown[]) => unknown)(...args),
    connect: () => h.pool!.connect(),
  },
}));
vi.mock("../src/core/serviceRegistry/registry.js", () => ({
  getAdapter: () => ({
    execute: (...args: Parameters<FulfillmentAdapter["execute"]>) => h.execute(...args),
    handleInput: vi.fn(),
    cancel: vi.fn(),
    quote: async () => ({ ok: true, amount: 250_000n, currency: "USDC" }),
  }),
  getService: () => null,
  getAllServices: () => [],
}));
vi.mock("../src/core/serviceRegistry/retainedHandlers.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/core/serviceRegistry/retainedHandlers.js")>(),
  paidResultSchemas: (skillId: string) => skillId === "fixed-skill" ? [schema] : [],
}));
vi.mock("../src/core/engine/preExecuteRunner.js", () => ({
  consultPreExecuteAgent: async () => ({ action: "proceed" }),
}));

const { StandardDispatchService } = await import("../src/core/standardRail/dispatch.js");
const { StandardQuoteService } = await import("../src/core/standardRail/quote.js");
const { ProviderEvidenceVerifier } = await import("../src/core/standardRail/evidence.js");
const { processAdapterResult } = await import("../src/core/engine/taskFinalization.js");
const { buildStandardTaskProjection } = await import("../src/core/a2a/taskHistory.js");
const { GatewayResultRefusal, projectGatewayResult } = await import("../src/core/standardRail/gatewayResultProjection.js");

const config = fixtureConfig();
let database: DisposableDatabase;
let serviceId = "";
const { paidOrder } = paidOrderHarness({
  config, request: { item: "widget" }, quoteService: () => new StandardQuoteService(config, CHAIN_ID),
});

beforeAll(async () => {
  database = await createMigratedDatabase("paid_artifacts");
  h.pool = database.pool;
  serviceId = await seedFixtureService(database.pool, { skillIds: [fixedOutcome.skillId] });
}, DATABASE_HOOK_TIMEOUT_MS);

afterAll(async () => {
  await database?.drop();
}, DATABASE_HOOK_TIMEOUT_MS);

beforeEach(() => {
  // Admission leaves the order working with nothing recorded yet.
  h.execute = vi.fn(async (): Promise<AdapterResult> => ({ status: "working" }));
  vi.spyOn(ProviderEvidenceVerifier.prototype, "verify")
    .mockImplementation(async () => ({ authorizationKey: `0x${randomBytes(32).toString("hex")}` as Hex }));
  vi.spyOn(ProviderEvidenceVerifier.prototype, "assertNotSanctioned").mockResolvedValue();
});

async function openPaidOrder(): Promise<string> {
  const response = await new StandardDispatchService(config, baseSepolia, CHAIN_ID).accept(await paidOrder());
  expect(response.state).toBe("working");
  return response.taskId;
}

async function recorded(taskId: string): Promise<{ status: string; artifacts: number; messages: number }> {
  const task = (await database.pool.query<{ status: string }>("SELECT status FROM transactions WHERE id=$1", [taskId])).rows[0]!;
  const events = (await database.pool.query<{ type: string }>("SELECT type FROM events WHERE transaction_id=$1", [taskId])).rows;
  return {
    status: task.status,
    artifacts: events.filter((event) => event.type === "transaction.artifact.created").length,
    messages: events.filter((event) => event.type === "transaction.message.agent").length,
  };
}

describe("paid artifacts at result persistence", () => {
  it("records no part of a progress update whose artifact holds an undeclared field", async () => {
    const taskId = await openPaidOrder();
    const before = await recorded(taskId);
    await expect(processAdapterResult(taskId, { status: "working", message: "Placed with the supplier.",
      artifacts: [{ name: "fulfillment_status", data: { orderReference: "ord_1", state: "placed" } }] }, serviceId))
      .rejects.toThrow(new GatewayResultRefusal("Undeclared provider artifact data", "fulfillment_status", "state"));
    expect(await recorded(taskId)).toEqual(before);
  });

  it("refuses a completion that contradicts a committed progress artifact and leaves the order open", async () => {
    const taskId = await openPaidOrder();
    await processAdapterResult(taskId, { status: "working", message: "Placed.",
      artifacts: [{ name: "fulfillment_status", data: { status: "placed" } }] }, serviceId);
    await expect(processAdapterResult(taskId, { status: "completed", message: "Delivered.",
      artifacts: [{ name: "delivery", data: { orderReference: "ord_1", status: "delivered" } }] }, serviceId))
      .rejects.toThrow(new GatewayResultRefusal("Conflicting provider result artifacts", "delivery", "status"));
    expect(await recorded(taskId)).toMatchObject({ status: "working", artifacts: 1 });
  });

  it("completes an order whose artifacts the gateway serves as one result", async () => {
    const taskId = await openPaidOrder();
    await processAdapterResult(taskId, { status: "working", message: "Shipped." }, serviceId);
    await processAdapterResult(taskId, { status: "working", artifacts: [{ name: "placement", data: { orderReference: "ord_1" } }] },
      serviceId);
    await processAdapterResult(taskId, { status: "completed", message: "Delivered.", artifacts: [{ name: "delivery",
      data: { orderReference: "ord_1", status: "delivered", deliveredAt: "2026-11-28T12:00:00Z" } }] }, serviceId);
    expect(await recorded(taskId)).toMatchObject({ status: "completed", artifacts: 2 });
    const served = await buildStandardTaskProjection({ id: taskId, status: "completed" });
    expect(projectGatewayResult(schema, served))
      .toEqual({ orderReference: "ord_1", status: "delivered", deliveredAt: "2026-11-28T12:00:00Z" });
  });
});
