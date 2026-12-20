/**
 * Project history must reflect confirmed ledger state, not prepared
 * transactions. Building an unsigned XDR writes an `intent.*` row only; the
 * authoritative row is written from the confirmed contract event, with
 * details decoded from the confirmed transaction's own arguments.
 */
import { describe, expect, it, vi } from "vitest";
import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";

vi.mock("../services/database.js", () => ({
  getDataSource: () => {
    throw new Error("database not available in this test");
  },
}));
vi.mock("../services/splits.service.js", () => ({ fetchProjectById: vi.fn() }));
vi.mock("../services/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  decodeMutationInvocation,
  isConfirmedMutationEvent,
  recordConfirmedProjectMutation,
  type ConfirmedMutationStore,
} from "../services/project-mutation-confirmation.js";
import { isIntentAction, recordProjectMutationIntent } from "../services/project-history.js";
import { paginateActivityRows, summarizeActivity } from "../services/project-activity.js";

const CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const OTHER_CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 9));
const PASSPHRASE = Networks.TESTNET;
const owner = Keypair.random().publicKey();
const collaboratorA = Keypair.random().publicKey();
const collaboratorB = Keypair.random().publicKey();

const sym = (v: string) => nativeToScVal(v, { type: "symbol" });
const str = (v: string) => nativeToScVal(v, { type: "string" });
const addr = (v: string) => Address.fromString(v).toScVal();

function collaborator(address: string, alias: string, bps: number): xdr.ScVal {
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: sym("address"), val: addr(address) }),
    new xdr.ScMapEntry({ key: sym("alias"), val: str(alias) }),
    new xdr.ScMapEntry({ key: sym("basis_points"), val: nativeToScVal(bps, { type: "u32" }) }),
  ]);
}

