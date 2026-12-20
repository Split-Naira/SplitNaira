# Project History Feed Runbook

**Scope:** `GET /splits/:projectId/project-history` and its `/activity` alias.
**Issue:** #1832
**Data store:** `project_edit_history` (PostgreSQL)

---

## Overview

The project-history feed exposes the off-chain `ProjectEditHistory` rows for a project to its owner and collaborators. It is keyset-paginated on `(created_at DESC, id DESC)` using the composite index `IDX_project_edit_history_project_created_id`. On-chain contract events are served separately by `GET /splits/:projectId/history`.

---

## Route summary

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/splits/:projectId/project-history` | `X-Stellar-Address` (owner or collaborator) | Paginated, redacted edit history, newest first |
| `GET` | `/splits/:projectId/activity` | same | Alias — identical handler |

Both routes return the same `{ items, nextCursor }` shape. Clients may use either URL; `/project-history` is the canonical name.

---

## Authorization model

- The `X-Stellar-Address` header must be a valid Stellar G-address.
- The address must match the project `owner` or appear in the `collaborators` list as stored in the database — never from the request body.
- An address that is neither owner nor collaborator receives **403**.
- A project that does not exist returns **404** regardless of the requester's identity, so project existence is not leaked to unauthorized callers.

---

## Pagination

Pagination uses a base64url-encoded JSON cursor of the form:

```json
{ "createdAt": "<ISO-8601 instant>", "id": "<UUID>" }
```

Pass the `nextCursor` from a response as `?cursor=` on the next request. A `null` `nextCursor` means the last page has been reached.

**Limits:** `limit` must be between 1 and 100 (default 20). Requests outside this range receive **400**.

**Cursor tampering:** Any cursor that cannot be decoded, contains a non-ISO `createdAt`, or is longer than 512 characters is rejected with **400 / `invalid_cursor`**.

---

## Database index

```sql
-- Migration: AddProjectHistoryPaginationIndex1760000000020
CREATE INDEX IF NOT EXISTS "IDX_project_edit_history_project_created_id"
  ON "project_edit_history" ("project_id", "created_at" DESC, "id" DESC);
```

This index covers every paginated query. If the index is missing, queries will fall back to a full table scan and latency will climb. Verify with:

```sql
EXPLAIN (ANALYZE, BUFFERS)
  SELECT * FROM project_edit_history
  WHERE project_id = '<id>'
  ORDER BY created_at DESC, id DESC
  LIMIT 21;
```

The plan should show `Index Scan` on `IDX_project_edit_history_project_created_id`.

---

## Redaction

The service applies `redactActivityValue` before returning any item. Redacted fields include anything whose key matches:

```
secret | token | signature | signed | private | seed | mnemonic | password |
passphrase | jwt | xdr | credential | session | cookie | email | phone |
ip(address)? | apikey | api_key | authorization
```

Values that look like a Stellar secret seed (`S` + 55 base32 chars) or an e-mail address are also replaced with `[REDACTED]`. Strings longer than 200 characters are truncated to 200 + `…`. Objects nested deeper than 4 levels are replaced with `[REDACTED]`.

---

## Error responses

| Status | `error` code | Cause |
|--------|-------------|-------|
| 400 | `validation_error` | Bad `limit` value or malformed query parameter |
| 400 | `invalid_cursor` | Cursor cannot be decoded or contains an invalid `createdAt` |
| 401/400 | `unauthorized` / `validation_error` | Missing or malformed `X-Stellar-Address` header |
| 403 | `forbidden` | Requester is not the owner or a collaborator |
| 404 | `project_not_found` | Project does not exist |
| 503 | `activity_unavailable` | Database or service transient failure — safe to retry |

---

## Operational checks

### Storage unavailable (503)

The route returns **503 / `activity_unavailable`** on any unexpected error from the query. Clients should retry with exponential back-off. No data is written by this endpoint.

**Check database connectivity:**

```bash
psql $DATABASE_URL -c "SELECT COUNT(*) FROM project_edit_history LIMIT 1;"
```

**Check the index exists:**

```sql
SELECT indexname FROM pg_indexes
WHERE tablename = 'project_edit_history'
  AND indexname = 'IDX_project_edit_history_project_created_id';
```

If the index is absent, re-run the migration:

```bash
npm run typeorm migration:run -d src/services/database.ts
```

### High latency on large projects

If a project accumulates thousands of history rows, page queries should still use the index. If latency is high:

1. Run `EXPLAIN ANALYZE` as above to confirm index usage.
2. Run `VACUUM ANALYZE project_edit_history;` if table statistics are stale.
3. Consider increasing `work_mem` for the session if sort spills are present.

### Rollback

The `/project-history` route and the `/activity` alias share the same handler. Rolling back the application removes both endpoints. The `project_edit_history` table and its index are not dropped by rollback; re-deploy to restore the routes.

---

## Related

- `GET /splits/:projectId/history` — on-chain Stellar contract events (served by `routes/splits.ts`)
- `GET /splits/:projectId/archival` — archive/restore timeline (served by `routes/project-lifecycle.ts`)
- `project_edit_history` entity: `backend/src/entities/ProjectEditHistory.ts`
- Activity service: `backend/src/services/project-activity.ts`
- Migration: `backend/src/migrations/1760000000020-AddProjectHistoryPaginationIndex.ts`
