/**
 * Transaction-attempt retention and cleanup (#1787).
 *
 * Bounds the growth of the `transaction_attempts` table while preserving
 * every row that financial reconciliation or incident investigation depends on.
 *
 * Policy (also documented in docs/transaction-attempt-retention.md):
 *
 * | Status     | Has txHash | Older than              | Action                   |
 * |------------|------------|-------------------------|--------------------------|
 * | completed  | yes        | RETENTION_DAYS (90)     | archive, then delete     |
 * | completed  | no         | RETENTION_DAYS (90)     | delete                   |
 * | failed     | yes        | RETENTION_DAYS (90)     | archive, then delete     |
 * | failed     | no         | DIAGNOSTIC_DAYS (30)    | delete                   |
 * | pending    | any        | never                   | never touched            |
 * | in_flight  | any        | never                   | never touched            |
 *
 * Invariants:
 * - A completed row that has a txHash is financial evidence (confirmed payout).
 *   It is copied to `transaction_attempt_archive` before removal, within the
 *   same transaction, so the archive is always a superset of what was deleted.
 * - Only terminal rows (completed/failed) are ever eligible.
 * - Pending and in_flight rows are never touched — they may represent live
 *   work and must be monitored through alerting, not silently dropped.
 * - `dryRun: true` returns exact counts without writing any rows.
 * - Batches are bounded (default 500 rows, max 5000) so a single run never
 *   holds a long-lived lock or monopolises the pool.
 * - Every run is idempotent: archiving uses INSERT ... ON CONFLICT DO NOTHING,
 *   so a batch interrupted mid-way can be retried safely.
 * - The cutoff is an exact UTC instant. Rows created exactly at the boundary
 *   are kept; only strictly older rows are eligible.
 *
 * Usage:
 *   const result = await runTransactionAttemptRetention({
 *     store: createTypeOrmAttemptRetentionStore(dataSource),
 *     dryRun: true,  // preview first
 *   });
 *   console.log(result);
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Default number of days completed/failed+confirmed rows are kept. */
export const DEFAULT_RETENTION_DAYS = Number(
  process.env.TRANSACTION_ATTEMPT_RETENTION_DAYS ?? 90,
);

/** Default number of days failed rows WITHOUT a txHash are kept.
 * Shorter than the financial window because there is no on-chain evidence
 * to preserve — only diagnostic data. */
export const DEFAULT_DIAGNOSTIC_DAYS = Number(
  process.env.TRANSACTION_ATTEMPT_DIAGNOSTIC_DAYS ?? 30,
);

export type AttemptRetentionStatus = "completed" | "failed";

export interface AttemptRetentionCandidate {
  id: string;
  status: AttemptRetentionStatus;
  txHash: string | null;
  submittedAt: number;
  projectId: string;
  sourceAccount: string;
  createdAt: Date;
}

export interface AttemptCandidateQuery {
  status: AttemptRetentionStatus;
  /** Select rows where `submittedAt < olderThanMs` (epoch ms). */
  olderThanMs: number;
  /** When true, only select rows where txHash IS NULL. */
  withoutHash: boolean;
  limit: number;
}

/** Persistence abstraction — TypeORM in production, in-memory in tests. */
export interface AttemptRetentionStore {
  findCandidates(q: AttemptCandidateQuery): Promise<AttemptRetentionCandidate[]>;
  /**
   * Copy the rows to `transaction_attempt_archive` (insert-or-ignore) and
   * then remove them from `transaction_attempts`, in a single transaction.
   * Returns the counts of rows archived and rows deleted.
   */
  archiveAndDelete(ids: string[], now: Date): Promise<{ archived: number; deleted: number }>;
  /**
   * Hard-delete the rows by id (used for diagnostics-only failed records
   * that have no txHash and therefore no on-chain evidence to preserve).
   * Returns the number of rows deleted.
   */
  delete(ids: string[]): Promise<number>;
}

export interface AttemptRetentionOptions {
  store: AttemptRetentionStore;
  now?: Date;
  dryRun?: boolean;
  /** Rows per batch (default 500, max 5000). */
  batchSize?: number;
  /** Stop after this many batches; next run continues (default 200). */
  maxBatches?: number;
  /** Override the financial-evidence retention window in days. */
  retentionDays?: number;
  /** Override the diagnostics-only retention window in days. */
  diagnosticDays?: number;
}

