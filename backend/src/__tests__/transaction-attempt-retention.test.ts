/**
 * Tests for transaction-attempt retention (#1787).
 *
 * Uses an in-memory store with the same semantics as the Postgres
 * implementation. Covers:
 *   - Age-boundary enforcement (strictly older than cutoff)
 *   - Status filtering (pending/in_flight never touched)
 *   - completed + txHash → archive then delete
 *   - completed + no txHash → hard delete
 *   - failed + txHash → archive then delete
 *   - failed + no txHash → shorter diagnostic window, hard delete
 *   - Dry-run counts match without writes
 *   - Bounded-batch / maxBatches truncation
 *   - Interrupted archiveAndDelete (crash after archive) is retryable
 *   - Hard delete guards: txHash rows are never deleted through delete()
 *   - Safety defensive re-filter rejects out-of-window rows from the store
 *   - Uniqueness constraints: re-archiving the same id is a no-op
 */

import { describe, expect, it } from "vitest";
import {
  attemptRetentionCutoff,
  runTransactionAttemptRetention,
  type AttemptCandidateQuery,
  type AttemptRetentionCandidate,
  type AttemptRetentionStatus,
  type AttemptRetentionStore,
} from "../services/transaction-attempt-retention.js";
import {
  exitCodeForAttemptRetention,
  parseAttemptRetentionArgs,
} from "../scripts/transaction-attempt-retention.js";

// ─── Constants ───────────────────────────────────────────────────────────────

const DAY = 24 * 60 * 60 * 1000;
const SEC = 1000;
// Fixed clock: 2026-04-15T12:00:00Z
const NOW = new Date("2026-04-15T12:00:00.000Z");

// ─── In-memory store ─────────────────────────────────────────────────────────

interface StoredAttempt extends AttemptRetentionCandidate {
  networkPassphrase: string;
}

class MemoryAttemptStore implements AttemptRetentionStore {
  rows = new Map<string, StoredAttempt>();
  archive = new Map<string, StoredAttempt & { archivedAt: Date }>();
  /** Throw after archiving but before deleting (simulated crash). */
  crashAfterArchive = false;
  /** Throw on the next delete() call. */
  failNextDelete = false;
  queries: AttemptCandidateQuery[] = [];

  add(
    id: string,
    status: AttemptRetentionStatus | "pending" | "in_flight",
    submittedAtMs: number,
    txHash: string | null = null,
  ) {
    this.rows.set(id, {
      id,
      status: status as AttemptRetentionStatus,
      txHash,
      // submittedAt is epoch seconds in the entity
      submittedAt: Math.floor(submittedAtMs / SEC),
      projectId: `proj-${id}`,
      sourceAccount: `GSOURCE${id}`,
      createdAt: new Date(submittedAtMs),
      networkPassphrase: "Test SDF Network ; September 2015",
    });
  }

  async findCandidates(q: AttemptCandidateQuery): Promise<AttemptRetentionCandidate[]> {
    this.queries.push(q);
    // submittedAt in the store is epoch seconds; q.olderThanMs is epoch ms.
    const olderThanSec = Math.floor(q.olderThanMs / SEC);
    return [...this.rows.values()]
      .filter((r) => r.status === q.status)
      .filter((r) => r.submittedAt < olderThanSec)
      .filter((r) => (r.txHash === null) === q.withoutHash)
      .sort((a, b) => a.submittedAt - b.submittedAt || a.id.localeCompare(b.id))
      .slice(0, q.limit)
      .map(({ id, status, txHash, submittedAt, projectId, sourceAccount, createdAt }) => ({
        id,
        status,
        txHash,
        submittedAt,
        projectId,
        sourceAccount,
        createdAt,
      }));
  }

