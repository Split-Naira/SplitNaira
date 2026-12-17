/**
 * Issue #1733: verify payout-recovery metadata against the actual Stellar
 * transaction before a recovery attempt is persisted.
 *
 * The client used to report `txHash`, `projectId`, and `sourceAccount`, and the
 * API stored them as-is. Nothing tied those fields to the transaction the hash
 * names, so any caller could register arbitrary metadata for any hash.
 *
 * Verification here derives every field from the transaction itself:
 *
 * - The envelope must hash to `txHash` under the configured network
 *   passphrase. A transaction hash commits to the network id, so this one
 *   check proves both that the envelope is the transaction named by the hash
 *   and that it was built for this network (a testnet envelope never hashes to
 *   the same value under the public passphrase).
 * - The (inner) transaction source must be the authenticated wallet.
 * - It must contain exactly one `invokeHostFunction` operation that invokes a
 *   supported payout function on the configured SplitNaira contract.
 * - The first contract argument (the project symbol) must be `projectId`, and
 *   for `claim` the claimer argument must be the source wallet.
 *
 * The envelope comes from one of two places:
 *
 * 1. The signed envelope XDR the client submitted (`envelopeXdr`). It is only
 *    trusted because it must hash to `txHash`, which is how this works while
 *    the transaction is still in flight and RPC reports `NOT_FOUND`.
 * 2. Soroban RPC `getTransaction`, when no envelope is supplied. A transaction
 *    RPC does not know yet is rejected (`payout_transaction_not_found`) and the
 *    client may retry, or resend with the envelope.
 *
 * Verification has no side effects, so it is idempotent and safe to run
 * concurrently; persistence stays in `registerPayoutAttempt`, which already
 * handles concurrent registration of the same hash.
 */
