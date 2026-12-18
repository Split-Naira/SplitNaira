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