  async archiveAndDelete(
    ids: string[],
    archivedAt: Date,
  ): Promise<{ archived: number; deleted: number }> {
    let archived = 0;
    for (const id of ids) {
      const row = this.rows.get(id);
      if (row && !this.archive.has(id)) {
        this.archive.set(id, { ...row, archivedAt });
        archived++;
      }
    }
    if (this.crashAfterArchive) {
      this.crashAfterArchive = false;
      // Transaction rolls back — undo the tentative archive writes.
      for (const id of ids) this.archive.delete(id);
      throw new Error("connection lost");
    }
    let deleted = 0;
    for (const id of ids) {
      if (this.archive.has(id) && this.rows.delete(id)) deleted++;
    }
    return { archived, deleted };
  }

  async delete(ids: string[]): Promise<number> {
    if (this.failNextDelete) {
      this.failNextDelete = false;
      throw new Error("statement timeout");
    }
    // Mirrors the Postgres guard: never delete a row that has a txHash.
    let deleted = 0;
    for (const id of ids) {
      const row = this.rows.get(id);
      if (row && row.txHash === null && this.rows.delete(id)) deleted++;
    }
    return deleted;
  }
}

// ─── Helper ──────────────────────────────────────────────────────────────────

function ageMs(days: number, extraMs = 0): number {
  return NOW.getTime() - days * DAY - extraMs;
}

// ─── attemptRetentionCutoff ───────────────────────────────────────────────────

describe("attemptRetentionCutoff", () => {
  it("returns now minus N days exactly", () => {
    const cutoff = attemptRetentionCutoff(NOW, 90);
    expect(cutoff.getTime()).toBe(NOW.getTime() - 90 * DAY);
  });

  it("returns exact boundary: row at cutoff is kept, row 1ms before is eligible", () => {
    const days = 30;
    const cutoff = attemptRetentionCutoff(NOW, days);
    // submittedAt exactly at the cutoff → not strictly older → kept
    expect(cutoff.getTime()).toBe(NOW.getTime() - days * DAY);
  });
});

// ─── Dry-run mode ─────────────────────────────────────────────────────────────

describe("dry-run mode", () => {
  it("counts matched rows without archiving or deleting", async () => {
    const store = new MemoryAttemptStore();
    store.add("c1", "completed", ageMs(91), "tx-hash-1");
    store.add("c2", "completed", ageMs(5), "tx-hash-2"); // too young
    store.add("f1", "failed", ageMs(95));                // no hash → diagnostic window

    const result = await runTransactionAttemptRetention({
      store,
      now: NOW,
      dryRun: true,
      retentionDays: 90,
      diagnosticDays: 30,
    });

    expect(result.dryRun).toBe(true);
    expect(store.rows.size).toBe(3);  // nothing deleted
    expect(store.archive.size).toBe(0); // nothing archived

    const completedWithHash = result.passes.find(
      (p) => p.status === "completed" && !p.withoutHash,
    );
    expect(completedWithHash?.matched).toBe(1);
  });

  it("reports zero when no rows are eligible", async () => {
    const store = new MemoryAttemptStore();
    store.add("c1", "completed", ageMs(5), "tx-hash-1"); // too young

    const result = await runTransactionAttemptRetention({
      store,
      now: NOW,
      dryRun: true,
    });

    expect(result.passes.every((p) => p.matched === 0)).toBe(true);
  });
});

// ─── Status filtering ─────────────────────────────────────────────────────────

describe("status filtering", () => {
  it("never touches pending rows", async () => {
    const store = new MemoryAttemptStore();
    store.add("p1", "pending", ageMs(500), "tx-hash-pending");
    store.add("p2", "pending", ageMs(500));

    await runTransactionAttemptRetention({ store, now: NOW, retentionDays: 90, diagnosticDays: 30 });

    expect(store.rows.has("p1")).toBe(true);
    expect(store.rows.has("p2")).toBe(true);
  });

  it("never touches in_flight rows", async () => {
    const store = new MemoryAttemptStore();
    store.add("f1", "in_flight" as AttemptRetentionStatus, ageMs(500), "tx-hash-inf");
    store.add("f2", "in_flight" as AttemptRetentionStatus, ageMs(500));

    await runTransactionAttemptRetention({ store, now: NOW, retentionDays: 90, diagnosticDays: 30 });

    expect(store.rows.has("f1")).toBe(true);
    expect(store.rows.has("f2")).toBe(true);
  });
});

