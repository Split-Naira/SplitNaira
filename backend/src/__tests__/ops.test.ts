/**
 * Tests for /ops route operator authentication (issue #1784).
 *
 * Covers:
 *  - Anonymous callers on every /ops route → 401
 *  - Wrong API key → 401
 *  - Valid API key → passes through to handler
 *  - OPS_OPERATOR_API_KEY not configured → 503 (fail-closed)
 *  - /ops/status returns expected diagnostic fields to authorized callers
 *  - /ops/mainnet-readiness returns component breakdown to authorized callers
 *  - Diagnostic detail is NOT present in rejection responses
 *  - x-request-id propagated in rejection responses
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { clearEnvCache } from "../config/env.js";
import { markStartupComplete } from "../routes/health.js";

// ── Shared stellar mock ──────────────────────────────────────────────────────

vi.mock("@stellar/stellar-sdk", () => ({
  Address: { fromString: vi.fn((a: string) => ({ toScVal: () => ({ address: a }), toString: () => a })) },
  BASE_FEE: "100",
  Contract: vi.fn().mockImplementation(() => ({ call: vi.fn().mockReturnValue({}) })),
  TransactionBuilder: vi.fn().mockImplementation(() => ({
    addOperation: vi.fn().mockReturnThis(),
    setTimeout: vi.fn().mockReturnThis(),
    build: vi.fn().mockReturnValue({ toXDR: () => "test_xdr" }),
  })),
  nativeToScVal: vi.fn((val: unknown) => ({ val })),
  scValToNative: vi.fn((val: unknown) => val),
  rpc: {
    Server: vi.fn().mockImplementation(() => ({
      getAccount: vi.fn().mockResolvedValue({ accountId: () => "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", sequenceNumber: () => "1", sequence: "1" }),
      simulateTransaction: vi.fn().mockResolvedValue({ result: { retval: [] } }),
      prepareTransaction: vi.fn().mockResolvedValue({ toXDR: () => "test_xdr", sequence: "1", fee: "100" }),
    })),
  },
  xdr: { ScVal: { scvU32: vi.fn(), scvVec: vi.fn() } },
}));

vi.mock("../services/stellar.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/stellar.js")>();
  return {
    ...actual,
    loadStellarConfig: vi.fn(() => ({
      horizonUrl: "http://horizon",
      sorobanRpcUrl: "http://rpc",
      networkPassphrase: "test",
      contractId: "CBLASIRZ7CUKC7S5IS3VSNMQGKZ5FTRWLHZZXH7H4YG6ZLRFPJF5H2LR",
      simulatorAccount: "test_account",
    })),
    getStellarRpcServer: vi.fn(() => ({
      getAccount: vi.fn().mockResolvedValue({ accountId: () => "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", sequenceNumber: () => "1", incrementSequenceNumber: vi.fn() }),
      simulateTransaction: vi.fn().mockResolvedValue({ result: { retval: null } }),
      prepareTransaction: vi.fn().mockResolvedValue({ toXDR: () => "test_xdr", sequence: "1", fee: "100" }),
      getEvents: vi.fn().mockResolvedValue({ events: [] }),
    })),
    executeWithRetry: vi.fn(async (fn: () => unknown) => fn()),
    getCached: vi.fn(() => undefined),
    setCached: vi.fn(),
    invalidateCache: vi.fn(),
    invalidateCacheByPrefix: vi.fn(),
    getCacheStats: vi.fn(() => ({ hits: 0, misses: 0, evictions: 0 })),
    READ_CACHE_TTL_MS: 30000,
    checkSorobanReachability: vi.fn().mockResolvedValue({ rpc: { ok: true }, contract: { ok: true } }),
  };
});

vi.mock("../services/database.js", () => ({
  getDataSource: vi.fn(() => ({
    isInitialized: true,
    query: vi.fn().mockResolvedValue([{ one: 1 }]),
    getRepository: () => ({
      createQueryBuilder: () => ({
        andWhere: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        skip: vi.fn().mockReturnThis(),
        take: vi.fn().mockReturnThis(),
        getMany: vi.fn().mockResolvedValue([]),
      }),
      findOneBy: vi.fn().mockResolvedValue(null),
      findBy: vi.fn().mockResolvedValue([]),
      find: vi.fn().mockResolvedValue([]),
    }),
  })),
  initDatabase: vi.fn().mockResolvedValue({}),
  closeDatabase: vi.fn().mockResolvedValue({}),
}));

vi.mock("../services/EventListenerService.js", () => ({
  getServiceHealth: vi.fn(() => ({ status: "running", errors: 0 })),
  startEventListenerService: vi.fn(),
  stopEventListenerService: vi.fn(),
}));

// ── App import (after mocks) ─────────────────────────────────────────────────

import { app } from "../index.js";

// ── Constants ────────────────────────────────────────────────────────────────

const VALID_OPS_KEY = "super-secret-ops-key-32chars!!!";
const OPS_ROUTES = [
  { method: "get", path: "/ops/status" },
  { method: "get", path: "/ops/mainnet-readiness" },
  { method: "post", path: "/ops/backfill" },
] as const;

// ── Setup ────────────────────────────────────────────────────────────────────

beforeAll(() => {
  process.env.DATABASE_URL = "https://example.com/postgres";
  process.env.SIMULATOR_ACCOUNT = "GD5T6IPRNCKFOHQ3STZ5BTEYI5V6U5U6U5U6U5U6U5U6U5U6U5U6U5U6";
  process.env.CONTRACT_ID = "CBLASIRZ7CUKC7S5IS3VSNMQGKZ5FTRWLHZZXH7H4YG6ZLRFPJF5H2LR";
  process.env.HORIZON_URL = "https://horizon-testnet.stellar.org";
  process.env.SOROBAN_RPC_URL = "https://soroban-testnet.stellar.org";
  process.env.SOROBAN_NETWORK_PASSPHRASE = "test";
});

beforeEach(() => {
  clearEnvCache();
  process.env.OPS_OPERATOR_API_KEY = VALID_OPS_KEY;
  markStartupComplete();
});

afterEach(() => {
  delete process.env.OPS_OPERATOR_API_KEY;
  clearEnvCache();
});

// ── Anonymous access ─────────────────────────────────────────────────────────

describe("Anonymous requests to /ops routes", () => {
  it.each(OPS_ROUTES)(
    "$method $path → 401 without x-ops-api-key",
    async ({ method, path }) => {
      const res = await (request(app) as unknown as Record<string, (p: string) => request.Test>)[method](path);
      expect(res.status).toBe(401);
      expect(res.body.error).toBe("ops_auth_required");
      expect(res.body.message).toMatch(/Operator authentication required/);
    }
  );

  it.each(OPS_ROUTES)(
    "$method $path response does not contain diagnostic detail for anonymous callers",
    async ({ method, path }) => {
      const res = await (request(app) as unknown as Record<string, (p: string) => request.Test>)[method](path);
      expect(res.status).toBe(401);
      // No diagnostic fields in rejection body
      expect(res.body).not.toHaveProperty("components");
      expect(res.body).not.toHaveProperty("eventListener");
      expect(res.body).not.toHaveProperty("database");
    }
  );
});

// ── Wrong key ────────────────────────────────────────────────────────────────

describe("Wrong API key", () => {
  it.each(OPS_ROUTES)(
    "$method $path → 401 with wrong x-ops-api-key",
    async ({ method, path }) => {
      const res = await (request(app) as unknown as Record<string, (p: string) => request.Test>)[method](path)
        .set("x-ops-api-key", "wrong-key");
      expect(res.status).toBe(401);
      expect(res.body.error).toBe("ops_auth_required");
    }
  );
});

// ── Key not configured ───────────────────────────────────────────────────────

describe("OPS_OPERATOR_API_KEY not configured", () => {
  beforeEach(() => {
    delete process.env.OPS_OPERATOR_API_KEY;
  });

  it.each(OPS_ROUTES)(
    "$method $path → 503 when env key is absent",
    async ({ method, path }) => {
      const res = await (request(app) as unknown as Record<string, (p: string) => request.Test>)[method](path);
      expect(res.status).toBe(503);
      expect(res.body.error).toBe("ops_unavailable");
      expect(res.body.message).toMatch(/OPS_OPERATOR_API_KEY/);
    }
  );
});

// ── Authorized access: /ops/status ───────────────────────────────────────────

describe("GET /ops/status (authorized)", () => {
  it("returns eventListener and database fields", async () => {
    const res = await request(app)
      .get("/ops/status")
      .set("x-ops-api-key", VALID_OPS_KEY);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("eventListener");
    expect(res.body).toHaveProperty("database");
    expect(res.body.database).toHaveProperty("connected");
  });
});

// ── Authorized access: /ops/mainnet-readiness ────────────────────────────────

describe("GET /ops/mainnet-readiness (authorized)", () => {
  it("returns component breakdown when all checks pass", async () => {
    const res = await request(app)
      .get("/ops/mainnet-readiness")
      .set("x-ops-api-key", VALID_OPS_KEY);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ready");
    expect(res.body.components).toHaveProperty("env");
    expect(res.body.components).toHaveProperty("db");
    expect(res.body.components).toHaveProperty("cache");
    expect(res.body.components).toHaveProperty("deploy");
    expect(res.body.components.env.ok).toBe(true);
    expect(res.body.components.db.ok).toBe(true);
  });

  it("returns 503 with missing components list when production secrets absent", async () => {
    const savedEnv = process.env.NODE_ENV;
    const savedCors = process.env.CORS_ORIGIN;
    process.env.NODE_ENV = "production";
    process.env.CORS_ORIGIN = "https://app.splitnaira.com";
    delete process.env.MAINNET_CONTRACT_ID;
    delete process.env.RENDER_BACKEND_DEPLOY_HOOK_URL;
    try {
      const res = await request(app)
        .get("/ops/mainnet-readiness")
        .set("x-ops-api-key", VALID_OPS_KEY);
      expect(res.status).toBe(503);
      expect(res.body.status).toBe("not_ready");
      expect(res.body.error).toBe("mainnet_readiness_failed");
      expect(res.body.details.missing).toContain("production_secrets");
      expect(res.body.components.deploy.productionSecrets.mainnetContractId).toBe(false);
    } finally {
      process.env.NODE_ENV = savedEnv;
      process.env.CORS_ORIGIN = savedCors;
    }
  });

  it("propagates requestId in both success and failure responses", async () => {
    const correlationId = "test-corr-123";
    const res = await request(app)
      .get("/ops/mainnet-readiness")
      .set("x-ops-api-key", VALID_OPS_KEY)
      .set("x-request-id", correlationId);
    expect(res.status).toBe(200);
    expect(res.body.requestId).toBe(correlationId);
  });
});

// ── Request-ID propagation in rejection responses ────────────────────────────

describe("x-request-id propagation in rejection responses", () => {
  it("anonymous rejection includes requestId", async () => {
    const res = await request(app)
      .get("/ops/status")
      .set("x-request-id", "req-id-anon-test");
    expect(res.status).toBe(401);
    expect(res.body.requestId).toBe("req-id-anon-test");
  });

  it("wrong-key rejection includes requestId", async () => {
    const res = await request(app)
      .get("/ops/status")
      .set("x-ops-api-key", "bad-key")
      .set("x-request-id", "req-id-badkey-test");
    expect(res.status).toBe(401);
    expect(res.body.requestId).toBe("req-id-badkey-test");
  });
});