function envelope(fn: string, args: xdr.ScVal[], contractId = CONTRACT_ID): string {
  const tx = new TransactionBuilder(new Account(owner, "1"), {
    fee: "100",
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(new Contract(contractId).call(fn, ...args))
    .setTimeout(30)
    .build();
  return tx.toEnvelope().toXDR("base64");
}

function fakeStore(overrides: Partial<ConfirmedMutationStore> = {}) {
  const store = {
    hasConfirmedRow: vi.fn(async () => false),
    saveConfirmedRow: vi.fn(async () => undefined),
    recordCreation: vi.fn(async () => undefined),
    resolveOwner: vi.fn(async () => owner),
    ...overrides,
  };
  return store;
}

function context(envelopeXdr: string | undefined, status = "SUCCESS") {
  return {
    contractId: CONTRACT_ID,
    networkPassphrase: PASSPHRASE,
    getTransaction: vi.fn(async () => ({ status, envelopeXdr })),
  };
}

const base = {
  projectId: "proj_1",
  txHash: "AB".repeat(32),
  ledger: 1234,
  ledgerClosedAt: "2026-04-01T10:00:00Z",
};

describe("decodeMutationInvocation", () => {
  it("decodes update_collaborators arguments from the confirmed envelope", () => {
    const xdrString = envelope("update_collaborators", [
      sym("proj_1"),
      addr(owner),
      xdr.ScVal.scvVec([collaborator(collaboratorA, "A", 6000), collaborator(collaboratorB, "B", 4000)]),
    ]);
    expect(
      decodeMutationInvocation(xdrString, PASSPHRASE, CONTRACT_ID, "update_collaborators", "proj_1"),
    ).toEqual({
      projectId: "proj_1",
      owner,
      collaborators: [
        { address: collaboratorA, alias: "A", basisPoints: 6000 },
        { address: collaboratorB, alias: "B", basisPoints: 4000 },
      ],
    });
  });

  it("ignores invocations on another contract, function or project", () => {
    const args = [sym("proj_1"), addr(owner), str("T"), str("music")];
    expect(
      decodeMutationInvocation(
        envelope("update_project_metadata", args, OTHER_CONTRACT_ID),
        PASSPHRASE, CONTRACT_ID, "update_project_metadata", "proj_1",
      ),
    ).toBeNull();
    expect(
      decodeMutationInvocation(
        envelope("update_project_metadata", args),
        PASSPHRASE, CONTRACT_ID, "lock_project", "proj_1",
      ),
    ).toBeNull();
    expect(
      decodeMutationInvocation(
        envelope("update_project_metadata", args),
        PASSPHRASE, CONTRACT_ID, "update_project_metadata", "proj_2",
      ),
    ).toBeNull();
  });

  it("returns null for a malformed envelope", () => {
    expect(decodeMutationInvocation("not-xdr", PASSPHRASE, CONTRACT_ID, "lock_project", "p")).toBeNull();
  });
});

describe("recordConfirmedProjectMutation", () => {
  it("recognises only the project mutation events", () => {
    expect(isConfirmedMutationEvent("project_locked")).toBe(true);
    expect(isConfirmedMutationEvent("payment_sent")).toBe(false);
    expect(isConfirmedMutationEvent("toString")).toBe(false);
  });

  it("writes metadata.updated with the confirmed arguments and ledger reference", async () => {
    const store = fakeStore();
    const ctx = context(
      envelope("update_project_metadata", [sym("proj_1"), addr(owner), str("New title"), str("film")]),
    );

    await expect(
      recordConfirmedProjectMutation({ ...base, eventName: "metadata_updated" }, ctx, store),
    ).resolves.toBe(true);

    expect(ctx.getTransaction).toHaveBeenCalledWith("ab".repeat(32));
    expect(store.saveConfirmedRow).toHaveBeenCalledWith({
      projectId: "proj_1",
      actor: owner,
      action: "metadata.updated",
      changes: {
        title: "New title",
        projectType: "film",
        onChain: { txHash: "ab".repeat(32), ledger: 1234, ledgerClosedAt: base.ledgerClosedAt },
      },
    });
  });

  it("writes project.locked and is idempotent per txHash", async () => {
    const store = fakeStore();
    const ctx = context(envelope("lock_project", [sym("proj_1"), addr(owner)]));
    await recordConfirmedProjectMutation({ ...base, eventName: "project_locked" }, ctx, store);
    expect(store.saveConfirmedRow).toHaveBeenCalledWith(
      expect.objectContaining({ action: "project.locked", actor: owner, changes: expect.objectContaining({ locked: true }) }),
    );

    const replay = fakeStore({ hasConfirmedRow: vi.fn(async () => true) });
    await expect(
      recordConfirmedProjectMutation({ ...base, eventName: "project_locked" }, ctx, replay),
    ).resolves.toBe(false);
    expect(replay.saveConfirmedRow).not.toHaveBeenCalled();
  });

  it("records project creation through the creation path with the event owner", async () => {
    const store = fakeStore();
    const ctx = context(
      envelope("create_project", [
        addr(owner),
        sym("proj_1"),
        str("Song"),
        str("music"),
        addr(CONTRACT_ID),
        xdr.ScVal.scvVec([collaborator(collaboratorA, "A", 10000)]),
      ]),
    );
    await recordConfirmedProjectMutation(
      { ...base, eventName: "project_created", eventOwner: owner },
      ctx,
      store,
    );
    expect(store.saveConfirmedRow).not.toHaveBeenCalled();
    expect(store.recordCreation).toHaveBeenCalledWith(
      "proj_1",
      owner,
      new Date(base.ledgerClosedAt),
      expect.objectContaining({
        title: "Song",
        projectType: "music",
        collaborators: [{ address: collaboratorA, alias: "A", basisPoints: 10000 }],
        onChain: expect.objectContaining({ txHash: "ab".repeat(32) }),
      }),
    );
  });

  it("still records the confirmed event when the envelope is unavailable", async () => {
    const store = fakeStore();
    const ctx = context(undefined, "NOT_FOUND");
    await recordConfirmedProjectMutation({ ...base, eventName: "collaborators_updated" }, ctx, store);
    expect(store.resolveOwner).toHaveBeenCalledWith("proj_1");
    expect(store.saveConfirmedRow).toHaveBeenCalledWith({
      projectId: "proj_1",
      actor: owner,
      action: "collaborators.updated",
      changes: { onChain: expect.objectContaining({ txHash: "ab".repeat(32) }) },
    });
  });

  it("propagates RPC failures so the listener retries the batch", async () => {
    const store = fakeStore();
    const ctx = {
      ...context(undefined),
      getTransaction: vi.fn(async () => {
        throw new Error("rpc down");
      }),
    };
    await expect(
      recordConfirmedProjectMutation({ ...base, eventName: "project_locked" }, ctx, store),
    ).rejects.toThrow("rpc down");
    expect(store.saveConfirmedRow).not.toHaveBeenCalled();
  });
});

describe("prepared mutations are intents, not history", () => {
  it("marks intent actions and never throws from intent recording", async () => {
    expect(isIntentAction("intent.metadata.updated")).toBe(true);
    expect(isIntentAction("metadata.updated")).toBe(false);
    // Database is unavailable here: best-effort intent recording must not
    // block the caller from receiving the unsigned XDR.
    await expect(
      recordProjectMutationIntent("proj_1", owner, "project.locked", { locked: true }),
    ).resolves.toBeUndefined();
  });

  it("summarises confirmed rows without listing the on-chain reference as a field", () => {
    expect(
      summarizeActivity("metadata.updated", { title: "T", onChain: { txHash: "ab" } }),
    ).toBe("Metadata updated (title)");
    expect(summarizeActivity("project.locked", { locked: true, onChain: {} })).toBe(
      "Project locked (locked)",
    );
    expect(paginateActivityRows([], 20)).toEqual({ items: [], nextCursor: null });
  });
});