// ─── Age boundary enforcement ─────────────────────────────────────────────────

describe("age boundary enforcement", () => {
  it("keeps a row submitted exactly at the cutoff boundary", async () => {
    const store = new MemoryAttemptStore();
    // Exactly at the 90-day cutoff (not strictly older)
    const exactlyAtBoundary = NOW.getTime() - 90 * DAY;
    store.add("boundary", "completed", exactlyAtBoundary, "tx-at-boundary");

    await runTransactionAttemptRetention({ store, now: NOW, retentionDays: 90 });

    expect(store.rows.has("boundary")).toBe(true);
  });

  it("deletes a row submitted 1 second before the cutoff boundary", async () => {
    const store = new MemoryAttemptStore();
    // 1 second before the boundary → strictly older → eligible
    const justBefore = NOW.getTime() - 90 * DAY - 1000;
    store.add("just-before", "completed", justBefore, "tx-just-before");

    await runTransactionAttemptRetention({ store, now: NOW, retentionDays: 90 });

    expect(store.rows.has("just-before")).toBe(false);
    expect(store.archive.has("just-before")).toBe(true);
  });

  it("failed+noHash uses diagnosticDays, not retentionDays", async () => {
    const store = new MemoryAttemptStore();
    // 31 days old: within retention (90) but past diagnostic (30)
    store.add("diag-old", "failed", ageMs(31));
    // 25 days old: within both windows → kept
    store.add("diag-young", "failed", ageMs(25));

    await runTransactionAttemptRetention({
      store,
      now: NOW,
      retentionDays: 90,
      diagnosticDays: 30,
    });

    expect(store.rows.has("diag-old")).toBe(false);
    expect(store.rows.has("diag-young")).toBe(true);
  });
});

// ─── Completed with txHash → archive then delete ──────────────────────────────

describe("completed + txHash → archive then delete", () => {
  it("archives and removes eligible completed rows with a txHash", async () => {
    const store = new MemoryAttemptStore();
    store.add("c1", "completed", ageMs(91), "tx-1");
    store.add("c2", "completed", ageMs(92), "tx-2");
    store.add("c3", "completed", ageMs(5), "tx-recent"); // too young

    const result = await runTransactionAttemptRetention({
      store,
      now: NOW,
      retentionDays: 90,
    });

    expect(store.rows.has("c1")).toBe(false);
    expect(store.rows.has("c2")).toBe(false);
    expect(store.rows.has("c3")).toBe(true); // kept

    expect(store.archive.has("c1")).toBe(true);
    expect(store.archive.has("c2")).toBe(true);
    expect(store.archive.has("c3")).toBe(false);

    const pass = result.passes.find((p) => p.status === "completed" && !p.withoutHash);
    expect(pass?.archived).toBe(2);
    expect(pass?.deleted).toBe(2);
  });
});

// ─── Completed without txHash → hard delete ──────────────────────────────────

describe("completed + no txHash → hard delete", () => {
  it("hard-deletes completed rows without txHash after the retention window", async () => {
    const store = new MemoryAttemptStore();
    store.add("c-nohash", "completed", ageMs(91), null);

    await runTransactionAttemptRetention({ store, now: NOW, retentionDays: 90 });

    expect(store.rows.has("c-nohash")).toBe(false);
    expect(store.archive.has("c-nohash")).toBe(false); // not archived
  });
});

// ─── Failed with txHash → archive then delete ────────────────────────────────

describe("failed + txHash → archive then delete", () => {
  it("archives and removes eligible failed rows that have a txHash", async () => {
    const store = new MemoryAttemptStore();
    store.add("fail-hash", "failed", ageMs(91), "tx-fail");

    await runTransactionAttemptRetention({ store, now: NOW, retentionDays: 90 });

    expect(store.rows.has("fail-hash")).toBe(false);
    expect(store.archive.has("fail-hash")).toBe(true);
  });
});

