import { randomUUID } from "node:crypto";
import { getStellarRpcServer, loadStellarConfig, executeWithRetry } from "./stellar.js";
import { getDataSource } from "./database.js";
import { TransactionRecord } from "../entities/Transaction.js";
import { ServiceState } from "../entities/ServiceState.js";
import { logger } from "./logger.js";
import { scValToNative } from "@stellar/stellar-sdk";
import { fetchProjectById } from "./splits.service.js";
import {
  isConfirmedMutationEvent,
  recordConfirmedProjectMutation,
} from "./project-mutation-confirmation.js";
import { publishSseEvent } from "./SseEventBus.js";
import { getEventBus, TRANSACTION_CONFIRMED } from "./EventBus.js";
import { RpcResponseValidationError } from "../lib/errors.js";
import {
  contractSymbolSchema,
  getEventsResponseSchema,
  getLatestLedgerResponseSchema,
  payoutEventValueSchema,
  type ContractEvent,
} from "../schemas/stellar-rpc.schemas.js";
import {
  decodeContractValue,
  parseRpcResponse,
  rpcResponseValidationError,
} from "./rpc-response-validation.js";

// Polling cadence. Under normal operation we poll every 5s. After a streak of
// consecutive RPC failures we back off to 30s to avoid hammering an RPC that is
// down, then return to the normal cadence on the first successful poll.
export const NORMAL_POLL_INTERVAL_MS = 5_000;
export const BACKOFF_POLL_INTERVAL_MS = 30_000;
export const ERROR_THRESHOLD = 3;

// Catch-up batching. When the listener is behind the chain tip we process the
// missed range in bounded ledger windows so RPC load stays controlled. We
// never skip ahead past unprocessed ledgers (Issue #1745).
export const MAX_CATCHUP_LEDGERS = 10_000;
const STARTUP_LOOKBACK_LEDGERS = 100;

// Key under which the polling cursor is persisted in ServiceState so it
// survives process restarts.
export const EVENT_LISTENER_CURSOR_KEY = "event_listener_cursor";
// The cursor is opaque, so retain the corresponding ledger separately for
// operational lag monitoring across restarts.
export const EVENT_LISTENER_LAST_PROCESSED_LEDGER_KEY =
  "event_listener_last_processed_ledger";
// Distributed lease so only one replica polls a given stream (Issue #1746).
export const EVENT_LISTENER_LEASE_KEY = "event_listener_lease";
export const LEASE_TTL_MS = 30_000;
const LEASE_RENEW_INTERVAL_MS = 10_000;

export type ServiceStatus = "stopped" | "healthy" | "degraded";

let pollInterval: NodeJS.Timeout | null = null;
let leaseInterval: NodeJS.Timeout | null = null;
let isPolling = false;
let startLedger: number | null = null;
let cursor: string | null = null;
let ownerToken: string | null = null;
let leaseExpiresAtMs = 0;

// Resilience state.
let consecutiveErrors = 0;
let lastSuccessfulPoll: string | null = null;
let currentPollDelayMs = NORMAL_POLL_INTERVAL_MS;
let latestObservedLedger: number | null = null;
let lastProcessedLedger: number | null = null;
let lastLedgerObservationAt: string | null = null;

export interface EventListenerLedgerLag {
  latestLedger: number | null;
  lastProcessedLedger: number | null;
  lag: number | null;
  oldestPendingLedger: number | null;
  catchUpProgress: number | null;
  observedAt: string | null;
}

/**
 * Returns the listener's distance from the latest ledger seen in a successful
 * `getEvents` response. `lag` is null until the worker has processed an event
 * ledger (for example immediately after a cursor-only restart).
 */
export function getLedgerLag(): EventListenerLedgerLag {
  const lag = latestObservedLedger !== null && lastProcessedLedger !== null
    ? Math.max(0, latestObservedLedger - lastProcessedLedger)
    : null;

  const oldestPendingLedger =
    lastProcessedLedger !== null && latestObservedLedger !== null && latestObservedLedger > lastProcessedLedger
      ? lastProcessedLedger + 1
      : null;

  const catchUpProgress =
    latestObservedLedger !== null && lastProcessedLedger !== null && latestObservedLedger > 0
      ? Math.min(1, lastProcessedLedger / latestObservedLedger)
      : null;

  return {
    latestLedger: latestObservedLedger,
    lastProcessedLedger,
    lag,
    oldestPendingLedger,
    catchUpProgress,
    observedAt: lastLedgerObservationAt,
  };
}