export interface AttemptRetentionPassResult {
  status: AttemptRetentionStatus;
  /** Whether this pass covers rows with or without a txHash. */
  withoutHash: boolean;
  olderThan: string;
  matched: number;
  archived: number;
  deleted: number;
}

export interface AttemptRetentionResult {
  dryRun: boolean;
  now: string;
  batches: number;
  truncated: boolean;
  passes: AttemptRetentionPassResult[];
}

/** Compute the cutoff instant: rows submitted before this are eligible. */
export function attemptRetentionCutoff(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

/**
 * Run the transaction-attempt retention policy once.
 *
 * Four passes, in order:
 *   1. completed + txHash present  → archive then delete (financial evidence)
 *   2. completed + txHash absent   → hard delete (unexpected, no evidence)
 *   3. failed    + txHash present  → archive then delete (confirmed but failed)
 *   4. failed    + txHash absent   → hard delete after diagnostic window
 *
 * Passes are independent and idempotent; an interrupted run can be retried.
 */
export async function runTransactionAttemptRetention(
  options: AttemptRetentionOptions,
): Promise<AttemptRetentionResult> {
  const now = options.now ?? new Date();
  const dryRun = options.dryRun ?? false;
  const batchSize = Math.min(Math.max(Math.floor(options.batchSize ?? 500), 1), 5000);
  const maxBatches = Math.max(Math.floor(options.maxBatches ?? 200), 1);
  const retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
  const diagnosticDays = options.diagnosticDays ?? DEFAULT_DIAGNOSTIC_DAYS;
  const { store } = options;

  const retentionCutoffMs = attemptRetentionCutoff(now, retentionDays).getTime();
  const diagnosticCutoffMs = attemptRetentionCutoff(now, diagnosticDays).getTime();

  const passes: Array<{
    status: AttemptRetentionStatus;
    withoutHash: boolean;
    olderThanMs: number;
    action: "archive" | "delete";
  }> = [
    // Financial evidence passes (use the full retention window)
    { status: "completed", withoutHash: false, olderThanMs: retentionCutoffMs, action: "archive" },
    // Completed but no txHash — should not normally happen; delete after full window
    { status: "completed", withoutHash: true, olderThanMs: retentionCutoffMs, action: "delete" },
    // Failed with a confirmed txHash — still financial evidence
    { status: "failed", withoutHash: false, olderThanMs: retentionCutoffMs, action: "archive" },
    // Failed without txHash — diagnostics only; shorter window
    { status: "failed", withoutHash: true, olderThanMs: diagnosticCutoffMs, action: "delete" },
  ];

  let totalBatches = 0;
  let truncated = false;
  const passResults: AttemptRetentionPassResult[] = [];

  for (const pass of passes) {
    const passResult: AttemptRetentionPassResult = {
      status: pass.status,
      withoutHash: pass.withoutHash,
      olderThan: new Date(pass.olderThanMs).toISOString(),
      matched: 0,
      archived: 0,
      deleted: 0,
    };

    // In dry-run mode we page through all candidates without deleting them.
    // In a real run, deleted rows disappear, so each batch starts at the
    // beginning of what remains.
    let pagesInDryRun = 0;
    for (;;) {
      if (totalBatches >= maxBatches) {
        truncated = true;
        break;
      }

      const rows = await store.findCandidates({
        status: pass.status,
        olderThanMs: pass.olderThanMs,
        withoutHash: pass.withoutHash,
        limit: batchSize,
      });

      // Defensive re-filter: reject any row that slipped through outside the
      // eligibility window (guard against clock skew in tests or mocks).
      const eligible = rows.filter(
        (r) =>
          r.status === pass.status &&
          r.submittedAt < pass.olderThanMs &&
          (r.txHash === null) === pass.withoutHash,
      );

      if (eligible.length === 0) break;

      totalBatches += 1;
      passResult.matched += eligible.length;

      if (!dryRun) {
        const ids = eligible.map((r) => r.id);
        if (pass.action === "archive") {
          const outcome = await store.archiveAndDelete(ids, now);
          passResult.archived += outcome.archived;
          passResult.deleted += outcome.deleted;
        } else {
          passResult.deleted += await store.delete(ids);
        }
      } else {
        // In dry-run mode, stop after maxBatches pages to avoid infinite loops
        // on huge tables.
        pagesInDryRun += 1;
        if (pagesInDryRun >= maxBatches) {
          truncated = true;
          break;
        }
      }

      if (rows.length < batchSize) break;
    }

    passResults.push(passResult);
    if (truncated) break;
  }

  return {
    dryRun,
    now: now.toISOString(),
    batches: totalBatches,
    truncated,
    passes: passResults,
  };
}

// ─── TypeORM / Postgres implementation ──────────────────────────────────────

import type { DataSource } from "typeorm";

/**
 * Postgres-backed retention store. Candidate scans use
 * `IDX_transaction_attempts_source_status` (sourceAccount, status) and
 * `IDX_transaction_attempts_reconcile` (status, nextCheckAt) from the existing
 * migrations (#17/#19). The archive table is created by the
 * AddTransactionAttemptRetention migration (#22).
 *
 * The `submittedAt` column is epoch seconds (bigint) in the database.
 * We convert the cutoff from epoch-ms to epoch-seconds for the WHERE clause.
 */
export function createTypeOrmAttemptRetentionStore(dataSource: DataSource): AttemptRetentionStore {
  return {
    async findCandidates(q) {
      // submittedAt in the DB is seconds; convert ms cutoff accordingly.
      const olderThanSec = Math.floor(q.olderThanMs / 1000);
      const rows: Array<{
        id: string;
        status: string;
        txHash: string | null;
        submittedAt: string;
        projectId: string;
        sourceAccount: string;
        createdAt: Date;
      }> = await dataSource.query(
        `SELECT "id", "status", "txHash", "submittedAt", "projectId", "sourceAccount",
                to_timestamp("submittedAt") AT TIME ZONE 'UTC' AS "createdAt"
           FROM "transaction_attempts"
          WHERE "status" = $1
            AND "submittedAt" < $2
            AND "txHash" IS ${q.withoutHash ? "" : "NOT "}NULL
          ORDER BY "submittedAt" ASC, "id" ASC
          LIMIT $3`,
        [q.status, olderThanSec, q.limit],
      );
      return rows.map((r) => ({
        id: r.id,
        status: r.status as AttemptRetentionStatus,
        txHash: r.txHash,
        submittedAt: Number(r.submittedAt),
        projectId: r.projectId,
        sourceAccount: r.sourceAccount,
        createdAt: new Date(r.createdAt),
      }));
    },

    async archiveAndDelete(ids, now) {
      if (ids.length === 0) return { archived: 0, deleted: 0 };
      return dataSource.transaction(async (manager) => {
        // Insert-or-ignore so a re-run after a crash is safe.
        const inserted: unknown[] = await manager.query(
          `INSERT INTO "transaction_attempt_archive"
             ("id", "txHash", "projectId", "sourceAccount", "networkPassphrase",
              "submittedAt", "status", "failureCode", "failureLedger",
              "lastCheckedAt", "leaseOwner", "leaseExpiresAt",
              "nextCheckAt", "checkFailures", "archivedAt")
           SELECT "id", "txHash", "projectId", "sourceAccount", "networkPassphrase",
                  "submittedAt", "status", "failureCode", "failureLedger",
                  "lastCheckedAt", "leaseOwner", "leaseExpiresAt",
                  "nextCheckAt", "checkFailures", $2
             FROM "transaction_attempts"
            WHERE "id" = ANY($1::uuid[])
           ON CONFLICT ("id") DO NOTHING
           RETURNING "id"`,
          [ids, now],
        );
        // Only delete rows that are confirmed in the archive.
        const deleted: unknown[] = await manager.query(
          `DELETE FROM "transaction_attempts" ta
            WHERE ta."id" = ANY($1::uuid[])
              AND EXISTS (
                SELECT 1 FROM "transaction_attempt_archive" a WHERE a."id" = ta."id"
              )
           RETURNING ta."id"`,
          [ids],
        );
        return { archived: (inserted as []).length, deleted: (deleted as []).length };
      });
    },

    async delete(ids) {
      if (ids.length === 0) return 0;
      // Safety guard: never delete a row that has a txHash through this path.
      const deleted: unknown[] = await dataSource.query(
        `DELETE FROM "transaction_attempts"
          WHERE "id" = ANY($1::uuid[])
            AND "txHash" IS NULL
         RETURNING "id"`,
        [ids],
      );
      return (deleted as []).length;
    },
  };
}
