import { describe, expect, it } from "vitest";

import type { NotificationCategory } from "../entities/Notification.js";
import {
  NOTIFICATION_RETENTION_POLICY,
  retentionCutoff,
  runNotificationRetention,
  type CandidateQuery,
  type RetentionCandidate,
  type RetentionStore,
} from "../services/notification-retention.js";
import { exitCodeForRetention, parseRetentionArgs } from "../scripts/notification-retention.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-03-29T01:30:00.000Z"); // just after the EU DST switch

interface Row extends RetentionCandidate {
  recipient: string;
}

/** In-memory store with the same semantics as the Postgres implementation. */
class MemoryStore implements RetentionStore {
  rows = new Map<string, Row>();
  archive = new Map<string, Row & { archivedAt: Date }>();
  /** Fail the next archiveAndDelete after archiving (simulated crash). */
  crashAfterArchive = false;
  /** Fail the next delete before deleting. */
  failNextDelete = false;
  queries: CandidateQuery[] = [];

  add(id: string, category: NotificationCategory, ageMs: number, read: boolean, recipient = "GUSER") {
    const createdAt = new Date(NOW.getTime() - ageMs);
    this.rows.set(id, { id, category, createdAt, readAt: read ? createdAt : null, recipient });
  }

  async findCandidates(q: CandidateQuery): Promise<RetentionCandidate[]> {
    this.queries.push(q);
    return [...this.rows.values()]
      .filter((r) => r.category === q.category)
      .filter((r) => r.createdAt.getTime() < q.olderThan.getTime())
      .filter((r) => (r.readAt === null) === q.unread)
      .filter(
        (r) =>
          !q.after ||
          r.createdAt.getTime() > q.after.createdAt.getTime() ||
          (r.createdAt.getTime() === q.after.createdAt.getTime() && r.id > q.after.id),
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, q.limit)
      .map(({ id, category, createdAt, readAt }) => ({ id, category, createdAt, readAt }));
  }

  async archiveAndDelete(ids: string[], archivedAt: Date) {
    let archived = 0;
    for (const id of ids) {
      const row = this.rows.get(id);
      if (row && !this.archive.has(id)) {
        this.archive.set(id, { ...row, archivedAt });
        archived++;
      }
    }
    if (this.crashAfterArchive) {
      // Transaction rolls back: undo the archive writes of this batch.
      this.crashAfterArchive = false;
      for (const id of ids) this.archive.delete(id);
      throw new Error("connection lost");
    }
    let deleted = 0;
    for (const id of ids) {
      if (this.archive.has(id) && this.rows.delete(id)) deleted++;
    }
    return { archived, deleted };
  }

  async delete(ids: string[]) {
    if (this.failNextDelete) {
      this.failNextDelete = false;
      throw new Error("statement timeout");
    }
    let deleted = 0;
    for (const id of ids) {
      const row = this.rows.get(id);
      if (row && row.category !== "payment" && row.category !== "security" && this.rows.delete(id)) {
        deleted++;
      }
    }
    return deleted;
  }
}

const byCategory = (result: Awaited<ReturnType<typeof runNotificationRetention>>, c: string) =>
  result.categories.find((x) => x.category === c)!;

describe("notification retention policy", () => {
  it("documents a rule and rationale for every category", () => {
    const categories = NOTIFICATION_RETENTION_POLICY.map((r) => r.category).sort();
    expect(categories).toEqual(["participant", "payment", "project", "security", "system"]);
    for (const rule of NOTIFICATION_RETENTION_POLICY) {
      expect(rule.rationale.length).toBeGreaterThan(20);
    }
  });

  it("never deletes financial or security records outright", () => {
    for (const rule of NOTIFICATION_RETENTION_POLICY) {
      if (rule.category === "payment" || rule.category === "security") {
        expect(rule.action).toBe("archive");
        expect(rule.unreadDays).toBeNull();
      }
    }
  });
});

