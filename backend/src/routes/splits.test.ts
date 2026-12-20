import express from "express";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { splitsRouter } from "./splits.js";
import { requestIdMiddleware } from "../middleware/request-id.js";
import { errorHandler, notFoundHandler } from "../middleware/error.js";
import { getCached, invalidateCacheByPrefix, setCached } from "../services/stellar.js";
import { resetReadCacheForTests } from "../services/read-cache.js";

const getAccountMock = vi.fn();
const prepareTransactionMock = vi.fn();
const simulateTransactionMock = vi.fn();
const getEventsMock = vi.fn();

const serverMock = {
  getAccount: getAccountMock,
  prepareTransaction: prepareTransactionMock,
  simulateTransaction: simulateTransactionMock,
  getEvents: getEventsMock,
};

// The expiration store is off-chain (Postgres); these route tests run without
// a database, so model every project as non-expiring.
vi.mock("../services/project-expiration.js", () => ({
  assertProjectNotExpired: vi.fn().mockResolvedValue(undefined),
  getProjectExpiration: vi.fn().mockResolvedValue(undefined),
  recordSplitCreated: vi.fn().mockResolvedValue(undefined),
  recordSplitCreationIntent: vi.fn().mockResolvedValue(undefined),
  configureProjectExpiration: vi.fn().mockResolvedValue({ expiresAt: null }),
}));

vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const { StrKey } = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  class ScMapEntry {
    key: unknown;
    val: unknown;
    constructor({ key, val }: { key: unknown; val: unknown }) {
      this.key = key;
      this.val = val;
    }
  }

  return {
    // Real StrKey: env and address validation depend on its checksum logic.
    StrKey,
    Address: {
      fromString: vi.fn((address: string) => {
        if (!/^[GC][A-Z0-9_]+$/.test(address)) throw new Error("invalid address");
        return {
          toScVal: () => ({ address }),
        };
      }),
    },
    BASE_FEE: 100,
    Contract: vi.fn().mockImplementation(function () {
      return {
        call: (method: string, ...args: unknown[]) => ({ method, args }),
      };
    }),
    TransactionBuilder: vi.fn().mockImplementation(function () {
      return {
        addOperation: function (op: unknown) {
          this.op = op;
          return this;
        },
        setTimeout: function () {
          return this;
        },
        build: function () {
          return { preparedOperation: this.op };
        },
      };
    }),
    nativeToScVal: vi.fn((value: unknown) => ({
      toXDR: () => `MOCKED_XDR_${value}`,
    })),
    scValToNative: vi.fn((value: unknown) => value),
    rpc: {
      Server: vi.fn().mockImplementation(function () {
        return serverMock;
      }),
    },
    xdr: {
      ScVal: {
        scvMap: (items: unknown[]) => items,
        scvU32: (value: number) => value,
        scvVec: (items: unknown[]) => items,
      },
      ScMapEntry,
    },
  };
});

const createApp = () => {
  const app = express();
  app.use(express.json());
  app.use(requestIdMiddleware);
  app.use("/splits", splitsRouter);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
};

beforeAll(() => {
  process.env.HORIZON_URL = "https://horizon.test";
  process.env.SOROBAN_RPC_URL = "https://soroban.test";
  process.env.SOROBAN_NETWORK_PASSPHRASE = "Test SDF Network";
  process.env.CONTRACT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
  process.env.SIMULATOR_ACCOUNT = "GTESTSIMULATOR";
  process.env.DATABASE_URL = "https://example.com/postgres";
});

beforeEach(() => {
  vi.clearAllMocks();
  // Reads go through a shared cache; start every test from a cold cache so
  // one test's simulated RPC responses never answer another's request.
  resetReadCacheForTests();
});

