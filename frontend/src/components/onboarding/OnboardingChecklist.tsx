"use client";

import { useEffect, useMemo, useState } from "react";
import { clsx } from "clsx";
import { CheckCircle2, Circle, Lock, ShieldAlert, X } from "lucide-react";

import {
  deriveOnboardingProgress,
  loadOnboardingPreferences,
  saveOnboardingPreferences,
  type OnboardingPreferences,
  type OnboardingStep,
  type OnboardingStepId,
} from "@/lib/onboarding";
import type { SplitProject } from "@/lib/stellar";
import type { WalletState } from "@/lib/wallet";
import { useNetworkGuard } from "@/hooks/useNetworkGuard";
import { Button } from "../Button";
import { Card } from "../ui/Card";

type Tab = "dashboard" | "create" | "manage" | "projects";

export interface OnboardingChecklistProps {
  wallet: WalletState;
  projects: SplitProject[];
  /** While project data loads, progress is unknown, so nothing is shown. */
  isLoading: boolean;
  onNavigate: (tab: Tab) => void;
  /** Overrides the network check (tests); defaults to `useNetworkGuard`. */
  networkMismatch?: boolean;
}

const ACTION: Partial<Record<OnboardingStepId, { label: string; tab: Tab }>> = {
  "allocate-collaborators": { label: "Create split", tab: "create" },
  "first-deposit": { label: "Go to deposit", tab: "manage" },
  "first-distribution": { label: "Go to distribute", tab: "manage" },
};

function StepIcon({ step }: { step: OnboardingStep }) {
  if (step.status === "complete") {
    return <CheckCircle2 aria-hidden="true" className="h-5 w-5 shrink-0 text-success" />;
  }
  if (step.status === "blocked") {
    return <Lock aria-hidden="true" className="h-5 w-5 shrink-0 text-subtle" />;
  }
  return <Circle aria-hidden="true" className="h-5 w-5 shrink-0 text-primary" />;
}

const STATUS_LABEL: Record<OnboardingStep["status"], string> = {
  complete: "Done",
  available: "To do",
  blocked: "Not available yet",
};

/**
 * Getting-started checklist for first-time creators (#1754). Progress comes
 * from wallet, network and on-chain project state; steps can be dismissed and
 * the whole checklist hidden, and both choices persist per wallet.
 */
export function OnboardingChecklist({
  wallet,
  projects,
  isLoading,
  onNavigate,
  networkMismatch,
}: OnboardingChecklistProps) {
  const guard = useNetworkGuard(wallet);
  const mismatch = networkMismatch ?? guard.mismatch;
  const address = wallet.connected ? wallet.address : null;

  const [prefs, setPrefs] = useState<OnboardingPreferences>(() =>
    loadOnboardingPreferences(address),
  );
  // Reload when the wallet changes: preferences are per address.
  useEffect(() => {
    setPrefs(loadOnboardingPreferences(address));
  }, [address]);

  const update = (next: OnboardingPreferences) => {
    setPrefs(next);
    saveOnboardingPreferences(address, next);
  };

  const progress = useMemo(
    () => deriveOnboardingProgress({ wallet, networkMismatch: mismatch, projects }),
    [wallet, mismatch, projects],
  );

  if (isLoading || progress.allComplete) return null;

  if (prefs.hidden) {
    return (
      <div className="flex justify-end">
        <Button variant="secondary" onClick={() => update({ ...prefs, hidden: false })}>
          Resume getting started ({progress.completedCount}/{progress.totalCount})
        </Button>
      </div>
    );
  }

  const visible = progress.steps.filter(
    (s) => s.status === "complete" || !prefs.dismissedSteps.includes(s.id),
  );
  const dismissedOpen = progress.steps.filter(
    (s) => s.status !== "complete" && prefs.dismissedSteps.includes(s.id),
  );

  return (
    <Card className="space-y-4 p-6" aria-labelledby="onboarding-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="onboarding-title" className="font-semibold text-ink">
            Getting started
          </h2>
          <p className="text-sm text-muted" aria-live="polite">
            {progress.completedCount} of {progress.totalCount} steps complete, based on your
            wallet and on-chain project state.
          </p>
        </div>
        <Button variant="secondary" onClick={() => update({ ...prefs, hidden: true })}>
          Hide for now
        </Button>
      </div>

      <div
        role="progressbar"
        aria-label="Onboarding progress"
        aria-valuemin={0}
        aria-valuemax={progress.totalCount}
        aria-valuenow={progress.completedCount}
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted/20"
      >
        <div
          className="h-full bg-primary transition-all"
          style={{ width: `${(progress.completedCount / progress.totalCount) * 100}%` }}
        />
      </div>

      {mismatch && wallet.connected && (
        <p role="alert" className="flex gap-2 text-sm text-danger">
          <ShieldAlert aria-hidden="true" className="h-4 w-4 shrink-0" />
          Your wallet is on a different network. Deposits and distributions are disabled until
          you switch networks.
        </p>
      )}

      <ol className="space-y-3">
        {visible.map((step) => {
          const action = ACTION[step.id];
          return (
            <li
              key={step.id}
              data-testid={`onboarding-step-${step.id}`}
              data-status={step.status}
              className={clsx(
                "flex gap-3 rounded-xl border p-4",
                step.status === "complete" ? "border-success/25 bg-success/5" : "border-line",
              )}
            >
              <StepIcon step={step} />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="font-medium text-ink">
                  {step.title}{" "}
                  <span className="text-xs font-normal text-subtle">
                    ({STATUS_LABEL[step.status]})
                  </span>
                </p>
                <p className="text-sm text-muted">{step.description}</p>
                {step.status !== "complete" && (
                  <p className="text-xs text-subtle">
                    <span className="font-semibold">Safety:</span> {step.safety}
                  </p>
                )}
                {step.status === "blocked" && step.blockedReason && (
                  <p className="text-xs text-warning">{step.blockedReason}</p>
                )}
                {step.status === "available" && action && (
                  <Button className="mt-2" onClick={() => onNavigate(action.tab)}>
                    {action.label}
                  </Button>
                )}
              </div>
              {step.status !== "complete" && (
                <button
                  type="button"
                  aria-label={`Dismiss "${step.title}"`}
                  onClick={() =>
                    update({ ...prefs, dismissedSteps: [...prefs.dismissedSteps, step.id] })
                  }
                  className="self-start rounded p-1 text-subtle hover:text-ink"
                >
                  <X aria-hidden="true" className="h-4 w-4" />
                </button>
              )}
            </li>
          );
        })}
      </ol>

      {dismissedOpen.length > 0 && (
        <button
          type="button"
          onClick={() => update({ ...prefs, dismissedSteps: [] })}
          className="text-xs font-semibold text-primary underline-offset-4 hover:underline"
        >
          Show {dismissedOpen.length} dismissed step{dismissedOpen.length === 1 ? "" : "s"}
        </button>
      )}
    </Card>
  );
}
