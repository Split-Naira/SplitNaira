"use client";

/**
 * Authenticated API session (bearer token) for the connected wallet.
 *
 * The backend mints a JWT only after the wallet signs a one-time challenge
 * (`POST /auth/wallet/challenge` → `POST /auth/wallet/verify`). The token is
 * kept in memory and mirrored to `sessionStorage` (tab-scoped, gone when the
 * tab closes) so a reload does not force another signature. It is never put in
 * `localStorage`.
 *
 * A session belongs to one wallet. `getSessionToken(address)` returns null for
 * any other address, so switching wallets can never send the previous
 * wallet's token.
 */

export interface AuthSession {
  walletAddress: string;
  token: string;
}

const STORAGE_KEY = "splitnaira.auth-session";

let current: AuthSession | null = null;
let hydrated = false;
const listeners = new Set<(session: AuthSession | null) => void>();

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function isSession(value: unknown): value is AuthSession {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.walletAddress === "string" && typeof v.token === "string" && v.token.length > 0;
}

function hydrate(): void {
  if (hydrated) return;
  hydrated = true;
  try {
    const raw = storage()?.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    current = isSession(parsed) ? parsed : null;
  } catch {
    current = null;
  }
}

function emit(): void {
  for (const listener of listeners) listener(current);
}

export function getSession(): AuthSession | null {
  hydrate();
  return current;
}

/**
 * The bearer token to send, or null. With `walletAddress`, only a session for
 * that exact wallet counts.
 */
export function getSessionToken(walletAddress?: string | null): string | null {
  const session = getSession();
  if (!session) return null;
  if (walletAddress !== undefined && walletAddress !== session.walletAddress) return null;
  return session.token;
}

export function setSession(session: AuthSession): void {
  hydrated = true;
  current = { walletAddress: session.walletAddress, token: session.token };
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    // Storage full or blocked: the in-memory session still works for this page.
  }
  emit();
}

export function clearSession(): void {
  hydrated = true;
  current = null;
  try {
    storage()?.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
  emit();
}

export function subscribeSession(listener: (session: AuthSession | null) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test helper: forget in-memory state so the next read re-hydrates. */
export function resetSessionForTests(): void {
  current = null;
  hydrated = false;
  listeners.clear();
}
