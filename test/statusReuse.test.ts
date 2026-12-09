import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { recoverMessageAddress, type Hex } from "viem";
import { baseSepolia } from "viem/chains";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../src/core/config.js";
import type { ProviderStandardRailConfig } from "../src/core/standardRail/config.js";
import type { DispatchSnapshotV1 } from "../src/core/standardRail/dispatchResponse.js";
import { canonicalHash } from "../src/core/standardRail/canonical.js";
import {
  STATUS_ANSWERS_KEPT,
  STATUS_QUERY_MAX_LIFETIME_SECONDS,
  STATUS_REUSE_HEADER,
  StatusAnswerMemory,
} from "../src/core/standardRail/statusReuse.js";
import { signGatewayEnvelope } from "./gatewayConsumer.js";
import {
  CHAIN_ID, ENVIRONMENT, fixedOutcome, fixtureConfig, gatewayKey, hash, otherKey, provider, PROVIDER_AUDIENCE,
} from "./standardRailFixture.js";

/*
 * Status reuse v1, the provider side, through the real status route, service
 * and signing path over a scripted order row. A long-lived question (more
 * than 120 s left, which only a gateway that accepts old observations sends)
 * gets the order's earlier signed answer, byte for byte, while nothing but
 * operations.observedAt changed. A short question is signed afresh, as
 * before. Every 200 answer carries daski-status-reuse: 1.
 */

const ORDER_ID = "ord_00000000-0000-4000-8000-000000000115";
const DISPATCH_HASH = hash("9");
const NOW = Date.parse("2026-12-07T12:00:00Z") / 1_000;
const DAY = 86_400;

interface ScriptedOrder {
  status: string;
  /** The task's write version, which every state change moves. */
  version: number;
  revision: number;
  projection: Record<string, unknown>;
  terminal: { state: string; completedAt: Date; resultHash: Buffer } | null;
}

const pending = (): ScriptedOrder => ({
  status: "working", version: 1, revision: 0, projection: { fulfillment: null, support: null, recovery: null }, terminal: null,
});

const h = vi.hoisted(() => ({
  order: null as unknown as ScriptedOrder,
  // The database clock of each read: every read stamps a later time.
  reads: 0,
  // Every provider signature, by the address that made it.
  signatures: [] as string[],
  // When set, the next signature waits for it: a read that finishes late.
  hold: null as Promise<void> | null,
  held: false,
}));

vi.mock("../src/core/db/pool.js", () => ({
  pool: {
    query: async (sql: string) => {
      if (sql.startsWith("SELECT dispatch_hash,transaction_id FROM standard_dispatch_claims")) {
        return { rows: [{ dispatch_hash: Buffer.from("99".repeat(32), "hex"), transaction_id: "task-115" }] };
      }
      if (sql.includes("FROM standard_dispatch_claims c")) {
        h.reads += 1;
        const { order } = h;
        return { rows: [{
          dispatch_hash: Buffer.from("99".repeat(32), "hex"), transaction_id: "task-115",
          listing_manifest_hash: Buffer.from("33".repeat(32), "hex"), claim_state: order.status,
          operations_revision: String(order.revision), operations_projection: order.projection,
          status: order.status, task_version: String(order.version), frozen_state: order.terminal?.state ?? null,
          frozen_completed_at: order.terminal?.completedAt ?? null,
          frozen_result_hash: order.terminal?.resultHash ?? null,
          frozen_isolated: null, observed_at: String(1_800_000_000 + h.reads * 10),
        }] };
      }
      throw new Error("unexpected query");
    },
    connect: async () => { throw new Error("unexpected connection"); },
  },
}));
vi.mock("../src/core/serviceRegistry/registry.js", () => ({
  getAdapter: () => null,
  getService: () => null,
  getAllServices: () => [],
}));
vi.mock("../src/core/logger.js", () => ({ logInfo: vi.fn(), logWarn: vi.fn(), logError: vi.fn() }));
// The provider signs with accounts built from its private keys: count every
// signature they make, and let a test hold one back. The test's own gateway
// key (standardRailFixture's gatewayKey) signs questions uncounted.
vi.mock("viem/accounts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem/accounts")>();
  return {
    ...actual,
    privateKeyToAccount: (privateKey: Hex) => {
      const account = actual.privateKeyToAccount(privateKey);
      if (privateKey === `0x${"7".repeat(64)}`) return account;
      return {
        ...account,
        signMessage: async (args: Parameters<typeof account.signMessage>[0]) => {
          h.signatures.push(account.address);
          const hold = h.hold;
          h.hold = null;
          if (hold) {
            h.held = true;
            await hold;
          }
          return account.signMessage(args);
        },
      };
    },
  };
});