import {
  Address,
  FeeBumpTransaction,
  MuxedAccount,
  StrKey,
  Transaction,
  TransactionBuilder,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

/** Contract functions accepted as payouts for recovery tracking. */
export const SUPPORTED_PAYOUT_FUNCTIONS = ["distribute", "claim"] as const;
export type SupportedPayoutFunction = (typeof SUPPORTED_PAYOUT_FUNCTIONS)[number];

/** Base64 XDR length cap for a submitted envelope (well above any payout). */
export const MAX_ENVELOPE_XDR_LENGTH = 20_000;

export type PayoutVerificationErrorCode =
  | "payout_envelope_malformed"
  | "payout_network_mismatch"
  | "payout_source_mismatch"
  | "payout_unsupported_operation"
  | "payout_contract_mismatch"
  | "payout_project_mismatch"
  | "payout_transaction_not_found"
  | "payout_transaction_failed";

/** HTTP status for each stable verification error code. */
export const PAYOUT_VERIFICATION_HTTP_STATUS: Readonly<Record<PayoutVerificationErrorCode, number>> =
  Object.freeze({
    payout_envelope_malformed: 400,
    payout_network_mismatch: 422,
    // The transaction was not sent by the authenticated wallet: the caller is
    // trying to bind someone else's transaction to their session.
    payout_source_mismatch: 403,
    payout_unsupported_operation: 422,
    payout_contract_mismatch: 422,
    payout_project_mismatch: 422,
    payout_transaction_not_found: 404,
    payout_transaction_failed: 422,
  });

export class PayoutVerificationError extends Error {
  readonly status: number;

  constructor(
    readonly code: PayoutVerificationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "PayoutVerificationError";
    this.status = PAYOUT_VERIFICATION_HTTP_STATUS[code];
  }
}

export interface PayoutVerificationExpectation {
  /** Lowercase hex hash the client says it submitted. */
  txHash: string;
  projectId: string;
  /** Authenticated wallet; the transaction source must be this account. */
  walletAddress: string;
  networkPassphrase: string;
  contractId: string;
}

export interface VerifiedPayout {
  txHash: string;
  projectId: string;
  sourceAccount: string;
  networkPassphrase: string;
  contractFunction: SupportedPayoutFunction;
  /** Where the verified envelope came from. */
  envelopeSource: "client" | "rpc";
}

/** Normalises a classic or muxed (M...) source to its base G account. */
function baseAccountOf(source: string): string {
  if (StrKey.isValidMed25519PublicKey(source)) {
    return MuxedAccount.fromAddress(source, "0").baseAccount().accountId();
  }
  return source;
}

function parseEnvelope(
  envelope: string | xdr.TransactionEnvelope,
  networkPassphrase: string,
): Transaction | FeeBumpTransaction {
  try {
    return TransactionBuilder.fromXDR(envelope, networkPassphrase);
  } catch {
    throw new PayoutVerificationError(
      "payout_envelope_malformed",
      "Transaction envelope could not be decoded.",
    );
  }
}

function readSymbol(value: xdr.ScVal | undefined): string | null {
  if (!value || value.switch().name !== "scvSymbol") return null;
  return value.sym().toString();
}

function readAddress(value: xdr.ScVal | undefined): string | null {
  if (!value || value.switch().name !== "scvAddress") return null;
  try {
    return String(scValToNative(value));
  } catch {
    return null;
  }
}

/**
 * Checks a decoded envelope against the expected payout. Pure and
 * deterministic: the same inputs always give the same verdict.
 */
export function verifyPayoutEnvelope(
  envelope: string | xdr.TransactionEnvelope,
  expected: PayoutVerificationExpectation,
  envelopeSource: VerifiedPayout["envelopeSource"] = "client",
): VerifiedPayout {
  const outer = parseEnvelope(envelope, expected.networkPassphrase);

  // The hash commits to the network id and the whole transaction (for a fee
  // bump, to the outer envelope, which is the hash RPC reports).
  if (outer.hash().toString("hex") !== expected.txHash.toLowerCase()) {
    throw new PayoutVerificationError(
      "payout_network_mismatch",
      "Transaction envelope does not match the transaction hash on the configured network.",
    );
  }

  const tx = outer instanceof FeeBumpTransaction ? outer.innerTransaction : outer;

  let source: string;
  try {
    source = baseAccountOf(tx.source);
  } catch {
    throw new PayoutVerificationError("payout_envelope_malformed", "Transaction source is invalid.");
  }
  if (source !== expected.walletAddress) {
    throw new PayoutVerificationError(
      "payout_source_mismatch",
      "Transaction was not submitted by the authenticated wallet.",
    );
  }

  if (tx.operations.length !== 1 || tx.operations[0].type !== "invokeHostFunction") {
    throw new PayoutVerificationError(
      "payout_unsupported_operation",
      "Transaction is not a single contract invocation.",
    );
  }
  const func = tx.operations[0].func;
  if (func.switch().name !== "hostFunctionTypeInvokeContract") {
    throw new PayoutVerificationError(
      "payout_unsupported_operation",
      "Transaction does not invoke a contract function.",
    );
  }

  const invocation = func.invokeContract();
  let contractId: string;
  try {
    contractId = Address.fromScAddress(invocation.contractAddress()).toString();
  } catch {
    throw new PayoutVerificationError("payout_envelope_malformed", "Contract address is invalid.");
  }
  if (contractId !== expected.contractId) {
    throw new PayoutVerificationError(
      "payout_contract_mismatch",
      "Transaction does not invoke the configured SplitNaira contract.",
    );
  }

  const functionName = invocation.functionName().toString();
  if (!(SUPPORTED_PAYOUT_FUNCTIONS as readonly string[]).includes(functionName)) {
    throw new PayoutVerificationError(
      "payout_unsupported_operation",
      `Contract function "${functionName}" is not a supported payout operation.`,
    );
  }

  const args = invocation.args();
  if (readSymbol(args[0]) !== expected.projectId) {
    throw new PayoutVerificationError(
      "payout_project_mismatch",
      "Transaction does not target the given project.",
    );
  }
  if (functionName === "claim" && readAddress(args[1]) !== source) {
    throw new PayoutVerificationError(
      "payout_source_mismatch",
      "Claim transaction does not pay out to the authenticated wallet.",
    );
  }

  return {
    txHash: expected.txHash.toLowerCase(),
    projectId: expected.projectId,
    sourceAccount: source,
    networkPassphrase: expected.networkPassphrase,
    contractFunction: functionName as SupportedPayoutFunction,
    envelopeSource,
  };
}

/** The subset of `rpc.Api.GetTransactionResponse` this module reads. */
export interface ObservedTransaction {
  status: string;
  envelopeXdr?: xdr.TransactionEnvelope | string;
}

export interface ResolvePayoutVerificationInput extends PayoutVerificationExpectation {
  /** Signed envelope from the client, if it sent one. */
  envelopeXdr?: string;
}

/**
 * Verifies a payout from the client's envelope when present, otherwise from
 * the network. `getTransaction` is only called when needed, so an RPC outage
 * does not block registration of a freshly submitted transaction whose
 * envelope the client still holds.
 */
export async function resolvePayoutVerification(
  input: ResolvePayoutVerificationInput,
  getTransaction: (txHash: string) => Promise<ObservedTransaction>,
): Promise<VerifiedPayout> {
  if (input.envelopeXdr !== undefined) {
    return verifyPayoutEnvelope(input.envelopeXdr, input, "client");
  }

  const observed = await getTransaction(input.txHash);
  if (observed.status === "NOT_FOUND") {
    throw new PayoutVerificationError(
      "payout_transaction_not_found",
      "Transaction is not known to the network yet. Retry shortly or include envelopeXdr.",
    );
  }
  if (observed.status !== "SUCCESS" && observed.status !== "FAILED") {
    throw new Error("Soroban RPC returned an unsupported transaction status.");
  }
  if (!observed.envelopeXdr) {
    throw new PayoutVerificationError(
      "payout_envelope_malformed",
      "Network response did not include the transaction envelope.",
    );
  }

  // Check the metadata first: a failed transaction from another wallet must
  // still be reported as a source mismatch, not leak its failure.
  const verified = verifyPayoutEnvelope(observed.envelopeXdr, input, "rpc");
  if (observed.status === "FAILED") {
    throw new PayoutVerificationError(
      "payout_transaction_failed",
      "Transaction failed on-chain; there is no pending payout to recover.",
    );
  }
  return verified;
}
