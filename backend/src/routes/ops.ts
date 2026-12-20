import { Router } from "express";
import { getEnvDiagnostics } from "../config/env.js";
import { getDataSource } from "../services/database.js";
import { getCacheStats } from "../services/stellar.js";
import { getLedgerLag, getServiceHealth } from "../services/EventListenerService.js";
import { createPayoutHistoryService } from "../services/PayoutHistoryService.js";
import { withResponseValidation } from "../middleware/validateResponse.js";
import { authJwtMiddleware } from "../middleware/auth-jwt.js";
import { requireOperatorPermission } from "../middleware/operator-auth.js";
import { adminLimiter } from "../middleware/rate-limit.js";
import { sendErrorResponse } from "../middleware/error.js";
import {
  OpsStatusResponseSchema,
  OpsBackfillResponseSchema,
  MainnetReadinessResponseSchema,
} from "../schemas/admin.schemas.js";
import { getIdempotencyConflictsTotal, getIdempotencyReplaysTotal } from "../services/metrics.js";
import {
  auditBackfillRejectionsMiddleware,
  OpsBackfillRequestSchema,
  recordOpsBackfillAudit,
  validateBackfillRange,
} from "../services/ops-backfill.js";
import { logger } from "../services/logger.js";

const payoutHistory = createPayoutHistoryService();

export const opsRouter = Router();

/**
 * All /ops routes require a valid x-ops-api-key header.
 * Public liveness and readiness probes live under /health and /health/live
 * / /health/ready — those remain unauthenticated and are suitable for
 * load-balancer and orchestrator probes.
 */
opsRouter.use(requireOpsAccess);

interface ReadinessComponent {
  ok: boolean;
  message?: string;
  details?: Record<string, unknown>;
}

export interface MainnetReadinessResponse {
  status: "ready" | "not_ready";
  requestId?: string;
  error?: string;
  message?: string;
  details?: Record<string, unknown>;
  components: {
    env: ReadinessComponent;
    db: ReadinessComponent;
    cache: ReadinessComponent;
    deploy: ReadinessComponent & {
      productionSecrets?: {
        mainnetContractId: boolean;
        renderBackendDeployHookUrl: boolean;
      };
      contractIdMatch?: boolean;
      databasePoolMax?: number;
      readCacheTtlMs?: number;
      readCacheMaxEntries?: number;
    };
  };
}

opsRouter.post(
  "/backfill",
  auditBackfillRejectionsMiddleware,
  adminLimiter,
  authJwtMiddleware,
  requireOperatorPermission("ops:backfill"),
  withResponseValidation(OpsBackfillResponseSchema, async (req, res) => {
    const parsedBody = OpsBackfillRequestSchema.safeParse(req.body);
    if (!parsedBody.success) {
      res.locals.opsBackfillAuditReason = "invalid_request_body";
      const flattened = parsedBody.error.flatten();
      sendErrorResponse(res, 400, "validation_error", "Invalid request payload.", {
        fieldErrors: flattened.fieldErrors,
        formErrors: flattened.formErrors,
      });
      return;
    }

    const { fromLedger } = parsedBody.data;
    const ledgerLag = getLedgerLag() as
      | { latestLedger?: number | null; lastProcessedLedger?: number | null }
      | null
      | undefined;
    const latestLedger =
      ledgerLag && typeof ledgerLag === "object"
        ? ledgerLag.latestLedger ?? ledgerLag.lastProcessedLedger ?? null
        : null;
    const range = validateBackfillRange(fromLedger, latestLedger);
    if (!range.ok) {
      res.locals.opsBackfillAuditReason = range.error;
      sendErrorResponse(res, range.status, range.error, range.message, range.details);
      return;
    }

    const audited = await recordOpsBackfillAudit(req, res, {
      outcome: "accepted",
      fromLedger,
      reason: "authorized",
      statusCode: 200,
    });
    res.locals.opsBackfillAudited = true;
    if (!audited) {
      sendErrorResponse(
        res,
        503,
        "audit_unavailable",
        "Unable to persist the backfill audit record; backfill was not started.",
      );
      return;
    }

    try {
      await payoutHistory.backfill(fromLedger);

      res.json({
        success: true,
        message: "Backfill completed",
      });
    } catch (error) {
      logger.error("Ops backfill failed", {
        requestId: res.locals.requestId,
        errorName: error instanceof Error ? error.name : "unknown",
      });
      await recordOpsBackfillAudit(req, res, {
        outcome: "failure",
        fromLedger,
        reason: "backfill_execution_failed",
        statusCode: 500,
      });
      sendErrorResponse(res, 500, "backfill_failed", "Backfill failed.", {}, { success: false });
    }
  })
);

