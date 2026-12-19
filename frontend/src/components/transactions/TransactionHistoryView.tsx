"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import type {
  TransactionHistoryPage,
  TransactionHistoryQuery,
  TransactionHistoryRecord,
} from "@/lib/api";
import {
  FILTER_ERROR_MESSAGES,
  TRANSACTION_STATUSES,
  describeFilters,
  filtersKey,
  filtersToSearchParams,
  hasActiveFilters,
  isTransactionStatus,
  parseFilters,
  statusLabel,
  toApiFilters,
  validateFilters,
  type TransactionHistoryFilters,
} from "@/lib/transaction-history-filters";

export const TRANSACTION_HISTORY_PAGE_SIZE = 20;

export interface TransactionHistoryViewProps {
  /** Current URL search params; filters are read from here. */
  searchParams: URLSearchParams;
  /** Push new search params (a history entry, so back/forward work). */
  onSearchParamsChange: (next: URLSearchParams) => void;
  fetchHistory: (query: TransactionHistoryQuery) => Promise<TransactionHistoryPage>;
  /** Scope to one wallet; omitted means all payouts the API returns. */
  walletAddress?: string | null;
  /** Builds the receipt link; the current URL is passed so the receipt can link back. */
  receiptHref?: (txHash: string) => string;
}

type LoadState = "idle" | "loading" | "loaded" | "error";

const STATUS_STYLES: Record<TransactionHistoryRecord["status"], string> = {
  completed: "border-greenBright/40 bg-greenBright/10 text-greenBright",
  pending: "border-amber-400/40 bg-amber-400/10 text-amber-300",
  failed: "border-red-500/40 bg-red-500/10 text-red-300",
};

