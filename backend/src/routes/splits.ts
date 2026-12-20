import { Request, Response, NextFunction, Router } from "express";
import {
  Address,
  BASE_FEE,
  Contract,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

import {
  loadStellarConfig,
  getStellarRpcServer,
  RequestValidationError,
  executeWithRetry,
  invalidateCache,
  invalidateCacheByPrefix,
  getCached,
  setCached,
  getCacheStats,
  READ_CACHE_TTL_MS,
} from "../services/stellar.js";

import { AppError, ErrorCode, ErrorType, translateSorobanError } from "../lib/errors.js";

import {
  stellarAddressSchema,
  createSplitSchema,
  projectIdParamSchema,
  updateMetadataSchema,
  updateCollaboratorsSchema,
  allowlistQuerySchema,
  distributeSchema,
  historyQuerySchema,
  adminTokenSchema,
  pauseDistributionsSchema,
  isTokenAllowedQuerySchema,
  unallocatedQuerySchema,
  withdrawUnallocatedSchema,
  claimSchema,
  updateExpirationSchema,
} from "../schemas/splits.js";

import {
  AdminAllowlistResponseSchema,
  AdminStatusResponseSchema,
  AdminIsTokenAllowedResponseSchema,
  AdminTokenCountResponseSchema,
  AdminUnallocatedResponseSchema,
  AdminCacheStatsResponseSchema,
  AdminUnsignedXdrResponseSchema,
} from "../schemas/admin.schemas.js";
import { withResponseValidation } from "../middleware/validateResponse.js";
import { sendErrorResponse } from "../middleware/error.js";
import {
  claimableInfoSchema,
  contractBoolSchema,
  contractU32Schema,
  getEventsResponseSchema,
  stroopAmountSchema,
  tokenDecimalsSchema,
} from "../schemas/stellar-rpc.schemas.js";
import {
  decodeContractValue,
  parseRpcResponse,
  readSimulationRetval,
} from "../services/rpc-response-validation.js";

import {
  buildHistoryTopicFilters,
  decodeRoundHistoryEventValue,
  decodePaymentHistoryEventValue,
} from "../services/contract-helpers.js";

import {
  serializeBigInts,
  buildCreateProjectUnsignedXdr,
  simulateReadOnlyContractCall,
  buildUpdateCollaboratorsUnsignedXdr,
  buildUpdateMetadataUnsignedXdr,
  buildPauseDistributionsUnsignedXdr,
  buildUnpauseDistributionsUnsignedXdr,
  buildAllowTokenUnsignedXdr,
  buildDisallowTokenUnsignedXdr,
  buildWithdrawUnallocatedUnsignedXdr,
  buildClaimUnsignedXdr,
  buildUnsignedContractCall,
  assertProjectOwner,
} from "../services/splits.service.js";
import { logger } from "../services/logger.js";
import { idempotencyMiddleware } from "../middleware/idempotency.js";
import { recordProjectMutationIntent } from "../services/project-history.js";
import {
  assertProjectNotExpired,
  configureProjectExpiration,
  recordSplitCreationIntent,
} from "../services/project-expiration.js";

// Re-export all schemas, contract helpers, and services for backwards compatibility
export {
  stellarAddressSchema,
  collaboratorSchema,
  createSplitSchema,
  projectIdParamSchema,
  lockProjectSchema,
  depositSchema,
  listProjectsSchema,
  updateMetadataSchema,
  updateCollaboratorsSchema,
  allowlistQuerySchema,
  distributeSchema,
  historyQuerySchema,
  adminTokenSchema,
  pauseDistributionsSchema,
  isTokenAllowedQuerySchema,
  unallocatedQuerySchema,
  withdrawUnallocatedSchema,
  claimSchema,
} from "../schemas/splits.js";

export {
  AdminAllowlistResponseSchema,
  AdminStatusResponseSchema,
  AdminIsTokenAllowedResponseSchema,
  AdminTokenCountResponseSchema,
  AdminUnallocatedResponseSchema,
  AdminCacheStatsResponseSchema,
  AdminUnsignedXdrResponseSchema,
} from "../schemas/admin.schemas.js";

export {
  toCollaboratorScVal,
  buildCreateProjectContractArgs,
  buildUpdateCollaboratorsContractArgs,
  buildLockProjectContractArgs,
  buildDepositContractArgs,
  buildAdminTokenContractArgs,
  parseStellarAddress,
  buildHistoryTopicFilters,
  decodeRoundHistoryEventValue,
  decodePaymentHistoryEventValue,
} from "../services/contract-helpers.js";

export {
  serializeBigInts,
  buildUnsignedContractCall,
  buildCreateProjectUnsignedXdr,
  simulateReadOnlyContractCall,
  fetchProjectsFromContract,
  buildUpdateCollaboratorsUnsignedXdr,
  buildUpdateMetadataUnsignedXdr,
  buildPauseDistributionsUnsignedXdr,
  buildUnpauseDistributionsUnsignedXdr,
  buildAllowTokenUnsignedXdr,
  buildDisallowTokenUnsignedXdr,
  buildWithdrawUnallocatedUnsignedXdr,
  buildClaimUnsignedXdr,
  encodeCursor,
  decodeCursor,
} from "../services/splits.service.js";

function sendValidationError(
  res: Response,
  requestId: string,
  message: string,
  details: Record<string, unknown> = {}
) {
  // #1640: `code` matches the shared errorHandler envelope for validation failures.
  return res.status(400).json({
    error: "validation_error",
    code: ErrorCode.VALIDATION_ERROR,
    message,
    requestId,
    details,
  });
}

function sendRpcError(res: Response, requestId: string, message: string, status = 502) {
  return res.status(status).json({
    error: "rpc_error",
    code: "RPC_ERROR",
    message,
    requestId,
    details: {},
  });
}

import { SplitsController } from "../controllers/splits.controller.js";

export const splitsRouter = Router();
const ctrl = new SplitsController();

splitsRouter.get("/", ctrl.listProjects.bind(ctrl));
splitsRouter.get("/:projectId/public-summary", ctrl.getPublicSummary.bind(ctrl));
splitsRouter.get("/:projectId", ctrl.getProject.bind(ctrl));
/**
 * @openapi
 * POST /splits/{projectId}/lock
 * summary: Lock a project permanently
 * description: Builds an unsigned XDR to permanently lock a project against further changes.
 * tags: [Splits]
 */
splitsRouter.post("/:projectId/lock", ctrl.lockProject.bind(ctrl));
splitsRouter.post("/:projectId/deposit", ctrl.deposit.bind(ctrl));

splitsRouter.patch("/:projectId/expiration", async (req, res, next) => {
  try {
    const parsedId = projectIdParamSchema.safeParse(req.params.projectId);
    const parsedBody = updateExpirationSchema.safeParse(req.body);
    if (!parsedId.success || !parsedBody.success) {
      return sendValidationError(res, res.locals.requestId, "Invalid request payload.", {
        params: parsedId.success ? null : parsedId.error.flatten(),
        body: parsedBody.success ? null : parsedBody.error.flatten(),
      });
    }

    const projectId = parsedId.data;
    await assertProjectOwner(projectId, parsedBody.data.owner);
    await assertProjectNotExpired(projectId);
    const expiration = await configureProjectExpiration(
      projectId,
      parsedBody.data.owner,
      parsedBody.data.expiresAt,
    );
    invalidateCache(`project:${projectId}`);
    invalidateCacheByPrefix("list_projects:");
    return res.status(200).json(expiration);
  } catch (error) {
    return next(error);
  }
});

function logPaymentsAdminAction(res: Response, action: string, details: Record<string, unknown>) {
  logger.info("Payments admin action prepared", {
    action,
    ...details,
  });
}

/**
 * Allowlist caching contract (Issue #1095): the allowlist reads
 * (`/admin/allowlist`, `/admin/is-token-allowed`, `/admin/token-count`)
 * intentionally bypass the read cache. `allow-token`/`disallow-token` only
 * build unsigned XDR, and the admin wallet submits it, so the backend can't
 * tell when the allowlist changes. If these reads are ever cached, add
 * invalidation too; `allowlist-cache-invalidation.test.ts` checks this.
 */
splitsRouter.get(
  "/admin/allowlist",
  withResponseValidation(
    AdminAllowlistResponseSchema,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const requestId = res.locals.requestId;
        const parsed = allowlistQuerySchema.safeParse(req.query);
        if (!parsed.success) {
          return sendValidationError(
            res,
            requestId,
            "Invalid request payload.",
            parsed.error.flatten()
          );
        }

        const { start, limit } = parsed.data;

        try {
          const [adminRetval, countRetval, tokensRetval] = await Promise.all([
            simulateReadOnlyContractCall("get_admin"),
            simulateReadOnlyContractCall("get_allowed_token_count"),
            simulateReadOnlyContractCall("get_allowed_tokens", [
              xdr.ScVal.scvU32(start),
              xdr.ScVal.scvU32(limit),
            ]),
          ]);

          const adminValue = adminRetval ? scValToNative(adminRetval) : null;
          const countValue = countRetval
            ? decodeContractValue(
                "simulateTransaction:get_allowed_token_count",
                contractU32Schema,
                countRetval
              )
            : 0;
          const tokensValue = tokensRetval ? scValToNative(tokensRetval) : [];

          return res
            .status(200)
            .json(serializeBigInts({ admin: adminValue, count: countValue, tokens: tokensValue }));
        } catch (error) {
          if (error instanceof RequestValidationError) {
            return sendValidationError(res, requestId, error.message);
          }
          throw error;
        }
      } catch (error) {
        return next(error);
      }
    }
  )
);

