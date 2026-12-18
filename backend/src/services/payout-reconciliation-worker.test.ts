import { describe, expect, it, vi } from "vitest";
import type { DataSource } from "typeorm";
import { AuditLog } from "../entities/AuditLog.js";
import { TransactionAttempt } from "../entities/TransactionAttempt.js";
import {
  DEFAULT_PAYOUT_RECONCILER_CONFIG,
  PAYOUT_RECONCILER_ACTOR,
  PayoutReconciliationWorker,
  computeBackoffMs,
  loadPayoutReconcilerConfig,
  type PayoutAttemptLeaseStore,
  type PayoutReconcilerConfig,
} from "./payout-reconciliation-worker.js";
import { SUBMISSION_EXPIRY_MS, verifyPayoutAuditTrail } from "./transaction-recovery.js";

const NETWORK = "Test SDF Network ; September 2015";
const T0 = 1_800_000_000_000;

/**
 * In-memory stand-in for `transaction_attempts` + `audit_log`. The lease store
 * mirrors the Postgres semantics: a claim is atomic (JS runs it without
 * interleaving), skips rows under a live lease or not yet due, and a release
 * only applies while the caller still owns the lease.
 */
function createDb() {
  const rows: TransactionAttempt[] = [];
  const audit: Array<Partial<AuditLog>> = [];
  const matches = (row: TransactionAttempt, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => row[key as keyof TransactionAttempt] === value);

  const attemptRepo = {
    findOneBy: async (where: Record<string, unknown>) => {
      const row = rows.find((candidate) => matches(candidate, where));
      return row ? { ...row } : null;
    },
    update: async (where: Record<string, unknown>, patch: Partial<TransactionAttempt>) => {
      let affected = 0;
      for (const row of rows) {
        if (matches(row, where)) {
          Object.assign(row, patch);
          affected += 1;
        }
      }
      return { affected };
    },
  };
  const auditRepo = {
    insert: async (values: Partial<AuditLog>) => {
      audit.push(values);
    },
  };
  const getRepository = (entity: unknown) => (entity === AuditLog ? auditRepo : attemptRepo);
  const dataSource = {
    getRepository,
    transaction: async (work: (manager: unknown) => Promise<unknown>) => work({ getRepository }),
  } as unknown as DataSource;

  const claimLog: Array<{ owner: string; ids: string[] }> = [];
  const store: PayoutAttemptLeaseStore = {
    async claim({ owner, now, limit, leaseMs }) {
      const due = rows
        .filter(
          (row) =>
            row.status === "pending" &&
            (row.leaseExpiresAt === null || row.leaseExpiresAt <= now) &&
            (row.nextCheckAt === null || row.nextCheckAt <= now),
        )
        .sort((a, b) => (a.nextCheckAt ?? 0) - (b.nextCheckAt ?? 0) || a.submittedAt - b.submittedAt)
        .slice(0, limit);
      for (const row of due) {
        row.leaseOwner = owner;
        row.leaseExpiresAt = now + leaseMs;
      }
      claimLog.push({ owner, ids: due.map((row) => row.id) });
      return due.map((row) => ({ ...row }));
    },
    async release(id, owner, update) {
      const row = rows.find((candidate) => candidate.id === id && candidate.leaseOwner === owner);
      if (row) Object.assign(row, update, { leaseOwner: null, leaseExpiresAt: null });
    },
  };

  function seed(count: number, overrides: Partial<TransactionAttempt> = {}) {
    const start = rows.length;
    for (let i = 0; i < count; i += 1) {
      const index = start + i;
      rows.push({
        id: `attempt-${index}`,
        txHash: index.toString(16).padStart(64, "0"),
        projectId: "project_1",
        sourceAccount: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        networkPassphrase: NETWORK,
        submittedAt: T0,
        status: "pending",
        failureCode: null,
        failureLedger: null,
        lastCheckedAt: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        nextCheckAt: null,
        checkFailures: 0,
        ...overrides,
      });
    }
  }

  return { rows, audit, dataSource, store, seed, claimLog };
}

