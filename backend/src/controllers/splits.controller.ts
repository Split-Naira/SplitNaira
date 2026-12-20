import type { Request, Response, NextFunction } from "express";

import {
  depositSchema,
  listProjectsSchema,
  lockProjectSchema,
  projectIdParamSchema,
} from "../schemas/splits.js";
import {
  buildDepositUnsignedXdr,
  buildLockProjectUnsignedXdr,
  decodeCursor,
  encodeCursor,
  fetchProjectById,
  listProjects as listProjectsService,
  searchProjectsPage,
  serializeBigInts,
  simulateReadOnlyContractCall,
} from "../services/splits.service.js";
import { invalidateCache, invalidateCacheByPrefix } from "../services/stellar.js";
import { recordProjectMutationIntent } from "../services/project-history.js";
import { contractU32Schema } from "../schemas/stellar-rpc.schemas.js";
import { decodeContractValue } from "../services/rpc-response-validation.js";
import { deriveParticipantStatuses, type Collaborator } from "../lib/split-lifecycle.js";
import { createPayoutHistoryService } from "../services/PayoutHistoryService.js";
import { logger } from "../services/logger.js";
import { AppError, ErrorCode, ErrorType } from "../lib/errors.js";
import { getArchivedAtByProject } from "../services/project-archival.service.js";

/**
 * Archival is an off-chain marker (#1315). A database outage must not hide
 * on-chain projects, so the status degrades to `undefined` ("unknown") and
 * clients treat unknown as "not known to be archived" (#1731).
 */
async function annotateArchival<T extends Record<string, unknown>>(
  projects: T[],
): Promise<Array<T & { archived?: boolean; archivedAt?: string | null }>> {
  const ids = projects
    .map((p) => (typeof p.projectId === "string" ? p.projectId : typeof p.project_id === "string" ? p.project_id : null))
    .filter((id): id is string => id !== null);
  try {
    const statuses = await getArchivedAtByProject(ids);
    return projects.map((p) => {
      const id = (p.projectId ?? p.project_id) as string | undefined;
      const archivedAt = id ? statuses.get(id) ?? null : null;
      return { ...p, archived: archivedAt !== null, archivedAt: archivedAt ? archivedAt.toISOString() : null };
    });
  } catch (error) {
    logger.warn("Project archival status unavailable", { error });
    return projects;
  }
}

export class SplitsController {
  private readonly payoutHistoryService = createPayoutHistoryService();