describe("splits routes integration", () => {
  it("rejects missing required create fields with field-level validation details", async () => {
    const response = await request(createApp())
      .post("/splits")
      .send({ projectId: "project_1" })
      .expect(400);

    expect(response.body).toMatchObject({
      error: "validation_error",
      message: "Invalid request payload.",
    });
    expect(response.body.details.fieldErrors).toHaveProperty("owner");
    expect(getAccountMock).not.toHaveBeenCalled();
  });

  it("returns an actionable conflict when the project ID already exists", async () => {
    simulateTransactionMock.mockResolvedValueOnce({ result: { retval: true } });
    const response = await request(createApp())
      .post("/splits")
      .send({
        owner: "GOWNER",
        projectId: "project_1",
        title: "Project 1",
        projectType: "token",
        token: "GTOKENADDRESS",
        collaborators: [
          { address: "GCOLLAB1", alias: "A", basisPoints: 5000 },
          { address: "GCOLLAB2", alias: "B", basisPoints: 5000 },
        ],
      })
      .expect(409);

    expect(response.body).toMatchObject({
      code: "PROJECT_EXISTS",
      message: expect.stringContaining("Choose a unique project ID"),
      details: { remediation: { action: "Change Project ID" } },
    });
    expect(getAccountMock).toHaveBeenCalledWith("GTESTSIMULATOR");
  });

  it("creates a split project", async () => {
    simulateTransactionMock.mockResolvedValueOnce({ result: { retval: false } });
    getAccountMock.mockResolvedValue({ accountId: "GOWNER" });
    prepareTransactionMock.mockResolvedValue({
      toXDR: () => "XDR_CREATE",
      sequence: "123",
      fee: "100",
    });

    const app = createApp();

    const createPayload = {
      owner: "GOWNER",
      projectId: "project_1",
      title: "Project 1",
      projectType: "token",
      token: "GTOKENADDRESS",
      collaborators: [
        { address: "GCOLLAB1", alias: "A", basisPoints: 5000 },
        { address: "GCOLLAB2", alias: "B", basisPoints: 5000 },
      ],
    };

    const response = await request(app).post("/splits").send(createPayload).expect(200);

    expect(response.body).toMatchObject({
      xdr: "XDR_CREATE",
      metadata: {
        contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
        networkPassphrase: "Test SDF Network",
        sourceAccount: "GOWNER",
        operation: "create_project",
      },
    });

    expect(getAccountMock).toHaveBeenCalledWith("GOWNER");
  });

  it("locks a split project", async () => {
    mockOnChainProjectOwner("GOWNER");
    setCached("project:project_1", { owner: "GOWNER", locked: false });
    setCached("list_projects:0:10", [{ projectId: "project_1" }]);
    getAccountMock.mockResolvedValue({ accountId: "GOWNER" });
    prepareTransactionMock.mockResolvedValue({
      toXDR: () => "XDR_LOCK",
      sequence: "456",
      fee: "100",
    });

    const app = createApp();

    const response = await request(app)
      .post("/splits/project_1/lock")
      .send({ owner: "GOWNER" })
      .expect(200);

    expect(response.body).toMatchObject({
      xdr: "XDR_LOCK",
      metadata: {
        operation: "lock_project",
        sourceAccount: "GOWNER",
      },
    });

    expect(getAccountMock).toHaveBeenCalledWith("GOWNER");
    expect(getCached("project:project_1")).toBeUndefined();
    expect(getCached("list_projects:0:10")).toBeUndefined();
  });

  it("builds distribute transaction", async () => {
    getAccountMock.mockResolvedValue({ accountId: "GDISP" });
    prepareTransactionMock.mockResolvedValue({
      toXDR: () => "XDR_DISTRIBUTE",
      sequence: "789",
      fee: "100",
    });

    const app = createApp();

    const response = await request(app)
      .post("/splits/project_1/distribute")
      .send({ sourceAddress: "GDISP" })
      .expect(200);

    expect(response.body).toMatchObject({
      xdr: "XDR_DISTRIBUTE",
      metadata: {
        operation: "distribute",
        sourceAccount: "GDISP",
      },
    });

    expect(getAccountMock).toHaveBeenCalledWith("GDISP");
  });

  it("lists split projects with offset pagination", async () => {
    getAccountMock.mockResolvedValue({ accountId: "GSIM" });
    simulateTransactionMock
      .mockResolvedValueOnce({
        result: {
          retval: [{ projectId: "project_1" }, { projectId: "project_2" }],
        },
      })
      .mockResolvedValueOnce({
        result: { retval: 5 },
      });

    const app = createApp();

    const response = await request(app).get("/splits?start=0&limit=10").expect(200);

    expect(response.body).toMatchObject({
      projects: [{ projectId: "project_1" }, { projectId: "project_2" }],
      total: 5,
    });

    expect(getAccountMock).toHaveBeenCalledWith("GTESTSIMULATOR");
  });

  it("lists split projects with cursor pagination", async () => {
    getAccountMock.mockResolvedValue({ accountId: "GSIM" });
    simulateTransactionMock
      .mockResolvedValueOnce({
        result: {
          retval: [{ projectId: "project_3" }, { projectId: "project_4" }],
        },
      })
      .mockResolvedValueOnce({
        result: { retval: 10 },
      });

    const app = createApp();

    const cursor = Buffer.from("2").toString("base64");
    const response = await request(app).get(`/splits?cursor=${cursor}&limit=2`).expect(200);

    expect(response.body).toMatchObject({
      projects: [{ projectId: "project_3" }, { projectId: "project_4" }],
      total: 10,
    });
    expect(response.body.nextCursor).toBeTruthy();
  });

  it("cursor pagination returns null nextCursor on last page", async () => {
    getAccountMock.mockResolvedValue({ accountId: "GSIM" });
    simulateTransactionMock
      .mockResolvedValueOnce({
        result: {
          retval: [{ projectId: "project_9" }],
        },
      })
      .mockResolvedValueOnce({
        result: { retval: 10 },
      });

    const app = createApp();

    const cursor = Buffer.from("9").toString("base64");
    const response = await request(app).get(`/splits?cursor=${cursor}&limit=5`).expect(200);

    expect(response.body.projects).toHaveLength(1);
    expect(response.body.nextCursor).toBeNull();
  });

  it("rejects invalid cursor with 400", async () => {
    const app = createApp();

    const response = await request(app).get("/splits?cursor=invalid!!").expect(400);

    expect(response.body.error).toBeTruthy();
  });

  it("fetches a project by id", async () => {
    getAccountMock.mockResolvedValue({ accountId: "GSIM" });
    simulateTransactionMock
      .mockResolvedValueOnce({
        result: {
          retval: { projectId: "project_1", title: "Project 1" },
        },
      })
      .mockResolvedValueOnce({
        result: {
          retval: 123,
        },
      });

    const app = createApp();

    // Regression: the controller parsed the whole params object with the
    // projectId string schema, so every lookup failed with 400.
    const response = await request(app).get("/splits/project_1").expect(200);

    expect(response.body).toMatchObject({
      projectId: "project_1",
      title: "Project 1",
      balance: "123",
      // Off-chain enrichments: unknown here because no expiry or payouts exist.
      expiresAt: null,
    });
    expect(response.body).toHaveProperty("participantPaymentStatuses");
    expect(getAccountMock).toHaveBeenCalledWith("GTESTSIMULATOR");
  });

  it("returns only the allowlisted public summary for a locked project", async () => {
    getAccountMock.mockResolvedValue({ accountId: "GSIM" });
    simulateTransactionMock
      .mockResolvedValueOnce({
        result: {
          retval: {
            projectId: "project_1",
            title: "Project 1",
            projectType: "music",
            owner: "GPRIVATEOWNER",
            token: "CPRIVATETOKEN",
            collaborators: [
              { address: "GPRIVATECOLLABORATOR", alias: "Producer", basis_points: 6000 },
            ],
            locked: true,
            totalDistributed: "999999",
          },
        },
      })
      .mockResolvedValueOnce({ result: { retval: 123 } });

    const response = await request(createApp()).get("/splits/project_1/public-summary").expect(200);

    expect(response.body).toEqual({
      projectId: "project_1",
      title: "Project 1",
      projectType: "music",
      locked: true,
      collaborators: [{ alias: "Producer", basisPoints: 6000 }],
    });
    expect(response.headers["cache-control"]).toContain("public, max-age=30");
    expect(JSON.stringify(response.body)).not.toContain("GPRIVATE");
    expect(JSON.stringify(response.body)).not.toContain("999999");
  });

  it("does not reveal a public summary for an unlocked project", async () => {
    getAccountMock.mockResolvedValue({ accountId: "GSIM" });
    simulateTransactionMock
      .mockResolvedValueOnce({ result: { retval: { projectId: "project_1", locked: false } } })
      .mockResolvedValueOnce({ result: { retval: 0 } });

    const response = await request(createApp()).get("/splits/project_1/public-summary").expect(404);

    expect(response.body.message).toBe("Public project summary not found.");
  });

  it("rejects malformed public-summary project IDs before making RPC calls", async () => {
    const response = await request(createApp()).get("/splits/not-valid!/public-summary").expect(400);

    expect(response.body.error).toBe("validation_error");
    expect(simulateTransactionMock).not.toHaveBeenCalled();
  });

  it("rejects a malformed project id with 400 before touching the RPC", async () => {
    const response = await request(createApp()).get("/splits/not-valid!").expect(400);

    expect(response.body.error).toBe("validation_error");
    expect(simulateTransactionMock).not.toHaveBeenCalled();
  });

  it("reads admin allowlist state", async () => {
    getAccountMock.mockResolvedValue({ accountId: "GSIM" });
    simulateTransactionMock
      .mockResolvedValueOnce({
        result: {
          retval: "GADMIN",
        },
      })
      .mockResolvedValueOnce({
        result: {
          retval: 2,
        },
      })
      .mockResolvedValueOnce({
        result: {
          retval: ["GTOKEN_1", "GTOKEN_2"],
        },
      });

    const app = createApp();

    const response = await request(app).get("/splits/admin/allowlist?start=0&limit=25").expect(200);

    expect(response.body).toEqual({
      admin: "GADMIN",
      count: 2,
      tokens: ["GTOKEN_1", "GTOKEN_2"],
    });

    expect(getAccountMock).toHaveBeenCalledWith("GTESTSIMULATOR");
    expect(simulateTransactionMock).toHaveBeenCalledTimes(3);
  });

  it("builds allow_token transaction", async () => {
    getAccountMock.mockResolvedValue({ accountId: "GADMIN" });
    prepareTransactionMock.mockResolvedValue({
      toXDR: () => "XDR_ALLOW_TOKEN",
      sequence: "100",
      fee: "100",
    });

    const app = createApp();

    const response = await request(app)
      .post("/splits/admin/allow-token")
      .send({ admin: "GADMIN", token: "GTOKEN" })
      .expect(200);

    expect(response.body).toMatchObject({
      xdr: "XDR_ALLOW_TOKEN",
      metadata: {
        contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
        networkPassphrase: "Test SDF Network",
        sourceAccount: "GADMIN",
        operation: "allow_token",
      },
    });

    expect(getAccountMock).toHaveBeenCalledWith("GADMIN");
  });

  it("builds disallow_token transaction", async () => {
    getAccountMock.mockResolvedValue({ accountId: "GADMIN" });
    prepareTransactionMock.mockResolvedValue({
      toXDR: () => "XDR_DISALLOW_TOKEN",
      sequence: "101",
      fee: "100",
    });

    const app = createApp();

    const response = await request(app)
      .post("/splits/admin/disallow-token")
      .send({ admin: "GADMIN", token: "GTOKEN" })
      .expect(200);

    expect(response.body).toMatchObject({
      xdr: "XDR_DISALLOW_TOKEN",
      metadata: {
        contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
        networkPassphrase: "Test SDF Network",
        sourceAccount: "GADMIN",
        operation: "disallow_token",
      },
    });

    expect(getAccountMock).toHaveBeenCalledWith("GADMIN");
  });

  it("returns 400 for allow_token with missing fields", async () => {
    const app = createApp();

    const response = await request(app)
      .post("/splits/admin/allow-token")
      .send({ admin: "GADMIN" }) // missing token
      .expect(400);

    expect(response.body.error).toBe("validation_error");
  });

  it("returns 400 for disallow_token with missing fields", async () => {
    const app = createApp();

    const response = await request(app)
      .post("/splits/admin/disallow-token")
      .send({ token: "GTOKEN" }) // missing admin
      .expect(400);

    expect(response.body.error).toBe("validation_error");
  });

  it("returns 400 for allow_token when admin account not found", async () => {
    getAccountMock.mockRejectedValue(new Error("not found"));

    const app = createApp();

    const response = await request(app)
      .post("/splits/admin/allow-token")
      .send({ admin: "GADMIN", token: "GTOKEN" })
      .expect(400);

    expect(response.body.error).toBe("validation_error");
    expect(response.body.message).toMatch(/admin account not found/);
  }, 15000);

  it("returns 400 for disallow_token when admin account not found", async () => {
    getAccountMock.mockRejectedValue(new Error("not found"));

    const app = createApp();

    const response = await request(app)
      .post("/splits/admin/disallow-token")
      .send({ admin: "GADMIN", token: "GTOKEN" })
      .expect(400);

    expect(response.body.error).toBe("validation_error");
    expect(response.body.message).toMatch(/admin account not found/);
  }, 15000);

  it("builds pause_distributions transaction", async () => {
    getAccountMock.mockResolvedValue({ accountId: "GADMIN" });
    prepareTransactionMock.mockResolvedValue({
      toXDR: () => "XDR_PAUSE_DISTRIBUTIONS",
      sequence: "102",
      fee: "100",
    });

    const app = createApp();
    const response = await request(app)
      .post("/splits/admin/pause-distributions")
      .send({ admin: "GADMIN" })
      .expect(200);

    expect(response.body).toMatchObject({
      xdr: "XDR_PAUSE_DISTRIBUTIONS",
      metadata: {
        sourceAccount: "GADMIN",
        operation: "pause_distributions",
      },
    });
  });

  it("builds unpause_distributions transaction", async () => {
    getAccountMock.mockResolvedValue({ accountId: "GADMIN" });
    prepareTransactionMock.mockResolvedValue({
      toXDR: () => "XDR_UNPAUSE_DISTRIBUTIONS",
      sequence: "103",
      fee: "100",
    });

    const app = createApp();
    const response = await request(app)
      .post("/splits/admin/unpause-distributions")
      .send({ admin: "GADMIN" })
      .expect(200);

    expect(response.body).toMatchObject({
      xdr: "XDR_UNPAUSE_DISTRIBUTIONS",
      metadata: {
        sourceAccount: "GADMIN",
        operation: "unpause_distributions",
      },
    });
  });

  it("retrieves history filtered and sorted", async () => {
    // Soroban RPC returns 64-char hex hashes; history events are validated (#1494).
    const TX_HASH_1 = "1f".repeat(32);
    const TX_HASH_2 = "2f".repeat(32);
    getAccountMock.mockResolvedValue({ accountId: "GSIM" });

    getEventsMock
      .mockResolvedValueOnce({
        events: [
          {
            value: [2, 100],
            txHash: TX_HASH_2,
            ledgerClosedAt: "2025-01-02T00:00:00Z",
            id: "round-2",
          },
        ],
      })
      .mockResolvedValueOnce({
        events: [
          {
            value: ["GUSER", 50],
            txHash: TX_HASH_1,
            ledgerClosedAt: "2025-01-01T00:00:00Z",
            id: "payment-1",
          },
        ],
      });

    const app = createApp();

    const response = await request(app).get("/splits/project_1/history").expect(200);

    expect(response.body).toEqual({
      items: [
        {
          type: "round",
          round: 2,
          amount: "100",
          txHash: TX_HASH_2,
          ledgerCloseTime: "2025-01-02T00:00:00Z",
          id: "round-2",
        },
        {
          type: "payment",
          recipient: "GUSER",
          amount: "50",
          txHash: TX_HASH_1,
          ledgerCloseTime: "2025-01-01T00:00:00Z",
          id: "payment-1",
        },
      ],
      nextCursor: null,
    });

    expect(getEventsMock).toHaveBeenCalledTimes(2);
  });
});

