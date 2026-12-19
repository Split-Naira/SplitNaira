/**
 * First-time creator onboarding checklist (#1754).
 *
 * Progress is derived from authoritative state only: the connected wallet,
 * the network check, and the on-chain projects the backend reports (owner,
 * balance, `totalDistributed`, `distributionRound`). Nothing is marked
 * complete because a button was clicked: a step is done only once the
 * chain says so, so an unsubmitted or failed transaction never looks
 * complete.
 *
 * Only presentation preferences (dismissed steps, hidden checklist) are
 * persisted locally, keyed by wallet address so a returning user resumes
 * where they left off on the same device.
 */

import type { SplitProject } from "./stellar";
import type { WalletState } from "./wallet";

export type OnboardingStepId =
  | "connect-wallet"
  | "verify-network"
  | "allocate-collaborators"
  | "first-deposit"
  | "first-distribution";

/**
 * - `complete`: confirmed by wallet/network/on-chain state.
 * - `available`: the user can do this now.
 * - `blocked`: a prerequisite is missing, or doing it now would be unsafe
 *   (disconnected wallet, wrong network). `blockedReason` explains why.
 */
export type OnboardingStepStatus = "complete" | "available" | "blocked";

export interface OnboardingStep {
  id: OnboardingStepId;
  title: string;
  description: string;
  /** Safety note shown with the step (network, signatures, splits, irreversibility). */
  safety: string;
  status: OnboardingStepStatus;
  blockedReason?: string;
}

export interface OnboardingInput {
  wallet: WalletState;
  /** True when the wallet is connected to a network other than the app's. */
  networkMismatch: boolean;
  /** Projects as reported by the backend / contract. */
  projects: SplitProject[];
}

export interface OnboardingProgress {
  steps: OnboardingStep[];
  completedCount: number;
  totalCount: number;
  allComplete: boolean;
}

function isPositiveAmount(value: string | number | null | undefined): boolean {
  if (value === null || value === undefined) return false;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return false;
  return BigInt(text) > 0n;
}

export function deriveOnboardingProgress(input: OnboardingInput): OnboardingProgress {
  const { wallet, networkMismatch, projects } = input;
  const connected = Boolean(wallet.connected && wallet.address);
  const networkOk = connected && !networkMismatch;

  const owned = connected ? projects.filter((p) => p.owner === wallet.address) : [];
  const hasProject = owned.length > 0;
  const hasDistributed = owned.some(
    (p) => p.distributionRound > 0 || isPositiveAmount(p.totalDistributed),
  );
  // A project that has paid out must have been funded first, so a completed
  // distribution also proves the first deposit even if the balance is now 0.
  const hasDeposited = hasDistributed || owned.some((p) => isPositiveAmount(p.balance));

  // Transactions that move funds are only offered on a connected wallet on the
  // right network: never encourage them otherwise.
  const fundsBlockReason = !connected
    ? "Connect your wallet first."
    : networkMismatch
      ? "Switch your wallet to the app's network before moving funds."
      : undefined;

  const steps: OnboardingStep[] = [
    {
      id: "connect-wallet",
      title: "Connect your wallet",
      description: "Connect the Stellar wallet you will create and fund splits from.",
      safety:
        "SplitNaira never sees your secret key. Every transaction is signed in your wallet, " +
        "so read each signing request before approving it.",
      status: connected ? "complete" : "available",
    },
    {
      id: "verify-network",
      title: "Verify your network",
      description: "Make sure your wallet is on the same Stellar network as the app.",
      safety:
        "Funds sent on the wrong network go to a different ledger. Mainnet uses real money; " +
        "testnet does not.",
      status: !connected ? "blocked" : networkOk ? "complete" : "available",
      blockedReason: !connected ? "Connect your wallet first." : undefined,
    },
    {
      id: "allocate-collaborators",
      title: "Create a split with your collaborators",
      description: "Add each collaborator's address and share. Shares must total exactly 100%.",
      safety:
        "Double-check every address and percentage. Once you lock a project, its split can " +
        "never be changed.",
      status: hasProject ? "complete" : networkOk ? "available" : "blocked",
      blockedReason: hasProject ? undefined : fundsBlockReason,
    },
    {
      id: "first-deposit",
      title: "Make your first deposit",
      description: "Deposit funds into a project so they can be split.",
      safety:
        "Deposits are on-chain token transfers and cannot be undone. Confirm the project, token " +
        "and amount before signing.",
      status: hasDeposited
        ? "complete"
        : fundsBlockReason
          ? "blocked"
          : hasProject
            ? "available"
            : "blocked",
      blockedReason: hasDeposited
        ? undefined
        : (fundsBlockReason ?? (hasProject ? undefined : "Create a split first.")),
    },
    {
      id: "first-distribution",
      title: "Run your first distribution",
      description: "Pay out the project balance to every collaborator by their share.",
      safety:
        "A distribution sends tokens to every collaborator at once and is irreversible. " +
        "Review the split before you run it.",
      status: hasDistributed
        ? "complete"
        : fundsBlockReason
          ? "blocked"
          : hasDeposited
            ? "available"
            : "blocked",
      blockedReason: hasDistributed
        ? undefined
        : (fundsBlockReason ?? (hasDeposited ? undefined : "Make a deposit first.")),
    },
  ];

  const completedCount = steps.filter((s) => s.status === "complete").length;
  return {
    steps,
    completedCount,
    totalCount: steps.length,
    allComplete: completedCount === steps.length,
  };
}

// ─── Persisted presentation preferences ──────────────────────────────────────

export interface OnboardingPreferences {
  dismissedSteps: OnboardingStepId[];
  hidden: boolean;
}

const STORAGE_PREFIX = "splitnaira.onboarding.v1";
const DEFAULT_PREFERENCES: OnboardingPreferences = { dismissedSteps: [], hidden: false };
const STEP_IDS: OnboardingStepId[] = [
  "connect-wallet",
  "verify-network",
  "allocate-collaborators",
  "first-deposit",
  "first-distribution",
];

/** Storage key: per wallet address, or an anonymous key before connecting. */
export function onboardingStorageKey(address: string | null | undefined): string {
  return `${STORAGE_PREFIX}:${address ?? "anonymous"}`;
}

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function loadOnboardingPreferences(address: string | null | undefined): OnboardingPreferences {
  const store = storage();
  if (!store) return { ...DEFAULT_PREFERENCES };
  try {
    const raw = store.getItem(onboardingStorageKey(address));
    if (!raw) return { ...DEFAULT_PREFERENCES };
    const parsed = JSON.parse(raw) as Partial<OnboardingPreferences>;
    return {
      dismissedSteps: Array.isArray(parsed.dismissedSteps)
        ? parsed.dismissedSteps.filter((id): id is OnboardingStepId =>
            STEP_IDS.includes(id as OnboardingStepId),
          )
        : [],
      hidden: parsed.hidden === true,
    };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

export function saveOnboardingPreferences(
  address: string | null | undefined,
  prefs: OnboardingPreferences,
): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(onboardingStorageKey(address), JSON.stringify(prefs));
  } catch {
    // Storage full or disabled: preferences simply don't persist.
  }
}
