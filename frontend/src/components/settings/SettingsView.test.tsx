/* @vitest-environment jsdom */
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { WalletContext, type WalletContextValue } from "../../hooks/useWallet";
import { ApiError } from "../../lib/api-client";
import { clearSession, resetSessionForTests, setSession } from "../../lib/auth-session";

const api = vi.hoisted(() => ({
  getAccountProfile: vi.fn(),
  getNotificationPreferences: vi.fn(),
  updateAccountProfile: vi.fn(),
  updateNotificationPreferences: vi.fn(),
  requestEmailChange: vi.fn(),
  signInWithWallet: vi.fn(),
}));

vi.mock("../../lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/api")>()),
  ...api,
}));

vi.mock("../../lib/wallet", () => ({
  signMessageWithWallet: vi.fn(),
}));

import { SettingsView } from "./SettingsView";

const WALLET = "GOWNERWALLETADDRESS";

const profile = {
  id: "user-1",
  walletAddress: WALLET,
  email: "ada@example.com",
  alias: "Ada",
  role: "user",
  isActive: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
};

const preferences = {
  categories: ["security", "payment", "marketing"],
  mandatoryCategories: ["security", "payment"],
  optionalCategories: ["marketing"],
  preferences: [
    { category: "security", enabled: true },
    { category: "payment", enabled: true },
    { category: "marketing", enabled: true },
  ],
};

function walletValue(overrides: Partial<WalletContextValue> = {}): WalletContextValue {
  return {
    wallet: { connected: true, address: WALLET, network: "TESTNET" },
    loading: false,
    error: null,
    connect: vi.fn(async () => true),
    refresh: vi.fn(async () => true),
    ...overrides,
  };
}

function renderView(value: WalletContextValue = walletValue()) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <WalletContext.Provider value={value}>{children}</WalletContext.Provider>
  );
  return render(<SettingsView />, { wrapper });
}

beforeEach(() => {
  resetSessionForTests();
  window.sessionStorage.clear();
  for (const fn of Object.values(api)) fn.mockReset();
  api.getAccountProfile.mockResolvedValue(profile);
  api.getNotificationPreferences.mockResolvedValue(preferences);
  setSession({ walletAddress: WALLET, token: "jwt" });
});

