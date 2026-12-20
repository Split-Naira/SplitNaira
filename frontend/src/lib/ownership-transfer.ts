import { StrKey } from "@stellar/stellar-sdk";
import { normalizeStellarAddress } from "./address";

/** Phrase the owner must type to confirm an irreversible ownership transfer. */
export const OWNERSHIP_TRANSFER_CONFIRMATION_PHRASE = "TRANSFER";

export type TransferDestinationError =
  | "required"
  | "invalid_address"
  | "same_as_current_owner";

export type TransferDestinationValidation =
  | { ok: true; address: string }
  | { ok: false; error: TransferDestinationError; message: string };

/**
 * Validates the destination account for an ownership transfer before anything
 * is shown for confirmation. Only Stellar account addresses (G…) are accepted:
 * ownership has to land on an account that can sign for the project later.
 */
export function validateTransferDestination(
  rawDestination: string,
  currentOwner: string,
): TransferDestinationValidation {
  const address = normalizeStellarAddress(rawDestination);

  if (!address) {
    return { ok: false, error: "required", message: "Enter the wallet address of the new owner." };
  }

  if (!StrKey.isValidEd25519PublicKey(address)) {
    return {
      ok: false,
      error: "invalid_address",
      message: "Enter a valid Stellar account address (starts with G, 56 characters).",
    };
  }

  if (address === normalizeStellarAddress(currentOwner)) {
    return {
      ok: false,
      error: "same_as_current_owner",
      message: "The new owner must be a different account from the current owner.",
    };
  }

  return { ok: true, address };
}

export function isTransferConfirmationValid(text: string): boolean {
  return text.trim() === OWNERSHIP_TRANSFER_CONFIRMATION_PHRASE;
}

/** Maps backend error codes from the transfer route to user-facing copy. */
export function describeTransferError(code: string | undefined, status: number | undefined): string {
  switch (code) {
    case "forbidden_not_owner":
      return "Only the current owner can transfer this project. Ownership may already have changed — refresh the project.";
    case "project_owner_unknown":
      return "The server could not confirm this project's owner yet. Try again shortly.";
    case "new_owner_same_as_current":
      return "The new owner must be a different account from the current owner.";
    case "invalid_new_owner":
    case "validation_error":
      return "The server rejected the destination address. Check it and try again.";
    default:
      break;
  }
  if (status === 401) {
    return "Your wallet session could not be verified. Reconnect your wallet and try again.";
  }
  if (status !== undefined && status >= 500) {
    return "The server could not complete the transfer. No changes were confirmed — refresh the project before retrying.";
  }
  return "The transfer could not be completed. Refresh the project to check its current owner before retrying.";
}