splitsRouter.patch("/:projectId/metadata", async (req, res, next) => {
  try {
    const requestId = res.locals.requestId;

    const parsedParams = projectIdParamSchema.safeParse(req.params.projectId);
    const parsedBody = updateMetadataSchema.safeParse(req.body);

    if (!parsedParams.success || !parsedBody.success) {
      return sendValidationError(res, requestId, "Invalid request payload.", {
        params: parsedParams.success ? null : parsedParams.error.flatten(),
        body: parsedBody.success ? null : parsedBody.error.flatten(),
      });
    }

    try {
      const result = await buildUpdateMetadataUnsignedXdr({
        projectId: parsedParams.data,
        owner: parsedBody.data.owner,
        title: parsedBody.data.title,
        projectType: parsedBody.data.projectType,
      });
      // Intent only; history is written when metadata_updated is confirmed.
      await recordProjectMutationIntent(parsedParams.data, parsedBody.data.owner, "metadata.updated", {
        title: parsedBody.data.title,
        projectType: parsedBody.data.projectType
      });
      return res.status(200).json(result);
    } catch (error) {
      if (error instanceof RequestValidationError) {
        return sendValidationError(res, requestId, error.message);
      }
      throw error;
    }
  } catch (error) {
    return next(error);
  }
});

splitsRouter.put("/:projectId/collaborators", async (req, res, next) => {
  try {
    const requestId = res.locals.requestId;

    const parsedParams = projectIdParamSchema.safeParse(req.params.projectId);
    const parsedBody = updateCollaboratorsSchema.safeParse(req.body);

    if (!parsedParams.success || !parsedBody.success) {
      return sendValidationError(res, requestId, "Invalid request payload.", {
        params: parsedParams.success ? null : parsedParams.error.flatten(),
        body: parsedBody.success ? null : parsedBody.error.flatten(),
      });
    }

    try {
      const result = await buildUpdateCollaboratorsUnsignedXdr({
        projectId: parsedParams.data,
        owner: parsedBody.data.owner,
        collaborators: parsedBody.data.collaborators,
      });
      // Intent only; history is written when collaborators_updated is confirmed.
      await recordProjectMutationIntent(parsedParams.data, parsedBody.data.owner, "collaborators.updated", {
        collaborators: parsedBody.data.collaborators
      });
      return res.status(200).json(result);
    } catch (error) {
      if (error instanceof RequestValidationError) {
        return sendValidationError(res, requestId, error.message);
      }
      throw error;
    }
  } catch (error) {
    return next(error);
  }
});

