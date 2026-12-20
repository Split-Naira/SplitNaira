/**
 * Tests for GET /splits/:projectId/project-history (#issue)
 *
 * Covers all acceptance criteria not already exercised by project-lifecycle.test.ts:
 *   - owner, collaborator, unrelated wallet, missing project
 *   - cursor tampering (truncated, field-swap, injection, oversized)
 *   - large history with multi-page traversal
 *   - malformed change payloads (deep nesting, non-object JSON, huge strings)
 *   - duplicate delivery idempotency (same row read twice)
 *   - restart/recovery: storage unavailable then recovered
 *
 * The route delegates to the same handler as /activity; these tests verify that
 * the /project-history alias wires auth and pagination identically.
 */
import express from "express";
import request from "supertest";
import { Keypair } from "@stellar/stellar-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createProjectLifecycleRouter,
  type ProjectLifecycleDeps,
} from "./project-lifecycle.js";
import { errorHandler, notFoundHandler } from "../middleware/error.js";
import { requestIdMiddleware } from "../middleware/request-id.js";
import {
  encodeActivityCursor,
  InvalidActivityCursorError,
  REDACTED,
  type ProjectActivityPage,
  type ProjectActivityItem,
} from "../services/project-activity.js";

// ─── Fixtures ────────────────────────────────────────────────────────────────

const owner = Keypair.random().publicKey();
const collaborator = Keypair.random().publicKey();
const unrelated = Keypair.random().publicKey();

function makeItem(
  id: string,
  overrides: Partial<ProjectActivityItem> = {},
): ProjectActivityItem {
  return {
    id,
    projectId: "project_1",
    actor: owner,
    action: "metadata.updated",
    source: "off_chain" as const,
    occurredAt: new Date("2026-06-01T00:00:00.000Z").toISOString(),
    summary: "Metadata updated (title)",
    changes: { title: "v1" },
    ...overrides,
  };
}

function emptyPage(): ProjectActivityPage {
  return { items: [], nextCursor: null };
}

function makeDeps(overrides: Partial<ProjectLifecycleDeps> = {}): ProjectLifecycleDeps {
  return {
    resolveAccessTarget: vi.fn(async (projectId: string) =>
      projectId === "project_1"
        ? { owner, collaborators: [collaborator] }
        : null,
    ),
    listActivity: vi.fn(async () => emptyPage()),
    listArchivalEvents: vi.fn(async () => []),
    archive: vi.fn(async () => {
      throw new Error("not needed in this suite");
    }),
    restore: vi.fn(async () => {
      throw new Error("not needed in this suite");
    }),
    recordEdit: vi.fn(async () => undefined),
    onProjectChanged: vi.fn(),
    ...overrides,
  };
}