/**
 * (Re)arms the polling timer at the requested cadence. Idempotent: if the timer
 * is already running at `delayMs`, it is left untouched so we don't churn timers
 * on every poll.
 */
function schedulePolling(delayMs: number): void {
  if (pollInterval && currentPollDelayMs === delayMs) {
    return;
  }

  if (pollInterval) {
    clearInterval(pollInterval);
  }

  currentPollDelayMs = delayMs;
  pollInterval = setInterval(() => {
    void pollEvents();
  }, delayMs);
}

/**
 * Bounds how far a single catch-up query may read. Unlike a skip-ahead window,
 * this never discards ledgers: `desiredStartLedger` is always honored so the
 * full missed range is processed in successive bounded batches (Issue #1745).
 */
export function capCatchUpWindow(
  latestLedger: number,
  desiredStartLedger: number
): number {
  return Math.max(1, desiredStartLedger);
}

/** Returns the exclusive end of the current catch-up batch window. */
export function catchUpBatchEnd(start: number, latestLedger: number): number {
  return Math.min(latestLedger, start + MAX_CATCHUP_LEDGERS - 1);
}

interface LeasePayload {
  owner: string;
  expiresAtMs: number;
}

function parseLease(value: string | undefined): LeasePayload | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<LeasePayload>;
    if (typeof parsed.owner !== "string" || typeof parsed.expiresAtMs !== "number") {
      return null;
    }
    return { owner: parsed.owner, expiresAtMs: parsed.expiresAtMs };
  } catch {
    return null;
  }
}