// ============================================================
//  ISSUE #174 — Lock & Update Owner-Gating Integration Tests
// ============================================================

/**
 * Owner-gated routes read the project from chain before building XDR
 * (Issue #1092). Every simulateTransaction call returns a project owned by
 * `owner`; the read cache is cleared so each test sees its own on-chain state.
 */
function mockOnChainProjectOwner(owner: string) {
  invalidateCacheByPrefix("project:");
  simulateTransactionMock.mockImplementation(
    async (tx: { preparedOperation?: { method?: string } }) =>
      // fetchProjectById also reads the balance, which must decode as i128.
      tx?.preparedOperation?.method === "get_balance"
        ? { result: { retval: 0n } }
        : { result: { retval: { owner, locked: false, collaborators: [] } } },
  );
}

describe("Issue #174: lock & update permissions and owner gating", () => {
  const VALID_OWNER = "GOWNER";
  const VALID_TOKEN = "GTOKEN";
  const VALID_COLLAB_A = "GCOLLABA";
  const VALID_COLLAB_B = "GCOLLABB";
  const VALID_COLLAB_C = "GCOLLABC";

  beforeEach(() => {
    mockOnChainProjectOwner(VALID_OWNER);
  });

  it("lock route passes owner through as sourceAccount in built XDR", async () => {
    getAccountMock.mockResolvedValue({ accountId: VALID_OWNER });
    prepareTransactionMock.mockResolvedValue({
      toXDR: () => "XDR_LOCK",
      sequence: "1",
      fee: "100",
    });

    const app = createApp();
    const response = await request(app)
      .post("/splits/proj_a/lock")
      .send({ owner: VALID_OWNER })
      .expect(200);

    expect(response.body.metadata.sourceAccount).toBe(VALID_OWNER);
    expect(response.body.metadata.operation).toBe("lock_project");
    expect(getAccountMock).toHaveBeenCalledWith(VALID_OWNER);
  });

  it("lock route rejects missing owner with 400 validation_error", async () => {
    const app = createApp();
    const response = await request(app).post("/splits/proj_a/lock").send({}).expect(400);

    expect(response.body.error).toBe("validation_error");
    expect(getAccountMock).not.toHaveBeenCalled();
  });

  it("lock route rejects invalid projectId (non-alphanumeric) with 400", async () => {
    const app = createApp();
    const response = await request(app)
      .post("/splits/bad-id!/lock")
      .send({ owner: VALID_OWNER })
      .expect(400);

    expect(response.body.error).toBe("validation_error");
    expect(getAccountMock).not.toHaveBeenCalled();
  });

  it("lock route surfaces 'owner account not found' as 400 when RPC lookup fails", async () => {
    // Only the owner lookup fails; the simulator account used for the
    // ownership read (Issue #1092) still resolves.
    getAccountMock.mockImplementation(async (address: string) => {
      if (address === VALID_OWNER) throw new Error("not_found");
      return { accountId: address };
    });

    const app = createApp();
    const response = await request(app)
      .post("/splits/proj_a/lock")
      .send({ owner: VALID_OWNER })
      .expect(400);

    expect(response.body.error).toBe("validation_error");
    expect(response.body.message).toMatch(/owner account not found/);
  }, 15000);

  it("update-collaborators route passes owner through as sourceAccount", async () => {
    getAccountMock.mockResolvedValue({ accountId: VALID_OWNER });
    prepareTransactionMock.mockResolvedValue({
      toXDR: () => "XDR_UPDATE",
      sequence: "2",
      fee: "100",
    });

    const app = createApp();
    const response = await request(app)
      .put("/splits/proj_a/collaborators")
      .send({
        owner: VALID_OWNER,
        collaborators: [
          { address: VALID_COLLAB_A, alias: "A", basisPoints: 6000 },
          { address: VALID_COLLAB_B, alias: "B", basisPoints: 4000 },
        ],
      })
      .expect(200);

    expect(response.body.metadata.sourceAccount).toBe(VALID_OWNER);
    expect(response.body.metadata.operation).toBe("update_collaborators");
    expect(getAccountMock).toHaveBeenCalledWith(VALID_OWNER);
  });

  it("update-collaborators rejects missing owner with 400", async () => {
    const app = createApp();
    const response = await request(app)
      .put("/splits/proj_a/collaborators")
      .send({
        collaborators: [
          { address: VALID_COLLAB_A, alias: "A", basisPoints: 5000 },
          { address: VALID_COLLAB_B, alias: "B", basisPoints: 5000 },
        ],
      })
      .expect(400);

    expect(response.body.error).toBe("validation_error");
    expect(getAccountMock).not.toHaveBeenCalled();
  });

  it("update-collaborators rejects basisPoints that don't sum to 10000", async () => {
    const app = createApp();
    const response = await request(app)
      .put("/splits/proj_a/collaborators")
      .send({
        owner: VALID_OWNER,
        collaborators: [
          { address: VALID_COLLAB_A, alias: "A", basisPoints: 6000 },
          { address: VALID_COLLAB_B, alias: "B", basisPoints: 3000 },
        ],
      })
      .expect(400);

    expect(response.body.error).toBe("validation_error");
    expect(getAccountMock).not.toHaveBeenCalled();
  });

  it("update-collaborators rejects duplicate collaborator addresses", async () => {
    const app = createApp();
    const response = await request(app)
      .put("/splits/proj_a/collaborators")
      .send({
        owner: VALID_OWNER,
        collaborators: [
          { address: VALID_COLLAB_A, alias: "A", basisPoints: 5000 },
          { address: VALID_COLLAB_A, alias: "A2", basisPoints: 5000 },
        ],
      })
      .expect(400);

    expect(response.body.error).toBe("validation_error");
    expect(getAccountMock).not.toHaveBeenCalled();
  });

  it("update-collaborators rejects fewer than 2 collaborators", async () => {
    const app = createApp();
    const response = await request(app)
      .put("/splits/proj_a/collaborators")
      .send({
        owner: VALID_OWNER,
        collaborators: [{ address: VALID_COLLAB_A, alias: "A", basisPoints: 10000 }],
      })
      .expect(400);

    expect(response.body.error).toBe("validation_error");
    expect(getAccountMock).not.toHaveBeenCalled();
  });

  it("full lifecycle: same owner can create → update collaborators → lock", async () => {
    getAccountMock.mockResolvedValue({ accountId: VALID_OWNER });
    prepareTransactionMock
      .mockResolvedValueOnce({
        toXDR: () => "XDR_CREATE",
        sequence: "1",
        fee: "100",
      })
      .mockResolvedValueOnce({
        toXDR: () => "XDR_UPDATE",
        sequence: "2",
        fee: "100",
      })
      .mockResolvedValueOnce({
        toXDR: () => "XDR_LOCK",
        sequence: "3",
        fee: "100",
      });

    const app = createApp();

    // 1. Create
    const createRes = await request(app)
      .post("/splits")
      .send({
        owner: VALID_OWNER,
        projectId: "lifecycle_1",
        title: "Lifecycle Project",
        projectType: "music",
        token: VALID_TOKEN,
        collaborators: [
          { address: VALID_COLLAB_A, alias: "A", basisPoints: 5000 },
          { address: VALID_COLLAB_B, alias: "B", basisPoints: 5000 },
        ],
      })
      .expect(200);
    expect(createRes.body.metadata.operation).toBe("create_project");
    expect(createRes.body.metadata.sourceAccount).toBe(VALID_OWNER);

    // 2. Update collaborators (still pre-lock)
    const updateRes = await request(app)
      .put("/splits/lifecycle_1/collaborators")
      .send({
        owner: VALID_OWNER,
        collaborators: [
          { address: VALID_COLLAB_A, alias: "A", basisPoints: 3000 },
          { address: VALID_COLLAB_B, alias: "B", basisPoints: 3000 },
          { address: VALID_COLLAB_C, alias: "C", basisPoints: 4000 },
        ],
      })
      .expect(200);
    expect(updateRes.body.metadata.operation).toBe("update_collaborators");
    expect(updateRes.body.metadata.sourceAccount).toBe(VALID_OWNER);

    // 3. Lock
    const lockRes = await request(app)
      .post("/splits/lifecycle_1/lock")
      .send({ owner: VALID_OWNER })
      .expect(200);
    expect(lockRes.body.metadata.operation).toBe("lock_project");
    expect(lockRes.body.metadata.sourceAccount).toBe(VALID_OWNER);

    // All 3 ops called getAccount with the same owner address
    const ownerCalls = getAccountMock.mock.calls.filter((call) => call[0] === VALID_OWNER);
    expect(ownerCalls.length).toBe(3);
  });
});