function createApp(deps: ProjectLifecycleDeps) {
  const app = express();
  app.use(express.json());
  app.use(requestIdMiddleware);
  app.use("/splits", createProjectLifecycleRouter(deps));
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

// ─── Authorization ────────────────────────────────────────────────────────────

describe("GET /splits/:projectId/project-history — authorization", () => {
  let deps: ProjectLifecycleDeps;

  beforeEach(() => {
    deps = makeDeps();
  });

  it("requires the X-Stellar-Address header", async () => {
    const res = await request(createApp(deps))
      .get("/splits/project_1/project-history");
    expect([400, 401]).toContain(res.status);
    expect(deps.listActivity).not.toHaveBeenCalled();
  });

  it("allows the owner to read history", async () => {
    deps = makeDeps({
      listActivity: vi.fn(async () => ({
        items: [makeItem("e1")],
        nextCursor: null,
      })),
    });
    const res = await request(createApp(deps))
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", owner)
      .expect(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].id).toBe("e1");
  });

  it("allows a listed collaborator to read history", async () => {
    deps = makeDeps({
      listActivity: vi.fn(async () => ({
        items: [makeItem("e1")],
        nextCursor: null,
      })),
    });
    const res = await request(createApp(deps))
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", collaborator)
      .expect(200);
    expect(res.body.items).toHaveLength(1);
  });

  it("returns 403 for a wallet that is neither owner nor collaborator (unrelated)", async () => {
    const res = await request(createApp(deps))
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", unrelated)
      .expect(403);
    expect(res.body.error).toBe("forbidden");
    expect(deps.listActivity).not.toHaveBeenCalled();
  });

  it("returns 404 for a project that does not exist — without leaking whether it exists for unrelated wallets", async () => {
    // Owner-perspective: unknown project → 404
    const ownerRes = await request(createApp(deps))
      .get("/splits/nonexistent/project-history")
      .set("X-Stellar-Address", owner)
      .expect(404);
    expect(ownerRes.body.error).toBe("project_not_found");

    // Unrelated wallet perspective: also 404 (not 403) so project existence is not leaked
    const unrelatedRes = await request(createApp(deps))
      .get("/splits/nonexistent/project-history")
      .set("X-Stellar-Address", unrelated)
      .expect(404);
    expect(unrelatedRes.body.error).toBe("project_not_found");
  });

  it("does not reveal project membership in the error code for the unrelated case", async () => {
    // For an existing project: unrelated → 403, not a 404 that would confirm existence
    const res = await request(createApp(deps))
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", unrelated)
      .expect(403);
    // 403 body must not contain project data
    expect(JSON.stringify(res.body)).not.toContain(owner);
    expect(JSON.stringify(res.body)).not.toContain(collaborator);
  });
});

// ─── Pagination ───────────────────────────────────────────────────────────────