const silentLogger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function config(overrides: Partial<PayoutReconcilerConfig> = {}): PayoutReconcilerConfig {
  return {
    ...DEFAULT_PAYOUT_RECONCILER_CONFIG,
    intervalMs: 1_000,
    batchSize: 10,
    concurrency: 3,
    leaseMs: 60_000,
    rpcBudgetPerTick: 100,
    recheckIntervalMs: 5_000,
    backoffBaseMs: 1_000,
    backoffMaxMs: 60_000,
    ...overrides,
  };
}

function worker(
  db: ReturnType<typeof createDb>,
  getTransaction: (txHash: string) => Promise<{ status: string; ledger?: number }>,
  options: { now?: () => number; workerId?: string; config?: Partial<PayoutReconcilerConfig> } = {},
) {
  return new PayoutReconciliationWorker(
    {
      dataSource: db.dataSource,
      store: db.store,
      getTransaction,
      networkPassphrase: NETWORK,
      logger: silentLogger,
      now: options.now ?? (() => T0 + 1_000),
      workerId: options.workerId ?? "worker-a",
    },
    config(options.config),
  );
}

describe("loadPayoutReconcilerConfig", () => {
  it("uses defaults and ignores invalid numbers", () => {
    const loaded = loadPayoutReconcilerConfig({
      PAYOUT_RECONCILER_BATCH_SIZE: "7",
      PAYOUT_RECONCILER_CONCURRENCY: "0",
      PAYOUT_RECONCILER_INTERVAL_MS: "abc",
    });
    expect(loaded.enabled).toBe(true);
    expect(loaded.batchSize).toBe(7);
    expect(loaded.concurrency).toBe(DEFAULT_PAYOUT_RECONCILER_CONFIG.concurrency);
    expect(loaded.intervalMs).toBe(DEFAULT_PAYOUT_RECONCILER_CONFIG.intervalMs);
    expect(loadPayoutReconcilerConfig({ PAYOUT_RECONCILER_ENABLED: "false" }).enabled).toBe(false);
  });
});

describe("computeBackoffMs", () => {
  it("doubles per failure up to the cap", () => {
    expect([1, 2, 3, 4, 10].map((n) => computeBackoffMs(n, 1_000, 5_000))).toEqual([
      1_000, 2_000, 4_000, 5_000, 5_000,
    ]);
  });
});

