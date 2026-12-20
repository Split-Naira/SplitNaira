import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../index.js";
import { checkSorobanReachability } from "../services/stellar.js";
import { clearEnvCache } from "../config/env.js";
import { markStartupComplete, resetStartupComplete } from "../routes/health.js";

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const { StrKey } = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  return {
    // Real StrKey: env and address validation depend on its checksum logic.
    StrKey,
    Address: {
      fromString: vi.fn((address) => ({
        toScVal: () => ({ address }),
        toString: () => address
      }))
    },
    BASE_FEE: "100",
    Contract: vi.fn().mockImplementation(function () { return {
      call: vi.fn().mockReturnValue({})
    }; }),
    TransactionBuilder: vi.fn().mockImplementation(function () { return {
      addOperation: vi.fn().mockReturnThis(),
      setTimeout: vi.fn().mockReturnThis(),
      build: vi.fn().mockReturnValue({
        toXDR: () => "test_xdr"
      })
    }; }),
    nativeToScVal: vi.fn((val) => ({ val })),
    scValToNative: vi.fn((val) => val),
    rpc: {
      Server: vi.fn().mockImplementation(function () { return {
        getAccount: vi.fn().mockResolvedValue({
          accountId: () => "GD5T6IPRNCKFOHQ3STZ5BTEYI5V6U5U6U5U6U5U6U5U6U5U6U5U6U5U6",
          sequenceNumber: () => "1",
          sequence: "1"
        }),
        simulateTransaction: vi.fn().mockResolvedValue({ result: { retval: [] } }),
        prepareTransaction: vi.fn().mockResolvedValue({
          toXDR: () => "test_xdr",
          sequence: "1",
          fee: "100"
        })
      }; })
    },
    xdr: {
      ScVal: {
        scvU32: vi.fn(),
        scvVec: vi.fn()
      }
    }
  };
});

vi.mock("../services/stellar.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/stellar.js")>();
  return {
    ...actual,
    loadStellarConfig: vi.fn(() => ({
      horizonUrl: "http://horizon",
      sorobanRpcUrl: "http://rpc",
      networkPassphrase: "test",
      contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
      simulatorAccount: "test_account"
    })),
    getStellarRpcServer: vi.fn(() => ({
      getAccount: vi.fn().mockResolvedValue({
        accountId: () => "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        sequenceNumber: () => "1",
        incrementSequenceNumber: vi.fn()
      }),
      simulateTransaction: vi.fn().mockResolvedValue({ result: { retval: null } }),
      prepareTransaction: vi.fn().mockResolvedValue({
        toXDR: () => "test_xdr",
        sequence: "1",
        fee: "100"
      }),
      getEvents: vi.fn().mockResolvedValue({ events: [] })
    })),
    executeWithRetry: vi.fn(async (fn) => fn()),
    getCached: vi.fn(() => undefined),
    setCached: vi.fn(),
    invalidateCache: vi.fn(),
    invalidateCacheByPrefix: vi.fn(),
    getCacheStats: vi.fn(() => ({ hits: 0, misses: 0, evictions: 0 })),
    READ_CACHE_TTL_MS: 30000,
    checkSorobanReachability: vi.fn().mockResolvedValue({
      rpc: { ok: true },
      contract: { ok: true }
    }),
  };
});

// Mock database service for health checks
vi.mock("../services/database.js", () => ({
  getDataSource: vi.fn(() => ({
    isInitialized: true,
    query: vi.fn().mockResolvedValue([{ one: 1 }])
  })),
  initDatabase: vi.fn().mockResolvedValue({}),
  closeDatabase: vi.fn().mockResolvedValue({})
}));