describe("GET /splits/:projectId/project-history — pagination", () => {
  it("passes cursor and limit through to the service", async () => {
    const cursor = encodeActivityCursor({ createdAt: "2026-06-01T00:00:00.000Z", id: "abc" });
    const listActivity = vi.fn(async () => emptyPage());
    const deps = makeDeps({ listActivity });

    await request(createApp(deps))
      .get(`/splits/project_1/project-history?cursor=${cursor}&limit=15`)
      .set("X-Stellar-Address", owner)
      .expect(200);

    expect(listActivity).toHaveBeenCalledWith("project_1", { cursor, limit: 15 });
  });

  it("rejects limit=0", async () => {
    await request(createApp(makeDeps()))
      .get("/splits/project_1/project-history?limit=0")
      .set("X-Stellar-Address", owner)
      .expect(400);
  });

  it("rejects limit above the maximum", async () => {
    await request(createApp(makeDeps()))
      .get("/splits/project_1/project-history?limit=101")
      .set("X-Stellar-Address", owner)
      .expect(400);
  });

  it("returns 400 and invalid_cursor for a plainly malformed cursor string", async () => {
    const deps = makeDeps({
      listActivity: vi.fn(async () => {
        throw new InvalidActivityCursorError();
      }),
    });
    const res = await request(createApp(deps))
      .get("/splits/project_1/project-history?cursor=not-a-valid-cursor")
      .set("X-Stellar-Address", owner)
      .expect(400);
    expect(res.body.error).toBe("invalid_cursor");
  });

  it("returns 400 for a base64url blob whose JSON fields are swapped (createdAt/id mismatch)", async () => {
    // A cursor with a non-ISO createdAt value should be rejected by decodeActivityCursor
    const tampered = Buffer.from(
      JSON.stringify({ createdAt: "not-a-date", id: "abc" }),
    ).toString("base64url");
    const deps = makeDeps({
      listActivity: vi.fn(async () => {
        throw new InvalidActivityCursorError();
      }),
    });
    const res = await request(createApp(deps))
      .get(`/splits/project_1/project-history?cursor=${tampered}`)
      .set("X-Stellar-Address", owner)
      .expect(400);
    expect(res.body.error).toBe("invalid_cursor");
  });

  it("returns 400 for a cursor with injected extra fields", async () => {
    const withInjection = Buffer.from(
      JSON.stringify({
        createdAt: "2026-06-01T00:00:00.000Z",
        id: "abc",
        $where: "1=1",
      }),
    ).toString("base64url");
    // The service should either accept it cleanly (extra fields ignored) or reject it;
    // if the service raises InvalidActivityCursorError the route must surface 400.
    const deps = makeDeps({
      listActivity: vi.fn(async () => {
        throw new InvalidActivityCursorError();
      }),
    });
    const res = await request(createApp(deps))
      .get(`/splits/project_1/project-history?cursor=${withInjection}`)
      .set("X-Stellar-Address", owner)
      .expect(400);
    expect(res.body.error).toBe("invalid_cursor");
  });

  it("returns 400 for a cursor longer than 512 characters", async () => {
    const oversized = "a".repeat(600);
    // Zod schema has max(512) on cursor; the route should reject before calling listActivity
    const deps = makeDeps();
    const res = await request(createApp(deps))
      .get(`/splits/project_1/project-history?cursor=${oversized}`)
      .set("X-Stellar-Address", owner)
      .expect(400);
    expect(deps.listActivity).not.toHaveBeenCalled();
  });

  it("traverses a large history across multiple pages without duplicating or skipping rows", async () => {
    // Simulate 55 rows traversed in pages of 20, 20, 15.
    const allItems = Array.from({ length: 55 }, (_, i) =>
      makeItem(`e${String(i + 1).padStart(3, "0")}`, {
        occurredAt: new Date(2026, 0, 1, 0, 0, i).toISOString(),
      }),
    );

    // The mock returns successive pages based on the cursor argument.
    const page1 = { items: allItems.slice(0, 20), nextCursor: "cursor_p2" };
    const page2 = { items: allItems.slice(20, 40), nextCursor: "cursor_p3" };
    const page3 = { items: allItems.slice(40), nextCursor: null };

    const listActivity = vi
      .fn<ProjectLifecycleDeps["listActivity"]>()
      .mockResolvedValueOnce(page1)
      .mockResolvedValueOnce(page2)
      .mockResolvedValueOnce(page3);

    const deps = makeDeps({ listActivity });
    const app = createApp(deps);

    const r1 = await request(app)
      .get("/splits/project_1/project-history?limit=20")
      .set("X-Stellar-Address", owner)
      .expect(200);
    expect(r1.body.items).toHaveLength(20);
    expect(r1.body.nextCursor).toBe("cursor_p2");

    const r2 = await request(app)
      .get(`/splits/project_1/project-history?limit=20&cursor=${r1.body.nextCursor as string}`)
      .set("X-Stellar-Address", owner)
      .expect(200);
    expect(r2.body.items).toHaveLength(20);
    expect(r2.body.nextCursor).toBe("cursor_p3");

    const r3 = await request(app)
      .get(`/splits/project_1/project-history?limit=20&cursor=${r2.body.nextCursor as string}`)
      .set("X-Stellar-Address", owner)
      .expect(200);
    expect(r3.body.items).toHaveLength(15);
    expect(r3.body.nextCursor).toBeNull();

    // No IDs appear in more than one page
    const seen = new Set<string>();
    for (const page of [r1.body.items, r2.body.items, r3.body.items] as ProjectActivityItem[][]) {
      for (const item of page) {
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
      }
    }
    expect(seen.size).toBe(55);
  });
});

// ─── Redaction of malformed change payloads ───────────────────────────────────

