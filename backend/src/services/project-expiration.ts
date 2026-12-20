import { In } from "typeorm";
import { ProjectEditHistory } from "../entities/ProjectEditHistory.js";
import { AppError, ErrorCode, ErrorType } from "../lib/errors.js";
import { getDataSource } from "./database.js";

const EXPIRATION_ACTIONS = [
  "expiration.configured",
  "expiration.updated",
  "expiration.cleared",
] as const;

const CREATION_ACTION = "split.created";

export interface ProjectExpiration {
  projectId: string;
  createdAt: string;
  expiresAt: string | null;
}

/**
 * Current-state projection key prefix. Each project's latest expiration state
 * is stored as a single row so lookups stay O(1) as ProjectEditHistory grows
 * (Issue #1744). The history table remains append-only.
 */
export const PROJECT_EXPIRATION_STATE_KEY_PREFIX = "project_expiration_state:";

function projectionKey(projectId: string): string {
  return `${PROJECT_EXPIRATION_STATE_KEY_PREFIX}${projectId}`;
}

interface ProjectExpirationState {
  projectId: string;
  createdAt: string;
  expiresAt: string | null;
  updatedAt: string;
}

async function recordExpirationEvent(
  projectId: string,
  actor: string,
  action: string,
  changes: Record<string, unknown>,
): Promise<void> {
  const repo = getDataSource().getRepository(ProjectEditHistory);
  await repo.save(repo.create({ projectId, actor, action, changes }));
}

/**
 * Writes the current expiration projection. Must be called in the same logical
 * unit as the history append so state and history stay consistent.
 */
async function writeExpirationState(state: ProjectExpirationState): Promise<void> {
  const repo = getDataSource().getRepository(ProjectEditHistory);
  // Projection is stored as a synthetic history row keyed by a reserved
  // action so it rides the existing append-only table without a schema change.
  // Latest projection is selected by createdAt DESC with this action.
  await repo.save(
    repo.create({
      projectId: state.projectId,
      actor: "system",
      action: "expiration.state",
      changes: {
        createdAt: state.createdAt,
        expiresAt: state.expiresAt,
        updatedAt: state.updatedAt,
      },
    }),
  );
}

async function readExpirationState(
  projectId: string,
): Promise<ProjectExpirationState | undefined> {
  const repo = getDataSource().getRepository(ProjectEditHistory);
  const row = await repo.findOne({
    where: { projectId, action: "expiration.state" },
    order: { createdAt: "DESC" },
  });
  if (!row) return undefined;
  const changes = row.changes ?? {};
  const createdAt = typeof changes.createdAt === "string" ? changes.createdAt : null;
  if (!createdAt) return undefined;
  const expiresAt = typeof changes.expiresAt === "string" ? changes.expiresAt : null;
  const updatedAt =
    typeof changes.updatedAt === "string"
      ? changes.updatedAt
      : row.createdAt.toISOString();
  return { projectId, createdAt, expiresAt, updatedAt };
}

async function readExpirationFromHistory(
  projectId: string,
): Promise<ProjectExpiration | undefined> {
  const repo = getDataSource().getRepository(ProjectEditHistory);
  // Bounded queries: one row for creation, one for the latest expiration
  // action. Never load the full history (Issue #1744).
  const creation = await repo.findOne({
    where: { projectId, action: CREATION_ACTION },
    order: { createdAt: "ASC" },
  });
  const latestExpiration = await repo.findOne({
    where: { projectId, action: In([...EXPIRATION_ACTIONS]) },
    order: { createdAt: "DESC" },
  });

  if (!creation && !latestExpiration) return undefined;

  const createdAtValue = creation?.changes?.createdAt;
  const createdAt = typeof createdAtValue === "string"
    ? createdAtValue
    : (creation ?? latestExpiration)!.createdAt.toISOString();

  if (!latestExpiration) {
    return { projectId, createdAt, expiresAt: null };
  }

  const expiresAt = latestExpiration.changes?.expiresAt;
  return {
    projectId,
    createdAt,
    expiresAt: typeof expiresAt === "string" ? expiresAt : null,
  };
}