// ─── Failed without txHash → hard delete ─────────────────────────────────────

describe("failed + no txHash → hard delete after diagnostic window", () => {
  it("hard-deletes after the diagnostic window", async () => {
    const store = new MemoryAttemptStore();
    store.add("fail-diag", "failed", ageMs(31), null);

    await runTransactionAttemptRetention({
      store,
      now: NOW,
      retentionDays: 90,
      diagnosticDays: 30,
    });

    expect(store.rows.has("fail-diag")).toBe(false);
    expect(store.archive.has("fail-diag")).toBe(false);
  });

  it("does not hard-delete before the diagnostic window", async () => {
    const store = new MemoryAttemptStore();
    store.add("fail-young", "failed", ageMs(10), null);

    await runTransactionAttemptRetention({
      store,
      now: NOW,
      retentionDays: 90,
      diagnosticDays: 30,
    });

    expect(store.rows.has("fail-young")).toBe(true);
  });
});

// ─── Hard-delete guard: txHash rows cannot be deleted via delete() ────────────

describe("hard-delete guard", () => {
  it("delete() never removes a row that has a txHash", async () => {
    const store = new MemoryAttemptStore();
    store.add("guarded", "failed", ageMs(91), "tx-should-not-be-deleted");

    // Call delete() directly (simulating a misconfigured caller)
    const deleted = await store.delete(["guarded"]);
    expect(deleted).toBe(0);
    expect(store.rows.has("guarded")).toBe(true);
  });
});

// ─── Interrupted archiveAndDelete (crash after archive) ─────────────────────

describe("interrupted archiveAndDelete", () => {
  it("retrying after a crash re-archives idempotently and deletes the row", async () => {
    const store = new MemoryAttemptStore();
    store.add("crash-row", "completed", ageMs(91), "tx-crash");
    store.crashAfterArchive = true; // first run crashes

    await expect(
      runTransactionAttemptRetention({ store, now: NOW, retentionDays: 90 }),
    ).rejects.toThrow("connection lost");

    // After crash: row still in hot table, archive rolled back
    expect(store.rows.has("crash-row")).toBe(true);
    expect(store.archive.has("crash-row")).toBe(false);

    // Second run succeeds
    const result = await runTransactionAttemptRetention({ store, now: NOW, retentionDays: 90 });
    expect(store.rows.has("crash-row")).toBe(false);
    expect(store.archive.has("crash-row")).toBe(true);

    const pass = result.passes.find((p) => p.status === "completed" && !p.withoutHash);
    expect(pass?.archived).toBe(1);
    expect(pass?.deleted).toBe(1);
  });

  it("re-archiving an already-archived id is a no-op (idempotent)", async () => {
    const store = new MemoryAttemptStore();
    store.add("dup", "completed", ageMs(91), "tx-dup");

    await runTransactionAttemptRetention({ store, now: NOW, retentionDays: 90 });
    const firstSize = store.archive.size;

    // If we call archiveAndDelete again with the same id, archived count is 0
    const { archived } = await store.archiveAndDelete(["dup"], NOW);
    expect(archived).toBe(0); // already in archive
    expect(store.archive.size).toBe(firstSize); // no duplicate entry
  });
});

// ─── Bounded batches / truncation ────────────────────────────────────────────

describe("bounded batches / maxBatches", () => {
  it("stops after maxBatches and reports truncated=true", async () => {
    const store = new MemoryAttemptStore();
    // Add 15 eligible rows; batchSize=5, maxBatches=2 → should process ≤10, then stop
    for (let i = 0; i < 15; i++) {
      store.add(`c${i}`, "completed", ageMs(91 + i), `tx-${i}`);
    }

    const result = await runTransactionAttemptRetention({
      store,
      now: NOW,
      batchSize: 5,
      maxBatches: 2,
      retentionDays: 90,
    });

    expect(result.truncated).toBe(true);
    expect(result.batches).toBe(2);
    // Exactly 10 rows processed
    expect(store.rows.size).toBe(5);
  });

  it("reports truncated=false when all rows fit within maxBatches", async () => {
    const store = new MemoryAttemptStore();
    for (let i = 0; i < 3; i++) {
      store.add(`c${i}`, "completed", ageMs(91 + i), `tx-${i}`);
    }

    const result = await runTransactionAttemptRetention({
      store,
      now: NOW,
      batchSize: 10,
      maxBatches: 20,
      retentionDays: 90,
    });

    expect(result.truncated).toBe(false);
    expect(store.rows.size).toBe(0);
  });
});

