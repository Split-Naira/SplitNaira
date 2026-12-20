/**
 * Issue #1734: scheduled worker for unattended payout-attempt reconciliation.
 *
 * Recovery used to happen only when a user came back and polled
 * `GET /transactions/recovery/attempts/:txHash`. An attempt whose submitter
 * never returned stayed `pending` forever. This worker advances those rows on
 * a schedule, using the same rules as the on-demand path:
 *
 * - Each tick claims a bounded batch of due `pending` attempts with a lease
 *   (`FOR UPDATE SKIP LOCKED` + `leaseOwner`/`leaseExpiresAt`), so any number
 *   of API instances can run the worker without checking the same row twice.
 *   A crashed worker's leases simply expire and the rows are picked up again.
 * - Each claimed row is checked against Soroban RPC, with at most
 *   `concurrency` calls in flight and at most `rpcBudgetPerTick` calls per
 *   network per tick.
 * - Outcomes go through `updatePayoutAttemptFromObservation`, which applies
 *   the transition validator and writes the audit row in one transaction.
 *   `completed` is terminal there, and only `pending` rows are claimed, so a
 *   completed payout can never move backwards.
 * - RPC failures back off exponentially per attempt (`checkFailures`,
 *   `nextCheckAt`) and pause the whole network for the rest of the tick.
 * - `stop()` stops scheduling, lets in-flight checks finish, and releases
 *   leases on rows that were claimed but not yet checked.
 */
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { In, type DataSource } from "typeorm";
import { TransactionAttempt } from "../entities/TransactionAttempt.js";
import {
  PAYOUT_SYSTEM_IP_HASH,
  updatePayoutAttemptFromObservation,
  type RecoveryObservation,
} from "./transaction-recovery.js";

/** Audit actor for transitions made by the scheduled worker. */
export const PAYOUT_RECONCILER_ACTOR = "system:payout-reconciler";

export interface PayoutReconcilerConfig {
  enabled: boolean;
  /** Delay between the end of one tick and the start of the next. */
  intervalMs: number;
  /** Max attempts claimed per tick. */
  batchSize: number;
  /** Max RPC checks in flight at once. */
  concurrency: number;
  /** How long a claim is held before another worker may take the row. */
  leaseMs: number;
  /** Max RPC calls per network per tick. */
  rpcBudgetPerTick: number;
  /** Delay before re-checking an attempt that is still pending. */
  recheckIntervalMs: number;
  /** First retry delay after an RPC failure; doubles per consecutive failure. */
  backoffBaseMs: number;
  /** Ceiling for the per-attempt and per-network backoff. */
  backoffMaxMs: number;
}

export const DEFAULT_PAYOUT_RECONCILER_CONFIG: Readonly<PayoutReconcilerConfig> = Object.freeze({
  enabled: true,
  intervalMs: 30_000,
  batchSize: 25,
  concurrency: 4,
  leaseMs: 120_000,
  rpcBudgetPerTick: 50,
  recheckIntervalMs: 30_000,
  backoffBaseMs: 30_000,
  backoffMaxMs: 15 * 60_000,
});

const ENV_KEYS: Record<Exclude<keyof PayoutReconcilerConfig, "enabled">, string> = {
  intervalMs: "PAYOUT_RECONCILER_INTERVAL_MS",
  batchSize: "PAYOUT_RECONCILER_BATCH_SIZE",
  concurrency: "PAYOUT_RECONCILER_CONCURRENCY",
  leaseMs: "PAYOUT_RECONCILER_LEASE_MS",
  rpcBudgetPerTick: "PAYOUT_RECONCILER_RPC_BUDGET_PER_TICK",
  recheckIntervalMs: "PAYOUT_RECONCILER_RECHECK_INTERVAL_MS",
  backoffBaseMs: "PAYOUT_RECONCILER_BACKOFF_BASE_MS",
  backoffMaxMs: "PAYOUT_RECONCILER_BACKOFF_MAX_MS",
};