const { createStandardRailRouter } = await import("../src/core/standardRail/routes.js");
const { standardRailJsonIngress } = await import("../src/core/standardRail/transport.js");
const { forgetStatusAnswers } = await import("../src/core/standardRail/dispatchResponse.js");
const { StandardDispatchService } = await import("../src/core/standardRail/dispatch.js");
const { privateKeyToAccount } = await import("viem/accounts");

let server: Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use("/standard-rail", ...standardRailJsonIngress(), createStandardRailRouter(
    { CHAIN_ID } as Config,
    fixtureConfig(),
    undefined,
    { salesAdmission: async () => ({ status: "open" as const }), contractIntegrity: async () => undefined },
  ));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  // Fake only the wall clock, so the server, promises and sockets run as usual.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1_000);
  forgetStatusAnswers();
  h.order = pending();
  h.reads = 0;
  h.signatures = [];
  h.hold = null;
  h.held = false;
});

afterEach(() => {
  vi.useRealTimers();
});

/**
 * A question issued `issuedAt` and valid until `validBefore`, both relative
 * to NOW, signed by the gateway; `payload` changes the signed payload.
 */
async function question(
  window: { issuedAt?: number; validBefore: number },
  payload: Record<string, unknown> = {},
  privateKey: Hex = gatewayKey,
) {
  const issuedAt = NOW + (window.issuedAt ?? 0);
  const validBefore = NOW + window.validBefore;
  return {
    query: await signGatewayEnvelope({
      artifactType: "DispatchStatusQueryV1", environment: ENVIRONMENT, chainId: CHAIN_ID,
      audience: PROVIDER_AUDIENCE, signerKeyId: "gateway-dispatch", privateKey,
      issuedAt, validBefore,
      payload: { orderId: ORDER_ID, dispatchHash: DISPATCH_HASH, issuedAt, validBefore, ...payload },
    }),
  };
}

/** The new gateway's question: valid 30 days. */
const longLived = () => question({ validBefore: 30 * DAY });
/** The question of a gateway without status reuse: valid 60 seconds. */
const shortLived = () => question({ validBefore: 60 });

async function poll(body: unknown): Promise<{ status: number; reuse: string | null; text: string }> {
  const response = await fetch(`${base}/standard-rail/dispatch/status`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: response.status, reuse: response.headers.get(STATUS_REUSE_HEADER), text: await response.text() };
}

interface Answer {
  taskId: string;
  dispatchHash: Hex;
  signature: Hex;
  state: string;
  operations: { revision: number; observedAt: number };
  terminalAttestation?: { payload: Record<string, unknown>; signature: Hex };
}

async function expectSigned(answer: Answer, authority = provider.address, terminal = provider.address): Promise<void> {
  const { taskId, dispatchHash, state, operations } = answer;
  expect(await recoverMessageAddress({
    message: { raw: canonicalHash({ taskId, dispatchHash, state, operations }) }, signature: answer.signature,
  })).toBe(authority);
  if (answer.terminalAttestation) {
    expect(await recoverMessageAddress({
      message: { raw: canonicalHash(answer.terminalAttestation.payload) },
      signature: answer.terminalAttestation.signature,
    })).toBe(terminal);
  }
}

