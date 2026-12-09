import type { Address, Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { pool } from "../db/pool.js";
import { canonicalHash } from "./canonical.js";
import type { ProviderStandardRailConfig } from "./config.js";
import { listingVersion } from "./listingVersions.js";
import { observeOperations, type OrderOperations } from "./operations.js";
import { orderSigningKeys, type OrderSigningKeys } from "./signingKeys.js";
import { StatusAnswerMemory } from "./statusReuse.js";
import {
  FROZEN_TERMINAL_COLUMNS,
  publicTerminalIdentity,
  TerminalIdentityUnavailableError,
  type FrozenTerminalColumns,
  type TerminalState,
} from "./terminalResult.js";

/** The task states the gateway accepts in a dispatch or status answer. */
export const DISPATCH_RESPONSE_STATES = [
  "dispatching", "submitted", "working", "input-required", "completed", "failed", "canceled",
] as const;

export type DispatchResponseState = typeof DISPATCH_RESPONSE_STATES[number];

export interface TerminalAttestationV1 {
  payload: {
    taskId: string;
    dispatchHash: Hex;
    state: TerminalState;
    resultHash: Hex;
    completedAt: number;
  };
  signature: Hex;
}

/** Exactly the keys the gateway accepts; the attestation only when terminal. */
export interface DispatchSnapshotV1 {
  taskId: string;
  dispatchHash: Hex;
  signature: Hex;
  state: DispatchResponseState;
  operations: OrderOperations;
  terminalAttestation?: TerminalAttestationV1;
}

export class DispatchSnapshotUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DispatchSnapshotUnavailableError";
  }
}

interface SnapshotRow extends FrozenTerminalColumns {
  dispatch_hash: Buffer;
  transaction_id: string | null;
  listing_manifest_hash: Buffer | null;
  claim_state: string;
  operations_revision: string;
  operations_projection: unknown;
  status: string | null;
  /** The task's write version; null before the claim has a task. */
  task_version: string | null;
  observed_at: string;
}

// One statement reads the task state, its frozen terminal identity, the
// persisted operations projection and the database clock, so the
// observation is consistent and never cached.
const SNAPSHOT_SQL = `
  SELECT c.dispatch_hash,c.transaction_id,t.standard_listing_manifest_hash AS listing_manifest_hash,
         c.state AS claim_state,
         c.operations_revision::text AS operations_revision,c.operations_projection,
         t.status,t.version::text AS task_version,${FROZEN_TERMINAL_COLUMNS},
         floor(extract(epoch FROM now()))::bigint::text AS observed_at
    FROM standard_dispatch_claims c
    LEFT JOIN transactions t ON t.id=c.transaction_id AND t.standard_order_id=c.order_id
    LEFT JOIN standard_terminal_results r ON r.transaction_id=t.id
   WHERE c.gateway_audience=$1 AND c.order_id=$2`;

const isResponseState = (state: string): state is DispatchResponseState =>
  (DISPATCH_RESPONSE_STATES as readonly string[]).includes(state);

async function sign(privateKey: Hex, digest: Hex): Promise<Hex> {
  return privateKeyToAccount(privateKey).signMessage({ message: { raw: digest } });
}

/**
 * The keys of the listing version the order was sold under. An order whose
 * version or key this deployment cannot resolve gets no answer at all
 * rather than one signed with another key.
 */
export async function orderKeys(
  config: ProviderStandardRailConfig,
  listingManifestHash: Buffer | null,
): Promise<OrderSigningKeys | null> {
  if (!listingManifestHash) return null;
  const version = await listingVersion(config, `0x${listingManifestHash.toString("hex")}`);
  if (!version) return null;
  try {
    return orderSigningKeys(config, version.signingKey);
  } catch {
    return null;
  }
}

/**
 * The status path's memory of each order's last signed answer (status reuse
 * v1, statusReuse.ts), keyed by gateway audience, order and dispatch hash.
 * The dispatch path neither reads nor writes it.
 */
const statusAnswers = new StatusAnswerMemory();

/** Forget every remembered status answer, as a restart does. */
export function forgetStatusAnswers(): void {
  statusAnswers.clear();
}

// The address of each signing key, derived once: a status read compares the
// signers of the answer it would sign without deriving them again. Bounded by
// the keys this deployment holds (the current one and its retained ones).
const signerAddresses = new Map<Hex, Address>();

function signerAddress(privateKey: Hex): Address {
  let address = signerAddresses.get(privateKey);
  if (!address) {
    address = privateKeyToAccount(privateKey).address;
    signerAddresses.set(privateKey, address);
  }
  return address;
}

/**
 * Where an order's status answer is remembered, and what it says apart from
 * the time of the read: `operations.observedAt` is the only value the read
 * itself stamps (the database clock); state, the operations revision and
 * projection and the terminal identity are stored. The task's write version
 * counts too: it moves on every state change, so a state that returns to an
 * earlier value is a different answer. Without it, a change this path never
 * read (an answer the lifecycle or dispatch path signed, or another process)
 * would let the status path repeat an answer older than one the gateway
 * already holds, which the gateway then ignores. The keys that sign the
 * answer count too, by their addresses, so an answer signed with another key
 * is never reused.
 */
