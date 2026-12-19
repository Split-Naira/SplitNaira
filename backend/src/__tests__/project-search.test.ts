import { describe, expect, it, vi } from "vitest";
import {
  CONTRACT_PAGE_SIZE,
  MAX_SEARCH_QUERY_LENGTH,
  MAX_SEARCH_SCAN,
  normalizeSearchQuery,
  projectMatchesSearch,
  searchProjects,
} from "../services/project-search.js";
import { listProjectsSchema } from "../schemas/splits.js";

type P = {
  projectId: string;
  title: string;
  projectType?: string;
  collaborators: Array<{ alias: string; address: string }>;
};

function makeIndex(count: number, overrides: Record<number, Partial<P>> = {}): P[] {
  return Array.from({ length: count }, (_, i) => ({
    projectId: `proj_${i}`,
    title: `Project ${i}`,
    projectType: i % 2 === 0 ? "music" : "film",
    collaborators: [{ alias: `artist${i}`, address: `GADDR${i}` }],
    ...overrides[i],
  }));
}

/** Simulates the contract's paginated `list_projects`. */
function pager(index: P[]) {
  return vi.fn(async (start: number, limit: number) => index.slice(start, start + limit));
}

describe("normalizeSearchQuery", () => {
  it("trims, collapses whitespace, lower-cases and NFKC-normalizes", () => {
    expect(normalizeSearchQuery("  Hello   World  ")).toBe("hello world");
    expect(normalizeSearchQuery("ＡＢＣ")).toBe("abc");
  });
});

describe("projectMatchesSearch", () => {
  const project = makeIndex(1, {
    0: { title: "Lagos Nights", collaborators: [{ alias: "Zara", address: "GZARA123" }] },
  })[0];

  it.each([
    ["title", "lagos"],
    ["project ID", "proj_0"],
    ["collaborator alias", "zara"],
    ["collaborator address", "gzara123"],
  ])("matches by %s", (_label, query) => {
    expect(projectMatchesSearch(project, query)).toBe(true);
  });

  it("does not match unrelated text", () => {
    expect(projectMatchesSearch(project, "abuja")).toBe(false);
  });

  it("treats regex metacharacters as literal text", () => {
    expect(projectMatchesSearch(project, ".*")).toBe(false);
    const literal = makeIndex(1, { 0: { title: "a.*b" } })[0];
    expect(projectMatchesSearch(literal, ".*")).toBe(true);
  });

  it("supports snake_case contract fields", () => {
    expect(projectMatchesSearch({ project_id: "snake_1", title: "x" }, "snake_1")).toBe(true);
  });
});

describe("searchProjects", () => {
  it("finds a match that sits beyond the first contract page", async () => {
    const index = makeIndex(450, { 420: { title: "Hidden Gem" } });
    const fetchPage = pager(index);
    const result = await searchProjects(fetchPage, { start: 0, limit: 10, search: "hidden gem" });
    expect(result.items).toHaveLength(1);
    expect((result.items[0] as P).projectId).toBe("proj_420");
    expect(result.total).toBe(1);
    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(fetchPage).toHaveBeenNthCalledWith(1, 0, CONTRACT_PAGE_SIZE);
    expect(fetchPage).toHaveBeenNthCalledWith(3, 400, CONTRACT_PAGE_SIZE);
  });

  it("finds a collaborator match beyond the first page", async () => {
    const index = makeIndex(300, {
      250: { collaborators: [{ alias: "Tunde", address: "GTUNDE" }] },
    });
    const result = await searchProjects(pager(index), { start: 0, limit: 10, search: "tunde" });
    expect((result.items as P[]).map((p) => p.projectId)).toEqual(["proj_250"]);
  });

  it("paginates the matches without duplicates or gaps", async () => {
    const overrides: Record<number, Partial<P>> = {};
    for (let i = 0; i < 500; i += 20) overrides[i] = { title: `Afrobeat ${i}` };
    const index = makeIndex(500, overrides);
    const seen: string[] = [];
    for (let start = 0; ; start += 10) {
      const page = await searchProjects(pager(index), { start, limit: 10, search: "afrobeat" });
      seen.push(...(page.items as P[]).map((p) => p.projectId));
      if (start + page.items.length >= page.total) break;
    }
    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(25);
    expect(seen[0]).toBe("proj_0");
    expect(seen[24]).toBe("proj_480");
  });

  it("reports total for the query, not the whole index", async () => {
    const index = makeIndex(50, { 3: { title: "Match" }, 7: { title: "Match too" } });
    const result = await searchProjects(pager(index), { start: 0, limit: 1, search: "match" });
    expect(result.items).toHaveLength(1);
    expect(result.total).toBe(2);
  });

  it("combines search with an exact type filter", async () => {
    const index = makeIndex(10);
    const result = await searchProjects(pager(index), { start: 0, limit: 20, search: "project", type: "FILM" });
    expect((result.items as P[]).every((p) => p.projectType === "film")).toBe(true);
    expect(result.total).toBe(5);
  });

  it("stops at an empty or short page", async () => {
    const fetchPage = pager([]);
    const result = await searchProjects(fetchPage, { start: 0, limit: 10, search: "x" });
    expect(result).toEqual({ items: [], total: 0, scanTruncated: false });
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it("bounds the scan at MAX_SEARCH_SCAN", async () => {
    const fetchPage = vi.fn(async (start: number, limit: number) =>
      makeIndex(limit).map((p, i) => ({ ...p, projectId: `proj_${start + i}` })),
    );
    const result = await searchProjects(fetchPage, { start: 0, limit: 10, search: "nomatch" });
    expect(result.scanTruncated).toBe(true);
    expect(fetchPage).toHaveBeenCalledTimes(MAX_SEARCH_SCAN / CONTRACT_PAGE_SIZE);
  });
});

describe("listProjectsSchema search validation", () => {
  it("normalizes the query", () => {
    const parsed = listProjectsSchema.parse({ search: "  Lagos   NIGHTS " });
    expect(parsed.search).toBe("lagos nights");
  });

  it("treats a blank query as no search", () => {
    expect(listProjectsSchema.parse({ search: "   " }).search).toBeUndefined();
  });

  it("rejects a query over the length limit", () => {
    const result = listProjectsSchema.safeParse({ search: "a".repeat(MAX_SEARCH_QUERY_LENGTH + 1) });
    expect(result.success).toBe(false);
  });

  it("accepts a query at the length limit", () => {
    const result = listProjectsSchema.safeParse({ search: "a".repeat(MAX_SEARCH_QUERY_LENGTH) });
    expect(result.success).toBe(true);
  });

  it("rejects an overlong type filter and lower-cases a valid one", () => {
    expect(listProjectsSchema.safeParse({ type: "x".repeat(33) }).success).toBe(false);
    expect(listProjectsSchema.parse({ type: " Music " }).type).toBe("music");
  });
});
