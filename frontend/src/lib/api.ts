export {
  ApiClient,
  ApiError,
  type CreateSplitPayload,
  type ProjectHistoryItem,
  type ProjectHistoryResponse,
  type ClaimableInfo,
  type TokenAllowlistState,
  type AdminStatusState,
  type UnallocatedBalanceState,
  type IdempotencyStats,
  type PayoutAttemptMetadata,
  type PayoutRecoveryStatus,
  type AccountProfile,
  type NotificationPreference,
  type NotificationPreferences,
  type WithdrawUnallocatedPayload,
  type WithdrawUnallocatedResponse,
  type ListProjectsParams,
  type TransactionHistoryPage,
  type TransactionHistoryQuery,
  type TransactionHistoryRecord,
  type SystemStatus,
  type SystemStatusResponse,
  type ProjectActivityItem,
  type ProjectActivityPage,
  type ProjectArchivalEvent,
  type ProjectArchivalState,
  type ProjectDeletionPreview,
  type ProjectDeletionDecision,
  type ProjectDeletionResult,
  type ProjectExpirationState,
  type ProjectFinancialSnapshot,
} from "./api-client";

import {
  ApiClient,
  type AccountProfile,
  type ClaimableInfo,
  type NotificationPreference,
  type NotificationPreferences,
  type IdempotencyStats,
  type ListProjectsParams,
  type TransactionHistoryPage,
  type TransactionHistoryQuery,
  type PayoutAttemptMetadata,
  type PayoutRecoveryStatus,
  type SystemStatusResponse,
  type OwnershipTransferResponse,
  type PasswordResetConfirmResponse,
} from "./api-client";
import type { SplitProject, Collaborator } from "./stellar";
import { setSession } from "./auth-session";

const client = new ApiClient();

export async function recordPayoutAttempt(payload: PayoutAttemptMetadata): Promise<PayoutRecoveryStatus> {
  return client.recordPayoutAttempt(payload);
}

export async function getPayoutRecoveryStatus(txHash: string): Promise<PayoutRecoveryStatus> {
  return client.getPayoutRecoveryStatus(txHash);
}

// ── Wallet sign-in and account settings (#1719) ──────────────────────────────

/**
 * Signs in the connected wallet: fetches a one-time challenge, has the wallet
 * sign it, exchanges the signature for a bearer token, and stores the session.
 */
export async function signInWithWallet(
  walletAddress: string,
  signMessage: (message: string, address: string) => Promise<string>,
): Promise<AccountProfile> {
  const challenge = await client.requestWalletChallenge(walletAddress);
  const signature = await signMessage(challenge.challenge, walletAddress);
  const { token, ...profile } = await client.verifyWalletChallenge({
    walletAddress,
    challengeId: challenge.challengeId,
    signature,
  });
  setSession({ walletAddress: profile.walletAddress, token });
  return profile;
}

export async function getAccountProfile(): Promise<AccountProfile> {
  return client.getAccountProfile();
}

export async function updateAccountProfile(update: { alias: string }): Promise<AccountProfile> {
  return client.updateAccountProfile(update);
}

export async function requestEmailChange(newEmail: string): Promise<{ success: boolean }> {
  return client.requestEmailChange(newEmail);
}

export async function confirmEmailChange(token: string): Promise<{ success: boolean; email?: string }> {
  return client.confirmEmailChange(token);
}

export async function getNotificationPreferences(): Promise<NotificationPreferences> {
  return client.getNotificationPreferences();
}

export async function updateNotificationPreferences(
  preferences: NotificationPreference[],
): Promise<NotificationPreferences> {
  return client.updateNotificationPreferences(preferences);
}

export async function buildCreateSplitXdr(payload: {
  owner: string;
  projectId: string;
  title: string;
  projectType: string;
  token: string;
  collaborators: Array<Collaborator>;
  expiresAt?: string;
}, options: { idempotencyKey?: string } = {}): Promise<{ xdr: string; metadata: { networkPassphrase: string; contractId: string; operation?: string } }> {
  return client.buildCreateSplitXdr(payload, options);
}

export async function buildDistributeXdr(
  projectId: string,
  sourceAddress: string,
): Promise<{ xdr: string; metadata: { networkPassphrase: string; contractId: string; operation?: string } }> {
  return client.buildDistributeXdr(projectId, sourceAddress);
}

export async function buildLockProjectXdr(
  projectId: string,
  owner: string,
): Promise<{ xdr: string; metadata: { networkPassphrase: string; contractId: string; operation?: string } }> {
  return client.buildLockProjectXdr(projectId, owner);
}

export async function buildDepositXdr(
  projectId: string,
  from: string,
  amount: number,
): Promise<{ xdr: string; metadata: { networkPassphrase: string; contractId: string; operation?: string } }> {
  return client.buildDepositXdr(projectId, from, amount);
}

/**
 * Builds the unsigned XDR for a collaborator's self-service `claim` (#1847).
 * `claimer` must always be the connected wallet's own address — never accept
 * a caller-supplied address as proof of ownership here.
 */
export async function buildClaimXdr(
  projectId: string,
  claimer: string,
): Promise<{ xdr: string; metadata: { networkPassphrase: string; contractId: string; operation?: string } }> {
  return client.buildClaimXdr(projectId, claimer);
}

