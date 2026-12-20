import { describe, expect, it, vi } from "vitest";
import {
  Account,
  Address,
  Asset,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import {
  PayoutVerificationError,
  resolvePayoutVerification,
  verifyPayoutEnvelope,
  type PayoutVerificationExpectation,
} from "./payout-verification.js";

const NETWORK = Networks.TESTNET;
const CONTRACT_ID = "CAGR5U5IBEPFVJDZPZUXXNCPXAHNZ6TWVIUTI5RLRH3SZSU4O2VXDOPF";
const OTHER_CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 7));
const PROJECT_ID = "afrobeats_001";

const wallet = Keypair.random();
const stranger = Keypair.random();

interface FixtureOptions {
  signer?: Keypair;
  network?: string;
  contractId?: string;
  fn?: string;
  projectId?: string;
  args?: xdr.ScVal[];
  operations?: xdr.Operation[];
}

/** Builds and signs a real Soroban invocation envelope (base64 XDR + hash). */
function fixture(options: FixtureOptions = {}) {
  const signer = options.signer ?? wallet;
  const network = options.network ?? NETWORK;
  const builder = new TransactionBuilder(new Account(signer.publicKey(), "100"), {
    fee: "100",
    networkPassphrase: network,
  }).setTimeout(300);

  const ops = options.operations ?? [
    Operation.invokeContractFunction({
      contract: options.contractId ?? CONTRACT_ID,
      function: options.fn ?? "distribute",
      args: options.args ?? [nativeToScVal(options.projectId ?? PROJECT_ID, { type: "symbol" })],
    }),
  ];
  for (const op of ops) builder.addOperation(op);

  const tx = builder.build();
  tx.sign(signer);
  return { xdr: tx.toXDR(), hash: tx.hash().toString("hex"), tx };
}

function expectation(hash: string, overrides: Partial<PayoutVerificationExpectation> = {}) {
  return {
    txHash: hash,
    projectId: PROJECT_ID,
    walletAddress: wallet.publicKey(),
    networkPassphrase: NETWORK,
    contractId: CONTRACT_ID,
    ...overrides,
  };
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof PayoutVerificationError) return error.code;
    throw error;
  }
  return undefined;
}

describe("verifyPayoutEnvelope (#1733)", () => {
  it("accepts a valid distribute envelope and derives the metadata from it", () => {
    const valid = fixture();
    expect(verifyPayoutEnvelope(valid.xdr, expectation(valid.hash))).toEqual({
      txHash: valid.hash,
      projectId: PROJECT_ID,
      sourceAccount: wallet.publicKey(),
      networkPassphrase: NETWORK,
      contractFunction: "distribute",
      envelopeSource: "client",
    });
  });

  it("accepts an upper-case hash and a claim paying the source wallet", () => {
    const claim = fixture({
      fn: "claim",
      args: [
        nativeToScVal(PROJECT_ID, { type: "symbol" }),
        Address.fromString(wallet.publicKey()).toScVal(),
      ],
    });
    expect(
      verifyPayoutEnvelope(claim.xdr, expectation(claim.hash.toUpperCase())).contractFunction,
    ).toBe("claim");
  });

  it("accepts a fee-bumped payout whose inner source is the wallet", () => {
    const inner = fixture();
    const sponsor = Keypair.random();
    const bump = TransactionBuilder.buildFeeBumpTransaction(sponsor, "200", inner.tx, NETWORK);
    bump.sign(sponsor);
    const verified = verifyPayoutEnvelope(bump.toXDR(), expectation(bump.hash().toString("hex")));
    expect(verified.sourceAccount).toBe(wallet.publicKey());
  });

  it("rejects an envelope built for another network", () => {
    const wrongNetwork = fixture({ network: Networks.PUBLIC });
    expect(codeOf(() => verifyPayoutEnvelope(wrongNetwork.xdr, expectation(wrongNetwork.hash)))).toBe(
      "payout_network_mismatch",
    );
  });

  it("rejects an envelope that does not hash to the claimed txHash", () => {
    const a = fixture();
    const b = fixture({ projectId: "other_project" });
    expect(codeOf(() => verifyPayoutEnvelope(a.xdr, expectation(b.hash)))).toBe(
      "payout_network_mismatch",
    );
  });

  it("rejects a transaction from another source account", () => {
    const wrongSource = fixture({ signer: stranger });
    expect(codeOf(() => verifyPayoutEnvelope(wrongSource.xdr, expectation(wrongSource.hash)))).toBe(
      "payout_source_mismatch",
    );
  });

  it("rejects a claim that pays out to another wallet", () => {
    const claim = fixture({
      fn: "claim",
      args: [
        nativeToScVal(PROJECT_ID, { type: "symbol" }),
        Address.fromString(stranger.publicKey()).toScVal(),
      ],
    });
    expect(codeOf(() => verifyPayoutEnvelope(claim.xdr, expectation(claim.hash)))).toBe(
      "payout_source_mismatch",
    );
  });

  it("rejects a transaction for another project", () => {
    const wrongProject = fixture({ projectId: "other_project" });
    expect(codeOf(() => verifyPayoutEnvelope(wrongProject.xdr, expectation(wrongProject.hash)))).toBe(
      "payout_project_mismatch",
    );
  });

  it("rejects a project argument that is not a symbol", () => {
    const wrongType = fixture({ args: [nativeToScVal(PROJECT_ID, { type: "string" })] });
    expect(codeOf(() => verifyPayoutEnvelope(wrongType.xdr, expectation(wrongType.hash)))).toBe(
      "payout_project_mismatch",
    );
  });

  it("rejects a call on another contract", () => {
    const otherContract = fixture({ contractId: OTHER_CONTRACT_ID });
    expect(
      codeOf(() => verifyPayoutEnvelope(otherContract.xdr, expectation(otherContract.hash))),
    ).toBe("payout_contract_mismatch");
  });

  it("rejects non-payout contract functions", () => {
    const lock = fixture({
      fn: "lock_project",
      args: [
        nativeToScVal(PROJECT_ID, { type: "symbol" }),
        Address.fromString(wallet.publicKey()).toScVal(),
      ],
    });
    expect(codeOf(() => verifyPayoutEnvelope(lock.xdr, expectation(lock.hash)))).toBe(
      "payout_unsupported_operation",
    );
  });

  it("rejects classic operations and multi-operation transactions", () => {
    const payment = fixture({
      operations: [
        Operation.payment({ destination: stranger.publicKey(), asset: Asset.native(), amount: "1" }),
      ],
    });
    expect(codeOf(() => verifyPayoutEnvelope(payment.xdr, expectation(payment.hash)))).toBe(
      "payout_unsupported_operation",
    );

    const invoke = Operation.invokeContractFunction({
      contract: CONTRACT_ID,
      function: "distribute",
      args: [nativeToScVal(PROJECT_ID, { type: "symbol" })],
    });
    const double = fixture({ operations: [invoke, invoke] });
    expect(codeOf(() => verifyPayoutEnvelope(double.xdr, expectation(double.hash)))).toBe(
      "payout_unsupported_operation",
    );
  });

  it("rejects malformed envelopes", () => {
    expect(codeOf(() => verifyPayoutEnvelope("AAAA", expectation("a".repeat(64))))).toBe(
      "payout_envelope_malformed",
    );
    expect(codeOf(() => verifyPayoutEnvelope("not-xdr!", expectation("a".repeat(64))))).toBe(
      "payout_envelope_malformed",
    );
  });

  it("is deterministic across repeated verification", () => {
    const valid = fixture();
    const first = verifyPayoutEnvelope(valid.xdr, expectation(valid.hash));
    const second = verifyPayoutEnvelope(valid.xdr, expectation(valid.hash));
    expect(second).toEqual(first);
  });
});