// ============================================================
// Issue #1092: ownership validation before mutable split actions
// ============================================================

describe("Issue #1092: project ownership validation on owner-gated mutations", () => {
  const OWNER = "GOWNER";
  const INTRUDER = "GINTRUDER";
  const COLLABORATORS = [
    { address: "GCOLLABA", alias: "A", basisPoints: 5000 },
    { address: "GCOLLABB", alias: "B", basisPoints: 5000 },
  ];

  const mutations = [
    {
      name: "POST /:projectId/lock",
      send: (app: express.Express, owner: string) =>
        request(app).post("/splits/proj_own/lock").send({ owner }),
    },
    {
      name: "PUT /:projectId/collaborators",
      send: (app: express.Express, owner: string) =>
        request(app)
          .put("/splits/proj_own/collaborators")
          .send({ owner, collaborators: COLLABORATORS }),
    },
    {
      name: "PATCH /:projectId/metadata",
      send: (app: express.Express, owner: string) =>
        request(app)
          .patch("/splits/proj_own/metadata")
          .send({ owner, title: "Renamed", projectType: "music" }),
    },
  ];

  beforeEach(() => {
    getAccountMock.mockImplementation(async (address: string) => ({ accountId: address }));
    prepareTransactionMock.mockResolvedValue({
      toXDR: () => "XDR_OWNER_OK",
      sequence: "1",
      fee: "100",
    });
    mockOnChainProjectOwner(OWNER);
  });

  for (const mutation of mutations) {
    it(`${mutation.name} builds XDR when the caller is the on-chain owner`, async () => {
      const response = await mutation.send(createApp(), OWNER).expect(200);

      expect(response.body.xdr).toBe("XDR_OWNER_OK");
      expect(response.body.metadata.sourceAccount).toBe(OWNER);
    });

    it(`${mutation.name} rejects a non-owner with 401 before building XDR`, async () => {
      const response = await mutation.send(createApp(), INTRUDER).expect(401);

      expect(response.body).toMatchObject({
        error: "unauthorized",
        code: "UNAUTHORIZED",
        message: "Caller is not the project owner",
      });
      expect(response.body.details.remediation.action).toBe("Switch Wallet");
      // Never touches the claimed owner's account or prepares a transaction.
      expect(getAccountMock).not.toHaveBeenCalledWith(INTRUDER);
      expect(prepareTransactionMock).not.toHaveBeenCalled();
    });

    it(`${mutation.name} returns 404 when the project does not exist`, async () => {
      invalidateCacheByPrefix("project:");
      simulateTransactionMock.mockResolvedValue({ result: undefined });

      const response = await mutation.send(createApp(), OWNER).expect(404);

      expect(response.body.code).toBe("NOT_FOUND");
      expect(prepareTransactionMock).not.toHaveBeenCalled();
    });
  }

  it("re-reads on-chain state when the cached owner is stale after an ownership transfer", async () => {
    const app = createApp();

    // Prime the read cache with the original owner.
    await request(app).get("/splits/proj_own").expect(200);

    // Ownership transferred on-chain; the cache still says OWNER.
    simulateTransactionMock.mockResolvedValue({
      result: { retval: { owner: INTRUDER, locked: false, collaborators: [] } },
    });

    const response = await request(app)
      .post("/splits/proj_own/lock")
      .send({ owner: INTRUDER })
      .expect(200);

    expect(response.body.metadata.sourceAccount).toBe(INTRUDER);
  });

  it("does not gate permissionless actions (deposit sender is not required to be the owner)", async () => {
    invalidateCacheByPrefix("project:");
    simulateTransactionMock.mockResolvedValue({
      result: { retval: { owner: OWNER, token: "GTOKEN", locked: false, collaborators: [] } },
    });

    await request(createApp())
      .post("/splits/proj_own/deposit")
      .send({ from: INTRUDER, amount: 100, token: "GTOKEN" })
      .expect(200);
  });
});