/**
 * Reads `PAYOUT_RECONCILER_*` variables. Invalid or non-positive numbers fall
 * back to the default rather than producing a worker that spins or stalls.
 */
export function loadPayoutReconcilerConfig(
  env: NodeJS.ProcessEnv = process.env,
): PayoutReconcilerConfig {
  const config: PayoutReconcilerConfig = { ...DEFAULT_PAYOUT_RECONCILER_CONFIG };
  config.enabled = (env.PAYOUT_RECONCILER_ENABLED ?? "true").toLowerCase() !== "false";
  for (const [key, envKey] of Object.entries(ENV_KEYS) as Array<[keyof typeof ENV_KEYS, string]>) {
    const raw = env[envKey];
    if (raw === undefined || raw.trim() === "") continue;
    const value = Number(raw);
    if (Number.isInteger(value) && value > 0) config[key] = value;
  }
  return config;
}

/** Exponential backoff: base, 2×base, 4×base … capped at max. */
export function computeBackoffMs(failures: number, baseMs: number, maxMs: number): number {
  const exponent = Math.max(0, Math.min(failures - 1, 30));
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

// ─── Lease store ──────────────────────────────────────────────────────────────

export interface ClaimRequest {
  owner: string;
  now: number;
  limit: number;
  leaseMs: number;
}

export interface ReleaseUpdate {
  nextCheckAt: number | null;
  checkFailures: number;
}

/** Coordination boundary between workers; Postgres in production. */
export interface PayoutAttemptLeaseStore {
  /** Atomically leases up to `limit` due pending attempts to `owner`. */
  claim(request: ClaimRequest): Promise<TransactionAttempt[]>;
  /** Clears `owner`'s lease and records scheduling state. No-op if the lease moved on. */
  release(id: string, owner: string, update: ReleaseUpdate): Promise<void>;
}

/**
 * Postgres lease store. `FOR UPDATE SKIP LOCKED` makes concurrent claims skip
 * rows another worker is claiming right now, and the lease columns keep them
 * excluded while the RPC check runs outside any database transaction.
 */
export function createPostgresLeaseStore(dataSource: DataSource): PayoutAttemptLeaseStore {
  return {
    async claim({ owner, now, limit, leaseMs }) {
      return dataSource.transaction(async (manager) => {
        const rows: Array<{ id: string }> = await manager.query(
          `SELECT "id" FROM "transaction_attempts"
            WHERE "status" = 'pending'
              AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" <= $1)
              AND ("nextCheckAt" IS NULL OR "nextCheckAt" <= $1)
            ORDER BY "nextCheckAt" ASC NULLS FIRST, "submittedAt" ASC
            LIMIT $2
            FOR UPDATE SKIP LOCKED`,
          [now, limit],
        );
        const ids = rows.map((row) => row.id);
        if (ids.length === 0) return [];
        const attempts = manager.getRepository(TransactionAttempt);
        await attempts.update({ id: In(ids) }, { leaseOwner: owner, leaseExpiresAt: now + leaseMs });
        return attempts.findBy({ id: In(ids) });
      });
    },
    async release(id, owner, update) {
      await dataSource
        .getRepository(TransactionAttempt)
        .update({ id, leaseOwner: owner }, { ...update, leaseOwner: null, leaseExpiresAt: null });
    },
  };
}

// ─── Worker ──────────────────────────────────────────────────────────────────

export interface ReconcilerLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface PayoutReconcilerDeps {
  dataSource: DataSource;
  store: PayoutAttemptLeaseStore;
  /** Fetches the authoritative status of one transaction. */
  getTransaction: (txHash: string) => Promise<{ status: string; ledger?: number }>;
  /** The network the RPC client is configured for; other networks are skipped. */
  networkPassphrase: string;
  logger: ReconcilerLogger;
  now?: () => number;
  workerId?: string;
}

export interface TickSummary {
  claimed: number;
  checked: number;
  completed: number;
  failed: number;
  stillPending: number;
  rpcErrors: number;
  /** Released unchecked: budget spent, network paused, or worker stopping. */
  deferred: number;
  /** Rows for a network this instance cannot query. */
  unsupportedNetwork: number;
}

function emptySummary(): TickSummary {
  return {
    claimed: 0,
    checked: 0,
    completed: 0,
    failed: 0,
    stillPending: 0,
    rpcErrors: 0,
    deferred: 0,
    unsupportedNetwork: 0,
  };
}

export class PayoutReconciliationWorker {
  readonly workerId: string;
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<TickSummary> | null = null;
  private stopping = false;
  private started = false;
  /** Consecutive RPC failures per network across ticks. */
  private readonly networkFailures = new Map<string, number>();
  /** Network-level pause after RPC failures. */
  private readonly networkPausedUntil = new Map<string, number>();
  private lastSummary: TickSummary | null = null;
  private lastTickAt: number | null = null;

  constructor(
    private readonly deps: PayoutReconcilerDeps,
    private readonly config: PayoutReconcilerConfig = { ...DEFAULT_PAYOUT_RECONCILER_CONFIG },
  ) {
    this.now = deps.now ?? Date.now;
    this.workerId = (deps.workerId ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`).slice(0, 64);
  }

  /** Snapshot for health/monitoring. */
  getStatus() {
    return {
      workerId: this.workerId,
      running: this.started && !this.stopping,
      lastTickAt: this.lastTickAt,
      lastSummary: this.lastSummary,
    };
  }

  start(): void {
    if (this.started || !this.config.enabled) return;
    this.started = true;
    this.stopping = false;
    this.deps.logger.info("Payout reconciliation worker started", {
      workerId: this.workerId,
      intervalMs: this.config.intervalMs,
      batchSize: this.config.batchSize,
      concurrency: this.config.concurrency,
    });
    this.schedule(0);
  }

  /**
   * Stops scheduling and waits for the current tick. Rows already being
   * checked finish; rows claimed but not started are released untouched.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.running) {
      await this.running.catch(() => undefined);
    }
    if (this.started) {
      this.started = false;
      this.deps.logger.info("Payout reconciliation worker stopped", { workerId: this.workerId });
    }
  }

  private schedule(delayMs: number): void {
    if (this.stopping) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick()
        .catch((error) => {
          this.deps.logger.error("Payout reconciliation tick failed", {
            workerId: this.workerId,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => this.schedule(this.config.intervalMs));
    }, delayMs);
    this.timer.unref?.();
  }

  /** Runs one bounded reconciliation pass. Never overlaps itself. */
  async tick(): Promise<TickSummary> {
    if (this.running) return this.running;
    this.running = this.runTick().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async runTick(): Promise<TickSummary> {
    const summary = emptySummary();
    if (this.stopping) return summary;

    const tickStart = this.now();
    const claimed = await this.deps.store.claim({
      owner: this.workerId,
      now: tickStart,
      limit: this.config.batchSize,
      leaseMs: this.config.leaseMs,
    });
    summary.claimed = claimed.length;

    const budget = new Map<string, number>();
    const queue = [...claimed];
    const lanes = Array.from({ length: Math.max(1, Math.min(this.config.concurrency, queue.length)) }, async () => {
      for (let attempt = queue.shift(); attempt; attempt = queue.shift()) {
        await this.processAttempt(attempt, budget, summary);
      }
    });
    await Promise.all(lanes);

    this.lastSummary = summary;
    this.lastTickAt = tickStart;
    if (summary.claimed > 0) {
      this.deps.logger.info("Payout reconciliation tick", { workerId: this.workerId, ...summary });
    }
    return summary;
  }

  private async release(attempt: TransactionAttempt, update: ReleaseUpdate): Promise<void> {
    try {
      await this.deps.store.release(attempt.id, this.workerId, update);
    } catch (error) {
      // The lease will expire on its own; the row is not lost.
      this.deps.logger.warn("Failed to release payout attempt lease", {
        workerId: this.workerId,
        attemptId: attempt.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Releases a row exactly as it was claimed, to be retried on a later tick. */
  private defer(attempt: TransactionAttempt, summary: TickSummary): Promise<void> {
    summary.deferred += 1;
    return this.release(attempt, {
      nextCheckAt: attempt.nextCheckAt ?? null,
      checkFailures: attempt.checkFailures ?? 0,
    });
  }

  private async processAttempt(
    attempt: TransactionAttempt,
    budget: Map<string, number>,
    summary: TickSummary,
  ): Promise<void> {
    const network = attempt.networkPassphrase;
    const now = this.now();

    if (this.stopping) return this.defer(attempt, summary);

    if (network !== this.deps.networkPassphrase) {
      summary.unsupportedNetwork += 1;
      this.deps.logger.warn("Skipping payout attempt for an unconfigured network", {
        workerId: this.workerId,
        attemptId: attempt.id,
      });
      return this.release(attempt, {
        nextCheckAt: now + this.config.backoffMaxMs,
        checkFailures: attempt.checkFailures ?? 0,
      });
    }

    if ((this.networkPausedUntil.get(network) ?? 0) > now) {
      return this.defer(attempt, summary);
    }

    const remaining = budget.get(network) ?? this.config.rpcBudgetPerTick;
    if (remaining <= 0) return this.defer(attempt, summary);
    budget.set(network, remaining - 1);

    let observation: RecoveryObservation;
    try {
      const response = await this.deps.getTransaction(attempt.txHash);
      if (response.status !== "NOT_FOUND" && response.status !== "SUCCESS" && response.status !== "FAILED") {
        throw new Error(`Unsupported transaction status: ${response.status}`);
      }
      observation = {
        status: response.status,
        ...(typeof response.ledger === "number" ? { ledger: response.ledger } : {}),
      };
      this.networkFailures.delete(network);
    } catch (error) {
      summary.rpcErrors += 1;
      const failures = (attempt.checkFailures ?? 0) + 1;
      const networkFailures = (this.networkFailures.get(network) ?? 0) + 1;
      this.networkFailures.set(network, networkFailures);
      this.networkPausedUntil.set(
        network,
        this.now() + computeBackoffMs(networkFailures, this.config.backoffBaseMs, this.config.backoffMaxMs),
      );
      this.deps.logger.warn("Payout reconciliation RPC check failed", {
        workerId: this.workerId,
        attemptId: attempt.id,
        failures,
        error: error instanceof Error ? error.message : String(error),
      });
      return this.release(attempt, {
        nextCheckAt:
          this.now() + computeBackoffMs(failures, this.config.backoffBaseMs, this.config.backoffMaxMs),
        checkFailures: failures,
      });
    }

    summary.checked += 1;
    try {
      const updated = await updatePayoutAttemptFromObservation(
        this.deps.dataSource,
        attempt,
        observation,
        this.now(),
        { actor: PAYOUT_RECONCILER_ACTOR, ipHash: PAYOUT_SYSTEM_IP_HASH },
      );
      if (updated.status === "completed") summary.completed += 1;
      else if (updated.status === "failed") summary.failed += 1;
      else summary.stillPending += 1;

      return this.release(attempt, {
        nextCheckAt: updated.status === "pending" ? this.now() + this.config.recheckIntervalMs : null,
        checkFailures: 0,
      });
    } catch (error) {
      // A database failure: leave scheduling as it was and retry later.
      this.deps.logger.error("Failed to apply payout reconciliation result", {
        workerId: this.workerId,
        attemptId: attempt.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return this.defer(attempt, summary);
    }
  }
}
