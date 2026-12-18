/**
 * Issue #1732 / #1733: payout-recovery endpoints require a verified identity,
 * project membership from on-chain state, and a transaction that matches the
 * submitted metadata.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import {
  Account,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
} from "@stellar/stellar-sdk";

const CONTRACT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const PROJECT_ID = "afrobeats_001";

const owner = Keypair.random();
const collaborator = Keypair.random();
const unrelated = Keypair.random();

const mocks = vi.hoisted(() => ({
  attempts: [] as Array<Record<string, unknown>>,
  audit: [] as Array<Record<string, unknown>>,
  getTransaction: vi.fn(),
  fetchProjectById: vi.fn(),
}));

vi.mock("../services/database.js", () => {
  const matches = (row: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => row[key] === value);
  let nextId = 1;
  const attemptRepo = {
    findOneBy: async (where: Record<string, unknown>) => {
      const row = mocks.attempts.find((candidate) => matches(candidate, where));
      return row ? { ...row } : null;
    },
    insert: async (values: Record<string, unknown>) => {
      if (mocks.attempts.some((row) => row.txHash === values.txHash)) {
        throw Object.assign(new Error("duplicate key"), { code: "23505" });
      }
      mocks.attempts.push({ id: `attempt-${nextId++}`, ...values });
    },
    update: async (where: Record<string, unknown>, patch: Record<string, unknown>) => {
      let affected = 0;
      for (const row of mocks.attempts) {
        if (matches(row, where)) {
          Object.assign(row, patch);
          affected += 1;
        }
      }
      return { affected };
    },
  };
  const auditRepo = {
    insert: async (values: Record<string, unknown>) => {
      mocks.audit.push(values);
    },
  };
  const getRepository = (entity: { name?: string }) =>
    entity?.name === "AuditLog" ? auditRepo : attemptRepo;
  return {
    getDataSource: () => ({
      getRepository,
      transaction: async (work: (manager: unknown) => Promise<unknown>) => work({ getRepository }),
    }),
    initDatabase: async () => {},
    closeDatabase: async () => {},
    getActiveTransactionCount: () => 0,
  };
});

vi.mock("../services/session-revocation.js", () => ({
  getSessionVersion: vi.fn(async () => 0),
  getMaxSessionVersionForEmail: vi.fn(async () => 0),
  revokeSessionsForEmail: vi.fn(async () => 1),
}));

vi.mock("../services/splits.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/splits.service.js")>()),
  fetchProjectById: mocks.fetchProjectById,
}));

vi.mock("../services/stellar.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/stellar.js")>()),
  getStellarRpcServer: () => ({ getTransaction: mocks.getTransaction }),
  executeWithRetry: async <T>(operation: () => Promise<T>) => operation(),
}));

import { app } from "../index.js";
import { signToken } from "../services/jwt.js";

function payout(signer: Keypair, projectId = PROJECT_ID, network: string = Networks.TESTNET) {
  const tx = new TransactionBuilder(new Account(signer.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: network,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: CONTRACT_ID,
        function: "distribute",
        args: [nativeToScVal(projectId, { type: "symbol" })],
      }),
    )
    .setTimeout(300)
    .build();
  tx.sign(signer);
  return { envelopeXdr: tx.toXDR(), txHash: tx.hash().toString("hex") };
}

function bearer(wallet: Keypair) {
  return { Authorization: `Bearer ${signToken(wallet.publicKey())}` };
}

function register(wallet: Keypair | null, body: Record<string, unknown>) {
  const req = request(app).post("/transactions/recovery/attempts");
  if (wallet) req.set(bearer(wallet));
  return req.send(body);
}

function lookup(wallet: Keypair | null, txHash: string) {
  const req = request(app).get(`/transactions/recovery/attempts/${txHash}`);
  if (wallet) req.set(bearer(wallet));
  return req;
}

beforeEach(() => {
  mocks.attempts.length = 0;
  mocks.audit.length = 0;
  mocks.getTransaction.mockReset();
  mocks.getTransaction.mockResolvedValue({ status: "NOT_FOUND" });
  mocks.fetchProjectById.mockReset();
  mocks.fetchProjectById.mockImplementation(async (id: string) =>
    id === PROJECT_ID
      ? {
          project_id: PROJECT_ID,
          owner: owner.publicKey(),
          collaborators: [
            { address: owner.publicKey(), alias: "owner", basis_points: 5000 },
            { address: collaborator.publicKey(), alias: "collab", basis_points: 5000 },
          ],
        }
      : null,
  );
});

describe("POST /transactions/recovery/attempts", () => {
  it("rejects an anonymous request with 401 and does no work", async () => {
    const tx = payout(owner);
    const response = await register(null, { txHash: tx.txHash, projectId: PROJECT_ID });
    expect(response.status).toBe(401);
    expect(mocks.fetchProjectById).not.toHaveBeenCalled();
    expect(mocks.attempts).toHaveLength(0);
  });

  it("registers the owner's verified payout bound to the token's wallet", async () => {
    const tx = payout(owner);
    const response = await register(owner, { ...tx, projectId: PROJECT_ID });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      txHash: tx.txHash,
      projectId: PROJECT_ID,
      sourceAccount: owner.publicKey(),
      status: "pending",
    });
    expect(mocks.attempts).toHaveLength(1);
    expect(mocks.audit[0]).toMatchObject({ actor: owner.publicKey() });
    // A client envelope is verified offline: no RPC round-trip.
    expect(mocks.getTransaction).not.toHaveBeenCalled();
  });

  it("registers a collaborator's verified payout", async () => {
    const tx = payout(collaborator);
    const response = await register(collaborator, { ...tx, projectId: PROJECT_ID });
    expect(response.status).toBe(200);
    expect(response.body.sourceAccount).toBe(collaborator.publicKey());
  });

  it("verifies against the on-chain envelope when none is sent", async () => {
    const tx = payout(owner);
    mocks.getTransaction.mockResolvedValue({ status: "SUCCESS", envelopeXdr: tx.envelopeXdr });
    const response = await register(owner, { txHash: tx.txHash, projectId: PROJECT_ID });
    expect(response.status).toBe(200);
    expect(mocks.getTransaction).toHaveBeenCalledWith(tx.txHash);
  });

  it("returns a stable 404 code when the transaction is unknown and no envelope is sent", async () => {
    const tx = payout(owner);
    const response = await register(owner, { txHash: tx.txHash, projectId: PROJECT_ID });
    expect(response.status).toBe(404);
    expect(response.body.error).toBe("payout_transaction_not_found");
    expect(mocks.attempts).toHaveLength(0);
  });

  it("denies an unrelated wallet with 403 before any transaction work", async () => {
    const tx = payout(unrelated);
    const response = await register(unrelated, { ...tx, projectId: PROJECT_ID });
    expect(response.status).toBe(403);
    expect(response.body.error).toBe("payout_project_forbidden");
    expect(mocks.getTransaction).not.toHaveBeenCalled();
    expect(mocks.attempts).toHaveLength(0);
  });

  it("gives an unknown project the same 403 as a project the wallet is not on", async () => {
    const tx = payout(owner, "missing_project");
    const missing = await register(owner, { ...tx, projectId: "missing_project" });
    const foreign = await register(unrelated, { ...payout(unrelated), projectId: PROJECT_ID });
    expect(missing.status).toBe(403);
    expect(missing.body.error).toBe(foreign.body.error);
    expect(missing.body.message).toBe(foreign.body.message);
  });

  it("rejects forged sourceAccount metadata", async () => {
    const tx = payout(owner);
    const response = await register(owner, {
      ...tx,
      projectId: PROJECT_ID,
      sourceAccount: collaborator.publicKey(),
    });
    expect(response.status).toBe(403);
    expect(response.body.error).toBe("payout_source_mismatch");
  });

  it("prevents binding another wallet's transaction hash to the caller", async () => {
    // The collaborator replays the owner's signed envelope under their session.
    const ownersTx = payout(owner);
    const response = await register(collaborator, { ...ownersTx, projectId: PROJECT_ID });
    expect(response.status).toBe(403);
    expect(response.body.error).toBe("payout_source_mismatch");
    expect(mocks.attempts).toHaveLength(0);
  });

  it("rejects a transaction for another project", async () => {
    const tx = payout(owner, "other_project");
    const response = await register(owner, { ...tx, projectId: PROJECT_ID });
    expect(response.status).toBe(422);
    expect(response.body.error).toBe("payout_project_mismatch");
  });

  it("rejects an envelope from another network", async () => {
    const tx = payout(owner, PROJECT_ID, Networks.PUBLIC);
    const response = await register(owner, { ...tx, projectId: PROJECT_ID });
    expect(response.status).toBe(422);
    expect(response.body.error).toBe("payout_network_mismatch");
  });

  it("is idempotent for a replayed registration of the same payout", async () => {
    const tx = payout(owner);
    const first = await register(owner, { ...tx, projectId: PROJECT_ID });
    const replay = await register(owner, { ...tx, projectId: PROJECT_ID });
    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(mocks.attempts).toHaveLength(1);
    expect(mocks.audit).toHaveLength(1);
  });

  it("converges concurrent registrations of one payout into one attempt", async () => {
    const tx = payout(owner);
    const responses = await Promise.all(
      Array.from({ length: 4 }, () => register(owner, { ...tx, projectId: PROJECT_ID })),
    );
    expect(responses.every((response) => response.status === 200)).toBe(true);
    expect(mocks.attempts).toHaveLength(1);
  });
});

describe("GET /transactions/recovery/attempts/:txHash", () => {
  async function seedOwnerAttempt() {
    const tx = payout(owner);
    await register(owner, { ...tx, projectId: PROJECT_ID });
    return tx.txHash;
  }

  it("rejects an anonymous lookup with 401", async () => {
    const txHash = await seedOwnerAttempt();
    const response = await lookup(null, txHash);
    expect(response.status).toBe(401);
    expect(mocks.getTransaction).not.toHaveBeenCalled();
  });

  it("reconciles the bound wallet's own attempt", async () => {
    const txHash = await seedOwnerAttempt();
    mocks.getTransaction.mockResolvedValue({ status: "SUCCESS", ledger: 77 });
    const response = await lookup(owner, txHash);
    expect(response.status).toBe(200);
    expect(response.body.status).toBe("completed");
  });

  it("hides another wallet's attempt behind the same 404 as an unknown hash, without RPC work", async () => {
    const txHash = await seedOwnerAttempt();
    const foreign = await lookup(collaborator, txHash);
    const unknown = await lookup(collaborator, "f".repeat(64));
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(foreign.body.error).toBe(unknown.body.error);
    expect(foreign.body.message).toBe(unknown.body.message);
    expect(mocks.getTransaction).not.toHaveBeenCalled();
    expect(mocks.attempts[0]?.status).toBe("pending");
  });
});