/**
 * @openapi
 * POST /splits
 * summary: Create a new split project
 * description: >
 *   Builds an unsigned XDR to create a split project. Accepts an optional
 *   `Idempotency-Key` header (Issue #888): replaying the same key with an
 *   identical payload returns the original response instead of resubmitting;
 *   replaying it with a different payload returns 409 IDEMPOTENCY_KEY_CONFLICT.
 *   Keys expire after IDEMPOTENCY_KEY_TTL_MS (default 24h).
 * tags: [Splits]
 */
splitsRouter.post("/", idempotencyMiddleware(), async (req, res, next) => {
  try {
    const requestId = res.locals.requestId;
    const parsed = createSplitSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendValidationError(
        res,
        requestId,
        "Invalid request payload.",
        parsed.error.flatten()
      );
    }

    try {
      const result = await buildCreateProjectUnsignedXdr(parsed.data);
      // Intent only: split.created is written once project_created is
      // confirmed on-chain (EventListenerService).
      await recordSplitCreationIntent(parsed.data.projectId, parsed.data.owner, parsed.data.expiresAt);
      // Invalidate list cache so newly created project appears immediately
      invalidateCacheByPrefix("list_projects:");
      return res.status(200).json(result);
    } catch (error) {
      if (error instanceof RequestValidationError) {
        return sendValidationError(res, requestId, error.message);
      }
      throw error;
    }
  } catch (error) {
    return next(error);
  }
});

