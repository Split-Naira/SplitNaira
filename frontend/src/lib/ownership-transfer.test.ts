import { describe, expect, it } from "vitest";
import {
  describeTransferError,
  isTransferConfirmationValid,
  validateTransferDestination,
} from "./ownership-transfer";

const OWNER = "GDIWNGRENC27W3HNHVMST7XVDTA35LUT6XMJYWEGKE4OBW4H34GVN4QH";
const NEW_OWNER = "GBJQ7NTWYRTJCLULZPHOH4BADJEAL7OM4KLK3A2EKZYKGM2P6XSKHITQ";

describe("validateTransferDestination", () => {
  it("accepts a different valid account and normalizes it", () => {
    expect(validateTransferDestination(`  ${NEW_OWNER.toLowerCase()} `, OWNER)).toEqual({
      ok: true,
      address: NEW_OWNER,
    });
  });

  it("rejects an empty destination", () => {
    expect(validateTransferDestination("   ", OWNER)).toMatchObject({ ok: false, error: "required" });
  });

  it("rejects malformed addresses and contract addresses", () => {
    expect(validateTransferDestination("GABC", OWNER)).toMatchObject({ ok: false, error: "invalid_address" });
    expect(
      validateTransferDestination("CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM", OWNER),
    ).toMatchObject({ ok: false, error: "invalid_address" });
  });

  it("rejects transferring to the current owner", () => {
    expect(validateTransferDestination(OWNER, OWNER.toLowerCase())).toMatchObject({
      ok: false,
      error: "same_as_current_owner",
    });
  });
});

describe("isTransferConfirmationValid", () => {
  it("requires the exact phrase", () => {
    expect(isTransferConfirmationValid("TRANSFER")).toBe(true);
    expect(isTransferConfirmationValid(" TRANSFER ")).toBe(true);
    expect(isTransferConfirmationValid("transfer")).toBe(false);
    expect(isTransferConfirmationValid("")).toBe(false);
  });
});

describe("describeTransferError", () => {
  it("maps known backend codes", () => {
    expect(describeTransferError("forbidden_not_owner", 403)).toMatch(/Only the current owner/);
    expect(describeTransferError(undefined, 401)).toMatch(/Reconnect your wallet/);
    expect(describeTransferError(undefined, 503)).toMatch(/No changes were confirmed/);
  });
});