describe("SettingsView (#1719)", () => {
  it("asks for a wallet connection when none is connected", async () => {
    const connect = vi.fn(async () => true);
    renderView(walletValue({ wallet: { connected: false, address: null, network: null }, connect }));

    await userEvent.click(screen.getByRole("button", { name: "Connect wallet" }));
    expect(connect).toHaveBeenCalled();
    expect(api.getAccountProfile).not.toHaveBeenCalled();
  });

  it("asks the wallet to sign in when there is no session, then loads settings", async () => {
    clearSession();
    api.signInWithWallet.mockImplementation(async () => {
      setSession({ walletAddress: WALLET, token: "fresh" });
      return profile;
    });
    renderView();

    expect(api.getAccountProfile).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Sign in with wallet" }));
    expect(api.signInWithWallet).toHaveBeenCalledWith(WALLET, expect.any(Function));
    expect(await screen.findByLabelText("Alias")).toHaveValue("Ada");
  });

  it("does not use another wallet's session", () => {
    setSession({ walletAddress: "GSOMEONEELSE", token: "jwt" });
    renderView();
    expect(screen.getByRole("button", { name: "Sign in with wallet" })).toBeInTheDocument();
    expect(api.getAccountProfile).not.toHaveBeenCalled();
  });

  it("shows a loading state, then the persisted values and the connected wallet", async () => {
    renderView();
    expect(screen.getByRole("status")).toHaveTextContent("Loading settings");

    expect(await screen.findByLabelText("Alias")).toHaveValue("Ada");
    expect(screen.getByLabelText("Email")).toHaveValue("ada@example.com");
    expect(screen.getByLabelText("Wallet Address")).toHaveValue(WALLET);
    expect(screen.queryByDisplayValue("G...xxxx")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Product news")).toBeChecked();
    expect(screen.getByLabelText("Security alerts")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save settings" })).toBeDisabled();
  });

  it("shows a load error and retries", async () => {
    api.getAccountProfile.mockRejectedValueOnce(new Error("Network down"));
    renderView();

    expect(await screen.findByRole("alert")).toHaveTextContent("Network down");
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByLabelText("Alias")).toHaveValue("Ada");
  });

  it("saves only what changed and reports success after the server confirms", async () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    let resolveSave: (value: typeof profile) => void = () => {};
    api.updateAccountProfile.mockReturnValue(
      new Promise((resolve) => {
        resolveSave = resolve;
      }),
    );
    api.updateNotificationPreferences.mockResolvedValue({
      ...preferences,
      preferences: preferences.preferences.map((p) =>
        p.category === "marketing" ? { ...p, enabled: false } : p,
      ),
    });
    renderView();

    const alias = await screen.findByLabelText("Alias");
    await userEvent.clear(alias);
    await userEvent.type(alias, "Grace");
    await userEvent.click(screen.getByLabelText("Product news"));
    expect(screen.getByText("You have unsaved changes.")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Save settings" }));
    // Not reported as saved while the request is in flight.
    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    expect(screen.queryByText(/Settings saved/)).not.toBeInTheDocument();

    await act(async () => {
      resolveSave({ ...profile, alias: "Grace", updatedAt: "2026-01-03T00:00:00.000Z" });
    });

    expect(await screen.findByText("Settings saved.")).toBeInTheDocument();
    expect(api.updateAccountProfile).toHaveBeenCalledWith({ alias: "Grace" });
    expect(api.updateNotificationPreferences).toHaveBeenCalledWith([
      { category: "marketing", enabled: false },
    ]);
    expect(api.requestEmailChange).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Save settings" })).toBeDisabled();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it("blocks invalid input with field errors and does not call the API", async () => {
    renderView();
    const alias = await screen.findByLabelText("Alias");
    await userEvent.clear(alias);
    const email = screen.getByLabelText("Email");
    await userEvent.clear(email);
    await userEvent.type(email, "not-an-email");

    await userEvent.click(screen.getByRole("button", { name: "Save settings" }));

    expect(screen.getByText("Alias is required.")).toBeInTheDocument();
    expect(screen.getByText("Enter a valid email address.")).toBeInTheDocument();
    expect(screen.getByLabelText("Alias")).toHaveAttribute("aria-invalid", "true");
    expect(api.updateAccountProfile).not.toHaveBeenCalled();
    expect(api.requestEmailChange).not.toHaveBeenCalled();
  });

  it("requests a confirmed email change instead of claiming the email was saved", async () => {
    api.requestEmailChange.mockResolvedValue({ success: true });
    renderView();
    const email = await screen.findByLabelText("Email");
    await userEvent.clear(email);
    await userEvent.type(email, "grace@example.com");
    await userEvent.click(screen.getByRole("button", { name: "Save settings" }));

    expect(await screen.findByText(/confirmation link to grace@example.com/)).toBeInTheDocument();
    expect(api.requestEmailChange).toHaveBeenCalledWith("grace@example.com");
    expect(api.updateAccountProfile).not.toHaveBeenCalled();
  });

  it("shows a server failure, keeps the edits, and succeeds on retry", async () => {
    api.updateAccountProfile
      .mockRejectedValueOnce(new ApiError(503, "Service unavailable"))
      .mockResolvedValueOnce({ ...profile, alias: "Grace", updatedAt: "2026-01-03T00:00:00.000Z" });
    renderView();
    const alias = await screen.findByLabelText("Alias");
    await userEvent.clear(alias);
    await userEvent.type(alias, "Grace");

    await userEvent.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Service unavailable");
    expect(screen.getByLabelText("Alias")).toHaveValue("Grace");

    await userEvent.click(screen.getByRole("button", { name: "Save settings" }));
    expect(await screen.findByText("Settings saved.")).toBeInTheDocument();
    expect(api.updateAccountProfile).toHaveBeenCalledTimes(2);
  });

  it("stops with a conflict instead of overwriting a change from another session", async () => {
    renderView();
    const alias = await screen.findByLabelText("Alias");
    api.getAccountProfile.mockResolvedValue({
      ...profile,
      alias: "Changed elsewhere",
      updatedAt: "2026-01-05T00:00:00.000Z",
    });
    await userEvent.clear(alias);
    await userEvent.type(alias, "Grace");
    await userEvent.click(screen.getByRole("button", { name: "Save settings" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/changed in another session/);
    expect(api.updateAccountProfile).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Reload settings" }));
    await waitFor(() => expect(screen.getByLabelText("Alias")).toHaveValue("Changed elsewhere"));
  });

  it("returns to the sign-in prompt when the session is rejected", async () => {
    renderView();
    await screen.findByLabelText("Alias");
    act(() => clearSession());
    expect(await screen.findByRole("button", { name: "Sign in with wallet" })).toBeInTheDocument();
  });
});