function formatTimestamp(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

export function TransactionHistoryView({
  searchParams,
  onSearchParamsChange,
  fetchHistory,
  walletAddress,
  receiptHref = (txHash) => `/receipts/${txHash}`,
}: TransactionHistoryViewProps) {
  const { filters, errors: urlErrors } = useMemo(() => parseFilters(searchParams), [searchParams]);
  const key = filtersKey(filters);

  // Draft values for the form; applied filters always come from the URL.
  const [draft, setDraft] = useState<TransactionHistoryFilters>(filters);
  const [draftErrors, setDraftErrors] = useState<string[]>([]);
  useEffect(() => {
    setDraft(filters);
    setDraftErrors([]);
    // Re-sync the form when the URL changes (back/forward, clear).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const [rows, setRows] = useState<TransactionHistoryRecord[]>([]);
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [state, setState] = useState<LoadState>("idle");
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);

  const rangeInvalid = urlErrors.includes("range_order");

  const load = useCallback(
    async (cursor?: string) => {
      const id = ++requestId.current;
      const query: TransactionHistoryQuery = {
        ...toApiFilters(filters),
        limit: TRANSACTION_HISTORY_PAGE_SIZE,
        ...(walletAddress ? { walletAddress } : {}),
        ...(cursor ? { cursor } : {}),
      };
      if (cursor) setLoadingMore(true);
      else setState("loading");
      setError(null);
      try {
        const page = await fetchHistory(query);
        if (id !== requestId.current) return;
        setRows((prev) => (cursor ? [...prev, ...page.transactions] : page.transactions));
        setTotal(page.total);
        setNextCursor(page.hasMore ? page.nextCursor : null);
        setState("loaded");
      } catch (err) {
        if (id !== requestId.current) return;
        setError(err instanceof Error ? err.message : "Failed to fetch transaction history");
        // Keep already-loaded rows when only "load more" failed.
        setState(cursor ? "loaded" : "error");
      } finally {
        if (id === requestId.current) setLoadingMore(false);
      }
    },
    // `key` captures every filter value.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, walletAddress, fetchHistory],
  );

  // A filter change restarts from the first page; an invalid range is not sent.
  useEffect(() => {
    setRows([]);
    setNextCursor(null);
    setTotal(0);
    if (rangeInvalid) {
      requestId.current++;
      setState("idle");
      return;
    }
    void load();
  }, [load, rangeInvalid]);

  const applyFilters = (next: TransactionHistoryFilters) => {
    const problems = validateFilters(next).map((e) => FILTER_ERROR_MESSAGES[e]);
    setDraftErrors(problems);
    if (problems.length > 0) return;
    onSearchParamsChange(filtersToSearchParams(next, searchParams));
  };

  const clearFilters = () => {
    setDraft({});
    setDraftErrors([]);
    onSearchParamsChange(filtersToSearchParams({}, searchParams));
  };

  const active = hasActiveFilters(filters);
  const summary = describeFilters(filters);
  const messages = [...urlErrors.map((e) => FILTER_ERROR_MESSAGES[e]), ...draftErrors];

  return (
    <section aria-labelledby="tx-history-heading" className="space-y-6">
      <h2 id="tx-history-heading" className="font-display text-2xl tracking-tight">
        Transaction history
      </h2>

      <form
        aria-label="Filter transactions"
        noValidate
        className="glass-card grid gap-4 rounded-[2rem] p-6 sm:grid-cols-2 lg:grid-cols-4 lg:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          applyFilters(draft);
        }}
      >
        <label className="flex flex-col gap-2 text-xs font-bold uppercase tracking-widest text-muted">
          From
          <input
            type="date"
            name="from"
            value={draft.from ?? ""}
            max={draft.to || undefined}
            onChange={(e) => setDraft((d) => ({ ...d, from: e.target.value || undefined }))}
            className="rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-sm normal-case tracking-normal text-ink"
          />
        </label>
        <label className="flex flex-col gap-2 text-xs font-bold uppercase tracking-widest text-muted">
          To
          <input
            type="date"
            name="to"
            value={draft.to ?? ""}
            min={draft.from || undefined}
            onChange={(e) => setDraft((d) => ({ ...d, to: e.target.value || undefined }))}
            className="rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-sm normal-case tracking-normal text-ink"
          />
        </label>
        <label className="flex flex-col gap-2 text-xs font-bold uppercase tracking-widest text-muted">
          Status
          <select
            name="status"
            value={draft.status ?? ""}
            onChange={(e) => {
              const value = e.target.value;
              setDraft((d) => ({ ...d, status: isTransactionStatus(value) ? value : undefined }));
            }}
            className="rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-sm normal-case tracking-normal text-ink"
          >
            <option value="">All statuses</option>
            {TRANSACTION_STATUSES.map((s) => (
              <option key={s} value={s}>
                {statusLabel(s)}
              </option>
            ))}
          </select>
        </label>
        <div className="flex gap-2">
          <button
            type="submit"
            className="premium-button flex-1 rounded-2xl bg-greenMid px-5 py-3 text-xs font-bold uppercase tracking-widest text-white"
          >
            Apply
          </button>
          <button
            type="button"
            onClick={clearFilters}
            disabled={!active && !hasActiveFilters(draft)}
            className="premium-button flex-1 rounded-2xl border border-white/10 bg-white/5 px-5 py-3 text-xs font-bold uppercase tracking-widest text-muted disabled:opacity-30"
          >
            Clear filters
          </button>
        </div>
      </form>

      {messages.length > 0 && (
        <ul role="alert" className="space-y-1 rounded-2xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300">
          {messages.map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
      )}

      <p data-testid="tx-active-filters" className="text-sm text-muted">
        {active ? `Filtered: ${summary.join(" · ")}` : "Showing all transactions."}
        {state === "loaded" && ` ${total} ${total === 1 ? "result" : "results"}.`}
      </p>

      {state === "loading" && (
        <p role="status" className="text-sm text-muted">
          Loading transactions…
        </p>
      )}

      {state === "error" && (
        <div role="alert" className="rounded-2xl border border-red-500/30 bg-red-500/10 px-4 py-3">
          <p className="text-sm text-red-300">Could not load transactions: {error}</p>
          <button
            type="button"
            onClick={() => void load()}
            className="mt-2 text-xs font-bold uppercase tracking-widest text-ink underline"
          >
            Retry
          </button>
        </div>
      )}

      {state === "loaded" && rows.length === 0 && (
        <div className="glass-card rounded-[2rem] p-8 text-center">
          <p className="text-sm text-muted">
            {active ? "No transactions match these filters." : "No transactions yet."}
          </p>
          {active && (
            <button
              type="button"
              onClick={clearFilters}
              className="mt-4 rounded-2xl border border-white/10 bg-white/5 px-5 py-2 text-xs font-bold uppercase tracking-widest text-ink"
            >
              Clear filters
            </button>
          )}
        </div>
      )}

      {rows.length > 0 && (
        <ul aria-label="Transactions" className="space-y-3">
          {rows.map((tx) => (
            <li
              key={tx.id}
              className="glass-card flex flex-col gap-2 rounded-2xl p-4 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0">
                <p className="font-mono text-sm text-ink">
                  {tx.amount} {tx.token}
                </p>
                <p className="truncate text-xs text-muted">
                  {formatTimestamp(tx.timestamp)} · Round {tx.roundId} · {tx.recipient}
                </p>
              </div>
              <div className="flex items-center gap-3">
                <span
                  className={clsx(
                    "rounded-full border px-3 py-1 text-[10px] font-bold uppercase tracking-widest",
                    STATUS_STYLES[tx.status],
                  )}
                >
                  {statusLabel(tx.status)}
                </span>
                <a href={receiptHref(tx.txHash)} className="text-xs font-bold uppercase tracking-widest text-greenBright underline">
                  Receipt
                </a>
              </div>
            </li>
          ))}
        </ul>
      )}

      {state === "loaded" && error && rows.length > 0 && (
        <p role="alert" className="text-sm text-red-300">
          Could not load more transactions: {error}
        </p>
      )}

      {nextCursor && state === "loaded" && (
        <div className="flex justify-center">
          <button
            type="button"
            onClick={() => void load(nextCursor)}
            disabled={loadingMore}
            className="premium-button rounded-2xl border border-white/10 bg-white/5 px-10 py-3 text-xs font-bold uppercase tracking-widest text-muted disabled:opacity-30"
          >
            {loadingMore ? "Loading…" : "Load more"}
          </button>
        </div>
      )}
    </section>
  );
}
