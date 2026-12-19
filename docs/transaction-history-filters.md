# Transaction-history filters

The transaction history page (`/dashboard/transactions`) filters payouts with
the fields `GET /transactions/history` supports, and nothing else (#1752).

| UI control | URL param | API param | Notes |
| --- | --- | --- | --- |
| From | `from=YYYY-MM-DD` | `startDate` | Start of that day, UTC, Unix seconds, inclusive |
| To | `to=YYYY-MM-DD` | `endDate` | End of that day (23:59:59 UTC), inclusive |
| Status | `status` | `status` | `pending`, `completed` or `failed` |

## Validation

- Dates must be real calendar dates on or after 1970-01-01.
- The end date must not be before the start date. The form refuses to apply a
  reversed range, and a reversed range arriving in a link is shown as an error
  without calling the API.
- Unsupported values in a link (for example `status=refunded`) are dropped and
  explained; the rest of the filters still apply.

## URL and navigation

Filters live in the URL. Applying or clearing filters pushes a new history
entry, so browser back/forward step through filter states. Receipt links carry
a `returnTo` to the filtered view, and the receipt page shows a "Back to
transactions" link. `returnTo` is accepted only for same-site
`/dashboard/transactions` paths, so it cannot be used as an open redirect.

## Pagination

Pages use the API's opaque `nextCursor`. The cursor is never stored in the URL:
any filter change restarts from the first page, and responses to a superseded
filter are ignored. If loading a further page fails, rows already shown stay
and an error is shown below them.

## Display

Amounts are shown exactly as the API returns them (decimal strings, never
converted to floating point). Status badges show the API's status as-is.
