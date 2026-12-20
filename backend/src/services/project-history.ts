import { getDataSource } from "./database.js";
import { ProjectEditHistory } from "../entities/ProjectEditHistory.js";
import { logger } from "./logger.js";

/**
 * `required` — durable audit for critical/financial project changes. A
 * persistence failure is propagated so the caller cannot treat the mutation
 * as complete without its history record (use an outbox/reconciliation path
 * when the mutation also touched an on-chain system; the two do not share a
 * transaction).
 *
 * `best-effort` — non-critical telemetry only. Failures are logged and swallowed.
 */
export type ProjectHistoryPersistence = "required" | "best-effort";

export interface RecordProjectEditOptions {
  /** Defaults to `required`. Opt in to `best-effort` only for non-critical telemetry. */
  persistence?: ProjectHistoryPersistence;
  /** Request/correlation id for log joins. Raw change payloads are never logged. */
  correlationId?: string;
}

function errorMetadata(error: unknown): { error: string; errorCode?: string } {
  if (error instanceof Error) {
    return { error: error.message, errorCode: error.name };
  }
  return { error: String(error) };
}

export async function recordProjectEdit(
  projectId: string,
  actor: string,
  action: string,
  changes: Record<string, unknown>,
  options: RecordProjectEditOptions = {}
): Promise<void> {
  const persistence: ProjectHistoryPersistence = options.persistence ?? "required";
  const correlationId = options.correlationId;

  try {
    const dataSource = getDataSource();
    const repo = dataSource.getRepository(ProjectEditHistory);

    // Filter out secrets or sensitive information if any
    const sanitizedChanges = { ...changes };
    delete sanitizedChanges.owner; // owner is the actor, no need to duplicate

    const entry = repo.create({
      projectId,
      actor,
      action,
      changes: sanitizedChanges
    });
    await repo.save(entry);
    logger.info("Recorded project edit history", {
      action,
      projectId,
      correlationId,
      persistence
    });
  } catch (error) {
    const meta = {
      action,
      projectId,
      correlationId,
      persistence,
      ...errorMetadata(error)
    };
    if (persistence === "required") {
      logger.error("Required project edit history failed", meta);
      throw error;
    }
    logger.warn("Best-effort project edit history failed", meta);
  }
}

/**
 * Action prefix for prepared-but-unconfirmed mutations. Building an unsigned
 * transaction proves nothing happened on-chain: the wallet may refuse to sign,
 * the network may reject it, or it may never be submitted. Those requests are
 * stored as `intent.<action>` rows for audit/support and are never shown as
 * project history. The authoritative `<action>` row is written only by the
 * event listener once the contract event is confirmed on the ledger
 * (see project-mutation-confirmation.ts).
 */
export const INTENT_ACTION_PREFIX = "intent.";

export function isIntentAction(action: string): boolean {
  return action.startsWith(INTENT_ACTION_PREFIX);
}

/**
 * Records that a mutation transaction was prepared. Best-effort by default:
 * the audit row must never block the caller from receiving the unsigned XDR.
 */
export async function recordProjectMutationIntent(
  projectId: string,
  actor: string,
  action: string,
  changes: Record<string, unknown>,
  options: RecordProjectEditOptions = {}
): Promise<void> {
  await recordProjectEdit(projectId, actor, `${INTENT_ACTION_PREFIX}${action}`, changes, {
    persistence: "best-effort",
    ...options
  });
}