function statusMemory(
  claim: { gatewayAudience: string; orderId: string },
  answer: {
    taskId: string;
    taskVersion: string | null;
    dispatchHash: Hex;
    state: DispatchResponseState;
    operations: OrderOperations;
    payload: TerminalAttestationV1["payload"] | null;
    keys: OrderSigningKeys;
  },
): { key: string; content: Hex } {
  const { observedAt: _observedAt, ...observed } = answer.operations;
  return {
    key: JSON.stringify([claim.gatewayAudience, claim.orderId, answer.dispatchHash]),
    content: canonicalHash({
      taskId: answer.taskId,
      taskVersion: answer.taskVersion,
      dispatchHash: answer.dispatchHash,
      state: answer.state,
      operations: observed,
      terminal: answer.payload,
      signers: [signerAddress(answer.keys.authorityPrivateKey), signerAddress(answer.keys.terminalPrivateKey)],
    }),
  };
}

/**
 * How a status read uses earlier answers. Every status read remembers the
 * answer it signs; with `reuse`, given only for a long-lived question, it
 * returns the order's last signed answer instead of signing when the new read
 * differs from it only in `operations.observedAt`: the fresh read with the
 * earlier observedAt and signatures, which is that answer byte for byte.
 */
export interface StatusAnswerReuse {
  reuse: boolean;
}

/**
 * Build and sign the current answer for one admitted claim. The read writes
 * nothing, calls no product and replays no history for a pending task; each
 * call stamps the database time as `observedAt` and signs that observation,
 * unless `status.reuse` finds that same answer already signed.
 */
export async function signedDispatchSnapshot(
  config: ProviderStandardRailConfig,
  claim: { gatewayAudience: string; orderId: string; dispatchHash: Hex },
  status?: StatusAnswerReuse,
): Promise<DispatchSnapshotV1> {
  const row = (await pool.query<SnapshotRow>(SNAPSHOT_SQL, [claim.gatewayAudience, claim.orderId])).rows[0];
  if (!row?.transaction_id || `0x${row.dispatch_hash.toString("hex")}` !== claim.dispatchHash) {
    throw new DispatchSnapshotUnavailableError("Admitted claim is unavailable for this dispatch");
  }
  let identity: ReturnType<typeof publicTerminalIdentity>;
  try {
    identity = publicTerminalIdentity({ status: row.status ?? row.claim_state }, row);
  } catch (error) {
    if (error instanceof TerminalIdentityUnavailableError) throw new DispatchSnapshotUnavailableError(error.message);
    throw error;
  }
  const state = identity?.state ?? row.status ?? row.claim_state;
  if (!isResponseState(state)) {
    throw new DispatchSnapshotUnavailableError("Task state cannot be published to the gateway");
  }
  const keys = await orderKeys(config, row.listing_manifest_hash);
  if (!keys) throw new DispatchSnapshotUnavailableError("The order's listing version or its signing key is unavailable");
  const taskId = row.transaction_id;
  const dispatchHash = claim.dispatchHash;
  const operations = observeOperations({
    revision: row.operations_revision,
    projection: row.operations_projection,
    observedAt: row.observed_at,
  });
  const payload = identity
    ? { taskId, dispatchHash, state: identity.state, resultHash: identity.resultHash, completedAt: identity.completedAt }
    : null;
  const memory = status
    ? statusMemory(claim, { taskId, taskVersion: row.task_version ?? null, dispatchHash, state, operations, payload, keys })
    : null;
  if (memory && status?.reuse) {
    const earlier = statusAnswers.recall(memory.key, memory.content);
    // The content hash covers the terminal payload, so a remembered terminal
    // signature is there exactly when this read is terminal.
    if (earlier && (payload === null) === (earlier.terminalSignature === null)) {
      return snapshot(
        { taskId, dispatchHash, state, operations: { ...operations, observedAt: earlier.observedAt } },
        payload, earlier.signature, earlier.terminalSignature,
      );
    }
  }
  const signature = await sign(
    keys.authorityPrivateKey,
    canonicalHash({ taskId, dispatchHash, state, operations }),
  );
  const terminalSignature = payload ? await sign(keys.terminalPrivateKey, canonicalHash(payload)) : null;
  if (memory) {
    statusAnswers.remember(memory.key, {
      content: memory.content, observedAt: operations.observedAt, signature, terminalSignature,
    });
  }
  return snapshot({ taskId, dispatchHash, state, operations }, payload, signature, terminalSignature);
}

/** One answer, its keys always in this order, so a rebuilt answer has the bytes of the one signed. */
function snapshot(
  answer: { taskId: string; dispatchHash: Hex; state: DispatchResponseState; operations: OrderOperations },
  payload: TerminalAttestationV1["payload"] | null,
  signature: Hex,
  terminalSignature: Hex | null,
): DispatchSnapshotV1 {
  const { taskId, dispatchHash, state, operations } = answer;
  return payload && terminalSignature
    ? { taskId, dispatchHash, signature, state, operations, terminalAttestation: { payload, signature: terminalSignature } }
    : { taskId, dispatchHash, signature, state, operations };
}
