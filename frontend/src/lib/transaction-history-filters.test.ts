import { describe, expect, it } from "vitest";
import {
  describeFilters,
  filtersToSearchParams,
  isValidDateString,
  parseFilters,
  safeTransactionsReturnTo,
  toApiFilters,
  validateFilters,
} from "./transaction-history-filters";

describe("transaction-history filters (#1752)", () => {
  it("parses valid filters from the URL", () => {
    const { filters, errors } = parseFilters(new URLSearchParams("from=2026-01-01&to=2026-01-31&status=completed"));
    expect(filters).toEqual({ from: "2026-01-01", to: "2026-01-31", status: "completed" });
    expect(errors).toEqual([]);
  });

  it("drops and reports invalid values", () => {
    const { filters, errors } = parseFilters(new URLSearchParams("from=2026-02-30&to=yesterday&status=refunded"));
    expect(filters).toEqual({});
    expect(errors).toEqual(["invalid_from", "invalid_to", "invalid_status"]);
  });

  it("reports a reversed range", () => {
    const { errors } = parseFilters(new URLSearchParams("from=2026-03-02&to=2026-03-01"));
    expect(errors).toEqual(["range_order"]);
    expect(validateFilters({ from: "2026-03-01", to: "2026-03-01" })).toEqual([]);
  });

  it("validates calendar dates", () => {
    expect(isValidDateString("2024-02-29")).toBe(true);
    expect(isValidDateString("2025-02-29")).toBe(false);
    expect(isValidDateString("2025-13-01")).toBe(false);
    expect(isValidDateString("1969-12-31")).toBe(false);
  });

  it("writes filters while keeping unrelated params", () => {
    const base = new URLSearchParams("tab=payouts&status=failed&from=2020-01-01");
    const next = filtersToSearchParams({ status: "pending" }, base);
    expect(next.get("tab")).toBe("payouts");
    expect(next.get("status")).toBe("pending");
    expect(next.has("from")).toBe(false);
  });

  it("round-trips through the URL", () => {
    const filters = { from: "2026-05-01", to: "2026-05-02", status: "failed" as const };
    expect(parseFilters(filtersToSearchParams(filters)).filters).toEqual(filters);
  });

  it("maps dates to inclusive whole-day Unix seconds in UTC", () => {
    expect(toApiFilters({ from: "2026-01-01", to: "2026-01-01", status: "pending" })).toEqual({
      startDate: 1767225600,
      endDate: 1767225600 + 86_399,
      status: "pending",
    });
    expect(toApiFilters({})).toEqual({});
  });

  it("describes active filters", () => {
    expect(describeFilters({ from: "2026-01-01", to: "2026-01-31", status: "completed" })).toEqual([
      "From 2026-01-01 to 2026-01-31",
      "Status: Completed",
    ]);
    expect(describeFilters({ to: "2026-01-31" })).toEqual(["Up to 2026-01-31"]);
  });

  it("only accepts same-site history paths as returnTo", () => {
    expect(safeTransactionsReturnTo("/dashboard/transactions?status=failed")).toBe("/dashboard/transactions?status=failed");
    expect(safeTransactionsReturnTo("/en/dashboard/transactions")).toBe("/en/dashboard/transactions");
    expect(safeTransactionsReturnTo("//evil.example/dashboard/transactions")).toBeNull();
    expect(safeTransactionsReturnTo("https://evil.example")).toBeNull();
    expect(safeTransactionsReturnTo("/dashboard/settings")).toBeNull();
    expect(safeTransactionsReturnTo(null)).toBeNull();
  });
});