/** Action under which a prepared (unsigned, unconfirmed) creation is stored. */
export const CREATION_INTENT_ACTION = `intent.${CREATION_ACTION}`;

/**
 * Stores the off-chain settings requested alongside an unsigned
 * `create_project` transaction. This is not project history: the project may
 * never be created. `recordSplitCreated` applies the stored `expiresAt` once
 * the event listener confirms the `project_created` event on-chain.
 */
export async function recordSplitCreationIntent(
  projectId: string,
  actor: string,
  expiresAt?: string,
  now = new Date(),
): Promise<void> {
  let normalized: string | null = null;
  if (expiresAt) {
    const deadline = new Date(expiresAt);
    if (Number.isNaN(deadline.getTime())) {
      throw expirationError(ErrorCode.INVALID_EXPIRATION, "Invalid expiration timestamp", 400);
    }
    if (deadline.getTime() <= now.getTime()) {
      throw expirationError(ErrorCode.EXPIRATION_IN_PAST, "expiresAt must be in the future", 400);
    }
    normalized = deadline.toISOString();
  }
  await recordExpirationEvent(projectId, actor, CREATION_INTENT_ACTION, {
    expiresAt: normalized,
    preparedAt: now.toISOString(),
  });
}

/**
 * Returns the `expiresAt` from the newest creation intent this owner prepared
 * for the project, if any.
 */
export async function findSplitCreationIntentExpiry(
  projectId: string,
  owner: string,
): Promise<string | undefined> {
  const repo = getDataSource().getRepository(ProjectEditHistory);
  const intent = await repo.findOne({
    where: { projectId, actor: owner, action: CREATION_INTENT_ACTION },
    order: { createdAt: "DESC" },
  });
  const expiresAt = intent?.changes?.expiresAt;
  return typeof expiresAt === "string" ? expiresAt : undefined;
}

export interface RecordSplitCreatedOptions {
  /** When the creation was confirmed (ledger close time). Defaults to now. */
  createdAt?: Date;
  /** Extra confirmed details stored on the `split.created` row. */
  details?: Record<string, unknown>;
}

/**
 * Writes the authoritative `split.created` history row and expiration state.
 * Only call this after the `project_created` event is confirmed on-chain.
 * An `expiresAt` that is no longer valid at confirmation time is dropped
 * rather than blocking the creation record.
 */
export async function recordSplitCreated(
  projectId: string,
  actor: string,
  expiresAt?: string,
  options: RecordSplitCreatedOptions = {},
): Promise<void> {
  const createdAt = options.createdAt ?? new Date();
  await recordExpirationEvent(projectId, actor, CREATION_ACTION, {
    ...options.details,
    createdAt: createdAt.toISOString(),
  });
  let expirationApplied = false;
  if (expiresAt) {
    try {
      await configureProjectExpiration(projectId, actor, expiresAt, createdAt);
      expirationApplied = true;
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
    }
  }
  if (!expirationApplied) {
    await writeExpirationState({
      projectId,
      createdAt: createdAt.toISOString(),
      expiresAt: null,
      updatedAt: createdAt.toISOString(),
    });
  }
}

export async function getProjectExpiration(
  projectId: string,
): Promise<ProjectExpiration | undefined> {
  // Prefer the current-state projection (bounded read).
  const projected = await readExpirationState(projectId);
  if (projected) {
    return {
      projectId: projected.projectId,
      createdAt: projected.createdAt,
      expiresAt: projected.expiresAt,
    };
  }

  // Fallback: efficient latest-event queries, then persist the projection so
  // subsequent lookups are O(1).
  const historical = await readExpirationFromHistory(projectId);
  if (historical) {
    await writeExpirationState({
      projectId: historical.projectId,
      createdAt: historical.createdAt,
      expiresAt: historical.expiresAt,
      updatedAt: new Date().toISOString(),
    }).catch(() => {
      // Projection write is best-effort on read; the historical answer stands.
    });
  }
  return historical;
}

