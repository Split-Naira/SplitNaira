import { Suspense } from "react";
import { TransactionHistoryRoute } from "./TransactionHistoryRoute";

export default function TransactionsPage() {
  return (
    <div className="p-6">
      <Suspense fallback={<p className="text-sm text-muted">Loading transactions…</p>}>
        <TransactionHistoryRoute />
      </Suspense>
    </div>
  );
}
