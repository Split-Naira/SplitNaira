# Payout reconciliation worker

Issue #1734. Source: `backend/src/services/payout-reconciliation-worker.ts`.

## Why it exists

A submitted payout is stored in `transaction_attempts` as `pending` until its
outcome is known. Before this worker, a row only moved when the user came back
and polled `GET /transactions/recovery/attempts/{txHash}`. If they never
returned, the row stayed `pending` and showed up in the stuck-payout alerts
(`runbooks/stuck-payouts.md`) with nobody to resolve it.

The worker runs inside every API instance and advances those rows on a
schedule, using the same rules as the on-demand route.

## What one tick does

1. **Claim.** In one short transaction it selects up to
   `PAYOUT_RECONCILER_BATCH_SIZE` rows where `status = 'pending'`, the lease is
   free or expired, and `nextCheckAt` is due, using
   `FOR UPDATE SKIP LOCKED`. It stamps them with its `leaseOwner` and
   `leaseExpiresAt = now + PAYOUT_RECONCILER_LEASE_MS`, then commits. No
   database transaction is held while RPC is called.
2. **Check.** Up to `PAYOUT_RECONCILER_CONCURRENCY` rows are checked at once
   with Soroban RPC `getTransaction` (through `executeWithRetry`). Each network
   gets at most `PAYOUT_RECONCILER_RPC_BUDGET_PER_TICK` calls per tick. Rows
   over budget are released unchanged for the next tick.
3. **Apply.** The result goes through `updatePayoutAttemptFromObservation`.
   That function applies the transition validator, guards the update on the
   status that was read, and writes the `payout_attempt_transition` audit row
   (actor `system:payout-reconciler`) in the same transaction. `completed` is
   terminal and only `pending` rows are claimed, so a completed payout never
   moves backwards. If the on-demand route already changed the row, the
   worker's update affects nothing and no audit row is written.
4. **Release.** The lease is cleared (only if this worker still owns it), and
   scheduling state is stored:
   - still `pending`: `nextCheckAt = now + PAYOUT_RECONCILER_RECHECK_INTERVAL_MS`
   - `completed` / `failed`: `nextCheckAt = null` (the row is never claimed again)
   - RPC error: `checkFailures + 1`, and
     `nextCheckAt = now + min(BACKOFF_BASE_MS × 2^(failures−1), BACKOFF_MAX_MS)`.
     The network is also paused for the rest of the tick, and for a backoff
     that grows with consecutive failures, so an outage is not hammered.

Rows registered for a network other than the instance's
`SOROBAN_NETWORK_PASSPHRASE` cannot be checked with its RPC client. They are
released with `nextCheckAt = now + BACKOFF_MAX_MS` and logged as a warning.

## Coordination and restarts

- Any number of instances can run the worker. `SKIP LOCKED` keeps concurrent
  claims apart, and the lease keeps a claimed row out of other workers' claims
  while it is being checked.
- If a worker crashes mid-tick, its leases expire after `LEASE_MS` and another
  worker picks the rows up. Keep `LEASE_MS` well above the worst-case RPC call
  time (retries included).
- Shutdown: on `SIGTERM`/`SIGINT` the worker stops scheduling as the event
  listener stops. Checks already running finish (their database writes are
  covered by the shutdown transaction drain), and claimed rows that were not
  started are released untouched. Anything left leased by a forced exit just
  expires.

## Deployment

1. Run migrations. `1760000000019-AddTransactionAttemptReconcileLease` adds
   `leaseOwner`, `leaseExpiresAt`, `nextCheckAt`, `checkFailures` and the
   `(status, nextCheckAt)` index. Every new column is nullable or defaulted, so
   existing rows become eligible straight away and the old code keeps working.
2. Deploy. The worker starts with the server and is on by default. Set
   `PAYOUT_RECONCILER_ENABLED=false` to turn it off on an instance (for
   example during an RPC provider incident).
3. Tune with the `PAYOUT_RECONCILER_*` variables in `backend-env-vars.md`.
   Invalid or non-positive values fall back to the defaults.

## Monitoring

- Each tick that claimed anything logs `Payout reconciliation tick` with
  `workerId`, `claimed`, `checked`, `completed`, `failed`, `stillPending`,
  `rpcErrors`, `deferred` and `unsupportedNetwork`.
- `Payout reconciliation RPC check failed` (warn) carries the attempt id and
  its consecutive `failures`. If this keeps firing, check RPC provider health
  (`/health`).
- A steady `deferred` count means the per-tick budget or batch size is too
  small for the backlog.
- `npm run alert:pending-payouts` and the pending-transaction aging report
  still apply. With the worker running, a row that stays `pending` past the
  critical threshold points to an RPC outage, a network mismatch, or a stopped
  worker.
- To see rows the worker is currently holding:

  ```sql
  SELECT "txHash", "leaseOwner", "leaseExpiresAt", "nextCheckAt", "checkFailures"
    FROM transaction_attempts
   WHERE status = 'pending'
   ORDER BY "nextCheckAt" NULLS FIRST;
  ```

## Tests

`backend/src/services/payout-reconciliation-worker.test.ts` covers bounded
batches and concurrency, concurrent workers (each attempt checked once), RPC
outages and backoff, the per-network budget, stale pending expiry, late
success, safe restart after an expired lease, a racing on-demand completion,
graceful stop, and disabled mode.
