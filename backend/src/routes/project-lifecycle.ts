/**
 * Project lifecycle routes (#1729, #1731).
 *
 *   GET  /splits/:projectId/activity        – paginated, redacted off-chain edit history
 *   GET  /splits/:projectId/project-history – canonical alias for /activity (same handler)
 *   GET  /splits/:projectId/archival        – current archival status + archive/restore history
 *   POST /splits/:projectId/archive         – owner-only archive (off-chain marker)
 *   POST /splits/:projectId/restore         – owner-only restore
 *
 * Reads are limited to the project owner and listed collaborators. Writes are
 * limited to the on-chain owner. The requester is the verified
 * `X-Stellar-Address` header, never a body field.
 *
 * Dependencies are injectable so the routes are testable without RPC or a
 * database; production wiring uses the real services.
 */

import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { requireStellarAddress } from "../middleware/project-access.js";
import { sendErrorResponse } from "../middleware/error.js";
import { canAccessProject, type ProjectAccessTarget } from "../services/auth.js";
import { projectIdParamSchema } from "../schemas/splits.js";
import {
  ACTIVITY_DEFAULT_LIMIT,
  ACTIVITY_MAX_LIMIT,
  InvalidActivityCursorError,
  listProjectActivity,
  type ProjectActivityPage,
} from "../services/project-activity.js";
import {
  ALLOWED_WHEN_ARCHIVED,
  AlreadyArchivedError,
  NotArchivedError,
  archiveProject,
  getBlockedArchivedActions,
  listArchivalEvents,
  restoreProject,
} from "../services/project-archival.service.js";
import type { ProjectArchival } from "../entities/ProjectArchival.js";
import { fetchProjectById } from "../services/splits.service.js";
import { recordProjectEdit } from "../services/project-history.js";
import { invalidateCache, invalidateCacheByPrefix } from "../services/stellar.js";
import { logger } from "../services/logger.js";

export interface ProjectLifecycleDeps {
  resolveAccessTarget(projectId: string): Promise<ProjectAccessTarget | null>;
  listActivity(
    projectId: string,
    options: { cursor?: string; limit?: number },
  ): Promise<ProjectActivityPage>;
  listArchivalEvents(projectId: string): Promise<ProjectArchival[]>;
  archive(input: { projectId: string; archivedBy: string; reason?: string | null }): Promise<ProjectArchival>;
  restore(input: { projectId: string; restoredBy: string }): Promise<ProjectArchival>;
  recordEdit(projectId: string, actor: string, action: string, changes: Record<string, unknown>): Promise<void>;
  onProjectChanged(projectId: string): void;
}

async function defaultResolveAccessTarget(projectId: string): Promise<ProjectAccessTarget | null> {
  const project = (await fetchProjectById(projectId)) as Record<string, unknown> | null | undefined;
  if (!project || typeof project !== "object") return null;
  const collaborators = Array.isArray(project.collaborators)
    ? (project.collaborators as Array<{ address?: unknown }>)
        .map((c) => (typeof c?.address === "string" ? c.address : null))
        .filter((a): a is string => a !== null)
    : [];
  return { owner: String(project.owner ?? ""), collaborators };
}

export const defaultProjectLifecycleDeps: ProjectLifecycleDeps = {
  resolveAccessTarget: defaultResolveAccessTarget,
  listActivity: listProjectActivity,
  listArchivalEvents,
  archive: archiveProject,
  restore: restoreProject,
  recordEdit: recordProjectEdit,
  onProjectChanged: (projectId) => {
    invalidateCache(`project:${projectId}`);
    invalidateCacheByPrefix("list_projects:");
  },
};

const activityQuerySchema = z.object({
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(ACTIVITY_MAX_LIMIT).default(ACTIVITY_DEFAULT_LIMIT),
});

const archiveBodySchema = z.object({
  reason: z.string().trim().max(500).optional(),
});

function serializeArchival(event: ProjectArchival) {
  return {
    id: event.id,
    archivedBy: event.archivedBy,
    archivedAt: event.archivedAt.toISOString(),
    reason: event.reason,
    restoredBy: event.restoredBy,
    restoredAt: event.restoredAt ? event.restoredAt.toISOString() : null,
  };
}

function buildArchivalState(
  projectId: string,
  requester: string,
  target: ProjectAccessTarget,
  events: ProjectArchival[],
) {
  const latest = events[0] ?? null;
  const archived = latest !== null && latest.restoredAt === null;
  const isOwner = target.owner === requester;
  return {
    projectId,
    archived,
    archivedAt: archived && latest ? latest.archivedAt.toISOString() : null,
    archivedBy: archived && latest ? latest.archivedBy : null,
    reason: archived && latest ? latest.reason : null,
    blockedActions: archived ? getBlockedArchivedActions() : [],
    allowedActions: archived ? [...ALLOWED_WHEN_ARCHIVED] : null,
    canArchive: isOwner && !archived,
    canRestore: isOwner && archived,
    events: events.map(serializeArchival),
  };
}

