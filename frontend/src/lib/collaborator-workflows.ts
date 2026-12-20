/** Invitation, batch distribution and earnings helpers (#1799, #1800, #1801, #1802). */
import { toBigIntAmount } from "./amounts";
import type { SplitProject } from "./stellar";

export const INVITATION_NEXT_STEP = {
  pending: "Connect your wallet to review and accept this invitation.",
  accepted: "This invitation was already accepted. Open your projects to continue.",
  cancelled: "The sender cancelled this invitation. Ask them for a new one.",
  expired: "This invitation has expired. Ask the sender for a new one.",
} as const;

/** Why a project cannot join a batch, or null when it is eligible. */
export function batchExclusionReason(project: SplitProject): string | null {
  if (project.archived) return "Project is archived";
  return toBigIntAmount(project.balance) > 0n ? null : "No balance to distribute";
}

export interface PayoutEntry { recipient: string; token: string; amount: string; status: "pending" | "completed" | "failed" }

/** Exact totals per token and status, so different assets are never added together. */
export function payoutTotalsByToken(entries: PayoutEntry[], recipient?: string) {
  const totals: Record<string, Record<PayoutEntry["status"], bigint>> = {};
  for (const entry of entries) {
    if (recipient && entry.recipient !== recipient) continue;
    const token = (totals[entry.token] ??= { pending: 0n, completed: 0n, failed: 0n });
    token[entry.status] += toBigIntAmount(entry.amount);
  }
  return totals;
}