splitsRouter.post(
  "/:projectId/distribute",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsedId = projectIdParamSchema.safeParse(req.params.projectId);
      if (!parsedId.success) {
        throw new AppError(
          ErrorType.VALIDATION,
          ErrorCode.VALIDATION_ERROR,
          "Invalid projectId format.",
          undefined,
          parsedId.error.flatten()
        );
      }
      const projectId = parsedId.data;
      await assertProjectNotExpired(projectId);

      const parsedBody = distributeSchema.safeParse(req.body);
      if (!parsedBody.success) {
        throw new AppError(
          ErrorType.VALIDATION,
          ErrorCode.VALIDATION_ERROR,
          "Invalid request payload.",
          { message: "Check the distribution request body." },
          parsedBody.error.flatten()
        );
      }

      const config = loadStellarConfig();
      const sourceAddress = parsedBody.data.sourceAddress || config.simulatorAccount;

      try {
        const pausedRetval = await simulateReadOnlyContractCall("is_distributions_paused");
        const isPaused = pausedRetval
          ? decodeContractValue(
              "simulateTransaction:is_distributions_paused",
              contractBoolSchema,
              pausedRetval
            )
          : false;
        if (isPaused) {
          return sendErrorResponse(
            res,
            409,
            "distributions_paused",
            "Distributions are paused by the contract admin. Please try again after unpause.",
          );
        }

        const result = await buildUnsignedContractCall({
          sourceAddress,
          sourceRoleLabel: "source",
          operation: "distribute",
          args: [nativeToScVal(projectId, { type: "symbol" })],
        });

        // Evict cached project data; distribution round and balance will change
        invalidateCache(`project:${projectId}`);
        invalidateCacheByPrefix("list_projects:");

        return res.status(200).json(result);
      } catch (error) {
        if (error instanceof RequestValidationError) {
          throw new AppError(ErrorType.ACCOUNT_STATE, ErrorCode.ACCOUNT_NOT_FOUND, error.message, {
            message: "The account used to trigger distribution must exist and be funded.",
            action: "Check Source Wallet",
          });
        }
        throw translateSorobanError(error);
      }
    } catch (error) {
      return next(error);
    }
  }
);

