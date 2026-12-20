import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  backfillMock: vi.fn(),
  getLedgerLagMock: vi.fn(),
  auditCreateMock: vi.fn((entry: Record<string, unknown>) => entry),
  auditSaveMock: vi.fn(),
}));

vi.mock("../services/database.js", () => ({
  getDataSource: vi.fn(() => ({
    isInitialized: true,
    query: vi.fn().mockResolvedValue([{ one: 1 }]),
    getRepository: vi.fn(() => ({
      create: mocks.auditCreateMock,
      save: mocks.auditSaveMock,
      findOne: vi.fn().mockResolvedValue(null),
    })),
  })),
  initDatabase: vi.fn(),
  closeDatabase: vi.fn(),
  withTransaction: vi.fn(),
}));

vi.mock("../services/EventListenerService.js", () => ({
  getServiceHealth: vi.fn(() => ({
    status: "healthy",
    lastSuccessfulPoll: "2026-12-20T00:00:00.000Z",
    consecutiveErrors: 0,
  })),
  getLedgerLag: mocks.getLedgerLagMock,
  startEventListenerService: vi.fn(),
  stopEventListenerService: vi.fn(),
}));

vi.mock("../services/PayoutHistoryService.js", () => ({
  createPayoutHistoryService: vi.fn(() => ({
    backfill: mocks.backfillMock,
    destroy: vi.fn(),
  })),
}));

import { opsRouter } from "../routes/ops.js";
import { requestIdMiddleware } from "../middleware/request-id.js";
import { errorHandler, notFoundHandler } from "../middleware/error.js";
import { signToken } from "../services/jwt.js";

const OPERATOR = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const ORDINARY_USER = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBWHF";

function createTestApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  app.use(requestIdMiddleware);
  app.use("/ops", opsRouter);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

const app = createTestApp();