export async function configureProjectExpiration(
  projectId: string,
  actor: string,
  expiresAt: string | null,
  createdAtOverride?: Date,
  now = new Date(),
): Promise<ProjectExpiration> {
  const existing = await getProjectExpiration(projectId);
  const createdAt = createdAtOverride ?? (existing ? new Date(existing.createdAt) : now);
  let normalizedExpiration: string | null = null;

  if (expiresAt !== null) {
    const deadline = new Date(expiresAt);
    if (Number.isNaN(deadline.getTime())) {
      throw expirationError(ErrorCode.INVALID_EXPIRATION, "Invalid expiration timestamp", 400);
    }
    if (deadline.getTime() <= createdAt.getTime()) {
      throw expirationError(
        ErrorCode.EXPIRATION_BEFORE_CREATION,
        "expiresAt must be after project creation time",
        400,
      );
    }
    if (deadline.getTime() <= now.getTime()) {
      throw expirationError(ErrorCode.EXPIRATION_IN_PAST, "expiresAt must be in the future", 400);
    }
    normalizedExpiration = deadline.toISOString();
  }

  const action = normalizedExpiration === null
    ? "expiration.cleared"
    : existing?.expiresAt
      ? "expiration.updated"
      : "expiration.configured";
  await recordExpirationEvent(projectId, actor, action, {
    createdAt: createdAt.toISOString(),
    expiresAt: normalizedExpiration,
  });
  await writeExpirationState({
    projectId,
    createdAt: createdAt.toISOString(),
    expiresAt: normalizedExpiration,
    updatedAt: now.toISOString(),
  });

  return {
    projectId,
    createdAt: createdAt.toISOString(),
    expiresAt: normalizedExpiration,
  };
}

/**
 * Rebuilds the current-state projection for a single project from history.
 * Safe to re-run (idempotent): each call appends the latest derived state.
 */
export async function backfillProjectExpirationState(
  projectId: string,
): Promise<ProjectExpiration | undefined> {
  const historical = await readExpirationFromHistory(projectId);
  if (!historical) return undefined;
  await writeExpirationState({
    projectId: historical.projectId,
    createdAt: historical.createdAt,
    expiresAt: historical.expiresAt,
    updatedAt: new Date().toISOString(),
  });
  return historical;
}

/**
 * Resumable backfill across projects that have history but no projection.
 * Pass a page size and the number of projects already processed; returns how
 * many were handled so callers can loop until `done` is true.
 */
export async function backfillProjectExpirationStates(
  batchSize = 100,
  offset = 0,
): Promise<{ processed: number; done: boolean }> {
  const repo = getDataSource().getRepository(ProjectEditHistory);
  const rows = await repo
    .createQueryBuilder("h")
    .select("h.projectId", "projectId")
    .where("h.action IN (:...actions)", {
      actions: [CREATION_ACTION, ...EXPIRATION_ACTIONS],
    })
    .groupBy("h.projectId")
    .offset(offset)
    .limit(batchSize)
    .getRawMany<{ projectId: string }>();

  let processed = 0;
  for (const row of rows) {
    await backfillProjectExpirationState(row.projectId);
    processed += 1;
  }
  return { processed, done: rows.length < batchSize };
}

export async function assertProjectNotExpired(projectId: string): Promise<void> {
  const expiration = await getProjectExpiration(projectId);
  if (!expiration?.expiresAt || new Date(expiration.expiresAt).getTime() > Date.now()) {
    return;
  }

  const repo = getDataSource().getRepository(ProjectEditHistory);
  const reached = await repo.findOne({
    where: { projectId, action: "expiration.reached" },
  });
  if (!reached) {
    await recordExpirationEvent(projectId, "system", "expiration.reached", {
      createdAt: expiration.createdAt,
      expiresAt: expiration.expiresAt,
    });
  }

  throw expirationError(
    ErrorCode.SPLIT_EXPIRED,
    "This split has expired; funding and distribution are closed",
    410,
  );
}

function expirationError(code: ErrorCode, message: string, status: number): AppError {
  const error = new AppError(
    status === 410 ? ErrorType.CONFLICT : ErrorType.VALIDATION,
    code,
    message,
  );
  (error as AppError & { statusCode?: number }).statusCode = status;
  return error;
}
