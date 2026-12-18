/**
 * API contract tests for account settings and authenticated recovery calls
 * (#1719, #1732): paths, methods, bodies, the bearer header, and what happens
 * to the session on 401.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiClient, ApiError } from "../lib/api-client";
import { signInWithWallet } from "../lib/api";
import {
  getSession,
  resetSessionForTests,
  setSession,
} from "../lib/auth-session";

const WALLET = "GOWNERWALLETADDRESS";
const profile = {
  id: "user-1",
  walletAddress: WALLET,
  email: "a@example.com",
  alias: "Ada",
  role: "user",
  isActive: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
};

function respond(status: number, body: unknown): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response;
}

function call(index = 0): { url: string; init: RequestInit } {
  const [url, init] = vi.mocked(fetch).mock.calls[index];
  return { url: String(url), init: init ?? {} };
}

function headersOf(index = 0): Record<string, string> {
  return (call(index).init.headers ?? {}) as Record<string, string>;
}

const client = () => new ApiClient("https://api.test");

beforeEach(() => {
  resetSessionForTests();
  window.sessionStorage.clear();
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("account settings API contract", () => {
  it("loads the profile from GET /users/me with the session bearer token", async () => {
    setSession({ walletAddress: WALLET, token: "jwt-1" });
    vi.mocked(fetch).mockResolvedValue(respond(200, profile));

    await expect(client().getAccountProfile()).resolves.toEqual(profile);
    expect(call().url).toBe("https://api.test/users/me");
    expect(headersOf()).toMatchObject({ authorization: "Bearer jwt-1" });
  });

  it("saves only the alias via PATCH /users/me", async () => {
    setSession({ walletAddress: WALLET, token: "jwt-1" });
    vi.mocked(fetch).mockResolvedValue(respond(200, { ...profile, alias: "Grace" }));

    await client().updateAccountProfile({ alias: "Grace" });
    expect(call().init.method).toBe("PATCH");
    expect(JSON.parse(String(call().init.body))).toEqual({ alias: "Grace" });
  });

  it("puts changed notification preferences to /notifications/preferences", async () => {
    setSession({ walletAddress: WALLET, token: "jwt-1" });
    vi.mocked(fetch).mockResolvedValue(
      respond(200, { categories: [], mandatoryCategories: [], optionalCategories: [], preferences: [] }),
    );

    await client().updateNotificationPreferences([{ category: "marketing", enabled: false }]);
    expect(call().url).toBe("https://api.test/notifications/preferences");
    expect(call().init.method).toBe("PUT");
    expect(JSON.parse(String(call().init.body))).toEqual({
      preferences: [{ category: "marketing", enabled: false }],
    });
  });

  it("requests a confirmed email change instead of writing the email directly", async () => {
    setSession({ walletAddress: WALLET, token: "jwt-1" });
    vi.mocked(fetch).mockResolvedValue(respond(202, { success: true }));

    await client().requestEmailChange("new@example.com");
    expect(call().url).toBe("https://api.test/auth/email-change/request");
    expect(JSON.parse(String(call().init.body))).toEqual({ newEmail: "new@example.com" });
  });

  it("surfaces validation failures as ApiError without retrying", async () => {
    setSession({ walletAddress: WALLET, token: "jwt-1" });
    vi.mocked(fetch).mockResolvedValue(
      respond(400, { error: "VALIDATION_ERROR", message: "Alias must be at most 64 characters" }),
    );

    const error = await client().updateAccountProfile({ alias: "x".repeat(65) }).catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(400);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("clears the session on 401 so the UI asks the wallet to sign in again", async () => {
    setSession({ walletAddress: WALLET, token: "expired" });
    vi.mocked(fetch).mockResolvedValue(respond(401, { error: "unauthorized", message: "Token expired" }));

    await expect(client().getAccountProfile()).rejects.toMatchObject({ status: 401 });
    expect(getSession()).toBeNull();
  });

  it("retries a GET after a network failure", async () => {
    setSession({ walletAddress: WALLET, token: "jwt-1" });
    vi.mocked(fetch)
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue(respond(200, profile));

    await expect(client().getAccountProfile()).resolves.toEqual(profile);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not attach a bearer token to unauthenticated routes", async () => {
    setSession({ walletAddress: WALLET, token: "jwt-1" });
    vi.mocked(fetch).mockResolvedValue(respond(201, { challengeId: "c", challenge: "msg" }));

    await client().requestWalletChallenge(WALLET);
    expect(headersOf()).not.toHaveProperty("Authorization");
    expect(headersOf()).not.toHaveProperty("authorization");
  });
});

describe("payout recovery calls (#1732)", () => {
  it("sends the bearer token and the signed envelope when registering an attempt", async () => {
    setSession({ walletAddress: WALLET, token: "jwt-1" });
    vi.mocked(fetch).mockResolvedValue(respond(200, { status: "pending" }));

    await client().recordPayoutAttempt({ txHash: "a".repeat(64), projectId: "p1", envelopeXdr: "AAAA" });
    expect(headersOf()).toMatchObject({ authorization: "Bearer jwt-1" });
    expect(JSON.parse(String(call().init.body))).toMatchObject({ envelopeXdr: "AAAA" });
  });

  it("sends the bearer token when checking an attempt", async () => {
    setSession({ walletAddress: WALLET, token: "jwt-1" });
    vi.mocked(fetch).mockResolvedValue(respond(200, { status: "pending" }));

    await client().getPayoutRecoveryStatus("a".repeat(64));
    expect(headersOf()).toMatchObject({ authorization: "Bearer jwt-1" });
  });
});

describe("signInWithWallet", () => {
  it("signs the server challenge and stores the session for that wallet", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(respond(201, { challengeId: "chal-1", challenge: "Sign this", walletAddress: WALLET }))
      .mockResolvedValueOnce(respond(200, { ...profile, token: "jwt-new" }));
    const signMessage = vi.fn(async () => "c2lnbmF0dXJl");

    const result = await signInWithWallet(WALLET, signMessage);

    expect(signMessage).toHaveBeenCalledWith("Sign this", WALLET);
    expect(JSON.parse(String(call(1).init.body))).toEqual({
      walletAddress: WALLET,
      challengeId: "chal-1",
      signature: "c2lnbmF0dXJl",
    });
    expect(result).not.toHaveProperty("token");
    expect(getSession()).toEqual({ walletAddress: WALLET, token: "jwt-new" });
  });

  it("stores nothing when the signature is rejected", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(respond(201, { challengeId: "chal-1", challenge: "Sign this" }))
      .mockResolvedValueOnce(respond(401, { error: "unauthorized", message: "Invalid signature" }));

    await expect(signInWithWallet(WALLET, async () => "bad")).rejects.toMatchObject({ status: 401 });
    expect(getSession()).toBeNull();
  });
});
