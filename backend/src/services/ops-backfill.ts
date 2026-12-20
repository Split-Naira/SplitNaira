import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { AuditLog } from "../entities/AuditLog.js";
import { hashIp } from "../middleware/payments-admin.js";
import { getDataSource } from "./database.js";
import { logger } from "./logger.js";

/**
 * Issue #1783: request, range, and audit policy for `POST /ops/backfill`.
 *
 * `fromLedger` is required and strictly validated. The requested starting
 * ledger must sit inside a bounded window ending at the listener's latest
 * observed ledger, so an operator cannot ask the server to replay an
 * unbounded stretch of history. Unknown body fields are rejected instead of
 * being forwarded to the backfill service.
 */

export const OPS_BACKFILL_MAX_LEDGER_WINDOW_ENV = "OPS_BACKFILL_MAX_LEDGER_WINDOW";
export const DEFAULT_MAX_LEDGER_WINDOW = 2_000;

export const OpsBackfillRequestSchema = z
  .object({
    fromLedger: z
      .number()
      .int("fromLedger must be an integer")
      .min(1, "fromLedger must be at least 1")
      .max(Number.MAX_SAFE_INTEGER, "fromLedger is too large"),
  })
  .strict();

export type OpsBackfillRequest = z.infer<typeof OpsBackfillRequestSchema>;

/**
 * Reads the maximum allowed lookback. Invalid or missing values fall back to
 * the default, so a bad override can never widen the range to "unbounded".
 */
export function readMaxLedgerWindow(
  raw: string | undefined = process.env[OPS_BACKFILL_MAX_LEDGER_WINDOW_ENV]
): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_LEDGER_WINDOW;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) return DEFAULT_MAX_LEDGER_WINDOW;
  return parsed;
}

export type BackfillRangeResult =
  | { ok: true }
  | {
      ok: false;
      status: number;
      error: string;
      message: string;
      details: Record<string, unknown>;
    };

export function validateBackfillRange(
  fromLedger: number,
  latestLedger: number | null,
  maxLedgerWindow: number = readMaxLedgerWindow()
): BackfillRangeResult {
  if (latestLedger === null || !Number.isSafeInteger(latestLedger) || latestLedger < 0) {
    return {
      ok: false,
      status: 409,
      error: "backfill_range_unavailable",
      message: "Ledger context is unavailable; the backfill range cannot be bounded.",
      details: {},
    };
  }

  if (fromLedger > latestLedger) {
    return {
      ok: false,
      status: 400,
      error: "validation_error",
      message: "Invalid request payload.",
      details: {
        fieldErrors: { fromLedger: ["fromLedger must not exceed the latest observed ledger"] },
      },
    };
  }

  if (latestLedger - fromLedger > maxLedgerWindow) {
    return {
      ok: false,
      status: 400,
      error: "validation_error",
      message: "Invalid request payload.",
      details: {
        fieldErrors: {
          fromLedger: [
            `fromLedger must be within ${maxLedgerWindow} ledgers of the latest observed ledger`,
          ],
        },
      },
    };
  }

  return { ok: true };
}

export const OPS_BACKFILL_AUDIT_ACTION = "ops_backfill";
export type OpsBackfillAuditOutcome = "accepted" | "blocked" | "failure";

export interface OpsBackfillAuditRecord {
  outcome: OpsBackfillAuditOutcome;
  fromLedger: number | null;
  reason: string;
  statusCode: number;
}

function extractAuditFromLedger(body: unknown): number | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const candidate = (body as Record<string, unknown>).fromLedger;
  return typeof candidate === "number" && Number.isSafeInteger(candidate) ? candidate : null;
}

function defaultAuditReason(statusCode: number): string {
  if (statusCode === 429) return "rate_limited";
  if (statusCode === 401) return "authentication_required";
  if (statusCode === 403) return "operator_permission_denied";
  if (statusCode === 400) return "invalid_request_body";
  if (statusCode >= 500) return "server_error";
  return "request_rejected";
}

/**
 * Persists one privacy-safe audit row for a backfill request. Returns false
 * when persistence fails so the caller can fail closed before starting work.
 * Raw credentials, headers, and internal error text are never stored or logged.
 */
export async function recordOpsBackfillAudit(
  req: Request,
  res: Response,
  input: Omit<OpsBackfillAuditRecord, "statusCode"> & { statusCode?: number }
): Promise<boolean> {
  try {
    const repository = getDataSource().getRepository(AuditLog);
    const statusCode = input.statusCode ?? res.statusCode;
    const entry = repository.create({
      action: OPS_BACKFILL_AUDIT_ACTION,
      ipHash: hashIp(req.ip),
      requestId: String(res.locals.requestId ?? ""),
      actor: req.user?.walletAddress ?? null,
      outcome: input.outcome,
      payload: {
        fromLedger: input.fromLedger,
        reason: input.reason,
        statusCode,
      },
    });
    await repository.save(entry);
    return true;
  } catch (error) {
    logger.error("Failed to persist ops backfill audit record", {
      errorName: error instanceof Error ? error.name : "unknown",
      requestId: res.locals.requestId,
      path: req.path,
    });
    return false;
  }
}

/**
 * Audits every rejected `/ops/backfill` request (authentication failure,
 * missing permission, rate limit, invalid body, execution failure) exactly
 * once. Accepted requests are audited by the handler before backfill starts,
 * and set `res.locals.opsBackfillAudited` so this listener does not duplicate
 * the row.
 *
 * If the audit write fails for a rejected request, the rejection response is
 * still returned and the failure is logged.
 */
export function auditBackfillRejectionsMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  res.on("finish", () => {
    if (res.locals.opsBackfillAudited === true) return;
    if (res.statusCode < 400) return;

    const reason =
      typeof res.locals.opsBackfillAuditReason === "string"
        ? res.locals.opsBackfillAuditReason
        : defaultAuditReason(res.statusCode);

    void recordOpsBackfillAudit(req, res, {
      outcome: "blocked",
      fromLedger: extractAuditFromLedger(req.body),
      reason,
      statusCode: res.statusCode,
    });
  });
  next();
}
