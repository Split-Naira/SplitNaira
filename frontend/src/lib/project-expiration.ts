/**
 * Project expiration helpers (#1730).
 *
 * Timezone semantics: the backend stores `expiresAt` as an ISO-8601 UTC
 * instant. The owner edits it through a `datetime-local` input, which has no
 * timezone, so the value is interpreted in the browser's local timezone and
 * converted to UTC before it is sent. The UI always shows both the local
 * rendering and the UTC instant so the deadline is unambiguous.
 *
 * Client-side validation only exists to give fast feedback; the server
 * re-validates every update and its answer is authoritative.
 */

export type ExpirationStatus = "unknown" | "none" | "active" | "expired";

export function getExpirationStatus(
  expiresAt: string | null | undefined,
  now: Date = new Date(),
): ExpirationStatus {
  if (expiresAt === undefined) return "unknown";
  if (expiresAt === null) return "none";
  const deadline = new Date(expiresAt).getTime();
  if (Number.isNaN(deadline)) return "unknown";
  return deadline <= now.getTime() ? "expired" : "active";
}

const LOCAL_INPUT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

/**
 * Converts a `datetime-local` value (local wall-clock time) to an ISO UTC
 * string, or `null` if the value is malformed or names a wall-clock time that
 * does not exist locally (e.g. skipped by a DST transition).
 */
export function localInputToIso(value: string): string | null {
  const match = LOCAL_INPUT_PATTERN.exec(value.trim());
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match;
  const year = Number(y);
  const month = Number(mo) - 1;
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = s ? Number(s) : 0;
  const date = new Date(year, month, day, hour, minute, second, 0);
  if (
    Number.isNaN(date.getTime()) ||
    date.getFullYear() !== year ||
    date.getMonth() !== month ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute
  ) {
    return null;
  }
  return date.toISOString();
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** Converts an ISO instant to a `datetime-local` value in the local timezone. */
export function isoToLocalInput(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

export type ExpirationValidation =
  | { ok: true; iso: string }
  | { ok: false; error: string };

export function validateExpirationInput(
  value: string,
  now: Date = new Date(),
): ExpirationValidation {
  if (!value.trim()) {
    return { ok: false, error: "Choose a date and time, or clear the expiration instead." };
  }
  const iso = localInputToIso(value);
  if (!iso) {
    return { ok: false, error: "That date and time is not valid in your timezone." };
  }
  if (new Date(iso).getTime() <= now.getTime()) {
    return { ok: false, error: "The expiration must be in the future." };
  }
  return { ok: true, iso };
}

/** The browser's IANA timezone name, falling back to a UTC offset label. */
export function getLocalTimeZoneLabel(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (zone) return zone;
  } catch {
    // ignore
  }
  const offset = -new Date().getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/**
 * Operations the backend closes once a project expires. Mirrors every
 * `assertProjectNotExpired` call site in the backend; claims are included
 * because the current policy closes them too.
 */
export const EXPIRED_BLOCKED_OPERATIONS = [
  "Deposits",
  "Distributions",
  "Claims",
  "Locking the project",
  "Editing metadata or collaborators",
  "Changing the expiration",
] as const;

/** Operations that stay available after expiry. */
export const EXPIRED_ALLOWED_OPERATIONS = [
  "Viewing project details, balances and history",
] as const;
