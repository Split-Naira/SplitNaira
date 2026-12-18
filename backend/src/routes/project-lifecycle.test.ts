import express from "express";
import request from "supertest";
import { Keypair } from "@stellar/stellar-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createProjectLifecycleRouter, type ProjectLifecycleDeps } from "./project-lifecycle.js";
import { errorHandler, notFoundHandler } from "../middleware/error.js";
import { requestIdMiddleware } from "../middleware/request-id.js";
import { AlreadyArchivedError, NotArchivedError } from "../services/project-archival.service.js";
import { InvalidActivityCursorError } from "../services/project-activity.js";
import type { ProjectArchival } from "../entities/ProjectArchival.js";

const owner = Keypair.random().publicKey();
const collaborator = Keypair.random().publicKey();
const stranger = Keypair.random().publicKey();

function archival(overrides: Partial<ProjectArchival> = {}): ProjectArchival {
  return {
    id: "a1",
    projectId: "project_1",
    archivedBy: owner,
    reason: null,
    archivedAt: new Date("2026-12-01T10:00:00.000Z"),
    restoredBy: null,
    restoredAt: null,
    ...overrides,
  } as ProjectArchival;
}

function makeDeps(overrides: Partial<ProjectLifecycleDeps> = {}): ProjectLifecycleDeps {
  return {
    resolveAccessTarget: vi.fn(async (projectId: string) =>
      projectId === "project_1" ? { owner, collaborators: [collaborator] } : null,
    ),
    listActivity: vi.fn(async () => ({ items: [], nextCursor: null })),
    listArchivalEvents: vi.fn(async () => []),
    archive: vi.fn(async (input) => archival({ archivedBy: input.archivedBy })),
    restore: vi.fn(async () => archival({ restoredAt: new Date(), restoredBy: owner })),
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

describe("GET /splits/:projectId/activity (#1729)", () => {
  let deps: ProjectLifecycleDeps;
  beforeEach(() => {
    deps = makeDeps();
  });

  it("requires an X-Stellar-Address header", async () => {
    await request(createApp(deps)).get("/splits/project_1/activity").expect((res) => {
      expect([400, 401]).toContain(res.status);
    });
    expect(deps.listActivity).not.toHaveBeenCalled();
  });

  it("rejects wallets that are neither owner nor collaborator", async () => {
    const res = await request(createApp(deps))
      .get("/splits/project_1/activity")
      .set("X-Stellar-Address", stranger)
      .expect(403);
    expect(res.body.error).toBe("forbidden");
    expect(deps.listActivity).not.toHaveBeenCalled();
  });

  it("returns 404 for unknown projects", async () => {
    await request(createApp(deps))
      .get("/splits/project_2/activity")
      .set("X-Stellar-Address", owner)
      .expect(404);
  });

  it("lets collaborators read activity scoped to the requested project", async () => {
    const page = {
      items: [
        {
          id: "e1",
          projectId: "project_1",
          actor: owner,
          action: "metadata.updated",
          source: "off_chain" as const,
          occurredAt: "2026-12-01T10:00:00.000Z",
          summary: "Metadata updated (title)",
          changes: { title: "x" },
        },
      ],
      nextCursor: "abc",
    };
    deps = makeDeps({ listActivity: vi.fn(async () => page) });
    const res = await request(createApp(deps))
      .get("/splits/project_1/activity?limit=5&cursor=abc")
      .set("X-Stellar-Address", collaborator)
      .expect(200);
    expect(res.body).toEqual(page);
    expect(deps.listActivity).toHaveBeenCalledWith("project_1", { cursor: "abc", limit: 5 });
  });

  it("validates the limit", async () => {
    await request(createApp(deps))
      .get("/splits/project_1/activity?limit=1000")
      .set("X-Stellar-Address", owner)
      .expect(400);
  });

  it("maps a malformed cursor to 400", async () => {
    deps = makeDeps({
      listActivity: vi.fn(async () => {
        throw new InvalidActivityCursorError();
      }),
    });
    const res = await request(createApp(deps))
      .get("/splits/project_1/activity?cursor=bad")
      .set("X-Stellar-Address", owner)
      .expect(400);
    expect(res.body.error).toBe("invalid_cursor");
  });

  it("returns 503 when history storage is unavailable so clients can retry", async () => {
    deps = makeDeps({
      listActivity: vi.fn(async () => {
        throw new Error("db down");
      }),
    });
    const res = await request(createApp(deps))
      .get("/splits/project_1/activity")
      .set("X-Stellar-Address", owner)
      .expect(503);
    expect(res.body.error).toBe("activity_unavailable");
  });
});

describe("archival routes (#1731)", () => {
  it("reports active status with archive permission for the owner only", async () => {
    const deps = makeDeps();
    const ownerRes = await request(createApp(deps))
      .get("/splits/project_1/archival")
      .set("X-Stellar-Address", owner)
      .expect(200);
    expect(ownerRes.body).toMatchObject({ archived: false, canArchive: true, canRestore: false, blockedActions: [] });

    const collabRes = await request(createApp(deps))
      .get("/splits/project_1/archival")
      .set("X-Stellar-Address", collaborator)
      .expect(200);
    expect(collabRes.body).toMatchObject({ archived: false, canArchive: false, canRestore: false });
  });

  it("reports archived status, blocked and allowed actions, and history", async () => {
    const deps = makeDeps({
      listArchivalEvents: vi.fn(async () => [
        archival({ reason: "wound down" }),
        archival({
          id: "a0",
          archivedAt: new Date("2026-11-01T00:00:00.000Z"),
          restoredAt: new Date("2026-11-02T00:00:00.000Z"),
          restoredBy: owner,
        }),
      ]),
    });
    const res = await request(createApp(deps))
      .get("/splits/project_1/archival")
      .set("X-Stellar-Address", collaborator)
      .expect(200);
    expect(res.body.archived).toBe(true);
    expect(res.body.reason).toBe("wound down");
    expect(res.body.blockedActions).toEqual(expect.arrayContaining(["fund", "distribute", "edit_collaborators"]));
    expect(res.body.allowedActions).toEqual(expect.arrayContaining(["view", "view_history"]));
    expect(res.body.canRestore).toBe(false);
    expect(res.body.events).toHaveLength(2);
  });

  it("blocks strangers from reading archival state", async () => {
    await request(createApp(makeDeps()))
      .get("/splits/project_1/archival")
      .set("X-Stellar-Address", stranger)
      .expect(403);
  });

  it("returns 503 when archival storage is unavailable", async () => {
    const deps = makeDeps({
      listArchivalEvents: vi.fn(async () => {
        throw new Error("db down");
      }),
    });
    const res = await request(createApp(deps))
      .get("/splits/project_1/archival")
      .set("X-Stellar-Address", owner)
      .expect(503);
    expect(res.body.error).toBe("archival_state_unavailable");
  });

  it("only lets the owner archive, using the header identity", async () => {
    const deps = makeDeps();
    await request(createApp(deps))
      .post("/splits/project_1/archive")
      .set("X-Stellar-Address", collaborator)
      .send({ archivedBy: owner })
      .expect(403);
    expect(deps.archive).not.toHaveBeenCalled();
  });

  it("archives for the owner, records history and invalidates caches", async () => {
    const listArchivalEvents = vi
      .fn<ProjectLifecycleDeps["listArchivalEvents"]>()
      .mockResolvedValue([archival({ reason: "done" })]);
    const deps = makeDeps({ listArchivalEvents });
    const res = await request(createApp(deps))
      .post("/splits/project_1/archive")
      .set("X-Stellar-Address", owner)
      .send({ reason: "done" })
      .expect(200);
    expect(deps.archive).toHaveBeenCalledWith({ projectId: "project_1", archivedBy: owner, reason: "done" });
    expect(deps.recordEdit).toHaveBeenCalledWith("project_1", owner, "project.archived", { reason: "done" });
    expect(deps.onProjectChanged).toHaveBeenCalledWith("project_1");
    expect(res.body).toMatchObject({ archived: true, canRestore: true, canArchive: false });
  });

  it("returns 409 when archiving an already archived project", async () => {
    const deps = makeDeps({
      archive: vi.fn(async () => {
        throw new AlreadyArchivedError();
      }),
    });
    const res = await request(createApp(deps))
      .post("/splits/project_1/archive")
      .set("X-Stellar-Address", owner)
      .send({})
      .expect(409);
    expect(res.body.error).toBe("already_archived");
  });

  it("restores for the owner and returns 409 for a stale restore", async () => {
    const deps = makeDeps();
    const ok = await request(createApp(deps))
      .post("/splits/project_1/restore")
      .set("X-Stellar-Address", owner)
      .expect(200);
    expect(ok.body.archived).toBe(false);
    expect(deps.recordEdit).toHaveBeenCalledWith("project_1", owner, "project.restored", {});

    const stale = makeDeps({
      restore: vi.fn(async () => {
        throw new NotArchivedError();
      }),
    });
    const res = await request(createApp(stale))
      .post("/splits/project_1/restore")
      .set("X-Stellar-Address", owner)
      .expect(409);
    expect(res.body.error).toBe("not_archived");
  });

  it("blocks collaborators from restoring", async () => {
    const deps = makeDeps();
    await request(createApp(deps))
      .post("/splits/project_1/restore")
      .set("X-Stellar-Address", collaborator)
      .expect(403);
    expect(deps.restore).not.toHaveBeenCalled();
  });
});
