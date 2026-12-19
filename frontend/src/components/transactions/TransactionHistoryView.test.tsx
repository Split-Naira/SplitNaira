/* @vitest-environment jsdom */

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import type { TransactionHistoryPage, TransactionHistoryQuery, TransactionHistoryRecord } from "@/lib/api";
import { TRANSACTION_HISTORY_PAGE_SIZE, TransactionHistoryView } from "./TransactionHistoryView";

const tx = (id: number, overrides: Partial<TransactionHistoryRecord> = {}): TransactionHistoryRecord => ({
  id: `tx${id}`,
  roundId: "1",
  recipient: "GRECIPIENT",
  amount: "1234567.0000001",
  token: "USDC",
  timestamp: 1767225600 + id,
  txHash: "a".repeat(63) + (id % 10),
  status: "completed",
  ...overrides,
});

const page = (transactions: TransactionHistoryRecord[], extra: Partial<TransactionHistoryPage> = {}): TransactionHistoryPage => ({
  transactions,
  total: transactions.length,
  limit: TRANSACTION_HISTORY_PAGE_SIZE,
  offset: 0,
  hasMore: false,
  nextCursor: null,
  ...extra,
});

/** Simulates the router: URL changes are pushed onto a history stack. */
function Harness({
  initial = "",
  fetchHistory,
  onPush,
}: {
  initial?: string;
  fetchHistory: (q: TransactionHistoryQuery) => Promise<TransactionHistoryPage>;
  onPush?: (qs: string) => void;
}) {
  const [stack, setStack] = useState([initial]);
  const current = stack[stack.length - 1];
  return (
    <>
      <button type="button" onClick={() => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s))}>
        Browser back
      </button>
      <TransactionHistoryView
        searchParams={new URLSearchParams(current)}
        onSearchParamsChange={(next) => {
          onPush?.(next.toString());
          setStack((s) => [...s, next.toString()]);
        }}
        fetchHistory={fetchHistory}
      />
    </>
  );
}

