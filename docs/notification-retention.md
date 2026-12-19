# Notification retention and archival

Covers #1750. Code: `backend/src/services/notification-retention.ts`. Job:
`backend/src/scripts/notification-retention.ts`. Migration:
`1760000000021-AddNotificationRetention`.

## Policy

| Category | Read: processed when older than | Unread: processed when older than | Action | Requirement |
|---|---|---|---|---|
| `payment` | 365 days | never | archive, then remove from hot table | Financial audit: evidence of what users were told about their money. Kept permanently in `notification_archive`. |
| `security` | 365 days | never | archive, then remove from hot table | Account security and incident investigation. Kept permanently in `notification_archive`. |
| `project` | 180 days | 365 days | delete | Operational only. Project state lives on-chain and in project history. |
| `participant` | 180 days | 365 days | delete | Operational only. |
| `system` | 90 days | 180 days | delete | Announcements, no lasting value. |

**Guarantees:**

- **Financial and security records are never deleted outright.** Each row is
  copied to `notification_archive` in the same transaction that removes it
  from `notifications`. The delete only removes rows that are confirmed in the
  archive, and the delete path for operational categories refuses
  `payment` and `security` rows even if asked to remove them.
- **Unread mandatory notices are never touched.** The unread count changes
  only when a user reads something, or when an operational notice ages past
  its unread window.
- **Boundaries are exact absolute instants.** The cutoff is
  `now − N × 24 h` in UTC milliseconds, compared against `timestamptz`. Time
  zones and DST cannot move it. A row created exactly at the cutoff is kept.
- **Cursor pagination stays stable.** Listing uses a `(createdAt, id)` keyset
  cursor, and retention only removes rows strictly older than the cutoff. A
  client paging through its notifications never sees a surviving row twice
  and never skips one. Its pages may simply end sooner.
- **The job never loses or skips a confirmed financial event.** Payment
  notices are archived, never dropped. The authoritative financial records
  (`transactions`, ledger tables) are not touched.

## Running the job

```bash
cd backend
npm run retention:notifications -- --dry-run            # what would happen, no writes
npm run retention:notifications                          # apply
npm run retention:notifications -- --batch-size 500 --max-batches 200 --json
```

- **Batching.** Each batch selects up to `--batch-size` rows (default 500, max
  5000), oldest first, using `IDX_notifications_category_created`. Each
  archive batch is one transaction.
- **Bounded runs.** `--max-batches` caps one run (default 200). When the cap
  is hit the exit code is `2`. Schedule the job again; it picks up where it
  stopped.
- **Restart and concurrency safety.** Archiving is
  `INSERT … ON CONFLICT (id) DO NOTHING`, and deletion is by id. A crash,
  timeout or a second runner at any point leaves nothing half-done. Re-running
  finishes the work without duplicates.
- **Exit codes:** `0` success, `1` failure (including a failed database
  connection), `2` stopped early by `--max-batches`.

**Suggested schedule:** daily during low traffic. Run with `--dry-run` first
after any policy change.

## Observability

Each run logs one `notification retention` line per category with
`matched`, `archived`, `deleted` and both cutoffs, then a summary line with
`batches` and `truncated`. Use `--json` to feed a dashboard or alerting.

Alert on:

- exit code `1`;
- exit code `2` on several consecutive days, which means the backlog is
  growing faster than the batch budget;
- `archived` not equal to `deleted` for `payment` or `security`. This should
  never happen. Investigate before the next run.

## Restoring an archived notice

`notification_archive` has the same columns as `notifications`, plus
`archivedAt`. To show a notice to its user again, copy it back:

```sql
INSERT INTO notifications (id, recipient, category, title, body, "eventKey", source,
  "resourceType", "resourceId", metadata, "readAt", "createdAt")
SELECT id, recipient, category, title, body, "eventKey", source,
  "resourceType", "resourceId", metadata, "readAt", "createdAt"
FROM notification_archive WHERE id = '<uuid>'
ON CONFLICT DO NOTHING;
```

Tests: `backend/src/__tests__/notification-retention.test.ts`. They cover
boundaries, time zones, dry run, batch limits and restart, crash recovery,
concurrent runners, unread and security protection, and cursor stability.
