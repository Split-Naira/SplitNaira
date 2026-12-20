/**
 * Transaction-history filters (#1752).
 *
 * Only the filters `GET /transactions/history` supports are exposed:
 * `startDate` / `endDate` (Unix seconds, inclusive, compared against the
 * payout's ledger timestamp) and `status` (pending | completed | failed).
 *
 * Filters live in the URL as `from`, `to` (calendar dates, `YYYY-MM-DD`,
 * interpreted in UTC) and `status`, so back/forward and returning from a
 * receipt restore the same view. Pagination is never stored in the URL: a
 * filter change always restarts from the first page.
 */

export const TRANSACTION_STATUSES = ["pending", "completed", "failed"] as const;
export type TransactionStatus = (typeof TRANSACTION_STATUSES)[number];

export interface TransactionHistoryFilters {
  /** Inclusive start date, `YYYY-MM-DD` (UTC). */
  from?: string;
  /** Inclusive end date, `YYYY-MM-DD` (UTC). */
  to?: string;
  status?: TransactionStatus;
}

export type FilterError = "invalid_from" | "invalid_to" | "invalid_status" | "range_order";

export const FILTER_PARAM_KEYS = ["from", "to", "status"] as const;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date in `YYYY-MM-DD` form. */
export function isValidDateString(value: string): boolean {
  const match = DATE_RE.exec(value);
  if (!match) return false;
  const [, y, m, d] = match;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  return (
    date.getUTCFullYear() === Number(y) &&
    date.getUTCMonth() === Number(m) - 1 &&
    date.getUTCDate() === Number(d) &&
    Number(y) >= 1970
  );
}

export function isTransactionStatus(value: string): value is TransactionStatus {
  return (TRANSACTION_STATUSES as readonly string[]).includes(value);
}

export interface ParsedFilters {
  filters: TransactionHistoryFilters;
  errors: FilterError[];
}

/**
 * Read filters from URL search params. Invalid values are dropped from
 * `filters` and reported in `errors` so the UI can explain them instead of
 * silently sending a bad query.
 */
export function parseFilters(params: URLSearchParams): ParsedFilters {
  const filters: TransactionHistoryFilters = {};
  const errors: FilterError[] = [];

  const from = params.get("from")?.trim();
  if (from) {
    if (isValidDateString(from)) filters.from = from;
    else errors.push("invalid_from");
  }
  const to = params.get("to")?.trim();
  if (to) {
    if (isValidDateString(to)) filters.to = to;
    else errors.push("invalid_to");
  }
  const status = params.get("status")?.trim();
  if (status) {
    if (isTransactionStatus(status)) filters.status = status;
    else errors.push("invalid_status");
  }
  errors.push(...validateFilters(filters));
  return { filters, errors };
}

/** Cross-field validation: the range must not end before it starts. */
export function validateFilters(filters: TransactionHistoryFilters): FilterError[] {
  if (filters.from && filters.to && filters.from > filters.to) return ["range_order"];
  return [];
}

/**
 * Write filters into a copy of `base`, keeping unrelated params (e.g. a
 * locale or tab) untouched and removing empty filters.
 */
export function filtersToSearchParams(
  filters: TransactionHistoryFilters,
  base: URLSearchParams = new URLSearchParams(),
): URLSearchParams {
  const next = new URLSearchParams(base);
  for (const key of FILTER_PARAM_KEYS) next.delete(key);
  if (filters.from) next.set("from", filters.from);
  if (filters.to) next.set("to", filters.to);
  if (filters.status) next.set("status", filters.status);
  return next;
}

export function hasActiveFilters(filters: TransactionHistoryFilters): boolean {
  return Boolean(filters.from || filters.to || filters.status);
}

/** Stable key used to detect a filter change (and reset pagination). */
export function filtersKey(filters: TransactionHistoryFilters): string {
  return `${filters.from ?? ""}|${filters.to ?? ""}|${filters.status ?? ""}`;
}

const dayStartSeconds = (date: string) => Date.parse(`${date}T00:00:00.000Z`) / 1000;

export interface TransactionHistoryApiFilters {
  startDate?: number;
  endDate?: number;
  status?: TransactionStatus;
}

/**
 * Convert UI filters to the API contract. `to` is inclusive of the whole
 * day, so it maps to 23:59:59 UTC; the backend compares with `<=`.
 */
export function toApiFilters(filters: TransactionHistoryFilters): TransactionHistoryApiFilters {
  const out: TransactionHistoryApiFilters = {};
  if (filters.from) out.startDate = dayStartSeconds(filters.from);
  if (filters.to) out.endDate = dayStartSeconds(filters.to) + 86_399;
  if (filters.status) out.status = filters.status;
  return out;
}

const STATUS_LABELS: Record<TransactionStatus, string> = {
  pending: "Pending",
  completed: "Completed",
  failed: "Failed",
};

export function statusLabel(status: TransactionStatus): string {
  return STATUS_LABELS[status];
}

/** Human-readable list of the active filters, e.g. for a summary line. */
export function describeFilters(filters: TransactionHistoryFilters): string[] {
  const parts: string[] = [];
  if (filters.from && filters.to) parts.push(`From ${filters.from} to ${filters.to}`);
  else if (filters.from) parts.push(`From ${filters.from}`);
  else if (filters.to) parts.push(`Up to ${filters.to}`);
  if (filters.status) parts.push(`Status: ${statusLabel(filters.status)}`);
  return parts;
}

export const FILTER_ERROR_MESSAGES: Record<FilterError, string> = {
  invalid_from: "The start date in the link is not a valid date and was ignored.",
  invalid_to: "The end date in the link is not a valid date and was ignored.",
  invalid_status: "The status in the link is not supported and was ignored.",
  range_order: "The end date must be on or after the start date.",
};

/**
 * Validate a `returnTo` value carried to the receipt page. Only same-site
 * paths to the transaction history are accepted, so the link can't be used
 * as an open redirect.
 */
export function safeTransactionsReturnTo(value: string | null | undefined): string | null {
  if (!value || value.length > 512) return null;
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return null;
  const path = value.split("?")[0];
  if (!/^\/([a-z]{2}(-[A-Z]{2})?\/)?dashboard\/transactions\/?$/.test(path)) return null;
  return value;
}
