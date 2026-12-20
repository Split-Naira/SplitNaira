/**
 * Notification retention and archival (#1750).
 *
 * Bounds the growth of the `notifications` table without losing anything that
 * financial audit or account security depends on. The policy (also in
 * docs/notification-retention.md):
 *
 * | Category      | Read, older than | Unread, older than | Action                      |
 * |---------------|------------------|--------------------|-----------------------------|
 * | `payment`     | 365 days         | never              | archive, then remove        |
 * | `security`    | 365 days         | never              | archive, then remove        |
 * | `project`     | 180 days         | 365 days           | delete                      |
 * | `participant` | 180 days         | 365 days           | delete                      |
 * | `system`      | 90 days          | 180 days           | delete                      |
 *
 * Rules:
 * - Mandatory categories (`payment`, `security`) are never deleted outright:
 *   each row is copied to the durable `notification_archive` table first, in
 *   the same transaction as its removal. Unread mandatory notices are never
 *   touched, so a user can't lose an unread security or payment notice and
 *   the unread count only changes when the user reads one.
 * - Cutoffs are absolute instants (`now - N days` in UTC milliseconds),
 *   compared against `timestamptz`, so server or user time zones and DST
 *   changes never shift a boundary. A row created exactly at the cutoff is
 *   kept; only strictly older rows are processed.
 * - Work happens in bounded batches ordered by (createdAt, id). Each batch is
 *   idempotent: archiving uses insert-or-ignore on the notification id and
 *   deletion is by id, so a run interrupted at any point (crash, timeout,
 *   concurrent runner) can simply be restarted.
 * - Listing uses a (createdAt, id) keyset cursor and retention only removes
 *   rows strictly older than the cutoff, so an existing cursor stays valid:
 *   later pages never repeat or skip a surviving row; they just end sooner.
 * - `dryRun` computes exactly what would be processed without writing.
 */

import type { DataSource } from "typeorm";
import type { NotificationCategory } from "../entities/Notification.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export type RetentionAction = "archive" | "delete";

export interface CategoryRetentionRule {
  category: NotificationCategory;
  /** Read notifications strictly older than this many days are processed. */
  readDays: number;
  /** Unread notifications strictly older than this are processed; null = never. */
  unreadDays: number | null;
  action: RetentionAction;
  /** Why this window: the legal / operational requirement. */
  rationale: string;
}

export const NOTIFICATION_RETENTION_POLICY: readonly CategoryRetentionRule[] = [
  {
    category: "payment",
    readDays: 365,
    unreadDays: null,
    action: "archive",
    rationale:
      "Financial audit: payout and deposit notices are evidence of what users were told about their money. Archived durably, never deleted.",
  },
  {
    category: "security",
    readDays: 365,
    unreadDays: null,
    action: "archive",
    rationale:
      "Account security: login, key and email-change notices support incident investigation. Archived durably, never deleted.",
  },
  {
    category: "project",
    readDays: 180,
    unreadDays: 365,
    action: "delete",
    rationale: "Operational only; the project's own history is kept elsewhere.",
  },
  {
    category: "participant",
    readDays: 180,
    unreadDays: 365,
    action: "delete",
    rationale: "Operational only; collaborator state is kept on-chain and in project history.",
  },
  {
    category: "system",
    readDays: 90,
    unreadDays: 180,
    action: "delete",
    rationale: "Maintenance and product announcements have no lasting value.",
  },
];

export interface RetentionCandidate {
  id: string;
  category: NotificationCategory;
  createdAt: Date;
  readAt: Date | null;
}

export interface CandidateQuery {
  category: NotificationCategory;
  /** Process rows with `createdAt < olderThan`. */
  olderThan: Date;
  unread: boolean;
  /** Keyset position: only rows after (createdAt, id) ascending. */
  after: { createdAt: Date; id: string } | null;
  limit: number;
}

/** Persistence used by the retention job (TypeORM in production, in-memory in tests). */
export interface RetentionStore {
  findCandidates(query: CandidateQuery): Promise<RetentionCandidate[]>;
  /**
   * Copy the rows to the durable archive (ignoring ones already archived),
   * then delete them from `notifications`, atomically. Returns counts.
   */
  archiveAndDelete(ids: string[], archivedAt: Date): Promise<{ archived: number; deleted: number }>;
  /** Delete by id. Returns the number of rows actually removed. */
  delete(ids: string[]): Promise<number>;
}

export interface RetentionOptions {
  store: RetentionStore;
  now?: Date;
  dryRun?: boolean;
  /** Rows per batch (default 500, max 5000). */
  batchSize?: number;
  /** Stop after this many batches in total; the next run continues (default 200). */
  maxBatches?: number;
  policy?: readonly CategoryRetentionRule[];
}

export interface CategoryRetentionResult {
  category: NotificationCategory;
  action: RetentionAction;
  readCutoff: string;
  unreadCutoff: string | null;
  /** Rows that matched (in dry run: that would be processed). */
  matched: number;
  archived: number;
  deleted: number;
}

export interface RetentionRunResult {
  dryRun: boolean;
  now: string;
  batches: number;
  /** True when maxBatches stopped the run before all candidates were processed. */
  truncated: boolean;
  categories: CategoryRetentionResult[];
}

