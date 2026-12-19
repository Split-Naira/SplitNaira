/**
 * Server-side project search and filtering (#1751).
 *
 * Search is part of the list API contract so matches beyond the client's
 * first loaded page are discoverable and pagination stays consistent with the
 * active query.
 *
 * Supported fields (case-insensitive substring match on the normalized query):
 * - project title
 * - project ID
 * - collaborator alias
 * - collaborator address (Stellar addresses are matched case-insensitively)
 *
 * `type` is an exact, case-insensitive match on the project type.
 *
 * Limits: the query is trimmed, NFKC-normalized, lower-cased and has internal
 * whitespace collapsed; it must be 1..100 characters after normalization.
 * The type filter is at most 32 characters. Matching is done in memory on
 * decoded contract data: the query is never interpolated into SQL, RPC or a
 * regular expression.
 *
 * The contract returns at most 200 projects per call, so search scans the
 * index page by page, up to MAX_SEARCH_SCAN projects.
 */

export const MAX_SEARCH_QUERY_LENGTH = 100;
export const MAX_TYPE_FILTER_LENGTH = 32;
/** Contract-side page cap for `list_projects`. */
export const CONTRACT_PAGE_SIZE = 200;
/** Upper bound on projects scanned for one search request. */
export const MAX_SEARCH_SCAN = 10_000;

export function normalizeSearchQuery(raw: string): string {
  return raw.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

type Row = Record<string, unknown>;

function str(value: unknown): string {
  return value === undefined || value === null ? "" : String(value);
}

function field(row: Row, camel: string, snake: string): string {
  return str(row[camel] ?? row[snake]);
}

export function projectMatchesSearch(project: unknown, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const row = (project ?? {}) as Row;
  const haystacks = [field(row, "title", "title"), field(row, "projectId", "project_id")];
  const collaborators = Array.isArray(row.collaborators) ? (row.collaborators as unknown[]) : [];
  for (const c of collaborators) {
    const collab = (c ?? {}) as Row;
    haystacks.push(str(collab.alias), str(collab.address));
  }
  return haystacks.some((h) => normalizeSearchQuery(h).includes(normalizedQuery));
}

export function projectMatchesType(project: unknown, normalizedType: string): boolean {
  if (!normalizedType) return true;
  const row = (project ?? {}) as Row;
  return field(row, "projectType", "project_type").trim().toLowerCase() === normalizedType;
}

export interface ProjectSearchParams {
  start: number;
  limit: number;
  search?: string;
  type?: string;
}

export interface ProjectSearchResult {
  items: unknown[];
  /** Number of projects matching the query (within the scanned range). */
  total: number;
  /** True when MAX_SEARCH_SCAN stopped the scan before the index ended. */
  scanTruncated: boolean;
}

/**
 * Filter the full project index (fetched in contract-sized pages, in index
 * order) and return the requested slice of the matches. Because matches are
 * taken in index order and sliced by position, consecutive pages never
 * duplicate or skip a match.
 */
export async function searchProjects(
  fetchPage: (start: number, limit: number) => Promise<unknown[]>,
  params: ProjectSearchParams,
): Promise<ProjectSearchResult> {
  const search = params.search ? normalizeSearchQuery(params.search) : "";
  const type = params.type ? params.type.trim().toLowerCase() : "";

  const matches: unknown[] = [];
  let scanned = 0;
  let scanTruncated = false;
  for (;;) {
    if (scanned >= MAX_SEARCH_SCAN) {
      scanTruncated = true;
      break;
    }
    const pageSize = Math.min(CONTRACT_PAGE_SIZE, MAX_SEARCH_SCAN - scanned);
    const page = await fetchPage(scanned, pageSize);
    for (const project of page) {
      if (projectMatchesSearch(project, search) && projectMatchesType(project, type)) {
        matches.push(project);
      }
    }
    scanned += page.length;
    if (page.length < pageSize) break;
  }

  return {
    items: matches.slice(params.start, params.start + params.limit),
    total: matches.length,
    scanTruncated,
  };
}