describe("runNotificationRetention", () => {
  it("applies boundaries exactly: at the cutoff is kept, 1 ms older is processed", async () => {
    const store = new MemoryStore();
    store.add("sys-at", "system", 90 * DAY, true);
    store.add("sys-older", "system", 90 * DAY + 1, true);
    store.add("sys-newer", "system", 90 * DAY - 1, true);
    const result = await runNotificationRetention({ store, now: NOW });
    expect([...store.rows.keys()].sort()).toEqual(["sys-at", "sys-newer"]);
    expect(byCategory(result, "system").deleted).toBe(1);
  });

  it("uses absolute UTC instants regardless of time zone or DST", async () => {
    // A row created 90 days before NOW in wall-clock terms of a zone with a
    // DST change in between is still compared as an absolute instant.
    expect(retentionCutoff(NOW, 90).toISOString()).toBe(
      new Date(NOW.getTime() - 90 * DAY).toISOString(),
    );
    const store = new MemoryStore();
    // 2025-12-29T02:30:00+01:00 == 2025-12-29T01:30:00Z == NOW - 90 days exactly.
    const exact = new Date("2025-12-29T02:30:00+01:00");
    store.rows.set("tz", {
      id: "tz",
      category: "system",
      createdAt: exact,
      readAt: exact,
      recipient: "G",
    });
    await runNotificationRetention({ store, now: NOW });
    expect(store.rows.has("tz")).toBe(true);
  });

  it("archives old read payment/security notices before removing them", async () => {
    const store = new MemoryStore();
    store.add("pay-old", "payment", 400 * DAY, true);
    store.add("sec-old", "security", 400 * DAY, true);
    store.add("pay-new", "payment", 10 * DAY, true);
    const result = await runNotificationRetention({ store, now: NOW });
    expect(store.rows.has("pay-old")).toBe(false);
    expect(store.archive.get("pay-old")?.archivedAt).toEqual(NOW);
    expect(store.archive.has("sec-old")).toBe(true);
    expect(store.rows.has("pay-new")).toBe(true);
    expect(byCategory(result, "payment")).toMatchObject({ archived: 1, deleted: 1 });
  });

  it("never touches unread mandatory notifications, however old", async () => {
    const store = new MemoryStore();
    store.add("pay-unread", "payment", 5000 * DAY, false);
    store.add("sec-unread", "security", 5000 * DAY, false);
    await runNotificationRetention({ store, now: NOW });
    expect(store.rows.has("pay-unread")).toBe(true);
    expect(store.rows.has("sec-unread")).toBe(true);
    expect(store.archive.size).toBe(0);
    // No unread scan is even issued for mandatory categories.
    expect(
      store.queries.some(
        (q) => q.unread && (q.category === "payment" || q.category === "security"),
      ),
    ).toBe(false);
  });

  it("keeps unread operational notices longer than read ones", async () => {
    const store = new MemoryStore();
    store.add("proj-read", "project", 200 * DAY, true);
    store.add("proj-unread-200", "project", 200 * DAY, false);
    store.add("proj-unread-400", "project", 400 * DAY, false);
    await runNotificationRetention({ store, now: NOW });
    expect(store.rows.has("proj-read")).toBe(false);
    expect(store.rows.has("proj-unread-200")).toBe(true);
    expect(store.rows.has("proj-unread-400")).toBe(false);
  });

  it("dry run reports exactly what would be processed and writes nothing", async () => {
    const store = new MemoryStore();
    for (let i = 0; i < 7; i++) store.add(`s${i}`, "system", 100 * DAY + i, true);
    store.add("p", "payment", 400 * DAY, true);
    const before = new Map(store.rows);
    const dry = await runNotificationRetention({ store, now: NOW, dryRun: true, batchSize: 3 });
    expect(store.rows).toEqual(before);
    expect(store.archive.size).toBe(0);
    expect(byCategory(dry, "system").matched).toBe(7);
    expect(byCategory(dry, "payment").matched).toBe(1);
    expect(byCategory(dry, "system").deleted).toBe(0);

    const real = await runNotificationRetention({ store, now: NOW, batchSize: 3 });
    expect(byCategory(real, "system").deleted).toBe(byCategory(dry, "system").matched);
  });

  it("processes in bounded batches and resumes after maxBatches", async () => {
    const store = new MemoryStore();
    for (let i = 0; i < 25; i++) store.add(`s${String(i).padStart(2, "0")}`, "system", 100 * DAY + i, true);
    const first = await runNotificationRetention({ store, now: NOW, batchSize: 10, maxBatches: 2 });
    expect(first.truncated).toBe(true);
    expect(exitCodeForRetention(first)).toBe(2);
    expect(store.rows.size).toBe(5);
    for (const q of store.queries) expect(q.limit).toBe(10);
    // Oldest first: the largest ages went in the first batches.
    expect(store.rows.has("s24")).toBe(false);
    expect([...store.rows.keys()].sort()).toEqual(["s00", "s01", "s02", "s03", "s04"]);

    const second = await runNotificationRetention({ store, now: NOW, batchSize: 10 });
    expect(second.truncated).toBe(false);
    expect(store.rows.size).toBe(0);
  });

  it("restarts cleanly after a crash mid-archive (no loss, no duplicates)", async () => {
    const store = new MemoryStore();
    for (let i = 0; i < 4; i++) store.add(`p${i}`, "payment", 400 * DAY + i, true);
    store.crashAfterArchive = true;
    await expect(runNotificationRetention({ store, now: NOW, batchSize: 2 })).rejects.toThrow(
      "connection lost",
    );
    // Rolled back: every row still present, nothing half-archived.
    expect(store.rows.size).toBe(4);
    expect(store.archive.size).toBe(0);

    const rerun = await runNotificationRetention({ store, now: NOW, batchSize: 2 });
    expect(store.rows.size).toBe(0);
    expect(store.archive.size).toBe(4);
    expect(byCategory(rerun, "payment")).toMatchObject({ archived: 4, deleted: 4 });
  });

  it("recovers after a failed delete batch", async () => {
    const store = new MemoryStore();
    for (let i = 0; i < 5; i++) store.add(`s${i}`, "system", 100 * DAY + i, true);
    store.failNextDelete = true;
    await expect(runNotificationRetention({ store, now: NOW, batchSize: 2 })).rejects.toThrow();
    expect(store.rows.size).toBe(5);
    await runNotificationRetention({ store, now: NOW, batchSize: 2 });
    expect(store.rows.size).toBe(0);
  });

  it("is safe under concurrent runners", async () => {
    const store = new MemoryStore();
    for (let i = 0; i < 30; i++) store.add(`p${String(i).padStart(2, "0")}`, "payment", 400 * DAY + i, true);
    for (let i = 0; i < 30; i++) store.add(`s${String(i).padStart(2, "0")}`, "system", 100 * DAY + i, true);
    const [a, b] = await Promise.all([
      runNotificationRetention({ store, now: NOW, batchSize: 4 }),
      runNotificationRetention({ store, now: NOW, batchSize: 4 }),
    ]);
    expect(store.rows.size).toBe(0);
    expect(store.archive.size).toBe(30);
    // Each row was archived and removed exactly once across both runners.
    expect(byCategory(a, "payment").archived + byCategory(b, "payment").archived).toBe(30);
    expect(byCategory(a, "payment").deleted + byCategory(b, "payment").deleted).toBe(30);
    expect(byCategory(a, "system").deleted + byCategory(b, "system").deleted).toBe(30);
  });

  it("keeps keyset cursors stable: surviving rows are neither skipped nor repeated", async () => {
    const store = new MemoryStore();
    for (let i = 0; i < 20; i++) store.add(`s${String(i).padStart(2, "0")}`, "system", (80 + i) * DAY, true);
    // Newest-first listing, as listNotifications does.
    const list = () =>
      [...store.rows.values()].sort(
        (x, y) => y.createdAt.getTime() - x.createdAt.getTime() || y.id.localeCompare(x.id),
      );
    const firstPage = list().slice(0, 5);
    const cursor = firstPage[firstPage.length - 1];

    await runNotificationRetention({ store, now: NOW });

    const rest = list().filter(
      (r) =>
        r.createdAt.getTime() < cursor.createdAt.getTime() ||
        (r.createdAt.getTime() === cursor.createdAt.getTime() && r.id < cursor.id),
    );
    const seen = [...firstPage.map((r) => r.id), ...rest.map((r) => r.id)];
    expect(new Set(seen).size).toBe(seen.length);
    // Every surviving row is reachable from the cursor walk.
    for (const r of store.rows.values()) expect(seen).toContain(r.id);
  });
});

describe("retention CLI", () => {
  it("parses flags", () => {
    expect(parseRetentionArgs(["node", "x", "--dry-run", "--batch-size", "100", "--json"])).toEqual({
      dryRun: true,
      json: true,
      batchSize: 100,
      maxBatches: undefined,
    });
    expect(() => parseRetentionArgs(["--batch-size", "0"])).toThrow();
  });
});
