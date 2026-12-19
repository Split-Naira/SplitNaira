# Project index pagination contract

Covers `get_project_ids`, `list_projects` and `list_project_summaries` (#1762).

## Canonical order

The project index has two parts:

1. **Bucketed index.** `ProjectIdsBucket(0..count)`, each bucket holding up to
   `PROJECT_ID_BUCKET_SIZE` (100) IDs. Bucket `b` covers the positions
   `[b * 100, b * 100 + 100)`. Buckets fill in creation order, and only the
   last bucket is ever partially filled.
2. **Legacy flat index.** `ProjectIds`, from deployments that predate buckets.
   Its IDs that are not yet bucketed follow the bucketed positions, in their
   original order.

The canonical order is (1) followed by (2). `migrate_flat_to_buckets` folds
(2) into (1) and keeps that order. `create_project` runs the same migration
before it appends a new ID.

## Page semantics

`get_project_ids(start, limit)` returns the canonical slice
`[start, start + min(limit, 200))`. `list_projects` and `list_project_summaries`
use the same slice and drop IDs whose project record is missing.

| Case | Result |
|---|---|
| `limit == 0` | empty page |
| `limit > 200` | clamped to 200 |
| `start` at or past the end | empty page |
| `start` near `u32::MAX` | empty page (saturating arithmetic, no overflow) |
| Page crossing a bucket boundary | IDs from both buckets, in order |
| Page crossing from buckets into legacy IDs | bucketed IDs, then legacy IDs |
| Legacy-only index (no buckets) | sliced by `start` and `limit` (the old fallback returned the whole list) |
| Missing or empty bucket record | its 100 positions are a gap: a page may hold fewer than `limit` IDs |

## Guarantee

If you advance `start` by the effective page size (`min(limit, 200)`) until
it passes the last position, the concatenated pages contain every indexed ID
**exactly once, in canonical order**: no duplicates and no omissions. This
holds for every bucket and legacy transition and for partially migrated
indexes.

Don't stop at the first short page. A short page can be a gap left by a
missing bucket record. Stop when `start` reaches the end: `get_project_count()`
for a fully bucketed index, or an empty page reached after the last position.

## Cost

A page reads one bucket entry per 100 positions it covers, plus the last
bucket's length. Only an unmigrated legacy index adds the flat list and a
deduplication pass over the buckets. Run `migrate_flat_to_buckets` to return
to the cheap path.

Tests: `contracts/pagination_boundary_tests.rs`. Its deterministic property
matrix covers bucket edges, empty and missing buckets, overflow bounds, and
mixed flat-plus-bucketed state.