function ledgerLag(overrides: Record<string, unknown> = {}) {
  return {
    latestLedger: 5000,
    lastProcessedLedger: 4990,
    lag: 10,
    oldestPendingLedger: 4991,
    catchUpProgress: 0.998,
    observedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

function backfillRequest(
  body: unknown,
  options: { token?: string; ip?: string; operatorGrant?: string | null } = {}
) {
  if (options.operatorGrant === null) {
    delete process.env.OPS_OPERATOR_GRANTS;
  } else {
    process.env.OPS_OPERATOR_GRANTS = options.operatorGrant ?? `${OPERATOR}:ops:backfill`;
  }

  let req = request(app)
    .post("/ops/backfill")
    .set("x-forwarded-for", options.ip ?? "10.0.0.1")
    .send(body as object);
  if (options.token) {
    req = req.set("Authorization", `Bearer ${options.token}`);
  }
  return req;
}

async function waitForAudit() {
  await vi.waitFor(() => {
    expect(mocks.auditSaveMock).toHaveBeenCalled();
  });
}

function lastAuditEntry(): Record<string, unknown> {
  const call = mocks.auditCreateMock.mock.calls.at(-1);
  return call?.[0] as Record<string, unknown>;
}

describe("POST /ops/backfill operator authorization (Issue #1783)", () => {
  const originalGrants = process.env.OPS_OPERATOR_GRANTS;
  const originalWindow = process.env.OPS_BACKFILL_MAX_LEDGER_WINDOW;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auditSaveMock.mockResolvedValue(undefined);
    mocks.backfillMock.mockResolvedValue(undefined);
    mocks.getLedgerLagMock.mockReturnValue(ledgerLag());
    delete process.env.OPS_BACKFILL_MAX_LEDGER_WINDOW;
  });

  afterEach(() => {
    if (originalGrants === undefined) delete process.env.OPS_OPERATOR_GRANTS;
    else process.env.OPS_OPERATOR_GRANTS = originalGrants;
    if (originalWindow === undefined) delete process.env.OPS_BACKFILL_MAX_LEDGER_WINDOW;
    else process.env.OPS_BACKFILL_MAX_LEDGER_WINDOW = originalWindow;
  });

  it("rejects anonymous callers with 401 and audits the blocked request", async () => {
    const res = await backfillRequest({ fromLedger: 4000 }, { ip: "10.0.1.1" });

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("unauthorized");
    expect(mocks.backfillMock).not.toHaveBeenCalled();

    await waitForAudit();
    expect(lastAuditEntry()).toMatchObject({
      action: "ops_backfill",
      actor: null,
      outcome: "blocked",
      payload: { fromLedger: 4000, reason: "authentication_required", statusCode: 401 },
    });
  });

  it("rejects an authenticated ordinary user with 403 and audits the actor", async () => {
    const res = await backfillRequest(
      { fromLedger: 4000 },
      { token: signToken(ORDINARY_USER), ip: "10.0.1.2" }
    );

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("forbidden");
    expect(mocks.backfillMock).not.toHaveBeenCalled();

    await waitForAudit();
    expect(lastAuditEntry()).toMatchObject({
      actor: ORDINARY_USER,
      outcome: "blocked",
      payload: { reason: "operator_permission_denied", statusCode: 403 },
    });
  });

  it("accepts an authorized operator, calls backfill with the validated ledger, and audits it", async () => {
    const res = await backfillRequest(
      { fromLedger: 4000 },
      { token: signToken(OPERATOR), ip: "10.0.1.3" }
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: "Backfill completed" });
    expect(mocks.backfillMock).toHaveBeenCalledWith(4000);

    expect(mocks.auditSaveMock).toHaveBeenCalledOnce();
    expect(lastAuditEntry()).toMatchObject({
      action: "ops_backfill",
      actor: OPERATOR,
      outcome: "accepted",
      payload: { fromLedger: 4000, reason: "authorized", statusCode: 200 },
    });
  });

  it("fails closed with 503 when operator authorization configuration is missing", async () => {
    const res = await backfillRequest(
      { fromLedger: 4000 },
      { token: signToken(OPERATOR), ip: "10.0.1.4", operatorGrant: null }
    );

    expect(res.status).toBe(503);
    expect(res.body.error).toBe("operator_authorization_unavailable");
    expect(mocks.backfillMock).not.toHaveBeenCalled();

    await waitForAudit();
    expect(lastAuditEntry()).toMatchObject({
      actor: OPERATOR,
      outcome: "blocked",
      payload: { reason: "operator_authorization_unavailable", statusCode: 503 },
    });
  });

  it("fails closed with 503 when operator authorization configuration is malformed", async () => {
    const res = await backfillRequest(
      { fromLedger: 4000 },
      { token: signToken(OPERATOR), ip: "10.0.1.5", operatorGrant: "not-a-wallet:ops:backfill" }
    );

    expect(res.status).toBe(503);
    expect(mocks.backfillMock).not.toHaveBeenCalled();
  });

  it.each([
    ["missing fromLedger", {}],
    ["string fromLedger", { fromLedger: "4000" }],
    ["fractional fromLedger", { fromLedger: 4000.5 }],
    ["zero fromLedger", { fromLedger: 0 }],
    ["negative fromLedger", { fromLedger: -1 }],
    ["unknown field", { fromLedger: 4000, table: "transactions" }],
  ])("rejects malformed body: %s", async (_label, body) => {
    const res = await backfillRequest(body, {
      token: signToken(OPERATOR),
      ip: "10.0.2.1",
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation_error");
    expect(mocks.backfillMock).not.toHaveBeenCalled();

    await waitForAudit();
    expect(lastAuditEntry()).toMatchObject({
      outcome: "blocked",
      payload: { reason: "invalid_request_body", statusCode: 400 },
    });
  });

  it("rejects a fromLedger older than the bounded lookback window", async () => {
    const res = await backfillRequest(
      { fromLedger: 1 },
      { token: signToken(OPERATOR), ip: "10.0.3.1" }
    );

    expect(res.status).toBe(400);
    expect(mocks.backfillMock).not.toHaveBeenCalled();
    expect(JSON.stringify(res.body)).toContain("within 2000 ledgers");
  });

  it("rejects a fromLedger ahead of the latest observed ledger", async () => {
    const res = await backfillRequest(
      { fromLedger: 6000 },
      { token: signToken(OPERATOR), ip: "10.0.3.2" }
    );

    expect(res.status).toBe(400);
    expect(mocks.backfillMock).not.toHaveBeenCalled();
  });

  it("rejects with 409 when ledger context is unavailable to bound the range", async () => {
    mocks.getLedgerLagMock.mockReturnValueOnce(
      ledgerLag({ latestLedger: null, lastProcessedLedger: null })
    );

    const res = await backfillRequest(
      { fromLedger: 4000 },
      { token: signToken(OPERATOR), ip: "10.0.3.3" }
    );

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("backfill_range_unavailable");
    expect(mocks.backfillMock).not.toHaveBeenCalled();
  });

  it("fails closed when the accepted-request audit cannot be persisted", async () => {
    mocks.auditSaveMock.mockRejectedValueOnce(new Error("audit storage down: secret-host"));

    const res = await backfillRequest(
      { fromLedger: 4000 },
      { token: signToken(OPERATOR), ip: "10.0.3.4" }
    );

    expect(res.status).toBe(503);
    expect(res.body.error).toBe("audit_unavailable");
    expect(JSON.stringify(res.body)).not.toContain("secret-host");
    expect(mocks.backfillMock).not.toHaveBeenCalled();
  });

  it("still rejects cleanly when audit persistence fails for a blocked request", async () => {
    mocks.auditSaveMock.mockRejectedValue(new Error("audit storage down"));

    const res = await backfillRequest({ fromLedger: 4000 }, { ip: "10.0.3.5" });

    expect(res.status).toBe(401);
    expect(mocks.backfillMock).not.toHaveBeenCalled();
    await waitForAudit();
  });

  it("does not leak backfill execution errors and records a failure after acceptance", async () => {
    mocks.backfillMock.mockRejectedValueOnce(new Error("internal database host leaked"));

    const res = await backfillRequest(
      { fromLedger: 4000 },
      { token: signToken(OPERATOR), ip: "10.0.3.6" }
    );

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ success: false, error: "backfill_failed" });
    expect(JSON.stringify(res.body)).not.toContain("internal database host leaked");
    expect(mocks.auditCreateMock).toHaveBeenCalledTimes(2);
    expect(lastAuditEntry()).toMatchObject({
      outcome: "failure",
      payload: { reason: "backfill_execution_failed", statusCode: 500 },
    });
  });

  it("rate limits repeated backfill requests with a stable 429 response", async () => {
    const ip = "10.0.9.9";
    let lastStatus = 0;
    let lastBody: Record<string, unknown> = {};
    for (let attempt = 0; attempt < 21; attempt += 1) {
      const res = await backfillRequest({ fromLedger: 4000 }, { token: signToken(OPERATOR), ip });
      lastStatus = res.status;
      lastBody = res.body;
    }

    expect(lastStatus).toBe(429);
    expect(lastBody.error).toBe("rate_limited");
    expect(mocks.backfillMock).toHaveBeenCalledTimes(20);
  });
});