export function createProjectLifecycleRouter(
  deps: ProjectLifecycleDeps = defaultProjectLifecycleDeps,
): Router {
  const router = Router();

  /**
   * Resolves the project, enforces owner/collaborator read access and stores
   * the access target on `res.locals.projectAccess`.
   */
  async function requireReadAccess(req: Request, res: Response, next: NextFunction) {
    try {
      const parsedId = projectIdParamSchema.safeParse(req.params.projectId);
      if (!parsedId.success) {
        return sendErrorResponse(res, 400, "validation_error", "Invalid projectId format.");
      }
      const target = await deps.resolveAccessTarget(parsedId.data);
      if (!target) {
        return sendErrorResponse(res, 404, "project_not_found", "Project not found.");
      }
      if (!canAccessProject(res.locals.requesterAddress as string, target)) {
        return sendErrorResponse(
          res,
          403,
          "forbidden",
          "Only the project owner and collaborators can view this project's lifecycle data.",
        );
      }
      res.locals.projectId = parsedId.data;
      res.locals.projectAccess = target;
      return next();
    } catch (error) {
      return next(error);
    }
  }

  function requireOwner(req: Request, res: Response, next: NextFunction) {
    const target = res.locals.projectAccess as ProjectAccessTarget;
    if (target.owner !== res.locals.requesterAddress) {
      return sendErrorResponse(res, 403, "forbidden_not_owner", "Only the project owner can perform this action.");
    }
    return next();
  }

  /**
   * Shared handler for the activity feed. Used by both
   * `GET /:projectId/activity` and `GET /:projectId/project-history`.
   */
  async function handleActivityRequest(req: Request, res: Response): Promise<Response> {
    try {
      const parsed = activityQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return sendErrorResponse(res, 400, "validation_error", "Invalid query parameters.");
      }
      const page = await deps.listActivity(res.locals.projectId as string, parsed.data);
      return res.status(200).json(page);
    } catch (error) {
      if (error instanceof InvalidActivityCursorError) {
        return sendErrorResponse(res, 400, "invalid_cursor", "Invalid activity cursor.");
      }
      logger.warn("Project activity unavailable", { projectId: req.params.projectId, error });
      return sendErrorResponse(
        res,
        503,
        "activity_unavailable",
        "Project activity history is temporarily unavailable.",
      );
    }
  }

  router.get(
    "/:projectId/activity",
    requireStellarAddress,
    requireReadAccess,
    handleActivityRequest,
  );

  /**
   * GET /:projectId/project-history
   *
   * Canonical project-history read endpoint. Exposes the same keyset-paginated,
   * redacted `ProjectEditHistory` feed as `/activity`. Both routes share
   * identical auth, pagination, and redaction behaviour; `/project-history` is
   * the name the original issue requested and is what external clients reference.
   */
  router.get(
    "/:projectId/project-history",
    requireStellarAddress,
    requireReadAccess,
    handleActivityRequest,
  );

  router.get(
    "/:projectId/archival",
    requireStellarAddress,
    requireReadAccess,
    async (req: Request, res: Response) => {
      const projectId = res.locals.projectId as string;
      try {
        const events = await deps.listArchivalEvents(projectId);
        return res
          .status(200)
          .json(buildArchivalState(projectId, res.locals.requesterAddress, res.locals.projectAccess, events));
      } catch (error) {
        logger.warn("Project archival state unavailable", { projectId, error });
        return sendErrorResponse(
          res,
          503,
          "archival_state_unavailable",
          "Archival status could not be loaded. Try again shortly.",
        );
      }
    },
  );

  router.post(
    "/:projectId/archive",
    requireStellarAddress,
    requireReadAccess,
    requireOwner,
    async (req: Request, res: Response, next: NextFunction) => {
      const projectId = res.locals.projectId as string;
      const requester = res.locals.requesterAddress as string;
      try {
        const body = archiveBodySchema.safeParse(req.body ?? {});
        if (!body.success) {
          return sendErrorResponse(res, 400, "validation_error", "Invalid request payload.");
        }
        await deps.archive({ projectId, archivedBy: requester, reason: body.data.reason ?? null });
        await deps.recordEdit(projectId, requester, "project.archived", {
          reason: body.data.reason ?? null,
        });
        deps.onProjectChanged(projectId);
        const events = await deps.listArchivalEvents(projectId);
        return res
          .status(200)
          .json(buildArchivalState(projectId, requester, res.locals.projectAccess, events));
      } catch (error) {
        if (error instanceof AlreadyArchivedError) {
          return sendErrorResponse(res, 409, "already_archived", error.message);
        }
        return next(error);
      }
    },
  );

  router.post(
    "/:projectId/restore",
    requireStellarAddress,
    requireReadAccess,
    requireOwner,
    async (req: Request, res: Response, next: NextFunction) => {
      const projectId = res.locals.projectId as string;
      const requester = res.locals.requesterAddress as string;
      try {
        await deps.restore({ projectId, restoredBy: requester });
        await deps.recordEdit(projectId, requester, "project.restored", {});
        deps.onProjectChanged(projectId);
        const events = await deps.listArchivalEvents(projectId);
        return res
          .status(200)
          .json(buildArchivalState(projectId, requester, res.locals.projectAccess, events));
      } catch (error) {
        if (error instanceof NotArchivedError) {
          return sendErrorResponse(res, 409, "not_archived", error.message);
        }
        return next(error);
      }
    },
  );

  return router;
}

export const projectLifecycleRouter = createProjectLifecycleRouter();