// ============================================================
// Issue #152: Admin contract-state read routes
// ============================================================

describe("admin contract-state read routes", () => {
  it("GET /splits/admin/status returns admin address and pause status", async () => {
    // Each contract read gets a value of its own type (#1494 rejects a
    // non-boolean pause flag). Reset first so values queued by earlier tests
    // can't leak in.
    simulateTransactionMock.mockReset();
    simulateTransactionMock.mockImplementation(async (tx: { preparedOperation: { method: string } }) => ({
      result: { retval: tx.preparedOperation.method === "is_distributions_paused" ? false : "GADMIN" },
    }));
    getAccountMock.mockResolvedValue({ accountId: "GTESTSIMULATOR" });

    const app = createApp();
    const res = await request(app).get("/splits/admin/status").expect(200);

    expect(res.body).toHaveProperty("admin");
    expect(res.body).toHaveProperty("isPaused");
  });

  it("GET /splits/admin/is-token-allowed returns allowlist status for a valid token", async () => {
    simulateTransactionMock.mockResolvedValue({
      result: { retval: true },
    });
    getAccountMock.mockResolvedValue({ accountId: "GTESTSIMULATOR" });

    const app = createApp();
    const token = "CTOKEN00000000000000000000000000000000000000000000000001";
    const res = await request(app).get(`/splits/admin/is-token-allowed?token=${token}`).expect(200);

    expect(res.body).toMatchObject({ token });
    expect(res.body).toHaveProperty("isAllowed");
  });

  it("GET /splits/admin/is-token-allowed returns 400 for a missing token param", async () => {
    const app = createApp();
    const res = await request(app).get("/splits/admin/is-token-allowed").expect(400);
    expect(res.body.error).toBe("validation_error");
  });

  it("GET /splits/admin/token-count returns allowed token count", async () => {
    simulateTransactionMock.mockResolvedValue({
      result: { retval: 3 },
    });
    getAccountMock.mockResolvedValue({ accountId: "GTESTSIMULATOR" });

    const app = createApp();
    const res = await request(app).get("/splits/admin/token-count").expect(200);

    expect(res.body).toHaveProperty("count");
  });
});