export function retentionCutoff(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

/**
 * Run the retention policy once. Safe to run repeatedly and concurrently:
 * every batch is idempotent.
 */
export async function runNotificationRetention(
  options: RetentionOptions,
): Promise<RetentionRunResult> {
  const now = options.now ?? new Date();
  const dryRun = options.dryRun ?? false;
  const batchSize = Math.min(Math.max(Math.floor(options.batchSize ?? 500), 1), 5000);
  const maxBatches = Math.max(Math.floor(options.maxBatches ?? 200), 1);
  const policy = options.policy ?? NOTIFICATION_RETENTION_POLICY;
  const { store } = options;

  let batches = 0;
  let truncated = false;
  const categories: CategoryRetentionResult[] = [];

  for (const rule of policy) {
    const readCutoff = retentionCutoff(now, rule.readDays);
    const unreadCutoff = rule.unreadDays === null ? null : retentionCutoff(now, rule.unreadDays);
    const result: CategoryRetentionResult = {
      category: rule.category,
      action: rule.action,
      readCutoff: readCutoff.toISOString(),
      unreadCutoff: unreadCutoff ? unreadCutoff.toISOString() : null,
      matched: 0,
      archived: 0,
      deleted: 0,
    };

    const passes: Array<{ unread: boolean; olderThan: Date }> = [
      { unread: false, olderThan: readCutoff },
    ];
    // Mandatory categories never process unread rows, whatever the policy says.
    if (unreadCutoff && rule.action !== "archive") {
      passes.push({ unread: true, olderThan: unreadCutoff });
    }

    for (const pass of passes) {
      // In a dry run nothing is removed, so page with a keyset cursor; in a
      // real run processed rows disappear and the next batch starts over.
      let after: CandidateQuery["after"] = null;
      for (;;) {
        if (batches >= maxBatches) {
          truncated = true;
          break;
        }
        const rows = await store.findCandidates({
          category: rule.category,
          olderThan: pass.olderThan,
          unread: pass.unread,
          after: dryRun ? after : null,
          limit: batchSize,
        });
        // Defensive re-check: never act on a row outside this pass's window.
        const eligible = rows.filter(
          (r) =>
            r.category === rule.category &&
            r.createdAt.getTime() < pass.olderThan.getTime() &&
            (r.readAt === null) === pass.unread,
        );
        if (eligible.length === 0) break;
        batches += 1;
        result.matched += eligible.length;

        if (!dryRun) {
          const ids = eligible.map((r) => r.id);
          if (rule.action === "archive") {
            const outcome = await store.archiveAndDelete(ids, now);
            result.archived += outcome.archived;
            result.deleted += outcome.deleted;
          } else {
            result.deleted += await store.delete(ids);
          }
        } else {
          const last = eligible[eligible.length - 1];
          after = { createdAt: last.createdAt, id: last.id };
        }
        if (rows.length < batchSize) break;
      }
      if (truncated) break;
    }
    categories.push(result);
    if (truncated) break;
  }

  return { dryRun, now: now.toISOString(), batches, truncated, categories };
}

// ─── TypeORM / Postgres store ────────────────────────────────────────────────

/**
 * Postgres implementation. Candidate scans use
 * `IDX_notifications_category_created` (category, createdAt, id); see the
 * AddNotificationRetention migration.
 */
export function createTypeOrmRetentionStore(dataSource: DataSource): RetentionStore {
  return {
    async findCandidates(q) {
      const params: unknown[] = [q.category, q.olderThan];
      let sql = `
        SELECT "id", "category", "createdAt", "readAt"
          FROM "notifications"
         WHERE "category" = $1
           AND "createdAt" < $2
           AND "readAt" IS ${q.unread ? "" : "NOT "}NULL`;
      if (q.after) {
        params.push(q.after.createdAt, q.after.id);
        sql += ` AND ("createdAt", "id") > ($3, $4)`;
      }
      params.push(q.limit);
      sql += ` ORDER BY "createdAt" ASC, "id" ASC LIMIT $${params.length}`;
      const rows: Array<{ id: string; category: NotificationCategory; createdAt: Date; readAt: Date | null }> =
        await dataSource.query(sql, params);
      return rows.map((r) => ({
        id: r.id,
        category: r.category,
        createdAt: new Date(r.createdAt),
        readAt: r.readAt ? new Date(r.readAt) : null,
      }));
    },

    async archiveAndDelete(ids, archivedAt) {
      if (ids.length === 0) return { archived: 0, deleted: 0 };
      return dataSource.transaction(async (manager) => {
        const inserted: unknown[] = await manager.query(
          `INSERT INTO "notification_archive"
             ("id", "recipient", "category", "title", "body", "eventKey", "source",
              "resourceType", "resourceId", "metadata", "readAt", "createdAt", "archivedAt")
           SELECT "id", "recipient", "category", "title", "body", "eventKey", "source",
                  "resourceType", "resourceId", "metadata", "readAt", "createdAt", $2
             FROM "notifications"
            WHERE "id" = ANY($1::uuid[])
           ON CONFLICT ("id") DO NOTHING
           RETURNING "id"`,
          [ids, archivedAt],
        );
        // Only remove rows that are now guaranteed to exist in the archive.
        const deleted: unknown[] = await manager.query(
          `DELETE FROM "notifications" n
            WHERE n."id" = ANY($1::uuid[])
              AND EXISTS (SELECT 1 FROM "notification_archive" a WHERE a."id" = n."id")
           RETURNING n."id"`,
          [ids],
        );
        return { archived: inserted.length, deleted: deleted.length };
      });
    },

    async delete(ids) {
      if (ids.length === 0) return 0;
      const deleted: unknown[] = await dataSource.query(
        `DELETE FROM "notifications"
          WHERE "id" = ANY($1::uuid[])
            AND "category" NOT IN ('payment', 'security')
         RETURNING "id"`,
        [ids],
      );
      return deleted.length;
    },
  };
}