describe("resolvePayoutVerification (#1733)", () => {
  it("verifies from the client envelope without calling RPC", async () => {
    const valid = fixture();
    const getTransaction = vi.fn();
    const verified = await resolvePayoutVerification(
      { ...expectation(valid.hash), envelopeXdr: valid.xdr },
      getTransaction,
    );
    expect(verified.envelopeSource).toBe("client");
    expect(getTransaction).not.toHaveBeenCalled();
  });

  it("verifies from the RPC envelope when the client sent none", async () => {
    const valid = fixture();
    const verified = await resolvePayoutVerification(expectation(valid.hash), async () => ({
      status: "SUCCESS",
      envelopeXdr: xdr.TransactionEnvelope.fromXDR(valid.xdr, "base64"),
    }));
    expect(verified).toMatchObject({ envelopeSource: "rpc", sourceAccount: wallet.publicKey() });
  });

  it("rejects a transaction the network does not know (missing)", async () => {
    await expect(
      resolvePayoutVerification(expectation("b".repeat(64)), async () => ({ status: "NOT_FOUND" })),
    ).rejects.toMatchObject({ code: "payout_transaction_not_found", status: 404 });
  });

  it("rejects a transaction that failed on-chain", async () => {
    const failed = fixture();
    await expect(
      resolvePayoutVerification(expectation(failed.hash), async () => ({
        status: "FAILED",
        envelopeXdr: failed.xdr,
      })),
    ).rejects.toMatchObject({ code: "payout_transaction_failed" });
  });

  it("reports a source mismatch before revealing that another wallet's transaction failed", async () => {
    const foreign = fixture({ signer: stranger });
    await expect(
      resolvePayoutVerification(expectation(foreign.hash), async () => ({
        status: "FAILED",
        envelopeXdr: foreign.xdr,
      })),
    ).rejects.toMatchObject({ code: "payout_source_mismatch", status: 403 });
  });

  it("rejects an RPC response without an envelope", async () => {
    await expect(
      resolvePayoutVerification(expectation("c".repeat(64)), async () => ({ status: "SUCCESS" })),
    ).rejects.toMatchObject({ code: "payout_envelope_malformed" });
  });

  it("propagates RPC outages so the caller can retry", async () => {
    await expect(
      resolvePayoutVerification(expectation("d".repeat(64)), async () => {
        throw new Error("rpc unavailable");
      }),
    ).rejects.toThrow("rpc unavailable");
  });

  it("gives the same verdict for concurrent verifications of one transaction", async () => {
    const valid = fixture();
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        resolvePayoutVerification({ ...expectation(valid.hash), envelopeXdr: valid.xdr }, vi.fn()),
      ),
    );
    expect(new Set(results.map((r) => JSON.stringify(r))).size).toBe(1);
  });
});