// ============================================================
// Issue #166: Unallocated token recovery routes
// ============================================================

describe("unallocated token recovery routes", () => {
  const VALID_ADMIN = "GADMIN00000000000000000000000000000000000000000000000001";
  const VALID_TOKEN = "CTOKEN00000000000000000000000000000000000000000000000001";
  const VALID_TO = "GRECOVER0000000000000000000000000000000000000000000000001";

  it("GET /splits/admin/unallocated returns recoverable balance for a valid token", async () => {
    simulateTransactionMock.mockResolvedValue({
      result: { retval: 500_000 },
    });
    getAccountMock.mockResolvedValue({ accountId: "GTESTSIMULATOR" });

    const app = createApp();
    const res = await request(app)
      .get(`/splits/admin/unallocated?token=${VALID_TOKEN}`)
      .expect(200);

    expect(res.body).toMatchObject({ token: VALID_TOKEN });
    expect(res.body).toHaveProperty("unallocated");
  });

  it("GET /splits/admin/unallocated returns 400 when token is missing", async () => {
    const app = createApp();
    const res = await request(app).get("/splits/admin/unallocated").expect(400);
    expect(res.body.error).toBe("validation_error");
  });

  it("POST /splits/admin/withdraw-unallocated builds unsigned XDR with audit context", async () => {
    getAccountMock.mockResolvedValue({ accountId: VALID_ADMIN });
    prepareTransactionMock.mockResolvedValue({
      toXDR: () => "XDR_WITHDRAW_UNALLOCATED",
      sequence: "999",
      fee: "100",
    });

    const app = createApp();
    const res = await request(app)
      .post("/splits/admin/withdraw-unallocated")
      .send({
        admin: VALID_ADMIN,
        token: VALID_TOKEN,
        to: VALID_TO,
        amount: 250_000,
      })
      .expect(200);

    expect(res.body.xdr).toBe("XDR_WITHDRAW_UNALLOCATED");
    expect(res.body.metadata.operation).toBe("withdraw_unallocated");
    expect(res.body.metadata.auditContext).toMatchObject({
      token: VALID_TOKEN,
      destination: VALID_TO,
      amount: 250_000,
    });
    expect(res.body.metadata.auditContext.initiatedAt).toBeDefined();
    expect(getAccountMock).toHaveBeenCalledWith(VALID_ADMIN);
  });

  it("POST /splits/admin/withdraw-unallocated returns 400 when amount is missing", async () => {
    const app = createApp();
    const res = await request(app)
      .post("/splits/admin/withdraw-unallocated")
      .send({ admin: VALID_ADMIN, token: VALID_TOKEN, to: VALID_TO })
      .expect(400);

    expect(res.body.error).toBe("validation_error");
  });

  it("POST /splits/admin/withdraw-unallocated returns 400 when amount is zero or negative", async () => {
    const app = createApp();
    const res = await request(app)
      .post("/splits/admin/withdraw-unallocated")
      .send({
        admin: VALID_ADMIN,
        token: VALID_TOKEN,
        to: VALID_TO,
        amount: -1,
      })
      .expect(400);

    expect(res.body.error).toBe("validation_error");
  });
});

