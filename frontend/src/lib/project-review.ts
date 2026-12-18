/** Token review, sharing, onboarding and recovery helpers (#1803, #1804, #1805, #1806). */
import type { SplitProject } from "./stellar";
import { getTokenById, normalizeTokenNetwork } from "./token-constants";

/** `allowed` is the contract allowlist result; leave it undefined when unknown. */
export function reviewToken(id: string, network: string | null, allowed?: boolean) {
  const preset = getTokenById(id);
  if (allowed === false) return { preset, blocked: true, message: "Not allowed by the contract" };
  if (preset && preset.network !== normalizeTokenNetwork(network)) return { preset, blocked: true, message: "Wrong network" };
  return { preset, blocked: false, message: preset ? "Known token" : "Unverified token: check the contract address" };
}

/** Only fields that are safe on a read-only share page. */
export function toSharedProject({ projectId, title, owner, token, locked, collaborators }: SplitProject) {
  const shares = collaborators.map(({ alias, basisPoints }) => ({ alias, basisPoints }));
  return { projectId, title, owner, token, locked, shares };
}

export function onboardingStep(s: { accepted: boolean; walletMatches: boolean; networkMatches: boolean; reviewed: boolean }) {
  if (!s.accepted) return "accept";
  if (!s.walletMatches) return "wallet";
  if (!s.networkMatches) return "network";
  return s.reviewed ? "done" : "review";
}

/** Resubmitting is only safe after a confirmed failure. */
export function recoveryAction(status: "pending" | "completed" | "failed" | "unknown") {
  return { canRefresh: status === "pending" || status === "unknown", canResubmit: status === "failed" };
}
