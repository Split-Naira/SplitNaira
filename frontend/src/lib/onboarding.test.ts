import { beforeEach, describe, expect, it } from "vitest";

import {
  deriveOnboardingProgress,
  loadOnboardingPreferences,
  onboardingStorageKey,
  saveOnboardingPreferences,
  type OnboardingStepId,
} from "./onboarding";
import type { SplitProject } from "./stellar";
import type { WalletState } from "./wallet";

const ME = "GCREATOR";
const connected: WalletState = { connected: true, address: ME, network: "TESTNET" };
const disconnected: WalletState = { connected: false, address: null, network: null };

function project(overrides: Partial<SplitProject> = {}): SplitProject {
  return {
    projectId: "p1",
    title: "Track",
    projectType: "music",
    token: "CTOKEN",
    owner: ME,
    collaborators: [],
    locked: false,
    totalDistributed: "0",
    distributionRound: 0,
    balance: "0",
    ...overrides,
  };
}

function statuses(...args: Parameters<typeof deriveOnboardingProgress>) {
  const progress = deriveOnboardingProgress(...args);
  return Object.fromEntries(progress.steps.map((s) => [s.id, s.status])) as Record<
    OnboardingStepId,
    string
  >;
}

describe("deriveOnboardingProgress", () => {
  it("new account: only connecting is available", () => {
    expect(statuses({ wallet: disconnected, networkMismatch: false, projects: [] })).toEqual({
      "connect-wallet": "available",
      "verify-network": "blocked",
      "allocate-collaborators": "blocked",
      "first-deposit": "blocked",
      "first-distribution": "blocked",
    });
  });

  it("connected on the right network with no project", () => {
    const p = deriveOnboardingProgress({ wallet: connected, networkMismatch: false, projects: [] });
    expect(statuses({ wallet: connected, networkMismatch: false, projects: [] })).toEqual({
      "connect-wallet": "complete",
      "verify-network": "complete",
      "allocate-collaborators": "available",
      "first-deposit": "blocked",
      "first-distribution": "blocked",
    });
    expect(p.completedCount).toBe(2);
    expect(p.steps.find((s) => s.id === "first-deposit")?.blockedReason).toBe("Create a split first.");
  });

  it("partially completed: project created but not funded", () => {
    expect(
      statuses({ wallet: connected, networkMismatch: false, projects: [project()] }),
    ).toMatchObject({
      "allocate-collaborators": "complete",
      "first-deposit": "available",
      "first-distribution": "blocked",
    });
  });

  it("funded project makes distribution available", () => {
    expect(
      statuses({ wallet: connected, networkMismatch: false, projects: [project({ balance: "500" })] }),
    ).toMatchObject({ "first-deposit": "complete", "first-distribution": "available" });
  });

  it("returning user who already distributed is fully complete even with a zero balance", () => {
    const p = deriveOnboardingProgress({
      wallet: connected,
      networkMismatch: false,
      projects: [project({ balance: "0", totalDistributed: "500", distributionRound: 1 })],
    });
    expect(p.allComplete).toBe(true);
    expect(p.completedCount).toBe(5);
  });

  it("only counts projects the connected wallet owns", () => {
    expect(
      statuses({
        wallet: connected,
        networkMismatch: false,
        projects: [project({ owner: "GSOMEONEELSE", balance: "9", distributionRound: 3 })],
      }),
    ).toMatchObject({
      "allocate-collaborators": "available",
      "first-deposit": "blocked",
      "first-distribution": "blocked",
    });
  });

  it("disconnected wallet never shows progress from projects", () => {
    expect(
      statuses({ wallet: disconnected, networkMismatch: false, projects: [project({ balance: "5" })] }),
    ).toMatchObject({ "allocate-collaborators": "blocked", "first-deposit": "blocked" });
  });

  it("wrong network blocks deposits and distributions", () => {
    const p = deriveOnboardingProgress({
      wallet: connected,
      networkMismatch: true,
      projects: [project({ balance: "500" })],
    });
    const byId = Object.fromEntries(p.steps.map((s) => [s.id, s]));
    expect(byId["verify-network"].status).toBe("available");
    // Funds already deposited stay "complete" (it's on-chain fact)...
    expect(byId["first-deposit"].status).toBe("complete");
    // ...but running a distribution is not encouraged on the wrong network.
    expect(byId["first-distribution"].status).toBe("blocked");
    expect(byId["first-distribution"].blockedReason).toMatch(/network/i);
  });

  it("ignores malformed amounts instead of treating them as deposits", () => {
    expect(
      statuses({ wallet: connected, networkMismatch: false, projects: [project({ balance: "-5" })] }),
    ).toMatchObject({ "first-deposit": "available" });
  });

  it("every step carries a safety explanation", () => {
    const p = deriveOnboardingProgress({ wallet: disconnected, networkMismatch: false, projects: [] });
    for (const step of p.steps) {
      expect(step.safety.length).toBeGreaterThan(20);
    }
  });
});

describe("onboarding preferences", () => {
  beforeEach(() => window.localStorage.clear());

  it("defaults when nothing is stored", () => {
    expect(loadOnboardingPreferences(ME)).toEqual({ dismissedSteps: [], hidden: false });
  });

  it("round-trips per wallet address", () => {
    saveOnboardingPreferences(ME, { dismissedSteps: ["first-deposit"], hidden: true });
    expect(loadOnboardingPreferences(ME)).toEqual({ dismissedSteps: ["first-deposit"], hidden: true });
    expect(loadOnboardingPreferences("GOTHER")).toEqual({ dismissedSteps: [], hidden: false });
  });

  it("tolerates corrupt storage and unknown step ids", () => {
    window.localStorage.setItem(onboardingStorageKey(ME), "{not json");
    expect(loadOnboardingPreferences(ME)).toEqual({ dismissedSteps: [], hidden: false });
    window.localStorage.setItem(
      onboardingStorageKey(ME),
      JSON.stringify({ dismissedSteps: ["bogus", "verify-network"], hidden: "yes" }),
    );
    expect(loadOnboardingPreferences(ME)).toEqual({ dismissedSteps: ["verify-network"], hidden: false });
  });
});