describe("TransactionHistoryView (#1752)", () => {
  it("loads unfiltered history and keeps amounts exact", async () => {
    const fetchHistory = vi.fn().mockResolvedValue(page([tx(1)]));
    render(<Harness fetchHistory={fetchHistory} />);
    expect(await screen.findByText("1234567.0000001 USDC")).toBeInTheDocument();
    expect(fetchHistory).toHaveBeenCalledWith({ limit: TRANSACTION_HISTORY_PAGE_SIZE });
    expect(screen.getByTestId("tx-active-filters")).toHaveTextContent("Showing all transactions.");
  });

  it("restores filters from the URL and sends them to the API", async () => {
    const fetchHistory = vi.fn().mockResolvedValue(page([tx(1, { status: "failed" })]));
    render(<Harness initial="from=2026-01-01&to=2026-01-02&status=failed" fetchHistory={fetchHistory} />);
    await screen.findByText("1234567.0000001 USDC");
    expect(fetchHistory).toHaveBeenCalledWith({
      startDate: 1767225600,
      endDate: 1767225600 + 86_400 + 86_399,
      status: "failed",
      limit: TRANSACTION_HISTORY_PAGE_SIZE,
    });
    expect(screen.getByLabelText("From")).toHaveValue("2026-01-01");
    expect(screen.getByLabelText("Status")).toHaveValue("failed");
    expect(screen.getByTestId("tx-active-filters")).toHaveTextContent("From 2026-01-01 to 2026-01-02 · Status: Failed");
  });

  it("applies a combined filter by pushing it into the URL", async () => {
    const fetchHistory = vi.fn().mockResolvedValue(page([]));
    const onPush = vi.fn();
    const user = userEvent.setup();
    render(<Harness fetchHistory={fetchHistory} onPush={onPush} />);
    await screen.findByText("No transactions yet.");

    await user.type(screen.getByLabelText("From"), "2026-02-01");
    await user.selectOptions(screen.getByLabelText("Status"), "pending");
    await user.click(screen.getByRole("button", { name: "Apply" }));

    expect(onPush).toHaveBeenCalledWith("from=2026-02-01&status=pending");
    await waitFor(() =>
      expect(fetchHistory).toHaveBeenLastCalledWith({
        startDate: 1769904000,
        status: "pending",
        limit: TRANSACTION_HISTORY_PAGE_SIZE,
      }),
    );
  });

  it("rejects an end date before the start date without calling the API", async () => {
    const fetchHistory = vi.fn().mockResolvedValue(page([]));
    const onPush = vi.fn();
    const user = userEvent.setup();
    render(<Harness fetchHistory={fetchHistory} onPush={onPush} />);
    await screen.findByText("No transactions yet.");

    await user.type(screen.getByLabelText("From"), "2026-03-10");
    await user.type(screen.getByLabelText("To"), "2026-03-01");
    await user.click(screen.getByRole("button", { name: "Apply" }));

    expect(screen.getByRole("alert")).toHaveTextContent(/end date must be on or after the start date/i);
    expect(onPush).not.toHaveBeenCalled();
    expect(fetchHistory).toHaveBeenCalledTimes(1);
  });

  it("does not query with a reversed range coming from the URL", async () => {
    const fetchHistory = vi.fn().mockResolvedValue(page([]));
    render(<Harness initial="from=2026-03-10&to=2026-03-01" fetchHistory={fetchHistory} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/end date must be on or after/i);
    expect(fetchHistory).not.toHaveBeenCalled();
  });

  it("ignores and explains unsupported URL values", async () => {
    const fetchHistory = vi.fn().mockResolvedValue(page([]));
    render(<Harness initial="status=refunded" fetchHistory={fetchHistory} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/status in the link is not supported/i);
    expect(fetchHistory).toHaveBeenCalledWith({ limit: TRANSACTION_HISTORY_PAGE_SIZE });
  });

  it("shows a filtered empty state with a one-action clear", async () => {
    const fetchHistory = vi.fn().mockResolvedValue(page([]));
    const onPush = vi.fn();
    const user = userEvent.setup();
    render(<Harness initial="status=failed" fetchHistory={fetchHistory} onPush={onPush} />);
    expect(await screen.findByText("No transactions match these filters.")).toBeInTheDocument();

    const empty = screen.getByText("No transactions match these filters.").parentElement!;
    await user.click(within(empty).getByRole("button", { name: "Clear filters" }));
    expect(onPush).toHaveBeenCalledWith("");
    await waitFor(() => expect(fetchHistory).toHaveBeenLastCalledWith({ limit: TRANSACTION_HISTORY_PAGE_SIZE }));
  });

  it("shows an API failure and retries", async () => {
    const fetchHistory = vi
      .fn()
      .mockRejectedValueOnce(new Error("Failed to fetch transaction history"))
      .mockResolvedValueOnce(page([tx(1)]));
    const user = userEvent.setup();
    render(<Harness fetchHistory={fetchHistory} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not load transactions/i);
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("1234567.0000001 USDC")).toBeInTheDocument();
  });

  it("paginates with the cursor and resets pagination when filters change", async () => {
    const fetchHistory = vi.fn(async (q: TransactionHistoryQuery) => {
      if (q.status === "pending") return page([tx(9, { status: "pending", amount: "9" })]);
      if (q.cursor === "c2") return page([tx(2, { amount: "2" })], { total: 2 });
      return page([tx(1, { amount: "1" })], { total: 2, hasMore: true, nextCursor: "c2" });
    });
    const user = userEvent.setup();
    render(<Harness fetchHistory={fetchHistory} />);
    await screen.findByText("1 USDC");

    await user.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("2 USDC")).toBeInTheDocument();
    expect(screen.getByText("1 USDC")).toBeInTheDocument();
    expect(fetchHistory).toHaveBeenLastCalledWith({ limit: TRANSACTION_HISTORY_PAGE_SIZE, cursor: "c2" });
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText("Status"), "pending");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(await screen.findByText("9 USDC")).toBeInTheDocument();
    expect(screen.queryByText("1 USDC")).not.toBeInTheDocument();
    expect(fetchHistory).toHaveBeenLastCalledWith({ status: "pending", limit: TRANSACTION_HISTORY_PAGE_SIZE });
  });

  it("keeps loaded rows when loading more fails", async () => {
    const fetchHistory = vi
      .fn()
      .mockResolvedValueOnce(page([tx(1, { amount: "1" })], { hasMore: true, nextCursor: "c2", total: 2 }))
      .mockRejectedValueOnce(new Error("boom"));
    const user = userEvent.setup();
    render(<Harness fetchHistory={fetchHistory} />);
    await screen.findByText("1 USDC");
    await user.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText(/could not load more transactions/i)).toBeInTheDocument();
    expect(screen.getByText("1 USDC")).toBeInTheDocument();
  });

  it("restores the previous filters on browser back", async () => {
    const fetchHistory = vi.fn().mockResolvedValue(page([]));
    const user = userEvent.setup();
    render(<Harness initial="status=completed" fetchHistory={fetchHistory} />);
    await screen.findByText("No transactions match these filters.");

    await user.selectOptions(screen.getByLabelText("Status"), "failed");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.getByTestId("tx-active-filters")).toHaveTextContent("Status: Failed"));

    await user.click(screen.getByRole("button", { name: "Browser back" }));
    await waitFor(() => expect(screen.getByTestId("tx-active-filters")).toHaveTextContent("Status: Completed"));
    expect(screen.getByLabelText("Status")).toHaveValue("completed");
    await waitFor(() => expect(fetchHistory).toHaveBeenLastCalledWith({ status: "completed", limit: TRANSACTION_HISTORY_PAGE_SIZE }));
  });

  it("ignores a stale response after the filters change", async () => {
    let resolveFirst: (p: TransactionHistoryPage) => void = () => {};
    const fetchHistory = vi
      .fn()
      .mockImplementationOnce(() => new Promise<TransactionHistoryPage>((r) => (resolveFirst = r)))
      .mockResolvedValueOnce(page([tx(5, { amount: "5" })]));
    const user = userEvent.setup();
    render(<Harness fetchHistory={fetchHistory} />);
    await user.selectOptions(screen.getByLabelText("Status"), "completed");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    expect(await screen.findByText("5 USDC")).toBeInTheDocument();
    resolveFirst(page([tx(7, { amount: "7" })]));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText("7 USDC")).not.toBeInTheDocument();
  });
});