describe("status questions under status reuse v1", () => {
  it("accepts a question valid up to 31 days and refuses one valid longer", async () => {
    expect(fixedOutcome.listingManifestHash).toBe(hash("3"));
    expect(STATUS_QUERY_MAX_LIFETIME_SECONDS).toBe(2_678_400);
    for (const validBefore of [121, 30 * DAY, STATUS_QUERY_MAX_LIFETIME_SECONDS]) {
      const answer = await poll(await question({ validBefore }));
      expect(answer.status, `validBefore now+${validBefore}`).toBe(200);
      await expectSigned(JSON.parse(answer.text) as Answer);
    }
    const tooLong = await poll(await question({ validBefore: STATUS_QUERY_MAX_LIFETIME_SECONDS + 1 }));
    expect(tooLong.status).toBe(400);
    expect(JSON.parse(tooLong.text)).toEqual({ error: "dispatch_status_rejected", reason: "envelope_lifetime" });
    expect(tooLong.reuse).toBeNull();
  });

  it("accepts a question issued up to 31 days ago and refuses an older one", async () => {
    const issuedAt = -STATUS_QUERY_MAX_LIFETIME_SECONDS;
    expect((await poll(await question({ issuedAt, validBefore: DAY }))).status).toBe(200);
    expect((await poll(await question({ issuedAt: -29 * DAY, validBefore: 60 }))).status).toBe(200);
    const tooOld = await poll(await question({ issuedAt: issuedAt - 1, validBefore: DAY }));
    expect(tooOld.status).toBe(400);
    expect(JSON.parse(tooOld.text)).toEqual({ error: "dispatch_status_rejected", reason: "envelope_lifetime" });
  });

  it("keeps every other check of the question", async () => {
    // Expired, issued too far ahead, valid before it was issued, and a payload window that differs from the envelope's.
    expect((await poll(await question({ issuedAt: -DAY, validBefore: 0 }))).status).toBe(400);
    expect((await poll(await question({ issuedAt: 20, validBefore: 10 }))).status).toBe(400);
    expect((await poll(await question({ issuedAt: 31, validBefore: DAY }))).status).toBe(400);
    expect((await poll(await question({ validBefore: DAY }, { validBefore: NOW + DAY + 1 }))).status).toBe(400);
    // Signed by a key no gateway uses.
    expect((await poll(await question({ validBefore: DAY }, {}, hash("6")))).status).toBe(401);
    expect(h.reads).toBe(0);
  });

  it("marks every 200 status answer with daski-status-reuse: 1, short and long questions alike", async () => {
    expect((await poll(await shortLived())).reuse).toBe("1");
    expect((await poll(await longLived())).reuse).toBe("1");
    expect((await poll({ query: {} })).reuse).toBeNull();
  });
});