splitsRouter.get(
  "/:projectId/claimable/:address",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const requestId = res.locals.requestId;
      const parsedProjectId = projectIdParamSchema.safeParse(req.params.projectId);
      const parsedAddress = stellarAddressSchema.safeParse(req.params.address);

      if (!parsedProjectId.success || !parsedAddress.success) {
        return sendValidationError(res, requestId, "Invalid request payload.", {
          params: {
            projectId: parsedProjectId.success ? null : parsedProjectId.error.flatten(),
            address: parsedAddress.success ? null : parsedAddress.error.flatten(),
          },
        });
      }

      const projectId = parsedProjectId.data;
      const address = parsedAddress.data;
      const config = loadStellarConfig();
      const server = getStellarRpcServer();

      let sourceAccount;
      try {
        sourceAccount = await executeWithRetry(() => server.getAccount(config.simulatorAccount), {
          operation: "getAccount",
        });
      } catch {
        return sendRpcError(res, requestId, "RPC operation failed.");
      }

      let simulated;
      try {
        const contract = new Contract(config.contractId);
        const tx = new TransactionBuilder(sourceAccount, {
          fee: BASE_FEE,
          networkPassphrase: config.networkPassphrase,
        })
          .addOperation(
            contract.call(
              "get_claimable",
              nativeToScVal(projectId, { type: "symbol" }),
              Address.fromString(address).toScVal()
            )
          )
          .setTimeout(300)
          .build();

        simulated = await executeWithRetry(() => server.simulateTransaction(tx), {
          operation: "simulateTransaction",
        });
      } catch (error) {
        throw translateSorobanError(error);
      }

      const retval = readSimulationRetval("get_claimable", simulated);
      if (!retval) {
        return sendRpcError(res, requestId, "RPC operation failed.");
      }
      const claimable = decodeContractValue(
        "simulateTransaction:get_claimable",
        claimableInfoSchema,
        retval
      );

      return res.status(200).json({
        projectId,
        address,
        claimable: serializeBigInts(claimable),
      });
    } catch (error) {
      return next(error);
    }
  }
);

splitsRouter.post(
  "/admin/allow-token",
  withResponseValidation(
    AdminUnsignedXdrResponseSchema,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const requestId = res.locals.requestId;
        const parsed = adminTokenSchema.safeParse(req.body);
        if (!parsed.success) {
          return sendValidationError(
            res,
            requestId,
            "Invalid request payload.",
            parsed.error.flatten()
          );
        }

        try {
          const result = await buildAllowTokenUnsignedXdr(parsed.data);
          logPaymentsAdminAction(res, "allow_token", {
            admin: parsed.data.admin,
            token: parsed.data.token,
          });
          return res.status(200).json(result);
        } catch (error) {
          if (error instanceof RequestValidationError) {
            return sendValidationError(res, requestId, error.message);
          }
          throw error;
        }
      } catch (error) {
        return next(error);
      }
    }
  )
);

splitsRouter.post(
  "/admin/disallow-token",
  withResponseValidation(
    AdminUnsignedXdrResponseSchema,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const requestId = res.locals.requestId;
        const parsed = adminTokenSchema.safeParse(req.body);
        if (!parsed.success) {
          return sendValidationError(
            res,
            requestId,
            "Invalid request payload.",
            parsed.error.flatten()
          );
        }

        try {
          const result = await buildDisallowTokenUnsignedXdr(parsed.data);
          logPaymentsAdminAction(res, "disallow_token", {
            admin: parsed.data.admin,
            token: parsed.data.token,
          });
          return res.status(200).json(result);
        } catch (error) {
          if (error instanceof RequestValidationError) {
            return sendValidationError(res, requestId, error.message);
          }
          throw error;
        }
      } catch (error) {
        return next(error);
      }
    }
  )
);

/**
 * @openapi
 * POST /splits/admin/pause-distributions
 * summary: Pause all distributions
 * description: Builds an unsigned XDR to pause contract-wide fund distributions. Requires admin API key.
 * tags: [Admin]
 */
splitsRouter.post(
  "/admin/pause-distributions",
  withResponseValidation(
    AdminUnsignedXdrResponseSchema,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const requestId = res.locals.requestId;
        const parsed = pauseDistributionsSchema.safeParse(req.body);
        if (!parsed.success) {
          return sendValidationError(
            res,
            requestId,
            "Invalid request payload.",
            parsed.error.flatten()
          );
        }

        try {
          const result = await buildPauseDistributionsUnsignedXdr(parsed.data);
          logPaymentsAdminAction(res, "pause_distributions", {
            admin: parsed.data.admin,
          });
          return res.status(200).json(result);
        } catch (error) {
          if (error instanceof RequestValidationError) {
            return sendValidationError(res, requestId, error.message);
          }
          throw error;
        }
      } catch (error) {
        return next(error);
      }
    }
  )
);

