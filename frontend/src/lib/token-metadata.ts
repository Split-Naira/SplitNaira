"use client";

/**
 * Verified token precision (#1851).
 *
 * Not every custom Soroban token uses 7 decimal places, so decimal counts are
 * never inferred from a token's symbol, its contract ID, or user input. The
 * 7-decimal assumption (`TOKEN_DECIMALS` in `./amounts`) is only confirmed
 * for the native Stellar Asset Contract presets in `token-constants.ts`.
 * Every other token's precision is read live from its own `decimals()`
 * interface call (`getTokenDecimals` in `./api`) and cached for this session
 * only — a failed read resolves to `null` ("unknown"), never a guessed
 * default, so callers can refuse amount entry rather than risk a wrong
 * precision.
 */

import { getTokenById } from "./token-constants";
import { TOKEN_DECIMALS } from "./amounts";
import { getTokenDecimals } from "./api";

export interface TokenMetadata {
  contractId: string;
  /** Known preset code (e.g. "XLM"), when this is a verified preset. */
  code?: string;
  decimals: number;
}

const sessionCache = new Map<string, number>();
const inFlight = new Map<string, Promise<number | null>>();

/**
 * Resolves a token's verified metadata, or `null` if its precision could not
 * be confirmed (unknown token, RPC failure, or an implausible value).
 * Callers must treat `null` as "do not proceed" rather than falling back to
 * a default decimal count.
 */
export async function resolveTokenMetadata(contractId: string): Promise<TokenMetadata | null> {
  const preset = getTokenById(contractId);
  if (preset) {
    return { contractId, code: preset.code, decimals: TOKEN_DECIMALS };
  }

  const cached = sessionCache.get(contractId);
  if (cached !== undefined) {
    return { contractId, decimals: cached };
  }

  let pending = inFlight.get(contractId);
  if (!pending) {
    pending = getTokenDecimals(contractId)
      .then((decimals) => {
        if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null;
        sessionCache.set(contractId, decimals);
        return decimals;
      })
      .catch(() => null)
      .finally(() => {
        inFlight.delete(contractId);
      });
    inFlight.set(contractId, pending);
  }

  const decimals = await pending;
  return decimals === null ? null : { contractId, decimals };
}