describe("answers reused under status reuse v1", () => {
  it("signs an unchanged order once for repeated long-lived polls and returns the same bytes", async () => {
    const first = await poll(await longLived());
    expect(h.signatures).toHaveLength(1);
    const answer = JSON.parse(first.text) as Answer;
    await expectSigned(answer);
    for (let read = 0; read < 3; read += 1) {
      const again = await poll(await longLived());
      expect(again.status).toBe(200);
      expect(again.reuse).toBe("1");
      expect(again.text).toBe(first.text);
    }
    // The order was read every time; only the read time moved.
    expect(h.reads).toBe(4);
    expect(h.signatures).toHaveLength(1);
    expect(answer.operations.observedAt).toBe(1_800_000_010);
  });

  it("signs again when the state or the operations change, then reuses the new answer", async () => {
    const first = await poll(await longLived());
    h.order.status = "input-required";
    const changedState = await poll(await longLived());
    expect(h.signatures).toHaveLength(2);
    expect(JSON.parse(changedState.text)).toMatchObject({ state: "input-required" });
    expect(changedState.text).not.toBe(first.text);
    h.order.revision = 1;
    h.order.projection = {
      fulfillment: null, recovery: null,
      support: {
        reviewId: "review-1", status: "open",
        lastAcceptedRequest: { requestId: "request-1", messageId: "message-1", acceptedAt: 1_800_000_000 },
      },
    };
    const changedOperations = await poll(await longLived());
    expect(h.signatures).toHaveLength(3);
    const answer = JSON.parse(changedOperations.text) as Answer;
    expect(answer.operations.revision).toBe(1);
    await expectSigned(answer);
    expect((await poll(await longLived())).text).toBe(changedOperations.text);
    expect(h.signatures).toHaveLength(3);
  });

  it("signs afresh when the state changed and changed back between two status reads", async () => {
    // A status read signs input-required and remembers it.
    h.order.status = "input-required";
    const first = await poll(await longLived());
    expect(h.signatures).toHaveLength(1);
    // Buyer input moves the task to working (the lifecycle path answers the
    // gateway with that, at a later observation), and the service asks for
    // more input before the next poll: the state is input-required again.
    h.order.version += 2;
    const again = await poll(await longLived());
    expect(h.signatures).toHaveLength(2);
    expect(again.text).not.toBe(first.text);
    const answer = JSON.parse(again.text) as Answer;
    expect(answer.state).toBe("input-required");
    expect(answer.operations.observedAt).toBeGreaterThan((JSON.parse(first.text) as Answer).operations.observedAt);
    await expectSigned(answer);
    // Unchanged from then on, it is reused again.
    expect((await poll(await longLived())).text).toBe(again.text);
    expect(h.signatures).toHaveLength(2);
  });

  it("does not return an earlier answer after the order changed back", async () => {
    const working = await poll(await longLived());
    h.order.status = "input-required";
    await poll(await longLived());
    h.order.status = "working";
    const back = await poll(await longLived());
    expect(h.signatures).toHaveLength(3);
    expect(back.text).not.toBe(working.text);
    expect(JSON.parse(back.text)).toMatchObject({ state: "working" });
  });

  it("signs every short-lived question afresh, as before", async () => {
    const texts: string[] = [];
    for (let read = 0; read < 3; read += 1) {
      const answer = await poll(await shortLived());
      expect(answer.status).toBe(200);
      texts.push(answer.text);
    }
    expect(h.signatures).toHaveLength(3);
    expect(new Set(texts).size).toBe(3);
    const stamps = texts.map((text) => (JSON.parse(text) as Answer).operations.observedAt);
    expect(stamps).toEqual([1_800_000_010, 1_800_000_020, 1_800_000_030]);
  });

  it("signs a question with exactly 120 seconds left afresh, and reuses for one with 121", async () => {
    await poll(await question({ validBefore: 120 }));
    await poll(await question({ validBefore: 120 }));
    expect(h.signatures).toHaveLength(2);
    const reused = await poll(await question({ validBefore: 121 }));
    expect(h.signatures).toHaveLength(2);
    expect((JSON.parse(reused.text) as Answer).operations.observedAt).toBe(1_800_000_020);
  });

  it("reuses a terminal answer and its attestation while the order is unchanged", async () => {
    h.order = {
      ...pending(), status: "completed",
      terminal: { state: "completed", completedAt: new Date(1_799_999_000_000), resultHash: Buffer.from("ab".repeat(32), "hex") },
    };
    const first = await poll(await longLived());
    // The answer and its terminal attestation: two signatures.
    expect(h.signatures).toHaveLength(2);
    const answer = JSON.parse(first.text) as Answer;
    expect(answer.terminalAttestation?.payload).toEqual({
      taskId: "task-115", dispatchHash: DISPATCH_HASH, state: "completed",
      resultHash: `0x${"ab".repeat(32)}`, completedAt: 1_799_999_000,
    });
    await expectSigned(answer);
    for (let read = 0; read < 3; read += 1) expect((await poll(await longLived())).text).toBe(first.text);
    expect(h.signatures).toHaveLength(2);
    // A short question still gets a freshly signed answer with the same attestation payload.
    const fresh = JSON.parse((await poll(await shortLived())).text) as Answer;
    expect(h.signatures).toHaveLength(4);
    expect(fresh.terminalAttestation?.payload).toEqual(answer.terminalAttestation?.payload);
    expect(fresh.operations.observedAt).toBeGreaterThan(answer.operations.observedAt);
  });

  it("reuses the last answer signed for a short question, and keeps nothing over a restart", async () => {
    const short = await poll(await shortLived());
    const long = await poll(await longLived());
    expect(h.signatures).toHaveLength(1);
    expect(long.text).toBe(short.text);
    forgetStatusAnswers();
    await poll(await longLived());
    expect(h.signatures).toHaveLength(2);
  });

  it("keeps each order's answers apart", async () => {
    await poll(await longLived());
    // Another dispatch of the same order is a conflict, never another order's answer.
    const conflict = await poll(await question({ validBefore: DAY }, { dispatchHash: hash("8") }));
    expect(conflict.status).toBe(409);
    expect(conflict.reuse).toBeNull();
    expect(h.signatures).toHaveLength(1);
  });
});