// ============================================================
// Issue #161: Read-result caching — cache-stats endpoint
// ============================================================

describe("cache stats endpoint", () => {
  it("GET /splits/admin/cache-stats returns cache size and ttl", async () => {
    const app = createApp();
    const res = await request(app).get("/splits/admin/cache-stats").expect(200);

    expect(res.body).toHaveProperty("size");
    expect(res.body).toHaveProperty("ttlMs");
    expect(res.body).toHaveProperty("keys");
    expect(Array.isArray(res.body.keys)).toBe(true);
  });
});

// ============================================================
// Wave 5: self-service claim endpoint
// ============================================================

describe("POST /splits/:projectId/claim", () => {
  const VALID_CLAIMER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

  beforeEach(() => {
    getAccountMock.mockResolvedValue({ id: VALID_CLAIMER, sequence: "100" });
    prepareTransactionMock.mockResolvedValue({
      toXDR: () => "MOCKED_CLAIM_XDR",
      sequence: "101",
      fee: "100",
    });
  });

  it("returns 200 with xdr when projectId and claimer are valid", async () => {
    const app = createApp();
    const res = await request(app)
      .post("/splits/test_project/claim")
      .send({ claimer: VALID_CLAIMER })
      .expect(200);

    expect(res.body).toHaveProperty("xdr");
  });

  it("returns 400 when claimer is missing", async () => {
    const app = createApp();
    const res = await request(app).post("/splits/test_project/claim").send({}).expect(400);

    expect(res.body.error).toBe("validation_error");
  });

  it("returns 400 when claimer is not a valid Stellar address", async () => {
    const app = createApp();
    const res = await request(app)
      .post("/splits/test_project/claim")
      .send({ claimer: "not-a-stellar-address" })
      .expect(400);

    expect(res.body.error).toBe("validation_error");
  });

  it("returns 400 when projectId is invalid", async () => {
    const app = createApp();
    const res = await request(app)
      .post("/splits/!!bad!!/claim")
      .send({ claimer: VALID_CLAIMER })
      .expect(400);

    expect(res.body.error).toBe("validation_error");
  });
});