opsRouter.get(
  "/status",
  withResponseValidation(OpsStatusResponseSchema, (_req, res) => {
    res.json({
      eventListener: { ...getServiceHealth(), ledgerLag: getLedgerLag() },
      database: { connected: getDataSource().isInitialized },
      idempotency: {
        conflictsTotal: getIdempotencyConflictsTotal(),
        replaysTotal: getIdempotencyReplaysTotal(),
      },
    });
  })
);

opsRouter.get(
  "/mainnet-readiness",
  withResponseValidation(MainnetReadinessResponseSchema, async (_req, res) => {
  const requestId = res.locals.requestId;
  const envDiagnostics = getEnvDiagnostics();

  const envComponent: ReadinessComponent = envDiagnostics.ok
    ? { ok: true }
    : { ok: false, message: "invalid_environment", details: { issues: envDiagnostics.issues } };

  const cacheStats = getCacheStats();
  const cacheComponent: ReadinessComponent = {
    ok: true,
    message: "cache_available",
    details: cacheStats,
  };

  const productionSecrets = {
    mainnetContractId: Boolean(process.env.MAINNET_CONTRACT_ID?.trim()),
    renderBackendDeployHookUrl: Boolean(process.env.RENDER_BACKEND_DEPLOY_HOOK_URL?.trim()),
  };

  const isProduction = process.env.NODE_ENV === "production";
  const productionReady = !isProduction || Object.values(productionSecrets).every(Boolean);

  const deployComponent: MainnetReadinessResponse["components"]["deploy"] = {
    ok: productionReady,
    message: "production_config_audit",
    productionSecrets,
    contractIdMatch:
      process.env.MAINNET_CONTRACT_ID && process.env.CONTRACT_ID
        ? process.env.MAINNET_CONTRACT_ID === process.env.CONTRACT_ID
        : undefined,
    databasePoolMax: process.env.DATABASE_POOL_MAX
      ? Number(process.env.DATABASE_POOL_MAX)
      : undefined,
    readCacheTtlMs: process.env.READ_CACHE_TTL_MS
      ? Number(process.env.READ_CACHE_TTL_MS)
      : undefined,
    readCacheMaxEntries: process.env.READ_CACHE_MAX_ENTRIES
      ? Number(process.env.READ_CACHE_MAX_ENTRIES)
      : undefined,
  };

  let dbComponent: ReadinessComponent = { ok: false, message: "unknown" };

  try {
    const ds = getDataSource();
    const queryResult = await ds.query("SELECT 1 AS one");
    dbComponent = {
      ok: true,
      message: "database_query_ok",
      details: { rowCount: Array.isArray(queryResult) ? queryResult.length : undefined },
    };
  } catch (error) {
    dbComponent = {
      ok: false,
      message: "database_unavailable",
      details: {
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }

  const ready = envDiagnostics.ok && dbComponent.ok && productionReady;

  const response: MainnetReadinessResponse = {
    status: ready ? "ready" : "not_ready",
    requestId,
    components: {
      env: envComponent,
      db: dbComponent,
      cache: cacheComponent,
      deploy: deployComponent,
    },
  };

  if (!ready) {
    const missing = [] as string[];
    if (!envDiagnostics.ok) missing.push("env");
    if (!dbComponent.ok) missing.push("db");
    if (!productionReady) missing.push("production_secrets");

    res.status(503).json({
      ...response,
      error: "mainnet_readiness_failed",
      message: "Mainnet readiness validation failed. Review the component details.",
      details: { missing },
    });
    return;
  }

  res.json(response);
  })
);