/** Reads a token's verified decimal precision (#1851). */
export async function getTokenDecimals(token: string): Promise<number> {
  return client.getTokenDecimals(token);
}

export async function buildUpdateMetadataXdr(
  projectId: string,
  owner: string,
  title: string,
  projectType: string,
): Promise<{ xdr: string; metadata: { networkPassphrase: string; contractId: string; operation?: string } }> {
  return client.buildUpdateMetadataXdr(projectId, owner, title, projectType);
}

export async function buildUpdateCollaboratorsXdr(
  projectId: string,
  owner: string,
  collaborators: Array<Collaborator>,
): Promise<{ xdr: string; metadata: { networkPassphrase: string; contractId: string; operation?: string } }> {
  return client.buildUpdateCollaboratorsXdr(projectId, owner, collaborators);
}

export async function buildAllowTokenXdr(
  admin: string,
  token: string,
): Promise<{ xdr: string; metadata: { networkPassphrase: string; contractId: string; operation?: string } }> {
  return client.buildAllowTokenXdr(admin, token);
}

export async function buildDisallowTokenXdr(
  admin: string,
  token: string,
): Promise<{ xdr: string; metadata: { networkPassphrase: string; contractId: string; operation?: string } }> {
  return client.buildDisallowTokenXdr(admin, token);
}

export async function buildPauseDistributionsXdr(
  admin: string,
): Promise<{ xdr: string; metadata: { networkPassphrase: string; contractId: string; operation?: string } }> {
  return client.buildPauseDistributionsXdr(admin);
}

export async function buildUnpauseDistributionsXdr(
  admin: string,
): Promise<{ xdr: string; metadata: { networkPassphrase: string; contractId: string; operation?: string } }> {
  return client.buildUnpauseDistributionsXdr(admin);
}

export async function buildWithdrawUnallocatedXdr(payload: {
  admin: string;
  token: string;
  to: string;
  amount: number;
}): Promise<{
  xdr: string;
  metadata: { networkPassphrase: string; contractId: string; operation?: string; auditContext: { token: string; destination: string; amount: number; initiatedAt: string } };
}> {
  return client.buildWithdrawUnallocatedXdr(payload);
}

export async function getSplit(projectId: string): Promise<SplitProject> {
  return client.getSplit(projectId);
}

export async function getAllSplits(): Promise<SplitProject[]> {
  return client.getAllSplits();
}

export async function listProjects(params?: ListProjectsParams): Promise<SplitProject[]> {
  return client.listProjects(params);
}

export async function getTransactionHistory(
  params?: TransactionHistoryQuery,
): Promise<TransactionHistoryPage> {
  return client.getTransactionHistory(params);
}

export async function getClaimable(projectId: string, address: string): Promise<ClaimableInfo> {
  return client.getClaimable(projectId, address);
}

export async function getProjectHistory(
  projectId: string,
  cursor?: string,
): Promise<{ items: Array<{ id: string; type: "round" | "payment"; round: number; amount: string | number; recipient: string; txHash: string; ledgerCloseTime: number }>; nextCursor: string | null }> {
  return client.getProjectHistory(projectId, cursor);
}

export async function getTokenAllowlist(
  start?: number,
  limit?: number,
): Promise<{ admin: string | null; allowedTokenCount: number; tokens: string[]; start: number; limit: number }> {
  return client.getTokenAllowlist(start, limit);
}

export async function getAdminStatus(): Promise<{ admin: string | null; isPaused: boolean }> {
  return client.getAdminStatus();
}

export async function isTokenAllowed(token: string): Promise<{ token: string; isAllowed: boolean }> {
  return client.isTokenAllowed(token);
}

export async function getAdminTokenCount(): Promise<{ count: number }> {
  return client.getAdminTokenCount();
}

export async function getUnallocatedBalance(token: string): Promise<{ token: string; unallocated: string }> {
  return client.getUnallocatedBalance(token);
}

export async function getSystemStatus(): Promise<SystemStatusResponse> {
  return client.getSystemStatus();
}

export async function getIdempotencyStats(): Promise<IdempotencyStats> {
  return client.getIdempotencyStats();
}

export async function transferProjectOwnership(
  projectId: string,
  newOwner: string,
  requesterAddress: string,
): Promise<OwnershipTransferResponse> {
  return client.transferProjectOwnership(projectId, newOwner, requesterAddress);
}

export async function requestPasswordReset(email: string, resetUrlBase?: string): Promise<{ success: boolean }> {
  return client.requestPasswordReset(email, resetUrlBase);
}

export async function confirmPasswordReset(
  token: string,
  newPassword: string,
): Promise<PasswordResetConfirmResponse> {
  return client.confirmPasswordReset(token, newPassword);
}

export async function resendEmailVerification(
  email: string,
  verifyUrlBase?: string,
): Promise<{ success: boolean; retryAfterSeconds?: number }> {
  return client.resendEmailVerification(email, verifyUrlBase);
}

export async function confirmEmailVerification(token: string): Promise<{ success: boolean; email?: string }> {
  return client.confirmEmailVerification(token);
}