describe("Route Integration Tests", () => {
  const originalAdminApiKey = process.env.PAYMENTS_ADMIN_API_KEY;
  const originalAdminWriteEnabled = process.env.PAYMENTS_ADMIN_WRITE_ENABLED;

  beforeAll(() => {
    process.env.DATABASE_URL = "https://example.com/postgres";
    process.env.SIMULATOR_ACCOUNT = "GD5T6IPRNCKFOHQ3STZ5BTEYI5V6U5U6U5U6U5U6U5U6U5U6U5U6U5U6";
    process.env.CONTRACT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
    process.env.HORIZON_URL = "https://horizon-testnet.stellar.org";
    process.env.SOROBAN_RPC_URL = "https://soroban-testnet.stellar.org";
    process.env.SOROBAN_NETWORK_PASSPHRASE = "test";
  });

  beforeEach(() => {
    clearEnvCache();
    delete process.env.PAYMENTS_ADMIN_API_KEY;
    delete process.env.PAYMENTS_ADMIN_WRITE_ENABLED;
    markStartupComplete();
  });

  afterEach(() => {
    clearEnvCache();
    if (originalAdminApiKey === undefined) {
      delete process.env.PAYMENTS_ADMIN_API_KEY;
    } else {
      process.env.PAYMENTS_ADMIN_API_KEY = originalAdminApiKey;
    }

    if (originalAdminWriteEnabled === undefined) {
      delete process.env.PAYMENTS_ADMIN_WRITE_ENABLED;
    } else {
      process.env.PAYMENTS_ADMIN_WRITE_ENABLED = originalAdminWriteEnabled;
    }
  });

  describe("GET /", () => {
    it("should return API info", async () => {
      const res = await request(app).get("/");
      expect(res.status).toBe(200);
      expect(res.body.name).toBe("SplitNaira API");
    });
  });

  describe("GET /health", () => {
    it("should act as a readiness alias and return ready status", async () => {
      const res = await request(app).get("/health");
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("ready");
      expect(res.body.components).toBeDefined();
      expect(res.body.components.env.ok).toBe(true);
      expect(res.body.components.db.status).toBe("up");
    });
  });

  describe("GET /health/live", () => {
    it("should return 200 and ok status for liveness", async () => {
      const res = await request(app).get("/health/live");
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("ok");
    });
  });

  describe("GET /health/ready", () => {
    it("should return 200 and ready status when dependencies are ok", async () => {
      const res = await request(app).get("/health/ready");
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("ready");
    });

    it("should return 503 when startup has not completed", async () => {
      resetStartupComplete();
      const res = await request(app).get("/health/ready");
      expect(res.status).toBe(503);
      expect(res.body.status).toBe("not_ready");
      expect(res.body.error).toBe("starting");
    });

    it("should return 503 when environment variables are missing", async () => {
      // Temporarily remove required env vars
      const originalSimulatorAccount = process.env.SIMULATOR_ACCOUNT;
      const originalContractId = process.env.CONTRACT_ID;
      delete process.env.SIMULATOR_ACCOUNT;
      delete process.env.CONTRACT_ID;

      try {
        const res = await request(app).get("/health/ready");
        expect(res.status).toBe(503);
        expect(res.body.status).toBe("not_ready");
        expect(res.body.error).toBe("missing_config");
        expect(res.body).toHaveProperty("requestId");
      } finally {
        // Restore env vars
        process.env.SIMULATOR_ACCOUNT = originalSimulatorAccount;
        process.env.CONTRACT_ID = originalContractId;
      }
    });

    it("should return 503 when Soroban RPC is unavailable", async () => {
      vi.mocked(checkSorobanReachability).mockResolvedValueOnce({
        rpc: { ok: false, message: "RPC timeout" },
        contract: { ok: false, message: "Skipped because Soroban RPC is unreachable" }
      });

      const res = await request(app).get("/health/ready");

      expect(res.status).toBe(503);
      expect(res.body.error).toBe("rpc_unavailable");
      expect(res.body.components.rpc.status).toBe("down");
    });

    it("should return 503 when contract simulation fails", async () => {
      vi.mocked(checkSorobanReachability).mockResolvedValueOnce({
        rpc: { ok: true },
        contract: { ok: false, message: "contract not found" }
      });

      const res = await request(app).get("/health/ready");

      expect(res.status).toBe(503);
      expect(res.body.error).toBe("contract_unreachable");
      expect(res.body.components.contract.status).toBe("down");
    });
  });

  describe("GET /health/startup", () => {
    it("should return 503 while startup is incomplete", async () => {
      resetStartupComplete();
      const res = await request(app).get("/health/startup");
      expect(res.status).toBe(503);
      expect(res.body.status).toBe("starting");
    });
  });

  describe("GET /ops/mainnet-readiness", () => {
    const OPS_KEY = "test-ops-key";

    beforeEach(() => {
      process.env.OPS_OPERATOR_API_KEY = OPS_KEY;
    });

    afterEach(() => {
      delete process.env.OPS_OPERATOR_API_KEY;
    });

    it("should return 401 when no x-ops-api-key header is provided", async () => {
      const res = await request(app).get("/ops/mainnet-readiness");
      expect(res.status).toBe(401);
      expect(res.body.error).toBe("ops_auth_required");
    });

    it("should return 200 and ready status when operator key is valid", async () => {
      const res = await request(app)
        .get("/ops/mainnet-readiness")
        .set("x-ops-api-key", OPS_KEY);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("ready");
      expect(res.body.components.env.ok).toBe(true);
      expect(res.body.components.db.ok).toBe(true);
      expect(res.body.components.cache.ok).toBe(true);
      expect(res.body.components.deploy.ok).toBe(true);
      expect(typeof res.body.requestId).toBe("string");
      expect(res.body.requestId.length).toBeGreaterThan(0);
    });

    it("should return 503 when production secrets are missing in production", async () => {
      const originalNodeEnv = process.env.NODE_ENV;
      const originalCorsOrigin = process.env.CORS_ORIGIN;
      const originalMainnetContractId = process.env.MAINNET_CONTRACT_ID;
      const originalRenderHook = process.env.RENDER_BACKEND_DEPLOY_HOOK_URL;

      process.env.NODE_ENV = "production";
      process.env.CORS_ORIGIN = "https://app.splitnaira.com";
      delete process.env.MAINNET_CONTRACT_ID;
      delete process.env.RENDER_BACKEND_DEPLOY_HOOK_URL;

      try {
        const res = await request(app)
          .get("/ops/mainnet-readiness")
          .set("x-ops-api-key", OPS_KEY);
        expect(res.status).toBe(503);
        expect(res.body.status).toBe("not_ready");
        expect(res.body.components.deploy.productionSecrets.mainnetContractId).toBe(false);
        expect(res.body.components.deploy.productionSecrets.renderBackendDeployHookUrl).toBe(false);
      } finally {
        process.env.NODE_ENV = originalNodeEnv;
        process.env.CORS_ORIGIN = originalCorsOrigin;
        process.env.MAINNET_CONTRACT_ID = originalMainnetContractId;
        process.env.RENDER_BACKEND_DEPLOY_HOOK_URL = originalRenderHook;
      }
    });
  });

  describe("Error Handling & Request ID", () => {
    it("should propagate x-correlation-id in validation error responses", async () => {
      const res = await request(app)
        .get("/splits/invalid-project-id!!!")
        .set("x-correlation-id", "corr-test-id");

      expect(res.status).toBe(400);
      expect(res.body.requestId).toBe("corr-test-id");
      expect(res.headers["x-correlation-id"]).toBe("corr-test-id");
    });
    it("should propagate request-id in validation error responses", async () => {
      const res = await request(app)
        .get("/splits/invalid-project-id!!!")
        .set("x-request-id", "test-request-id");

      expect(res.status).toBe(400);
      expect(res.body.error).toBe("validation_error");
      expect(res.body.requestId).toBe("test-request-id");
    });

    it("should return 404 for unknown routes", async () => {
      const res = await request(app).get("/unknown-route");
      expect(res.status).toBe(404);
      expect(res.body.error).toBe("not_found");
    });
  });

  describe("Payments admin controls", () => {
    it("requires x-admin-api-key when PAYMENTS_ADMIN_API_KEY is configured", async () => {
      process.env.PAYMENTS_ADMIN_API_KEY = "ops-key";
      clearEnvCache();

      const res = await request(app).get("/splits/admin/status");

      expect(res.status).toBe(401);
      expect(res.body.error).toBe("admin_auth_required");
    });

    it("allows admin reads with a valid x-admin-api-key", async () => {
      process.env.PAYMENTS_ADMIN_API_KEY = "ops-key";
      clearEnvCache();

      const res = await request(app)
        .get("/splits/admin/status")
        .set("x-admin-api-key", "ops-key");

      expect(res.status).toBe(200);
      expect(res.body).toHaveProperty("admin");
      expect(res.body).toHaveProperty("isPaused");
    });

    it("blocks admin writes when PAYMENTS_ADMIN_WRITE_ENABLED is false", async () => {
      process.env.PAYMENTS_ADMIN_API_KEY = "ops-key";
      process.env.PAYMENTS_ADMIN_WRITE_ENABLED = "false";
      clearEnvCache();

      const res = await request(app)
        .post("/splits/admin/pause-distributions")
        .set("x-admin-api-key", "ops-key")
        .send({
          admin: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"
        });

      expect(res.status).toBe(503);
      expect(res.body.error).toBe("payments_admin_writes_disabled");
      expect(res.body.details.rollbackAware).toBe(true);
    });
  });
});