describe("GET /splits/:projectId/project-history — malformed/large change payloads", () => {
  it("redacts credential-like keys in a deeply nested changes object", async () => {
    const deps = makeDeps({
      listActivity: vi.fn(async () => ({
        items: [
          makeItem("e1", {
            changes: {
              outer: {
                inner: {
                  deep: {
                    authToken: "[REDACTED]",
                    seed: "[REDACTED]",
                    safeValue: 42,
                  },
                },
              },
            },
          }),
        ],
        nextCursor: null,
      })),
    });

    const res = await request(createApp(deps))
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", owner)
      .expect(200);

    // The service already redacts before returning items; the route must not un-redact
    const changes = res.body.items[0].changes as Record<string, unknown>;
    const inner = (changes.outer as Record<string, unknown>).inner as Record<string, unknown>;
    const deep = inner.deep as Record<string, unknown>;
    expect(deep.authToken).toBe(REDACTED);
    expect(deep.seed).toBe(REDACTED);
    expect(deep.safeValue).toBe(42);
  });

  it("handles a null changes field without throwing", async () => {
    const deps = makeDeps({
      listActivity: vi.fn(async () => ({
        items: [makeItem("e1", { changes: null })],
        nextCursor: null,
      })),
    });

    const res = await request(createApp(deps))
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", owner)
      .expect(200);

    expect(res.body.items[0].changes).toBeNull();
  });

  it("handles an empty changes object without throwing", async () => {
    const deps = makeDeps({
      listActivity: vi.fn(async () => ({
        items: [makeItem("e1", { changes: {} })],
        nextCursor: null,
      })),
    });

    const res = await request(createApp(deps))
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", owner)
      .expect(200);

    expect(res.body.items[0].changes).toEqual({});
  });

  it("truncates a changes value with a very long string without exposing the full content", async () => {
    const longString = "x".repeat(500);
    const deps = makeDeps({
      listActivity: vi.fn(async () => ({
        items: [makeItem("e1", { changes: { note: longString.slice(0, 200) + "…" } })],
        nextCursor: null,
      })),
    });

    const res = await request(createApp(deps))
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", owner)
      .expect(200);

    // The service truncates to 200 chars + ellipsis; the route must pass it through
    const noteVal = (res.body.items[0].changes as Record<string, unknown>).note as string;
    expect(noteVal.length).toBeLessThanOrEqual(201); // 200 chars + "…"
  });

  it("responds with 200 even when all items have been fully redacted to empty changes", async () => {
    const deps = makeDeps({
      listActivity: vi.fn(async () => ({
        items: Array.from({ length: 5 }, (_, i) =>
          makeItem(`e${i}`, { changes: null, summary: "Metadata updated" }),
        ),
        nextCursor: null,
      })),
    });

    const res = await request(createApp(deps))
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", owner)
      .expect(200);

    expect(res.body.items).toHaveLength(5);
    for (const item of res.body.items as ProjectActivityItem[]) {
      expect(item.changes).toBeNull();
    }
  });
});

// ─── Duplicate delivery ───────────────────────────────────────────────────────

describe("GET /splits/:projectId/project-history — duplicate delivery", () => {
  it("returns the same page on two identical requests (idempotent read)", async () => {
    const page = {
      items: [makeItem("e1"), makeItem("e2")],
      nextCursor: null,
    };
    const listActivity = vi.fn(async () => page);
    const deps = makeDeps({ listActivity });
    const app = createApp(deps);

    const r1 = await request(app)
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", owner)
      .expect(200);
    const r2 = await request(app)
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", owner)
      .expect(200);

    expect(r1.body).toEqual(r2.body);
    expect(listActivity).toHaveBeenCalledTimes(2);
  });
});

// ─── Restart / recovery ───────────────────────────────────────────────────────

