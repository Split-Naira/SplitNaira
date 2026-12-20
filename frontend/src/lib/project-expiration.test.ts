import { describe, expect, it } from "vitest";
import {
  getExpirationStatus,
  isoToLocalInput,
  localInputToIso,
  validateExpirationInput,
} from "./project-expiration";

describe("project expiration helpers (#1730)", () => {
  const now = new Date("2026-06-15T12:00:00.000Z");

  it("distinguishes unknown, none, active and expired", () => {
    expect(getExpirationStatus(undefined, now)).toBe("unknown");
    expect(getExpirationStatus("garbage", now)).toBe("unknown");
    expect(getExpirationStatus(null, now)).toBe("none");
    expect(getExpirationStatus("2026-06-15T12:00:01.000Z", now)).toBe("active");
    // The deadline instant itself counts as expired, matching the backend's `<=` check.
    expect(getExpirationStatus("2026-06-15T12:00:00.000Z", now)).toBe("expired");
    expect(getExpirationStatus("2026-06-14T00:00:00.000Z", now)).toBe("expired");
  });

  it("round-trips local input values through UTC", () => {
    const local = "2026-07-01T09:30";
    const iso = localInputToIso(local);
    expect(iso).not.toBeNull();
    // Interpreted in the local timezone, whatever it is.
    expect(new Date(iso!).getTime()).toBe(new Date(2026, 6, 1, 9, 30).getTime());
    expect(isoToLocalInput(iso)).toBe(local);
  });

  it("rejects malformed and impossible wall-clock values", () => {
    expect(localInputToIso("")).toBeNull();
    expect(localInputToIso("2026-02-30T10:00")).toBeNull();
    expect(localInputToIso("2026-13-01T10:00")).toBeNull();
    expect(localInputToIso("tomorrow")).toBeNull();
    expect(isoToLocalInput(null)).toBe("");
    expect(isoToLocalInput("nope")).toBe("");
  });

  it("validates future dates only", () => {
    expect(validateExpirationInput("", now)).toMatchObject({ ok: false });
    expect(validateExpirationInput("2020-01-01T00:00", now)).toEqual({
      ok: false,
      error: "The expiration must be in the future.",
    });
    const result = validateExpirationInput("2027-01-01T00:00", now);
    expect(result.ok).toBe(true);
  });

  it("treats a minute just past now as a boundary in the user's timezone", () => {
    const local = new Date(now.getTime() + 60_000);
    const value = isoToLocalInput(local.toISOString());
    // isoToLocalInput truncates seconds, so one minute ahead may land on "now".
    const result = validateExpirationInput(value, new Date(now.getTime() - 1));
    expect(result.ok).toBe(true);
    expect(validateExpirationInput(isoToLocalInput(now.toISOString()), now).ok).toBe(false);
  });
});