splitsRouter.post(
  "/admin/unpause-distributions",
  withResponseValidation(
    AdminUnsignedXdrResponseSchema,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const requestId = res.locals.requestId;
        const parsed = pauseDistributionsSchema.safeParse(req.body);
        if (!parsed.success) {
          return sendValidationError(
            res,
            requestId,
            "Invalid request payload.",
            parsed.error.flatten()
          );
        }

        try {
          const result = await buildUnpauseDistributionsUnsignedXdr(parsed.data);
          logPaymentsAdminAction(res, "unpause_distributions", {
            admin: parsed.data.admin,
          });
          return res.status(200).json(result);
        } catch (error) {
          if (error instanceof RequestValidationError) {
            return sendValidationError(res, requestId, error.message);
          }
          throw error;
        }
      } catch (error) {
        return next(error);
      }
    }
  )
);

splitsRouter.get("/:projectId/history", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsedId = projectIdParamSchema.safeParse(req.params.projectId);
    if (!parsedId.success) {
      throw new AppError(
        ErrorType.VALIDATION,
        ErrorCode.VALIDATION_ERROR,
        "Invalid projectId format.",
        undefined,
        parsedId.error.flatten()
      );
    }
    const projectId = parsedId.data;

    const parsedQuery = historyQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      throw new AppError(
        ErrorType.VALIDATION,
        ErrorCode.VALIDATION_ERROR,
        "Invalid query parameters.",
        { message: "Check cursor and limit parameters." }
      );
    }
    const { cursor, limit } = parsedQuery.data;

    const config = loadStellarConfig();
    const server = getStellarRpcServer();

    const { topicProjectId, roundTopic, paymentTopic } = buildHistoryTopicFilters(projectId);

    const rawRoundEventResponse = await executeWithRetry(
      () =>
        server.getEvents({
          cursor,
          filters: [
            {
              type: "contract",
              contractIds: [config.contractId],
              topics: [[roundTopic], [topicProjectId]],
            },
          ],
          limit,
        }),
      { operation: "getEvents" }
    );

    const rawPaymentEventResponse = await executeWithRetry(
      () =>
        server.getEvents({
          cursor,
          filters: [
            {
              type: "contract",
              contractIds: [config.contractId],
              topics: [[paymentTopic], [topicProjectId]],
            },
          ],
          limit,
        }),
      { operation: "getEvents" }
    );

    const roundEventResponse = parseRpcResponse(
      "getEvents",
      getEventsResponseSchema,
      rawRoundEventResponse
    );
    const paymentEventResponse = parseRpcResponse(
      "getEvents",
      getEventsResponseSchema,
      rawPaymentEventResponse
    );

    const events = [
      ...roundEventResponse.events.map((e) => {
        const decoded = decodeRoundHistoryEventValue(e.value);
        return {
          type: "round",
          round: decoded.round,
          amount: decoded.amount,
          txHash: e.txHash,
          ledgerCloseTime: e.ledgerClosedAt,
          id: e.id,
        };
      }),
      ...paymentEventResponse.events.map((e) => {
        const decoded = decodePaymentHistoryEventValue(e.value);
        return {
          type: "payment",
          recipient: decoded.recipient,
          amount: decoded.amount,
          txHash: e.txHash,
          ledgerCloseTime: e.ledgerClosedAt,
          id: e.id,
        };
      }),
    ].sort((a, b) => b.ledgerCloseTime.localeCompare(a.ledgerCloseTime));

    // Prefer the server-provided pagination cursor when available
    const nextCursor = roundEventResponse.cursor || paymentEventResponse.cursor || null;

    return res.status(200).json({
      items: serializeBigInts(events),
      nextCursor,
    });
  } catch (error) {
    return next(error);
  }
});

// ============================================================
// Issue #152: Admin contract-state read routes
// ============================================================

