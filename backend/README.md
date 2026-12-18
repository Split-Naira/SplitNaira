# SplitNaira Backend

Express + TypeScript API scaffold for SplitNaira.

<!--
This fix addresses GitHub Issue #292 (Security: Cross-Site Scripting (XSS) in Split Description Field) by implementing comprehensive XSS prevention across the entire application using a 3-layer defense strategy. -->

## Scripts

- `npm ci`
- `npm run dev`
- `npm run build`
- `npm run start`
- `npm run test`
- `npm run deps:check`
- `npm run generate:openapi` - Regenerates the OpenAPI specification
- `npm run seed:dev` - Loads deterministic development seed data (see below)
- `npm run preview:orphaned-cleanup` - Prints a read-only orphaned-transaction cleanup preview; no rows are deleted (see [`../docs/orphaned-transaction-remediation.md`](../docs/orphaned-transaction-remediation.md))

## Development seed data

`npm run seed:dev` loads a small, fixed data set so a fresh local database has something to look at. From the repository root:

```bash
npm run migration:run -w backend
npm run seed:dev -w backend
```

The data is deterministic and safe: wallet addresses are valid Stellar keys with no secret key behind them, emails use `example.com`, and every id is derived from a fixed label. Running the command again inserts nothing new, and it never updates or deletes rows.

| Table                                                                                      | Seeded rows                                                                                     |
| ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `users`                                                                                    | 5 (one company, four customers, one of them inactive)                                           |
| `transactions`                                                                             | 8 across 3 projects: 4 `completed`, 1 `pending`, 3 `failed`                                     |
| `ledger_blocks`                                                                            | 4 settlement records, one per completed transaction                                             |
| `notifications`, `notification_preferences`, `split_cancellations`, `project_edit_history` | Read and unread notifications, mandatory preferences left on, one cancelled split, edit history |

Projects and participants live on chain, so there is no projects table. The three seeded projects are ids that the rows above refer to: `dev_seed_album_split` (fully paid out), `dev_seed_film_split` (payouts in flight) and `dev_seed_cancelled` (cancelled). One recipient wallet is deliberately not a registered user.

Guards: the command refuses to run when `NODE_ENV=production`, and refuses any database host other than `localhost`, `127.0.0.1`, `postgres` or `db` unless `SEED_ALLOW_REMOTE_DB=true` is set. If the `ledger_blocks` table is missing it is skipped with a warning. The result passes `npm run audit:db-consistency`.

## OpenAPI

The API documentation is defined using Zod schemas and generated into an OpenAPI 3.0 specification.

- Source: `src/openapi.ts`
- Output: `openapi/openapi.yaml`
- Command: `npm run generate:openapi`

## API surface contracts

Cross-cutting contracts enforced by tests. See
[`../docs/api-surface-contracts.md`](../docs/api-surface-contracts.md).

- **Unknown-route 404** — any unmatched request returns a static,
  machine-readable body (`error: "not_found"`, `code: "NOT_FOUND"`); it never
  echoes the request path/method or leaks a stack trace.
- **Deprecation / Sunset headers** — endpoints scheduled for removal advertise
  `Deprecation`, `Sunset` and `Link: <...>; rel="deprecation"`. Add entries to
  `API_DEPRECATIONS` in `src/middleware/deprecation.ts` and apply
  `deprecationHeaders("<key>")` to the route.
- **Per-route rate-limit policies** — named policies for `global`, `auth`,
  `admin`, `read`, `write` and `sse` traffic live in `RATE_LIMIT_POLICIES`
  (`src/middleware/rate-limit.ts`) and are documented in
  [`../docs/rate-limiting-guidance.md`](../docs/rate-limiting-guidance.md).
- **API contract tests** — `src/__tests__/api-contract.test.ts` runs the real
  app against the generated OpenAPI document and fails on undocumented response
  fields or lost contracts. Public JSON responses are checked against their
  documented fields; admin and ops responses also receive runtime Zod
  validation. Streaming SSE and Prometheus endpoints are intentionally excluded
  from single-response validation. Unsupported verbs return the standard 404,
  with `HEAD` and CORS `OPTIONS` retaining their HTTP framework behavior. See
  [`../docs/api-surface-contracts.md`](../docs/api-surface-contracts.md).

