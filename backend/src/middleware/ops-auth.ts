import { createHash, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { logger } from "../services/logger.js";

/**
 * The header name operators must supply when calling /ops routes.
 *
 * Example:
 *   curl -H "x-ops-api-key: <secret>" https://api.splitnaira.com/ops/status
 */
export const OPS_API_KEY_HEADER = "x-ops-api-key";

/**
 * Hash an IP for log lines so we never store raw addresses in log data.
 */
function hashIp(ip: string | undefined): string {
  if (!ip) return "unknown";
  return createHash("sha256").update(ip).digest("hex").slice(0, 16);
}

/**
 * Constant-time key comparison. Returns false immediately when lengths
 * differ (a timing-safe comparison on buffers of different lengths would
 * still leak the difference via the early-return branch in some
 * implementations, so we use the same length-check guard as the existing
 * payments-admin middleware).
 */
function keysMatch(expected: string, provided: string): boolean {
  const expectedBuf = Buffer.from(expected);
  const providedBuf = Buffer.from(provided);
  if (expectedBuf.length !== providedBuf.length) return false;
  return timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * requireOpsAccess
 *
 * Requires a valid `x-ops-api-key` header matching the `OPS_OPERATOR_API_KEY`
 * environment variable before allowing access to any /ops route.
 *
 * Behavior when OPS_OPERATOR_API_KEY is not configured:
 *   - In production: blocks all requests (fail-closed).
 *   - In non-production: also blocks, ensuring local dev cannot accidentally
 *     expose a fully open /ops surface if the app is port-forwarded.
 *
 * This deliberately does NOT fall through when the key is absent from env,
 * unlike requirePaymentsAdminAccess which opens the gate when no key is
 * configured. Ops diagnostics must always be gated.
 */
export function requireOpsAccess(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const expectedKey = process.env.OPS_OPERATOR_API_KEY?.trim();

  if (!expectedKey) {
    logger.warn("Blocked ops request: OPS_OPERATOR_API_KEY is not configured", {
      method: req.method,
      path: req.originalUrl,
      ip: hashIp(req.ip),
    });
    res.status(503).json({
      error: "ops_unavailable",
      message:
        "Operational diagnostics are not available: OPS_OPERATOR_API_KEY is not configured.",
      requestId: res.locals.requestId,
    });
    return;
  }

  const providedKey = req.header(OPS_API_KEY_HEADER)?.trim();

  if (!providedKey || !keysMatch(expectedKey, providedKey)) {
    logger.warn("Blocked ops request: invalid or missing API key", {
      method: req.method,
      path: req.originalUrl,
      ip: hashIp(req.ip),
      reason: !providedKey ? "missing_key" : "invalid_key",
    });
    res.status(401).json({
      error: "ops_auth_required",
      message: "Operator authentication required.",
      requestId: res.locals.requestId,
    });
    return;
  }

  next();
}
