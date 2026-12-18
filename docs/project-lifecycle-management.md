# Project lifecycle management (#1728–#1731)

The project detail views (`ProjectsList` detail and `ManageSplitView`) include a
lifecycle section with four panels. Every panel shows server state only; the
client never emulates an archive, an expiry or a deletion decision.

| Panel | Backend | Who |
| --- | --- | --- |
| Expiration (#1730) | `PATCH /splits/{projectId}/expiration`, `expiresAt` on `GET /splits/{projectId}` | Everyone sees status; owner edits |
| Archive status (#1731) | `GET /splits/{projectId}/archival`, `POST …/archive`, `POST …/restore`, `archived`/`archivedAt` on project reads | Owner + collaborators read; owner archives/restores |
| Activity timeline (#1729) | `GET /splits/{projectId}/activity` | Owner + collaborators |
| Delete project (#1728) | `GET /collaboration/projects/{projectId}/deletion-decision`, `POST …/delete` | Roles with `project:delete` |

All lifecycle requests send `X-Stellar-Address`; roles come from stored project
state, never from the request body.

## Expiration

- `expiresAt` is stored and returned as a UTC ISO-8601 instant. The owner picks a
  deadline in their browser's local timezone; the UI converts it to UTC and shows
  both the local time (with the IANA zone) and the UTC instant.
- States: *No expiry* (`null`), *Active*, *Expired* (deadline `<=` now, same as
  the backend), and *Unavailable* when the backend could not read the value. In
  that last case editing is disabled.
- After expiry the backend rejects deposits, distributions, claims, locking,
  metadata/collaborator edits and further expiration changes (410). The UI
  says so and disables deposit/distribute.

## Archival

- Archival is an off-chain marker (`project_archivals`). Projects with an
  unknown status (database unavailable) stay in the **Active** list instead of
  disappearing.
- While archived, `fund`, `edit_collaborators`, `distribute` and `cancel` are
  blocked. History and financial records stay visible to the owner and
  collaborators.
- Archive/restore write a `project.archived` / `project.restored` row to the
  edit history and invalidate the project read caches. A stale restore
  returns 409 `not_archived`; the UI re-reads the status instead of guessing.

## Activity timeline

- Built from `ProjectEditHistory`. All items are labelled `off_chain`; on-chain
  events stay in the *Transparency History* list.
- Keyset pagination on `(createdAt DESC, id DESC)`: rows written while a user
  pages never shift or duplicate earlier pages. Malformed cursors return 400
  `invalid_cursor`. A storage failure returns 503 `activity_unavailable` and
  the UI offers a retry.
- Change details are redacted: keys that look like tokens, signatures, secrets,
  XDR, sessions, e-mail or phone numbers become `[REDACTED]`. Secret seeds and
  e-mail addresses found in values or actors are redacted too.

## Deletion

- The decision endpoint returns the authoritative financial snapshot, blockers
  (non-zero `outstandingBalanceStroops`, non-zero `pendingActivityCount`), the
  mode a confirmed request would use (`hard` without financial history,
  `soft` with it) and the exact confirmation phrase. It records no audit event.
- Blockers also make `POST …/delete` refuse with 409, even if the phrase is
  correct.
- Without a registered snapshot resolver (`setProjectDeletionSnapshotResolver`)
  both endpoints return 503 `deletion_state_unavailable`, and the UI keeps
  deletion disabled with a retry.
- A refused or failed deletion leaves the project view unchanged.
