# Project search and filtering

`GET /splits` accepts `search` and `type` alongside the usual `start`/`limit`/`cursor`
pagination. Search runs on the server, over the whole project index, so a match
that is not in the pages a client has loaded is still found (#1751).

## Fields searched

A project matches when the normalized query is a substring of any of:

- the project title
- the project ID
- a collaborator alias
- a collaborator address

`type` is an exact, case-insensitive match on the project type.

## Normalization and limits

| Rule | Value |
| --- | --- |
| Normalization | NFKC, trimmed, internal whitespace collapsed, lower-cased |
| Max query length | 100 characters after normalization (400 `VALIDATION_ERROR` above that) |
| Max `type` length | 32 characters |
| Blank query | treated as no search |
| Projects scanned per request | at most 10,000, read 200 at a time from the contract |

The query is never interpolated into SQL, an RPC argument or a regular
expression; it is compared as plain text against decoded contract data, so
characters such as `.*` or `%` match only themselves.

## Pagination

With `search` or `type`, `total` is the number of **matches** and
`hasMore`/`nextCursor` page through the matches in index order, so pages never
repeat or skip a project. Without them, behaviour is unchanged.

## Frontend

`ProjectsList` normalizes the query the same way, filters the loaded rows
immediately, and after a 300 ms pause sends the query to the server through
`onSearchChange`. The parent restarts pagination from the first page for every
new query and ignores responses to superseded queries. Clearing the search
reloads the unfiltered first page.