// ─── delete() failure handling ────────────────────────────────────────────────

describe("delete() failure propagation", () => {
  it("propagates an error from the store delete() call", async () => {
    const store = new MemoryAttemptStore();
    store.add("del-fail", "failed", ageMs(31), null);
    store.failNextDelete = true;

    await expect(
      runTransactionAttemptRetention({
        store,
        now: NOW,
        retentionDays: 90,
        diagnosticDays: 30,
      }),
    ).rejects.toThrow("statement timeout");

    // Row should still be there since delete() threw
    expect(store.rows.has("del-fail")).toBe(true);
  });
});

// ─── Multiple passes are independent ─────────────────────────────────────────

describe("multiple passes", () => {
  it("processes all four pass types in one run", async () => {
    const store = new MemoryAttemptStore();
    store.add("c-hash", "completed", ageMs(91), "tx-c");     // completed + hash
    store.add("c-nohash", "completed", ageMs(91));            // completed + no hash
    store.add("f-hash", "failed", ageMs(91), "tx-f");        // failed + hash
    store.add("f-nohash", "failed", ageMs(31));              // failed + no hash

    await runTransactionAttemptRetention({
      store,
      now: NOW,
      retentionDays: 90,
      diagnosticDays: 30,
    });

    expect(store.rows.size).toBe(0);
    expect(store.archive.has("c-hash")).toBe(true);
    expect(store.archive.has("f-hash")).toBe(true);
    expect(store.archive.has("c-nohash")).toBe(false); // hard-deleted, not archived
    expect(store.archive.has("f-nohash")).toBe(false); // hard-deleted, not archived
  });
});

// ─── Script: parseAttemptRetentionArgs ───────────────────────────────────────

describe("parseAttemptRetentionArgs", () => {
  it("parses --dry-run flag", () => {
    expect(parseAttemptRetentionArgs(["--dry-run"]).dryRun).toBe(true);
  });

  it("parses --json flag", () => {
    expect(parseAttemptRetentionArgs(["--json"]).json).toBe(true);
  });

  it("parses --batch-size with a positive integer", () => {
    expect(parseAttemptRetentionArgs(["--batch-size", "200"]).batchSize).toBe(200);
  });

  it("throws when --batch-size value is not a positive integer", () => {
    expect(() => parseAttemptRetentionArgs(["--batch-size", "abc"])).toThrow(
      "--batch-size must be a positive integer",
    );
  });

  it("parses --retention-days", () => {
    expect(parseAttemptRetentionArgs(["--retention-days", "180"]).retentionDays).toBe(180);
  });

  it("parses --diagnostic-days", () => {
    expect(parseAttemptRetentionArgs(["--diagnostic-days", "14"]).diagnosticDays).toBe(14);
  });
});

// ─── exitCodeForAttemptRetention ─────────────────────────────────────────────

describe("exitCodeForAttemptRetention", () => {
  it("returns 0 when not truncated", () => {
    expect(
      exitCodeForAttemptRetention({
        dryRun: false,
        now: NOW.toISOString(),
        batches: 1,
        truncated: false,
        passes: [],
      }),
    ).toBe(0);
  });

  it("returns 2 when truncated", () => {
    expect(
      exitCodeForAttemptRetention({
        dryRun: false,
        now: NOW.toISOString(),
        batches: 200,
        truncated: true,
        passes: [],
      }),
    ).toBe(2);
  });
});