describe("answer reuse in the status service", () => {
  /** The service's answer to a question valid for 30 days, as the new gateway sends. */
  const ask = async (config: ProviderStandardRailConfig = fixtureConfig()): Promise<DispatchSnapshotV1> =>
    new StandardDispatchService(config, baseSepolia, CHAIN_ID).status((await question({ validBefore: 30 * DAY })).query);
  const completed = (resultByte: string, completedAt = 1_799_999_000): ScriptedOrder => ({
    ...pending(), status: "completed",
    terminal: { state: "completed", completedAt: new Date(completedAt * 1_000), resultHash: Buffer.from(resultByte.repeat(32), "hex") },
  });

  it("rebuilds a reused answer from the fresh read, equal and byte for byte, operator reply included", async () => {
    h.order.revision = 1;
    h.order.projection = {
      fulfillment: null, recovery: null,
      support: {
        reviewId: "review-1", status: "open",
        lastAcceptedRequest: { requestId: "request-1", messageId: "message-1", acceptedAt: 1_800_000_000 },
        lastReply: { messageId: "message-2", repliedAt: 1_800_000_005, message: "Your order ships on Friday." },
      },
    };
    const first = await ask();
    const again = await ask();
    expect(h.reads).toBe(2);
    expect(h.signatures).toHaveLength(1);
    expect(again).toEqual(first);
    expect(JSON.stringify(again)).toBe(JSON.stringify(first));
    expect(again.operations.observedAt).toBe(1_800_000_010);
    await expectSigned(again as Answer);
    h.order = completed("ab");
    const terminal = await ask();
    const terminalAgain = await ask();
    expect(h.signatures).toHaveLength(3);
    expect(terminalAgain).toEqual(terminal);
    expect(JSON.stringify(terminalAgain)).toBe(JSON.stringify(terminal));
    await expectSigned(terminalAgain as Answer);
  });

  it("keeps the later observation when two reads of an order finish out of order", async () => {
    let release!: () => void;
    h.hold = new Promise<void>((resolve) => { release = resolve; });
    // The first read is stamped first, and its signature waits.
    const early = ask();
    await vi.waitFor(() => expect(h.held).toBe(true));
    const late = await ask();
    release();
    const earlyAnswer = await early;
    expect(earlyAnswer.operations.observedAt).toBe(1_800_000_010);
    expect(late.operations.observedAt).toBe(1_800_000_020);
    const reused = await ask();
    expect(h.signatures).toHaveLength(2);
    expect(reused).toEqual(late);
  });

  it("signs afresh once the key that signs the order's answers changes", async () => {
    const before = await ask();
    expect(await ask()).toEqual(before);
    expect(h.signatures).toHaveLength(1);
    // The provider authority key changes; the order's terminal key stays.
    const other = privateKeyToAccount(otherKey);
    const rotated: ProviderStandardRailConfig = {
      ...fixtureConfig(), providerAuthorityKey: other.address, providerAuthorityPrivateKey: otherKey,
    };
    const after = await ask(rotated);
    expect(h.signatures).toEqual([provider.address, other.address]);
    await expectSigned(after as Answer, other.address);
    expect(await ask(rotated)).toEqual(after);
    expect(h.signatures).toHaveLength(2);
    // Back on the first key, the answer that key signed is no longer the order's last one.
    await ask();
    expect(h.signatures).toHaveLength(3);
  });

  it("never shares an answer between gateway audiences with the same order and dispatch hash", async () => {
    const otherAudience = { ...fixtureConfig(), gatewayAudience: "https://gateway-2.example" };
    const answers = [await ask(), await ask(otherAudience)];
    expect(h.signatures).toHaveLength(2);
    expect(answers.map((answer) => answer.operations.observedAt)).toEqual([1_800_000_010, 1_800_000_020]);
    // Each keeps its own answer.
    expect(await ask()).toEqual(answers[0]);
    expect(await ask(otherAudience)).toEqual(answers[1]);
    expect(h.signatures).toHaveLength(2);
  });

  it("signs afresh when the terminal attestation's payload changes", async () => {
    h.order = completed("ab");
    const first = await ask();
    expect(h.signatures).toHaveLength(2);
    h.order = completed("cd");
    const otherResult = await ask();
    expect(h.signatures).toHaveLength(4);
    expect(otherResult.terminalAttestation?.payload.resultHash).toBe(`0x${"cd".repeat(32)}`);
    expect(otherResult.terminalAttestation?.signature).not.toBe(first.terminalAttestation?.signature);
    h.order = completed("cd", 1_799_999_001);
    const otherTime = await ask();
    expect(h.signatures).toHaveLength(6);
    expect(otherTime.terminalAttestation?.payload.completedAt).toBe(1_799_999_001);
    await expectSigned(otherTime as Answer);
  });
});

