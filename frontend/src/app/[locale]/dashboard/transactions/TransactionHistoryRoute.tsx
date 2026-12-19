"use client";

import { useCallback, useMemo } from "react";
import { useSearchParams } from "next/navigation";
import { usePathname, useRouter } from "@/i18n/navigation";
import { TransactionHistoryView } from "@/components/transactions/TransactionHistoryView";
import { getTransactionHistory } from "@/lib/api";

/**
 * Binds the history view to the URL (#1752): filters are search params, and
 * each change is a history entry so back/forward and returning from a
 * receipt restore the same filtered view.
 */
export function TransactionHistoryRoute() {
  const raw = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useMemo(() => new URLSearchParams(raw?.toString() ?? ""), [raw]);

  const onSearchParamsChange = useCallback(
    (next: URLSearchParams) => {
      const qs = next.toString();
      router.push(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [pathname, router],
  );

  const returnTo = searchParams.toString() ? `${pathname}?${searchParams.toString()}` : pathname;

  return (
    <TransactionHistoryView
      searchParams={searchParams}
      onSearchParamsChange={onSearchParamsChange}
      fetchHistory={getTransactionHistory}
      receiptHref={(txHash) => `/receipts/${txHash}?returnTo=${encodeURIComponent(returnTo)}`}
    />
  );
}