splitsRouter.get(
  "/admin/status",
  withResponseValidation(
    AdminStatusResponseSchema,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const requestId = res.locals.requestId;
        try {
          const [adminRetval, pausedRetval] = await Promise.all([
            simulateReadOnlyContractCall("get_admin"),
            simulateReadOnlyContractCall("is_distributions_paused"),
          ]);

          const admin = adminRetval ? String(scValToNative(adminRetval)) : null;
          const isPaused = pausedRetval
            ? decodeContractValue(
                "simulateTransaction:is_distributions_paused",
                contractBoolSchema,
                pausedRetval
              )
            : false;

          return res.status(200).json({ admin, isPaused });
        } catch (error) {
          if (error instanceof RequestValidationError) {
            return res
              .status(400)
              .json({
                error: "validation_error",
                code: ErrorCode.VALIDATION_ERROR,
                message: error.message,
                requestId,
                details: {},
              });
          }
          throw error;
        }
      } catch (error) {
        return next(error);
      }
    }
  )
);

splitsRouter.get(
  "/admin/is-token-allowed",
  withResponseValidation(
    AdminIsTokenAllowedResponseSchema,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const requestId = res.locals.requestId;
        const parsed = isTokenAllowedQuerySchema.safeParse(req.query);
        if (!parsed.success) {
          return sendValidationError(
            res,
            requestId,
            "Invalid request payload.",
            parsed.error.flatten()
          );
        }
        const { token } = parsed.data;

        try {
          const retval = await simulateReadOnlyContractCall("is_token_allowed", [
            Address.fromString(token).toScVal(),
          ]);
          const isAllowed = retval
            ? decodeContractValue("simulateTransaction:is_token_allowed", contractBoolSchema, retval)
            : false;
          return res.status(200).json({ token, isAllowed });
        } catch (error) {
          if (error instanceof RequestValidationError) {
            return res
              .status(400)
              .json({
                error: "validation_error",
                code: ErrorCode.VALIDATION_ERROR,
                message: error.message,
                requestId,
                details: {},
              });
          }
          throw error;
        }
      } catch (error) {
        return next(error);
      }
    }
  )
);

splitsRouter.get(
  "/admin/token-count",
  withResponseValidation(
    AdminTokenCountResponseSchema,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const requestId = res.locals.requestId;
        try {
          const retval = await simulateReadOnlyContractCall("get_allowed_token_count");
          const count = retval
            ? decodeContractValue(
                "simulateTransaction:get_allowed_token_count",
                contractU32Schema,
                retval
              )
            : 0;
          return res.status(200).json({ count });
        } catch (error) {
          if (error instanceof RequestValidationError) {
            return res
              .status(400)
              .json({
                error: "validation_error",
                code: ErrorCode.VALIDATION_ERROR,
                message: error.message,
                requestId,
                details: {},
              });
          }
          throw error;
        }
      } catch (error) {
        return next(error);
      }
    }
  )
);

// ============================================================
// Issue #166: Unallocated token recovery routes
// ============================================================

splitsRouter.get(
  "/admin/unallocated",
  withResponseValidation(
    AdminUnallocatedResponseSchema,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const requestId = res.locals.requestId;
        const parsed = unallocatedQuerySchema.safeParse(req.query);
        if (!parsed.success) {
          return sendValidationError(
            res,
            requestId,
            "Invalid request payload.",
            parsed.error.flatten()
          );
        }
        const { token } = parsed.data;

        try {
          const retval = await simulateReadOnlyContractCall("get_unallocated_balance", [
            Address.fromString(token).toScVal(),
          ]);
          const unallocated = retval
            ? decodeContractValue(
                "simulateTransaction:get_unallocated_balance",
                stroopAmountSchema,
                retval
              ).toString()
            : "0";
          return res.status(200).json({ token, unallocated });
        } catch (error) {
          if (error instanceof RequestValidationError) {
            return res
              .status(400)
              .json({
                error: "validation_error",
                code: ErrorCode.VALIDATION_ERROR,
                message: error.message,
                requestId,
                details: {},
              });
          }
          throw error;
        }
      } catch (error) {
        return next(error);
      }
    }
  )
);