// ============================================================
// Issue #888: API idempotency key support for create split requests
// ============================================================

describe("POST /splits idempotency (Issue #888)", () => {
  const VALID_OWNER = "GOWNER";
  const VALID_TOKEN = "GTOKENADDRESS";
  const VALID_COLLAB_A = "GCOLLAB1";
  const VALID_COLLAB_B = "GCOLLAB2";

  const buildCreatePayload = (overrides: Record<string, unknown> = {}) => ({
    owner: VALID_OWNER,
    projectId: "idem_project",
    title: "Idempotency Project",
    projectType: "music",
    token: VALID_TOKEN,
    collaborators: [
      { address: VALID_COLLAB_A, alias: "A", basisPoints: 6000 },
      { address: VALID_COLLAB_B, alias: "B", basisPoints: 4000 },
    ],
    ...overrides,
  });

  const mockSuccessfulBuild = () => {
    getAccountMock.mockResolvedValue({ accountId: VALID_OWNER });
    prepareTransactionMock.mockResolvedValue({
      toXDR: () => "XDR_IDEMPOTENT",
      sequence: "1",
      fee: "100",
    });
  };

  it("first request with an Idempotency-Key succeeds and executes normally", async () => {
    mockSuccessfulBuild();
    const app = createApp();

    const res = await request(app)
      .post("/splits")
      .set("Idempotency-Key", "first-request-key")
      .send(buildCreatePayload())
      .expect(200);

    expect(res.body.xdr).toBe("XDR_IDEMPOTENT");
    expect(res.headers["idempotency-replayed"]).toBeUndefined();
    expect(prepareTransactionMock).toHaveBeenCalledTimes(1);
  });

  it("replays the original response for a repeated request with the same key and payload", async () => {
    mockSuccessfulBuild();
    const app = createApp();
    const payload = buildCreatePayload({ projectId: "idem_replay" });

    const first = await request(app)
      .post("/splits")
      .set("Idempotency-Key", "replay-key")
      .send(payload)
      .expect(200);

    const second = await request(app)
      .post("/splits")
      .set("Idempotency-Key", "replay-key")
      .send(payload)
      .expect(200);

    expect(second.body).toEqual(first.body);
    expect(second.headers["idempotency-replayed"]).toBe("true");
    // The underlying build only ran once; the replay was served from the store.
    expect(prepareTransactionMock).toHaveBeenCalledTimes(1);
    expect(getAccountMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a replay with the same key but a different payload with a stable 409 conflict", async () => {
    mockSuccessfulBuild();
    const app = createApp();

    await request(app)
      .post("/splits")
      .set("Idempotency-Key", "conflict-key")
      .send(buildCreatePayload({ projectId: "idem_conflict_a" }))
      .expect(200);

    const conflictRes = await request(app)
      .post("/splits")
      .set("Idempotency-Key", "conflict-key")
      .send(buildCreatePayload({ projectId: "idem_conflict_b" }))
      .expect(409);

    expect(conflictRes.body.code).toBe("IDEMPOTENCY_KEY_CONFLICT");
    expect(prepareTransactionMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a malformed Idempotency-Key header with 400 validation_error", async () => {
    const app = createApp();

    const res = await request(app)
      .post("/splits")
      .set("Idempotency-Key", "not a valid key!!")
      .send(buildCreatePayload())
      .expect(400);

    expect(res.body.error).toBe("validation_error");
    expect(getAccountMock).not.toHaveBeenCalled();
  });

  it("treats a request as new once the Idempotency-Key has expired", async () => {
    mockSuccessfulBuild();
    const app = createApp();

    // Only fake `Date` (used by the idempotency store's TTL clock) — faking
    // setTimeout/setImmediate too would stall supertest's real socket I/O.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await request(app)
        .post("/splits")
        .set("Idempotency-Key", "expiring-key")
        .send(buildCreatePayload({ projectId: "idem_expire_a" }))
        .expect(200);

      // Default TTL is 24h; advance just past it so the key is treated as new.
      vi.advanceTimersByTime(24 * 60 * 60 * 1000 + 1);

      const afterExpiry = await request(app)
        .post("/splits")
        .set("Idempotency-Key", "expiring-key")
        .send(buildCreatePayload({ projectId: "idem_expire_b" }))
        .expect(200);

      expect(afterExpiry.headers["idempotency-replayed"]).toBeUndefined();
      expect(prepareTransactionMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not apply idempotency handling when no Idempotency-Key header is sent", async () => {
    mockSuccessfulBuild();
    const app = createApp();
    const payload = buildCreatePayload({ projectId: "idem_no_header" });

    await request(app).post("/splits").send(payload).expect(200);
    await request(app).post("/splits").send(payload).expect(200);

    expect(prepareTransactionMock).toHaveBeenCalledTimes(2);
  });
});