describe("the memory of status answers", () => {
  const remembered = (observedAt: number, content = hash("1")) => ({
    content, observedAt, signature: hash("a"), terminalSignature: null,
  });

  it("forgets the order read least recently beyond its bound", () => {
    expect(STATUS_ANSWERS_KEPT).toBe(10_000);
    const memory = new StatusAnswerMemory(2);
    memory.remember("a", remembered(1));
    memory.remember("b", remembered(2));
    expect(memory.recall("a", hash("1"))).toMatchObject({ observedAt: 1 });
    memory.remember("c", remembered(3));
    expect(memory.size).toBe(2);
    expect(memory.recall("b", hash("1"))).toBeNull();
    expect(memory.recall("a", hash("1"))).toMatchObject({ observedAt: 1 });
    expect(memory.recall("c", hash("1"))).toMatchObject({ observedAt: 3 });
  });

  it("answers only for the same content and keeps only the stamp and the signatures", () => {
    const memory = new StatusAnswerMemory();
    const answer = { ...remembered(1), reply: "an operator's reply" };
    memory.remember("a", answer);
    answer.observedAt = 2;
    expect(memory.recall("a", hash("2"))).toBeNull();
    const recalled = memory.recall("a", hash("1"))!;
    expect(recalled).toEqual({ content: hash("1"), observedAt: 1, signature: hash("a"), terminalSignature: null });
    expect(Object.isFrozen(recalled)).toBe(true);
  });

  it("never replaces an answer with one observed earlier", () => {
    const memory = new StatusAnswerMemory();
    memory.remember("a", remembered(20, hash("1")));
    memory.remember("a", remembered(10, hash("2")));
    expect(memory.recall("a", hash("2"))).toBeNull();
    expect(memory.recall("a", hash("1"))).toMatchObject({ observedAt: 20 });
    memory.remember("a", remembered(20, hash("2")));
    expect(memory.recall("a", hash("2"))).toMatchObject({ observedAt: 20 });
  });
});