splitsRouter.post(
  "/admin/withdraw-unallocated",
  withResponseValidation(
    AdminUnsignedXdrResponseSchema,
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const requestId = res.locals.requestId;
        const parsed = withdrawUnallocatedSchema.safeParse(req.body);
        if (!parsed.success) {
          return sendValidationError(
            res,
            requestId,
            "Invalid request payload.",
            parsed.error.flatten()
          );
        }

        try {
          const result = await buildWithdrawUnallocatedUnsignedXdr(parsed.data);
          logPaymentsAdminAction(res, "withdraw_unallocated", {
            admin: parsed.data.admin,
            token: parsed.data.token,
            to: parsed.data.to,
            amount: parsed.data.amount,
          });
          return res.status(200).json(result);
        } catch (error) {
          if (error instanceof RequestValidationError) {
            return res
              .status(400)
              .json({
                error: "validation_error",
                code: ErrorCode.VALIDATION_ERROR,
                message: error.message,
                requestId,
                details: {},
              });
          }
          throw error;
        }
      } catch (error) {
        return next(error);
      }
    }
  )
);

// ============================================================
// Wave 5: self-service claim endpoint
// ============================================================

splitsRouter.post("/:projectId/claim", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const requestId = res.locals.requestId;

    const parsedParams = projectIdParamSchema.safeParse(req.params.projectId);
    const parsedBody = claimSchema.safeParse(req.body);

    if (!parsedParams.success || !parsedBody.success) {
      return sendValidationError(res, requestId, "Invalid request payload.", {
        params: parsedParams.success ? null : parsedParams.error.flatten(),
        body: parsedBody.success ? null : parsedBody.error.flatten(),
      });
    }

    try {
      const result = await buildClaimUnsignedXdr({
        projectId: parsedParams.data,
        claimer: parsedBody.data.claimer,
      });
      // Evict cached project state; balance will change after submission
      invalidateCache(`project:${parsedParams.data}`);
      invalidateCacheByPrefix("list_projects:");
      return res.status(200).json(result);
    } catch (error) {
      if (error instanceof RequestValidationError) {
        return sendValidationError(res, requestId, error.message);
      }
      throw error;
    }
  } catch (error) {
    return next(error);
  }
});

// ============================================================
// Token metadata (#1851): verified, on-chain token precision
// ============================================================

splitsRouter.get(
  "/token-metadata/:token",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const requestId = res.locals.requestId;
      const parsedToken = stellarAddressSchema.safeParse(req.params.token);

      if (!parsedToken.success) {
        return sendValidationError(res, requestId, "Invalid request payload.", {
          params: { token: parsedToken.error.flatten() },
        });
      }

      const token = parsedToken.data;
      const cacheKey = `token_decimals:${token}`;
      const cached = getCached<number>(cacheKey);
      if (cached !== undefined) {
        return res.status(200).json({ token, decimals: cached });
      }

      const config = loadStellarConfig();
      const server = getStellarRpcServer();

      let sourceAccount;
      try {
        sourceAccount = await executeWithRetry(() => server.getAccount(config.simulatorAccount), {
          operation: "getAccount",
        });
      } catch {
        return sendRpcError(res, requestId, "RPC operation failed.");
      }

      let simulated;
      try {
        const contract = new Contract(token);
        const tx = new TransactionBuilder(sourceAccount, {
          fee: BASE_FEE,
          networkPassphrase: config.networkPassphrase,
        })
          .addOperation(contract.call("decimals"))
          .setTimeout(300)
          .build();

        simulated = await executeWithRetry(() => server.simulateTransaction(tx), {
          operation: "simulateTransaction",
        });
      } catch (error) {
        throw translateSorobanError(error);
      }

      const retval = readSimulationRetval("decimals", simulated);
      if (!retval) {
        return sendRpcError(res, requestId, "RPC operation failed.");
      }
      const decimals = decodeContractValue("simulateTransaction:decimals", tokenDecimalsSchema, retval);

      // Precision is immutable for the life of a token contract; cache far
      // longer than the usual read TTL.
      setCached(cacheKey, decimals, 24 * 60 * 60 * 1000);

      return res.status(200).json({ token, decimals });
    } catch (error) {
      return next(error);
    }
  }
);

// ============================================================
// Cache diagnostics (non-sensitive internal endpoint)
// ============================================================

splitsRouter.get(
  "/admin/cache-stats",
  withResponseValidation(AdminCacheStatsResponseSchema, (_req: Request, res: Response) => {
    res.status(200).json({ ...getCacheStats(), ttlMs: READ_CACHE_TTL_MS });
  })
);