/** Database time in epoch milliseconds (avoids trusting local clocks). */
async function dbNowMs(): Promise<number> {
  const rows: Array<{ now: string | number | Date }> = await getDataSource().query(
    "SELECT CURRENT_TIMESTAMP AS now"
  );
  const raw = rows[0]?.now;
  const parsed = raw instanceof Date ? raw.getTime() : Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/**
 * Acquires (or renews) the singleton event-listener lease using database time.
 * Returns true when this process owns the lease after the attempt.
 */
export async function acquireLease(): Promise<boolean> {
  const ds = getDataSource();
  const stateRepo = ds.getRepository(ServiceState);
  const nowMs = await dbNowMs();
  const token = ownerToken ?? randomUUID();
  ownerToken = token;

  const existingRow = await stateRepo.findOneBy({ key: EVENT_LISTENER_LEASE_KEY });
  const existing = parseLease(existingRow?.value);
  const canTake =
    !existing ||
    existing.owner === token ||
    existing.expiresAtMs <= nowMs;

  if (!canTake) {
    leaseExpiresAtMs = existing.expiresAtMs;
    return false;
  }

  const payload: LeasePayload = {
    owner: token,
    expiresAtMs: nowMs + LEASE_TTL_MS,
  };
  await stateRepo.upsert(
    { key: EVENT_LISTENER_LEASE_KEY, value: JSON.stringify(payload) },
    { conflictPaths: ["key"] }
  );
  leaseExpiresAtMs = payload.expiresAtMs;
  return true;
}

/**
 * Renews the lease if this process still owns it. Returns false when the lease
 * was lost (expired and taken over, or owned by another worker).
 */
export async function renewLease(): Promise<boolean> {
  if (!ownerToken) return false;
  const ds = getDataSource();
  const stateRepo = ds.getRepository(ServiceState);
  const nowMs = await dbNowMs();
  const existingRow = await stateRepo.findOneBy({ key: EVENT_LISTENER_LEASE_KEY });
  const existing = parseLease(existingRow?.value);

  if (!existing || existing.owner !== ownerToken || existing.expiresAtMs <= nowMs) {
    return false;
  }

  const payload: LeasePayload = {
    owner: ownerToken,
    expiresAtMs: nowMs + LEASE_TTL_MS,
  };
  await stateRepo.upsert(
    { key: EVENT_LISTENER_LEASE_KEY, value: JSON.stringify(payload) },
    { conflictPaths: ["key"] }
  );
  leaseExpiresAtMs = payload.expiresAtMs;
  return true;
}

/** Releases the lease on graceful shutdown so another replica can take over. */
export async function releaseLease(): Promise<void> {
  if (!ownerToken) return;
  const stateRepo = getDataSource().getRepository(ServiceState);
  const existingRow = await stateRepo.findOneBy({ key: EVENT_LISTENER_LEASE_KEY });
  const existing = parseLease(existingRow?.value);
  if (existing?.owner === ownerToken) {
    await stateRepo.delete({ key: EVENT_LISTENER_LEASE_KEY });
  }
  ownerToken = null;
  leaseExpiresAtMs = 0;
}

/**
 * Fencing guard: true only while this worker still holds an unexpired lease.
 * Stale workers must not persist cursor advances after losing ownership.
 */
export function holdsLease(nowMs = Date.now()): boolean {
  return ownerToken !== null && leaseExpiresAtMs > nowMs;
}

/** True when the durable lease row still names this worker. */
async function leaseStillOwned(): Promise<boolean> {
  if (!ownerToken) return false;
  const stateRepo = getDataSource().getRepository(ServiceState);
  const existingRow = await stateRepo.findOneBy({ key: EVENT_LISTENER_LEASE_KEY });
  const existing = parseLease(existingRow?.value);
  return existing?.owner === ownerToken && existing.expiresAtMs > (await dbNowMs());
}

export async function startEventListenerService() {
  if (pollInterval) {
    logger.warn("EventListenerService is already running");
    return;
  }

  logger.info("Starting EventListenerService background worker...");

  consecutiveErrors = 0;

  try {
    const acquired = await acquireLease();
    if (!acquired) {
      logger.info(
        "EventListenerService: another worker holds the event-listener lease; standing by for takeover."
      );
    } else {
      leaseInterval = setInterval(() => {
        void (async () => {
          try {
            const ok = await renewLease();
            if (!ok) {
              logger.warn(
                "EventListenerService: lost the event-listener lease; stopping local polling."
              );
              stopEventListenerService();
            }
          } catch (err) {
            logger.error("EventListenerService: lease renewal failed", { err });
          }
        })();
      }, LEASE_RENEW_INTERVAL_MS);
    }

    const server = getStellarRpcServer();
    const stateRepo = getDataSource().getRepository(ServiceState);
    const persistedCursor = await stateRepo.findOneBy({ key: EVENT_LISTENER_CURSOR_KEY });
    const persistedLedger = await stateRepo.findOneBy({
      key: EVENT_LISTENER_LAST_PROCESSED_LEDGER_KEY,
    });
    const parsedPersistedLedger = Number(persistedLedger?.value);
    lastProcessedLedger = Number.isSafeInteger(parsedPersistedLedger) && parsedPersistedLedger >= 0
      ? parsedPersistedLedger
      : null;

    if (persistedCursor?.value) {
      cursor = persistedCursor.value;
      startLedger = null;
      logger.info("Initialized EventListenerService from persisted cursor");
      schedulePolling(NORMAL_POLL_INTERVAL_MS);
      return;
    }

    const latestLedger = parseRpcResponse(
      "getLatestLedger",
      getLatestLedgerResponseSchema,
      await executeWithRetry(() => server.getLatestLedger(), {
        operation: "getLatestLedger"
      })
    );

    // Resume from a small lookback to cover restart gaps. Never skip the
    // missed range: catch-up walks it in bounded batches (Issue #1745).
    const desiredStart = Math.max(1, latestLedger.sequence - STARTUP_LOOKBACK_LEDGERS);
    startLedger = capCatchUpWindow(latestLedger.sequence, desiredStart);

    logger.info(
      `Initialized EventListenerService to start polling from ledger: ${startLedger}`
    );
  } catch (error) {
    logger.error(
      "Failed to determine EventListenerService start position. Polling from latest.",
      { error }
    );
  }

  schedulePolling(NORMAL_POLL_INTERVAL_MS);
}

export function stopEventListenerService() {
  if (pollInterval) {
    clearInterval(pollInterval);
    pollInterval = null;
    currentPollDelayMs = NORMAL_POLL_INTERVAL_MS;
    consecutiveErrors = 0;
    logger.info("EventListenerService background worker stopped cleanly.");
  }
  if (leaseInterval) {
    clearInterval(leaseInterval);
    leaseInterval = null;
  }
  void releaseLease().catch((err) => {
    logger.error("EventListenerService: failed to release lease on shutdown", { err });
  });
}

/**
 * Health snapshot consumed by the readiness health check.
 *
 * - `status`: `stopped` (not running), `healthy` (running, no failure streak),
 *   or `degraded` (running but in an RPC failure back-off).
 * - `lastSuccessfulPoll`: ISO timestamp of the last poll that completed without
 *   error, or `null` if none yet.
 * - `consecutiveErrors`: number of consecutive failing polls.
 */
export function getServiceHealth(): {
  status: ServiceStatus;
  lastSuccessfulPoll: string | null;
  consecutiveErrors: number;
} {
  let status: ServiceStatus;
  if (!pollInterval) {
    status = "stopped";
  } else if (consecutiveErrors >= ERROR_THRESHOLD) {
    status = "degraded";
  } else {
    status = "healthy";
  }

  return { status, lastSuccessfulPoll, consecutiveErrors };
}

function readEventContractId(contractId: unknown): string | undefined {
  const contract = contractId as { contractId?: () => unknown } | undefined;
  if (typeof contract?.contractId !== "function") return undefined;
  const id = contract.contractId();
  return typeof id === "string" ? id : undefined;
}

/**
 * Issue #1494: validates a `payment_sent` / `collaborator_claimed` event and
 * returns the fields persisted as a completed payment. Throws
 * `RpcResponseValidationError` if the event did not come from the configured
 * contract, or its project ID, recipient or amount is malformed.
 */
function decodePayoutEvent(
  event: ContractEvent,
  eventName: string,
  projectIdTopic: string | undefined,
  expectedContractId: string
) {
  const method = `getEvents:${eventName}`;
  if (readEventContractId(event.contractId) !== expectedContractId) {
    throw rpcResponseValidationError(method, [
      { path: "contractId", message: "does not match the configured contract" },
    ]);
  }
  const projectId = contractSymbolSchema.safeParse(projectIdTopic);
  if (!projectId.success) {
    throw rpcResponseValidationError(method, [
      { path: "topic.1", message: "must be a project ID symbol" },
    ]);
  }
  const [recipient, amount] = decodeContractValue(method, payoutEventValueSchema, event.value);
  return {
    projectId: projectId.data,
    recipient,
    amount: amount.toString(),
    timestamp: Math.floor(Date.parse(event.ledgerClosedAt) / 1000),
  };
}

/** Records a failed poll and backs off the cadence once the threshold is hit. */
function recordPollFailure(error: unknown): void {
  consecutiveErrors += 1;
  logger.error("Error occurred in background Soroban event poll", {
    error,
    consecutiveErrors,
  });

  if (consecutiveErrors >= ERROR_THRESHOLD && currentPollDelayMs !== BACKOFF_POLL_INTERVAL_MS) {
    logger.warn(
      `EventListenerService: ${consecutiveErrors} consecutive poll failures; backing off poll interval to ${BACKOFF_POLL_INTERVAL_MS}ms.`
    );
    schedulePolling(BACKOFF_POLL_INTERVAL_MS);
  }
}

/** Records a successful poll and resets the cadence after a failure streak. */
function recordPollSuccess(): void {
  if (consecutiveErrors > 0) {
    logger.info(
      `EventListenerService: recovered after ${consecutiveErrors} consecutive failure(s).`
    );
  }
  consecutiveErrors = 0;
  lastSuccessfulPoll = new Date().toISOString();

  if (currentPollDelayMs !== NORMAL_POLL_INTERVAL_MS) {
    logger.info(
      `EventListenerService: resetting poll interval to ${NORMAL_POLL_INTERVAL_MS}ms after recovery.`
    );
    schedulePolling(NORMAL_POLL_INTERVAL_MS);
  }
}

export async function pollEvents() {
  if (isPolling) return;

  // Only the lease owner advances the shared cursor (Issue #1746).
  if (!holdsLease(Date.now())) {
    const acquired = await acquireLease().catch(() => false);
    if (!acquired) {
      return;
    }
    if (!leaseInterval) {
      leaseInterval = setInterval(() => {
        void renewLease().catch(() => undefined);
      }, LEASE_RENEW_INTERVAL_MS);
    }
  }

  isPolling = true;

  try {
    const config = loadStellarConfig();
    const server = getStellarRpcServer();
    const dataSource = getDataSource();
    const repo = dataSource.getRepository(TransactionRecord);

    const filters = [
      {
        type: "contract" as const,
        contractIds: [config.contractId],
      },
    ];

    // When starting from a ledger without a cursor, walk the missed range in
    // bounded resumable batches (page limit + sequential startLedger advance)
    // rather than skipping ahead (Issue #1745).
    const filterOptions: Parameters<typeof server.getEvents>[0] = cursor
      ? { filters, cursor, limit: 100 }
      : startLedger
      ? { filters, startLedger, limit: 100 }
      : { filters, cursor: "", limit: 100 };

    // Issue #1494: validate before reading anything. A malformed response
    // throws here, so nothing is recorded and the cursor does not move.
    // `latestLedger` and each event's `ledger` stay optional for
    // compatibility with older RPC servers.
    const response = parseRpcResponse(
      "getEvents",
      getEventsResponseSchema,
      await executeWithRetry(() => server.getEvents(filterOptions), {
        operation: "getEvents"
      })
    );
    const responseEvents = response.events;
    // An empty successful query has scanned through `latestLedger`, even if
    // the contract emitted no matching events. Treat that as caught up so a
    // quiet contract still exports a useful zero-lag gauge.
    const batchLastProcessedLedger = Math.max(
      lastProcessedLedger ?? 0,
      ...(responseEvents
        .map((event) => event.ledger)
        .filter((ledger): ledger is number => ledger !== undefined)),
      responseEvents.length === 0 ? response.latestLedger ?? latestObservedLedger ?? 0 : 0,
    );

    const newRecords: TransactionRecord[] = [];

    for (const event of responseEvents) {
      try {
        const topics = (event.topic ?? []).map((topic) => {
          try {
            return String(scValToNative(topic));
          } catch {
            return "";
          }
        });

        const eventName = topics[0] || "";

        // Project lifecycle mutations: write authoritative history only now
        // that the contract event is on the ledger. Idempotent per txHash, and
        // a failure throws so the cursor does not move past this event.
        if (isConfirmedMutationEvent(eventName)) {
          if ((event as { inSuccessfulContractCall?: boolean }).inSuccessfulContractCall === false) {
            continue;
          }
          const method = `getEvents:${eventName}`;
          if (readEventContractId(event.contractId) !== config.contractId) {
            throw rpcResponseValidationError(method, [
              { path: "contractId", message: "does not match the configured contract" },
            ]);
          }
          const mutationProjectId = contractSymbolSchema.safeParse(topics[1]);
          if (!mutationProjectId.success) {
            throw rpcResponseValidationError(method, [
              { path: "topic.1", message: "must be a project ID symbol" },
            ]);
          }
          let eventOwner: string | undefined;
          if (eventName === "project_created") {
            try {
              const value = scValToNative(event.value);
              if (typeof value === "string") eventOwner = value;
            } catch {
              eventOwner = undefined;
            }
          }
          await recordConfirmedProjectMutation(
            {
              eventName,
              projectId: mutationProjectId.data,
              txHash: event.txHash,
              ledger: event.ledger,
              ledgerClosedAt: event.ledgerClosedAt,
              ...(eventOwner ? { eventOwner } : {}),
            },
            {
              contractId: config.contractId,
              networkPassphrase: config.networkPassphrase,
              getTransaction: (hash) =>
                executeWithRetry(() => server.getTransaction(hash), {
                  operation: "getTransaction:projectMutation",
                }),
            }
          );
          continue;
        }

        if (
          eventName !== "payment_sent" &&
          eventName !== "collaborator_claimed" &&
          eventName !== "distribution_complete"
        ) {
          continue;
        }
        const txHash = event.txHash;

        if (eventName === "distribution_complete") {
          logger.info("Indexed milestone event", {
            eventName,
            projectId: topics[1] || "",
            txHash,
            ledgerClosedAt: event.ledgerClosedAt,
          });
          continue;
        }
        const { projectId, recipient, amount, timestamp } = decodePayoutEvent(
          event,
          eventName,
          topics[1],
          config.contractId
        );

        // Skip already-indexed transactions. The DB also enforces uniqueness
        // on txHash, but this avoids redundant work during polling.
        const existing = await repo.findOneBy({ txHash });
        if (existing) {
          continue;
        }

        // Resolve the project's token address; fall back to "Native".
        let token = "Native";
        try {
          const project = await fetchProjectById(projectId);
          if (project && typeof project === "object" && "token" in project) {
            token = String(project.token);
          }
        } catch (err) {
          logger.warn(
            `Could not resolve token address for project ${projectId}. Using fallback.`,
            { err }
          );
        }

        newRecords.push(
          repo.create({
            roundId: projectId,
            recipient,
            amount,
            token,
            timestamp,
            txHash,
            status: "completed",
          })
        );
      } catch (eventError) {
        // Fail the whole batch: skipping would advance the cursor past a
        // payment that was never recorded. Pruned/unavailable RPC history is
        // also treated as a hard failure so operators escalate reconciliation
        // instead of silently discarding financial events (Issue #1745).
        if (eventError instanceof RpcResponseValidationError) {
          throw eventError;
        }
        logger.error("Error processing polled Soroban event", {
          event,
          error: eventError,
        });
        // A database failure must not advance the cursor past this event (#1795).
        throw eventError;
      }
    }

    if (response.latestLedger !== undefined) {
      latestObservedLedger = response.latestLedger;
      lastLedgerObservationAt = new Date().toISOString();
    }

    const nextCursor = response.cursor ?? cursor;

    // Fence: refuse to persist a cursor advance after losing the lease so a
    // stale worker cannot clobber a newer owner's progress (Issue #1746).
    if (!(await leaseStillOwned())) {
      logger.warn(
        "EventListenerService: lease lost before commit; discarding in-memory batch without advancing the cursor."
      );
      return;
    }

    // Persist the new records AND the advanced cursor in a single transaction,
    // so after a restart we never skip events relative to what was committed,
    // nor re-process a batch that was already committed (Issue #619).
    if (
      newRecords.length > 0 ||
      (nextCursor && nextCursor !== cursor) ||
      batchLastProcessedLedger > (lastProcessedLedger ?? 0)
    ) {
      await dataSource.transaction(async (manager) => {
        if (newRecords.length > 0) {
          await manager.upsert(TransactionRecord, newRecords, {
            conflictPaths: ["txHash"],
            skipUpdateIfNoValuesChanged: true,
          });
        }
        if (nextCursor) {
          await manager.upsert(
            ServiceState,
            { key: EVENT_LISTENER_CURSOR_KEY, value: nextCursor },
            { conflictPaths: ["key"] }
          );
        }
        if (batchLastProcessedLedger > (lastProcessedLedger ?? 0)) {
          await manager.upsert(
            ServiceState,
            {
              key: EVENT_LISTENER_LAST_PROCESSED_LEDGER_KEY,
              value: String(batchLastProcessedLedger),
            },
            { conflictPaths: ["key"] }
          );
        }
      });

      if (newRecords.length > 0) {
        logger.info(
          `Upserted ${newRecords.length} transaction record(s) from current event batch.`
        );

        // Real-time push: notify the generic event bus (Issue #618) and the
        // txHash-keyed SSE bus so connected clients are updated immediately.
        for (const record of newRecords) {
          getEventBus().emit(TRANSACTION_CONFIRMED, record);
          publishSseEvent(record.txHash, {
            txHash: record.txHash,
            roundId: record.roundId,
            recipient: record.recipient,
            amount: record.amount,
            token: record.token,
            timestamp: record.timestamp,
            status: record.status,
          });
        }
      }
    }

    // Advance the in-memory cursor and emit SSE only after a successful commit.
    if (nextCursor) {
      cursor = nextCursor;
      startLedger = null;
    } else if (startLedger !== null) {
      // Walk the missed range in bounded batches instead of skipping it.
      const batchEnd = catchUpBatchEnd(startLedger, latestObservedLedger ?? startLedger);
      if (batchEnd >= (latestObservedLedger ?? batchEnd)) {
        startLedger = null;
      } else {
        startLedger = batchEnd + 1;
      }
    }
    if (batchLastProcessedLedger > (lastProcessedLedger ?? 0)) {
      lastProcessedLedger = batchLastProcessedLedger;
    }
    recordPollSuccess();
  } catch (error) {
    recordPollFailure(error);
  } finally {
    isPolling = false;
  }
}