  /**
   * List projects with pagination, search and type filtering.
   */
  async listProjects(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<Response | void> {
    try {
      const parsed = listProjectsSchema.safeParse(req.query);

      if (!parsed.success) {
        throw new AppError(
          ErrorType.VALIDATION,
          ErrorCode.VALIDATION_ERROR,
          "Invalid query parameters.",
          undefined,
          parsed.error.flatten(),
        );
      }

      let { start, limit, search, type, cursor } = parsed.data;

      // Cursor takes precedence over the explicit start value.
      if (cursor) {
        try {
          start = decodeCursor(cursor);
        } catch {
          throw new AppError(
            ErrorType.VALIDATION,
            ErrorCode.VALIDATION_ERROR,
            "Invalid pagination cursor.",
          );
        }
      }

      // Sequential on purpose: a deterministic RPC call order keeps retries,
      // rate limiting and test fixtures predictable.
      let projects: Record<string, unknown>[];
      let totalCount: number;
      if (search || type) {
        // #1751: search runs over the whole index on the server, so `total`
        // and `hasMore` describe the matches for this query, not all projects.
        const result = await searchProjectsPage(start, limit, search, type);
        projects = await annotateArchival(result.items as Record<string, unknown>[]);
        totalCount = result.total;
      } else {
        projects = await annotateArchival(
          (await listProjectsService(start, limit, search, type)) as Record<string, unknown>[],
        );
        const total = await simulateReadOnlyContractCall("get_project_count");
        totalCount = total
          ? decodeContractValue("simulateTransaction:get_project_count", contractU32Schema, total)
          : 0;
      }

      const hasMore = start + projects.length < totalCount;
      const nextCursor = hasMore ? encodeCursor(start + limit) : null;

      return res.status(200).json(
        serializeBigInts({
          projects,
          total: totalCount,
          start,
          limit,
          hasMore,
          nextCursor,
        }),
      );
    } catch (error) {
      return next(error);
    }
  }

  /**
   * Get a project by ID.
   */
  async getProject(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<Response | void> {
    try {
      const projectId = projectIdParamSchema.parse(req.params.projectId);

      const project = await fetchProjectById(projectId);
      if (!project)
        throw new AppError(ErrorType.RPC, ErrorCode.NOT_FOUND, `Project ${projectId} not found.`);

      let participantPaymentStatuses = null;
      try {
        const payments = await this.payoutHistoryService.getPayoutsByRound(projectId);
        const collaborators = (project as { collaborators?: unknown }).collaborators;
        participantPaymentStatuses = deriveParticipantStatuses(
          Array.isArray(collaborators) ? (collaborators as Collaborator[]) : [],
          payments,
        );
      } catch (error) {
        logger.warn("Participant payment statuses unavailable", { projectId, error });
      }

      let archival: { archived?: boolean; archivedAt?: string | null } = {};
      try {
        const archivedAt = (await getArchivedAtByProject([projectId])).get(projectId) ?? null;
        archival = { archived: archivedAt !== null, archivedAt: archivedAt ? archivedAt.toISOString() : null };
      } catch (error) {
        logger.warn("Project archival status unavailable", { projectId, error });
      }

      return res.status(200).json(
        serializeBigInts({ ...(project as Record<string, unknown>), ...archival, participantPaymentStatuses }),
      );
    } catch (error) {
      return next(error);
    }
  }

  /**
   * Return the explicitly allowlisted share-page view of a locked project.
   * Unlocked projects and missing projects deliberately share one 404 shape.
   */
  async getPublicSummary(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<Response | void> {
    try {
      const projectId = projectIdParamSchema.parse(req.params.projectId);
      const project = await fetchProjectById(projectId);
      if (!project || typeof project !== "object") {
        throw new AppError(ErrorType.RPC, ErrorCode.NOT_FOUND, "Public project summary not found.");
      }

      const record = project as Record<string, unknown>;
      if (record.locked !== true) {
        throw new AppError(ErrorType.RPC, ErrorCode.NOT_FOUND, "Public project summary not found.");
      }

      const rawCollaborators = Array.isArray(record.collaborators) ? record.collaborators : [];
      const summary = {
        projectId: record.projectId ?? record.project_id ?? projectId,
        title: record.title,
        projectType: record.projectType ?? record.project_type,
        locked: true as const,
        collaborators: rawCollaborators.map((value) => {
          const collaborator = value as Record<string, unknown>;
          return {
            alias: collaborator.alias,
            basisPoints: collaborator.basisPoints ?? collaborator.basis_points,
          };
        }),
      };

      const publicSummary = publicProjectSummarySchema.parse(summary);
      res.setHeader("Cache-Control", "public, max-age=30, stale-while-revalidate=30");
      return res.status(200).json(publicSummary);
    } catch (error) {
      return next(error);
    }
  }

  /**
   * Build an unsigned XDR transaction for locking a project.
   */
  async lockProject(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<Response | void> {
    try {
      const projectId = projectIdParamSchema.parse(req.params.projectId);
      const body = lockProjectSchema.parse(req.body);
      const result = await buildLockProjectUnsignedXdr({ projectId, owner: body.owner });
      // Intent only: the lock is recorded in project history once the
      // project_locked event is confirmed on-chain.
      await recordProjectMutationIntent(projectId, body.owner, "project.locked", { locked: true });
      return res.status(200).json(result);
    } catch (error) {
      return next(error);
    }
  }

  /**
   * Build an unsigned XDR transaction for depositing into a project.
   */
  async deposit(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<Response | void> {
    try {
      const projectId = projectIdParamSchema.parse(req.params.projectId);
      const body = depositSchema.parse(req.body);
      const result = await buildDepositUnsignedXdr({
        projectId,
        from: body.from,
        amount: body.amount,
        token: body.token,
      });
      invalidateCache(`project:${projectId}`);
      invalidateCacheByPrefix("list_projects:");
      return res.status(200).json(result);
    } catch (error) {
      return next(error);
    }
  }
}