## Read caching

The shared in-process read cache is limited to public Soroban contract reads: paginated project lists and project details (including their on-chain balance). Entries live for 30 seconds by default; `READ_CACHE_TTL_MS` and `READ_CACHE_MAX_ENTRIES` configure the TTL and bounded capacity. Cache keys are resource-based, never user-based, because these endpoints contain shared on-chain state and no caller-specific fields. Do not add authenticated account data, permissions, or personalized results to this cache; those require user-scoped keys or must remain uncached.

Preparing project mutation XDRs evicts affected project detail and list entries so the next request re-reads Soroban state. Because the client submits the XDR after receiving it, the TTL is also the backstop for submitted transactions and state changes made outside this API. Invalidated in-flight reads can complete for their original callers, but cannot repopulate the cache or replace a newer read.

## Soroban RPC response validation

Every Soroban RPC response is schema-validated before use (issue #1494). `getStellarRpcServer()` installs a JSON-RPC envelope and wire-schema check on the SDK's HTTP client, and call sites decode contract values (amounts as exact `bigint`, strict booleans and counts) with the schemas in `src/schemas/stellar-rpc.schemas.ts`. Malformed responses fail with `RpcResponseValidationError` (HTTP 502, `RPC_RESPONSE_INVALID`) and are never recorded as payments. Always obtain the server from `getStellarRpcServer()`. See [docs/stellar-rpc-response-validation.md](../docs/stellar-rpc-response-validation.md) before adding an RPC call.

## Notes

- Dependencies are pinned to exact versions in `package.json` and `package-lock.json`.
- Use `npm ci` to install and keep lockfile-based resolution deterministic across local and CI.
- Run `npm run deps:check` before opening a PR to catch peer graph or lockfile health issues early.
- Propose backend toolchain upgrades in focused PRs and commit lockfile + manifest together.
- Copy `.env.example` to `.env` and fill in Stellar config before wiring endpoints.

## Deployment

- CI/CD workflow: `../.github/workflows/backend-deploy.yml`
- Deployment configuration and required secrets: [`../docs/backend-deploy.md`](../docs/backend-deploy.md)
- **Release Operations (Wave 5)**: [`../docs/backend-release-ops-wave5.md`](../docs/backend-release-ops-wave5.md) — deployment checklist, rollback notes, and local CI steps.

## Release operations & production readiness

- **Database transaction safety** — user registration runs inside `withTransaction()` with automatic rollback
- **Structured logging** — critical paths use Winston with `requestId`;
  signatures, signed XDR, bearer credentials, and private payload fields are
  redacted recursively from structured logs and audit payloads
- **Analytics & insights** — Prometheus metrics for HTTP request volumes, latency, inflight request gauges, and validation failures
- **Input validation** — `validateRequest` middleware returns consistent 400 payloads
- **Error handling** — centralized `AppError` mapping and RPC retry policy
- **Rate limiting** — layered limits on all route groups
- **Payments admin hardening** — `/splits/admin/*` can be protected with `PAYMENTS_ADMIN_API_KEY`, and write actions can be frozen instantly with `PAYMENTS_ADMIN_WRITE_ENABLED=false`

The backend includes comprehensive production-grade hardening:

- **Database transaction safety** — Critical operations (`withTransaction()`) with automatic rollback prevent data corruption
- **Structured logging** — Winston logger with `requestId` correlation across all requests
- **Input validation** — Zod schemas on all routes with consistent 400 error responses
- **Error handling** — Centralized `AppError` mapping with user-friendly remediation hints
- **Rate limiting** — Layered per-endpoint limits (global, read, write, admin)
- **Response validation** — Runtime Zod validation covers admin and ops routes;
  public JSON contracts are checked against OpenAPI in automated tests
- **Security headers** — Helmet.js for CSP, HSTS, X-Frame-Options, etc.
- **Payments admin hardening** — `/splits/admin/*` protected by `PAYMENTS_ADMIN_API_KEY`; writes toggleable via `PAYMENTS_ADMIN_WRITE_ENABLED`

**Documentation**:

- [`../docs/PLATFORM_HARDENING_IMPLEMENTATION.md`](../docs/PLATFORM_HARDENING_IMPLEMENTATION.md) — implementation details, monitoring, and rollback
- [`../docs/PLATFORM_HARDENING_DEPLOYMENT_CHECKLIST.md`](../docs/PLATFORM_HARDENING_DEPLOYMENT_CHECKLIST.md) — operator checklist for safe deployment
- [`../docs/backend-release-ops-wave5.md`](../docs/backend-release-ops-wave5.md) — deployment procedures and CI commands
- [`../docs/database-schema-conventions.md`](../docs/database-schema-conventions.md) — entity naming, indexes, constraints, migration review (enforced by `schema-conventions.test.ts`)
- [`../docs/database-connection-lifecycle.md`](../docs/database-connection-lifecycle.md) — connection release guarantees on failure and shutdown
- [`../docs/collaboration-concurrency.md`](../docs/collaboration-concurrency.md) — isolation requirements for membership and role changes
- [`../docs/ledger-transaction-finality.md`](../docs/ledger-transaction-finality.md) — per-network confirmation assumptions and finality transitions

### Transaction Safety Example

All database writes use `withTransaction()` for atomicity:

```typescript
const user = await withTransaction(async (queryRunner) => {
  const repo = queryRunner.manager.getRepository(User);
  const existing = await repo.findOne({ where: { walletAddress } });
  if (existing) throw new Error("User exists");

  const newUser = repo.create({ walletAddress, email });
  return await repo.save(newUser);
});
// Automatically rolled back on error — no orphaned records
```

### Testing

Run tests to verify hardening:

```bash
npm test -- error-scenarios.test.ts    # Validation & error handling
npm test -- transaction-safety.test.ts # Database transaction rollback
npm test -- database-connection-leak     # Connection release on failure/shutdown
npm test -- schema-conventions           # Entity + migration naming rules
npm test -- membership-isolation         # Concurrent collaborator changes
npm test -- ledger-finality              # Per-network finality policy
npm test                                # All tests
```

## Structure

- `src/index.ts` - App entry
- `src/routes` - HTTP routes
- `src/services` - Stellar/Soroban integrations
- `src/middleware` - Error handling, validation, rate limiting
- `src/__tests__` - Comprehensive test suites including error scenarios

## Public project summaries and creator analytics

- `GET /splits/:projectId/public-summary` is a public, cacheable endpoint for
  **locked** projects only. Its strict response allowlist contains the project
  ID, title, type, lock state, collaborator aliases, and basis-point allocation.
  It never returns wallet addresses, collaborator account IDs, balances,
  distribution totals, payout records, or off-chain metadata. Missing and
  unlocked projects share the same 404 response.
- `GET /transactions/creator-analytics` requires a bearer token issued by the
  signed wallet-challenge flow (`POST /auth/wallet/verify`). Legacy/address-only
  login tokens are not accepted as proof of wallet control. Project ownership
  is derived from on-chain state; caller-supplied wallet IDs are not accepted.
- Analytics requests require `startDate` and exclusive `endDate` Unix-second
  timestamps, are limited to a 366-day range, 366 result buckets, and 500
  creator-owned projects, and can select day/week/month buckets and an optional
  token. PostgreSQL aggregates exact
  `NUMERIC` amounts by token, project, and payout status; completed time buckets
  exclude pending and failed rows. Portfolio ownership discovery scans at most
  5,000 contract projects; provide `projectId` to query one owned project if
  the registry exceeds that cap. Aggregation groups are capped at 10,000 and
  the database statements have a five-second timeout. Responses are private
  and `no-store`. Creator-project discovery invalidates public project-list
  cache entries before checking ownership, so cache staleness cannot preserve
  analytics access after an ownership transfer.
- Creator analytics has a separate default limit of 20 requests per 15 minutes,
  configurable with `RATE_LIMIT_ANALYTICS_MAX` and
  `RATE_LIMIT_ANALYTICS_WINDOW_MS`. Authenticated aggregates are not stored in
  the shared public read cache.

The generated OpenAPI document describes both endpoints. Run
`npm run generate:openapi -w backend` after changing their schemas.