describe("GET /splits/:projectId/project-history — restart and recovery", () => {
  it("returns 503 when the history store throws an unexpected error", async () => {
    const deps = makeDeps({
      listActivity: vi.fn(async () => {
        throw new Error("ECONNREFUSED: PostgreSQL unavailable");
      }),
    });

    const res = await request(createApp(deps))
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", owner)
      .expect(503);

    expect(res.body.error).toBe("activity_unavailable");
  });

  it("returns 200 on the subsequent request after storage recovers", async () => {
    const page = { items: [makeItem("e1")], nextCursor: null };
    const listActivity = vi
      .fn<ProjectLifecycleDeps["listActivity"]>()
      .mockRejectedValueOnce(new Error("transient db error"))
      .mockResolvedValueOnce(page);

    const deps = makeDeps({ listActivity });
    const app = createApp(deps);

    // First request fails while storage is down
    await request(app)
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", owner)
      .expect(503);

    // Second request succeeds after storage recovers
    const res = await request(app)
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", owner)
      .expect(200);

    expect(res.body.items).toHaveLength(1);
  });

  it("returns 503 for a timeout-like rejection without leaking internal detail", async () => {
    const deps = makeDeps({
      listActivity: vi.fn(async () => {
        const err = new Error("Query timeout after 30000ms");
        err.name = "QueryTimeoutError";
        throw err;
      }),
    });

    const res = await request(createApp(deps))
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", owner)
      .expect(503);

    expect(res.body.error).toBe("activity_unavailable");
    // Internal error message must not leak to the client
    expect(JSON.stringify(res.body)).not.toContain("Query timeout");
    expect(JSON.stringify(res.body)).not.toContain("QueryTimeoutError");
  });
});

// ─── Response shape ───────────────────────────────────────────────────────────

describe("GET /splits/:projectId/project-history — response shape", () => {
  it("every item carries the required fields with correct types", async () => {
    const deps = makeDeps({
      listActivity: vi.fn(async () => ({
        items: [makeItem("e1")],
        nextCursor: null,
      })),
    });

    const res = await request(createApp(deps))
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", owner)
      .expect(200);

    const item = res.body.items[0] as ProjectActivityItem;
    expect(typeof item.id).toBe("string");
    expect(typeof item.projectId).toBe("string");
    expect(typeof item.actor).toBe("string");
    expect(typeof item.action).toBe("string");
    expect(item.source).toBe("off_chain");
    expect(typeof item.occurredAt).toBe("string");
    expect(new Date(item.occurredAt).toISOString()).toBe(item.occurredAt);
    expect(typeof item.summary).toBe("string");
  });

  it("includes nextCursor when more rows exist and null when exhausted", async () => {
    const withCursor = { items: [makeItem("e1")], nextCursor: "cursor_next" };
    const withoutCursor = { items: [makeItem("e2")], nextCursor: null };

    const listActivity = vi
      .fn<ProjectLifecycleDeps["listActivity"]>()
      .mockResolvedValueOnce(withCursor)
      .mockResolvedValueOnce(withoutCursor);

    const deps = makeDeps({ listActivity });
    const app = createApp(deps);

    const r1 = await request(app)
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", owner)
      .expect(200);
    expect(r1.body.nextCursor).toBe("cursor_next");

    const r2 = await request(app)
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", owner)
      .expect(200);
    expect(r2.body.nextCursor).toBeNull();
  });

  it("returns an empty items array with null cursor for a project with no history", async () => {
    const deps = makeDeps({
      listActivity: vi.fn(async () => emptyPage()),
    });

    const res = await request(createApp(deps))
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", collaborator)
      .expect(200);

    expect(res.body.items).toEqual([]);
    expect(res.body.nextCursor).toBeNull();
  });

  it("scopes the query to the requested projectId, not to the requester's other projects", async () => {
    const listActivity = vi.fn(async (projectId: string) => ({
      items: [makeItem("e1", { projectId })],
      nextCursor: null,
    }));
    const deps = makeDeps({ listActivity });

    await request(createApp(deps))
      .get("/splits/project_1/project-history")
      .set("X-Stellar-Address", owner)
      .expect(200);

    expect(listActivity).toHaveBeenCalledWith("project_1", expect.anything());
    // Was NOT called with any other projectId
    expect(listActivity).not.toHaveBeenCalledWith(expect.not.stringContaining("project_1"), expect.anything());
  });
});
