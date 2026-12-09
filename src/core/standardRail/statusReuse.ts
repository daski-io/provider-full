import type { Hex } from "viem";

/*
 * Status reuse v1, the provider side. The gateway polls an open order's
 * status every ten seconds; without reuse it signs a new question each time
 * and the provider signs a new answer. A provider that sends
 * STATUS_REUSE_HEADER on a 200 status answer promises the gateway two things:
 *
 * - it accepts a DispatchStatusQueryV1 valid for up to
 *   STATUS_QUERY_MAX_LIFETIME_SECONDS and issued up to that long ago; every
 *   other check of the question is unchanged;
 * - while an order's answer is unchanged apart from operations.observedAt,
 *   it returns the answer it signed earlier, byte for byte.
 *
 * A gateway that does not know the header keeps sending 60-second questions
 * and refuses an observation older than 300 seconds, so an earlier answer is
 * reused only for a question valid longer than
 * STATUS_REUSE_MIN_REMAINING_SECONDS, which only a gateway that accepts old
 * observations sends. The answers are kept in this process's memory,
 * bounded; a restart signs once more.
 */

/** The response header of every 200 status answer, and its value. */
export const STATUS_REUSE_HEADER = "daski-status-reuse";
export const STATUS_REUSE_VERSION = "1";

/** The longest a status question may still be valid, and the oldest it may be: 31 days. */
export const STATUS_QUERY_MAX_LIFETIME_SECONDS = 2_678_400;

/**
 * A question with more than this left to run is long-lived, and only such a
 * question gets an earlier answer: before status reuse v1 no question was
 * accepted with more than this left.
 */
export const STATUS_REUSE_MIN_REMAINING_SECONDS = 120;

/** The most orders whose last signed status answer one process keeps. */
export const STATUS_ANSWERS_KEPT = 10_000;

/**
 * What reuse needs of an order's last signed answer, and nothing of what it
 * says: the hash of its content apart from `operations.observedAt` (with the
 * keys that sign it), that observedAt, and the two signatures. A reused
 * answer is rebuilt from the fresh read with these, so no projection text,
 * such as an operator's reply, is kept.
 */
export interface RememberedStatusAnswer {
  readonly content: Hex;
  readonly observedAt: number;
  readonly signature: Hex;
  /** The terminal attestation's signature; null while the order is not terminal. */
  readonly terminalSignature: Hex | null;
}

/**
 * The last signed answer of each order. Bounded: the order read least
 * recently is forgotten first.
 */
export class StatusAnswerMemory {
  private readonly answers = new Map<string, RememberedStatusAnswer>();

  constructor(private readonly limit = STATUS_ANSWERS_KEPT) {}

  /** The order's earlier answer if it says `content`, else null. */
  recall(key: string, content: Hex): RememberedStatusAnswer | null {
    const kept = this.answers.get(key);
    if (!kept || kept.content !== content) return null;
    // Read last is forgotten last, so an order still polled stays.
    this.answers.delete(key);
    this.answers.set(key, kept);
    return kept;
  }

  /**
   * Keep `answer` as the order's last signed answer. Reads of one order can
   * finish out of order: an earlier observation never replaces a later one,
   * which the gateway would already hold and would ignore the earlier one for.
   */
  remember(key: string, answer: RememberedStatusAnswer): void {
    const kept = this.answers.get(key);
    if (kept && kept.observedAt > answer.observedAt) return;
    this.answers.delete(key);
    this.answers.set(key, Object.freeze({
      content: answer.content,
      observedAt: answer.observedAt,
      signature: answer.signature,
      terminalSignature: answer.terminalSignature,
    }));
    while (this.answers.size > this.limit) this.answers.delete(this.answers.keys().next().value!);
  }

  get size(): number {
    return this.answers.size;
  }

  clear(): void {
    this.answers.clear();
  }
}
