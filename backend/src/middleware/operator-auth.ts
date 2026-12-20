import type { NextFunction, Request, RequestHandler, Response } from "express";
import { logger } from "../services/logger.js";
import { sendErrorResponse } from "./error.js";

/**
 * Issue #1783: operator authorization for privileged operational routes.
 *
 * Operators authenticate with the existing wallet JWT (`authJwtMiddleware`)
 * and receive narrow, explicit permissions from `OPS_OPERATOR_GRANTS`:
 *
 *   OPS_OPERATOR_GRANTS="G...:ops:backfill,G...:ops:backfill|ops:other"
 *
 * Each entry is `<walletAddress>:<permission>[|<permission>...]`. The variable
 * is parsed on every request so a rotated grant takes effect without a
 * restart. A missing, empty, or malformed configuration fails closed: every
 * request is rejected with 503 instead of being allowed through.
 */

export const OPERATOR_GRANTS_ENV = "OPS_OPERATOR_GRANTS";

export const OPERATOR_PERMISSIONS = ["ops:backfill"] as const;
export type OperatorPermission = (typeof OPERATOR_PERMISSIONS)[number];

const KNOWN_PERMISSIONS = new Set<string>(OPERATOR_PERMISSIONS);
const OPERATOR_WALLET_REGEX = /^[GC][A-Z2-7]{55}$/;

export interface OperatorGrant {
  walletAddress: string;
  permissions: Set<string>;
}

export type ParsedOperatorGrants =
  | { ok: true; grants: OperatorGrant[] }
  | { ok: false; reason: string };

export function parseOperatorGrants(raw: string | undefined): ParsedOperatorGrants {
  const value = raw?.trim();
  if (!value) {
    return { ok: false, reason: "missing_configuration" };
  }

  const grants = new Map<string, Set<string>>();
  const entries = value.split(",");

  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    if (!entry) {
      return { ok: false, reason: "empty_entry" };
    }

    const separatorIndex = entry.indexOf(":");
    if (separatorIndex <= 0 || separatorIndex === entry.length - 1) {
      return { ok: false, reason: "malformed_entry" };
    }

    const walletAddress = entry.slice(0, separatorIndex).trim();
    const permissionList = entry.slice(separatorIndex + 1).trim();
    if (!OPERATOR_WALLET_REGEX.test(walletAddress)) {
      return { ok: false, reason: "invalid_wallet_address" };
    }

    const permissions = permissionList.split("|").map((permission) => permission.trim());
    if (permissions.some((permission) => !permission || !KNOWN_PERMISSIONS.has(permission))) {
      return { ok: false, reason: "invalid_permission" };
    }

    if (grants.has(walletAddress)) {
      return { ok: false, reason: "duplicate_wallet_grant" };
    }

    grants.set(walletAddress, new Set(permissions));
  }

  if (grants.size === 0) {
    return { ok: false, reason: "missing_configuration" };
  }

  return {
    ok: true,
    grants: [...grants.entries()].map(([walletAddress, permissions]) => ({
      walletAddress,
      permissions,
    })),
  };
}

/**
 * Requires an authenticated wallet whose grant includes `permission`.
 *
 * Must run after `authJwtMiddleware`. Missing/invalid configuration denies
 * the request (503, fail closed). An authenticated caller without the
 * permission gets 403. Anonymous callers never reach this middleware because
 * `authJwtMiddleware` already answers 401.
 */
export function requireOperatorPermission(permission: OperatorPermission): RequestHandler {
  return function requireOperatorPermissionMiddleware(
    req: Request,
    res: Response,
    next: NextFunction
  ): void {
    const parsed = parseOperatorGrants(process.env[OPERATOR_GRANTS_ENV]);
    if (!parsed.ok) {
      logger.error("Operator authorization configuration is invalid", {
        reason: parsed.reason,
        envVar: OPERATOR_GRANTS_ENV,
      });
      res.locals.opsBackfillAuditReason = "operator_authorization_unavailable";
      sendErrorResponse(
        res,
        503,
        "operator_authorization_unavailable",
        "Operator authorization is not configured correctly."
      );
      return;
    }

    const walletAddress = req.user?.walletAddress;
    if (!walletAddress) {
      res.locals.opsBackfillAuditReason = "authentication_required";
      sendErrorResponse(res, 401, "unauthorized", "Authentication is required.");
      return;
    }

    const grant = parsed.grants.find((candidate) => candidate.walletAddress === walletAddress);
    if (!grant || !grant.permissions.has(permission)) {
      logger.warn("Operator permission denied", {
        permission,
        requestId: res.locals.requestId,
        path: req.path,
      });
      res.locals.opsBackfillAuditReason = "operator_permission_denied";
      sendErrorResponse(
        res,
        403,
        "forbidden",
        "Operator permission is required for this operation.",
        { requiredPermission: permission }
      );
      return;
    }

    res.locals.operatorPermission = permission;
    next();
  };
}