describe("PayoutReconciliationWorker (#1734)", () => {
  it("advances a late success to completed with an audit row from the worker", async () => {
    const db = createDb();
    db.seed(1);
    const summary = await worker(db, async () => ({ status: "SUCCESS", ledger: 99 }), {
      // Well past the submission window: success must still win.
      now: () => T0 + SUBMISSION_EXPIRY_MS * 3,
    }).tick();

    expect(summary).toMatchObject({ claimed: 1, checked: 1, completed: 1 });
    expect(db.rows[0]).toMatchObject({
      status: "completed",
      leaseOwner: null,
      leaseExpiresAt: null,
      nextCheckAt: null,
      checkFailures: 0,
    });
    expect(db.audit).toHaveLength(1);
    expect(db.audit[0]).toMatchObject({ actor: PAYOUT_RECONCILER_ACTOR });
  });

  it("expires a stale pending attempt the network never saw", async () => {
    const db = createDb();
    db.seed(1);
    await worker(db, async () => ({ status: "NOT_FOUND" }), {
      now: () => T0 + SUBMISSION_EXPIRY_MS + 1,
    }).tick();
    expect(db.rows[0]).toMatchObject({ status: "failed", failureCode: "transaction_expired" });
  });

  it("keeps a fresh not-found attempt pending and schedules a re-check", async () => {
    const db = createDb();
    db.seed(1);
    const summary = await worker(db, async () => ({ status: "NOT_FOUND" })).tick();
    expect(summary.stillPending).toBe(1);
    expect(db.rows[0]).toMatchObject({ status: "pending", nextCheckAt: T0 + 1_000 + 5_000 });
    expect(db.audit).toHaveLength(0);
  });

  it("records on-chain failures", async () => {
    const db = createDb();
    db.seed(1);
    await worker(db, async () => ({ status: "FAILED", ledger: 12 })).tick();
    expect(db.rows[0]).toMatchObject({ status: "failed", failureCode: "transaction_failed", failureLedger: 12 });
  });

  it("never touches completed or failed attempts", async () => {
    const db = createDb();
    db.seed(1, { status: "completed" });
    db.seed(1, { status: "failed", failureCode: "transaction_failed" });
    const getTransaction = vi.fn(async () => ({ status: "FAILED" }));
    const summary = await worker(db, getTransaction).tick();
    expect(summary.claimed).toBe(0);
    expect(getTransaction).not.toHaveBeenCalled();
    expect(db.rows.map((row) => row.status)).toEqual(["completed", "failed"]);
  });

  it("processes bounded batches with bounded concurrency", async () => {
    const db = createDb();
    db.seed(12);
    let inFlight = 0;
    let peak = 0;
    const getTransaction = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { status: "SUCCESS" };
    };
    const summary = await worker(db, getTransaction, { config: { batchSize: 5, concurrency: 2 } }).tick();
    expect(summary.claimed).toBe(5);
    expect(peak).toBeLessThanOrEqual(2);
    expect(db.rows.filter((row) => row.status === "completed")).toHaveLength(5);
  });

  it("never lets concurrent workers check the same attempt", async () => {
    const db = createDb();
    db.seed(20);
    const calls = new Map<string, number>();
    const getTransaction = async (txHash: string) => {
      calls.set(txHash, (calls.get(txHash) ?? 0) + 1);
      await new Promise((resolve) => setTimeout(resolve, 2));
      return { status: "SUCCESS" };
    };
    const workers = ["w1", "w2", "w3"].map((id) =>
      worker(db, getTransaction, { workerId: id, config: { batchSize: 4 } }),
    );

    for (let round = 0; round < 3; round += 1) {
      await Promise.all(workers.map((w) => w.tick()));
    }

    expect([...calls.values()].every((count) => count === 1)).toBe(true);
    expect(db.rows.every((row) => row.status === "completed")).toBe(true);
    const claimedIds = db.claimLog.flatMap((entry) => entry.ids);
    expect(new Set(claimedIds).size).toBe(claimedIds.length);
    for (const row of db.rows) {
      const trail = db.audit.filter((entry) => (entry.payload as { attemptId?: string })?.attemptId === row.id);
      expect(trail).toHaveLength(1);
    }
  });

  it("backs off an attempt and pauses the network during an RPC outage", async () => {
    const db = createDb();
    db.seed(3);
    const getTransaction = vi.fn(async () => {
      throw new Error("rpc unavailable");
    });
    const w = worker(db, getTransaction, { config: { concurrency: 1 } });
    const summary = await w.tick();

    // First failure pauses the network: the other two are deferred, not hammered.
    expect(getTransaction).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ rpcErrors: 1, deferred: 2 });
    const failedRow = db.rows.find((row) => row.checkFailures === 1)!;
    expect(failedRow).toMatchObject({ status: "pending", nextCheckAt: T0 + 1_000 + 1_000, leaseOwner: null });
    expect(db.rows.filter((row) => row.checkFailures === 0 && row.nextCheckAt === null)).toHaveLength(2);
    expect(db.audit).toHaveLength(0);
  });

  it("recovers after an outage and resets the failure count", async () => {
    const db = createDb();
    db.seed(1, { checkFailures: 3, nextCheckAt: T0 });
    await worker(db, async () => ({ status: "SUCCESS" })).tick();
    expect(db.rows[0]).toMatchObject({ status: "completed", checkFailures: 0 });
  });

  it("spends at most the per-network RPC budget per tick", async () => {
    const db = createDb();
    db.seed(6);
    const getTransaction = vi.fn(async () => ({ status: "NOT_FOUND" }));
    const summary = await worker(db, getTransaction, { config: { rpcBudgetPerTick: 2 } }).tick();
    expect(getTransaction).toHaveBeenCalledTimes(2);
    expect(summary).toMatchObject({ checked: 2, deferred: 4 });
  });

  it("skips attempts from a network this instance is not configured for", async () => {
    const db = createDb();
    db.seed(1, { networkPassphrase: "Public Global Stellar Network ; September 2015" });
    const getTransaction = vi.fn();
    const summary = await worker(db, getTransaction).tick();
    expect(getTransaction).not.toHaveBeenCalled();
    expect(summary.unsupportedNetwork).toBe(1);
    expect(db.rows[0]).toMatchObject({ status: "pending", leaseOwner: null });
    expect(db.rows[0].nextCheckAt).toBeGreaterThan(T0);
  });

  it("restarts safely: a crashed worker's lease expires and another worker finishes the row", async () => {
    const db = createDb();
    db.seed(1);
    // Worker A claims and "crashes" (never releases).
    await db.store.claim({ owner: "crashed", now: T0, limit: 10, leaseMs: 60_000 });

    const getTransaction = vi.fn(async () => ({ status: "SUCCESS" }));
    const during = await worker(db, getTransaction, { now: () => T0 + 30_000, workerId: "b" }).tick();
    expect(during.claimed).toBe(0);

    const after = await worker(db, getTransaction, { now: () => T0 + 60_000, workerId: "b" }).tick();
    expect(after.completed).toBe(1);
    expect(db.rows[0].leaseOwner).toBeNull();
    const trail = db.audit.map((row) => ({ requestId: row.requestId ?? "x", payload: row.payload }));
    expect(
      verifyPayoutAuditTrail(
        [
          {
            requestId: "registration",
            payload: { previousStatus: null, nextStatus: "pending" },
          },
          ...trail,
        ],
        "completed",
      ).complete,
    ).toBe(true);
  });

  it("does not move an attempt another writer already completed", async () => {
    const db = createDb();
    db.seed(1);
    const getTransaction = async () => {
      // The on-demand route completes it while the worker's RPC call runs.
      db.rows[0].status = "completed";
      return { status: "FAILED", ledger: 5 };
    };
    await worker(db, getTransaction).tick();
    expect(db.rows[0].status).toBe("completed");
    expect(db.audit).toHaveLength(0);
  });

  it("stops gracefully: in-flight checks finish and unstarted claims are released", async () => {
    const db = createDb();
    db.seed(4);
    let releaseCall: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseCall = resolve;
    });
    const getTransaction = vi.fn(async () => {
      await gate;
      return { status: "SUCCESS" };
    });
    const w = worker(db, getTransaction, { config: { concurrency: 1 } });
    const ticking = w.tick();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const stopping = w.stop();
    releaseCall();
    await stopping;
    const summary = await ticking;

    expect(getTransaction).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ claimed: 4, completed: 1, deferred: 3 });
    expect(db.rows.every((row) => row.leaseOwner === null)).toBe(true);
    expect(db.rows.filter((row) => row.status === "pending")).toHaveLength(3);
    // A stopped worker does no further work.
    expect((await w.tick()).claimed).toBe(0);
  });

  it("schedules ticks while started and stops cleanly", async () => {
    vi.useFakeTimers();
    try {
      const db = createDb();
      db.seed(1);
      const getTransaction = vi.fn(async () => ({ status: "NOT_FOUND" }));
      const w = worker(db, getTransaction, { now: () => Date.now() });
      w.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(getTransaction).toHaveBeenCalledTimes(1);
      expect(w.getStatus().running).toBe(true);
      await w.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(getTransaction).toHaveBeenCalledTimes(1);
      expect(w.getStatus().running).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start when disabled", async () => {
    vi.useFakeTimers();
    try {
      const db = createDb();
      db.seed(1);
      const getTransaction = vi.fn();
      const w = worker(db, getTransaction, { config: { enabled: false } });
      w.start();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(getTransaction).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
