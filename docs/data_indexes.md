# Database Indexes for Frequent Queries (Issue #1334)

This document outlines the indexes added to improve the performance of frequent queries within the project and compares their expected query plans.

<!-- These plans are expected, not measured. PostgreSQL may choose a different plan depending on table size and statistics. -->
> **Note:** The plans below are expected PostgreSQL plans. Verify them with `EXPLAIN (ANALYZE, BUFFERS)` against a realistically sized dataset.

## 1. User Email Lookup
**Entity:** `User`
**Column:** `email`
**Index Name:** `IDX_users_email`

### Query Pattern
When authenticating via email, the system frequently queries the user by email:
```typescript
userRepository.findOne({ where: { email } })
```

### Query Plan Comparison
<!-- If `email` already has a unique constraint, PostgreSQL already indexes it. In that case the "Before" plan is not a Seq Scan and this index is redundant. -->
*   **Before:** `Seq Scan` on `users`. Without an index on `email`, the database scans the table to find the matching row, which is O(N) in the worst case.
*   **After:** `Index Scan` on `IDX_users_email`. The database uses the B-Tree index to locate the email, reducing the lookup to O(log N).

## 2. Transaction Recipient and Timestamp Sorting
**Entity:** `TransactionRecord`
**Columns:** `recipient`, `timestamp`
**Index Name:** `IDX_transactions_recipient_timestamp`

### Query Pattern
The payout history service frequently fetches transactions for a specific recipient, ordered by timestamp in descending order:
```typescript
query.andWhere("transaction.recipient = :recipient", { recipient })
     .orderBy("transaction.timestamp", "DESC")
```

### Query Plan Comparison
<!-- Check whether `IDX_transactions_recipient` is still needed. The composite index also serves filters on `recipient` alone, because it is the leading column. -->
*   **Before:** `Index Scan` (or `Bitmap Heap Scan`) using `IDX_transactions_recipient`, followed by a `Sort` on `timestamp`. Filtering was indexed, but the matching rows still had to be sorted, possibly spilling to disk for large result sets.
*   **After:** `Index Scan Backward` on `IDX_transactions_recipient_timestamp`. Entries for each `recipient` are ordered by `timestamp`, so the database can return results in descending order without a separate sort.

## 3. Ledger Block Project ID Lookup
**Entity:** `LedgerBlock`
**Column:** `projectId`
**Index Name:** `IDX_ledger_blocks_project_id`

### Query Pattern
During history processing and event log scanning, ledger blocks associated with a specific project are queried.

### Query Plan Comparison
<!-- If this query also sorts (for example by block number or timestamp), consider a composite index on `projectId` plus that column. -->
*   **Before:** `Seq Scan` on `ledger_blocks`. To find a project's blocks, the database scans the entire table.
*   **After:** `Index Scan` or `Bitmap Heap Scan` using `IDX_ledger_blocks_project_id`. The database reads mainly the blocks that belong to the project.