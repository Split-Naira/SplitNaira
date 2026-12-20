"use client";

import * as Sentry from "@sentry/nextjs";
import type {
  SplitProject,
  Collaborator,
  ParticipantPaymentState,
  ParticipantPaymentStatus,
} from "./stellar";
import { getEnv } from "./env";
import { withRetry } from "./retry";
import { isIdempotentRequest } from "./retry-policy";
import { clearSession, getSession } from "./auth-session";

// ── API Error classification ──────────────────────────────────────────────────

/**
 * Typed error thrown by ApiClient for all non-2xx responses.
 * Consumers can branch on `status` or `code` for user-facing messages.
 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    /** Parsed error body, kept so callers can read structured details (e.g. a deletion decision). */
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }

  /** True for 4xx client errors (bad request, not found, etc.) */
  get isClientError(): boolean {
    return this.status >= 400 && this.status < 500;
  }

  /** True for 5xx server errors */
  get isServerError(): boolean {
    return this.status >= 500;
  }

  /** True for 404 Not Found */
  get isNotFound(): boolean {
    return this.status === 404;
  }

  /** True for 401 / 403 auth errors */
  get isUnauthorized(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

export interface CreateSplitPayload {
  owner: string;
  projectId: string;
  title: string;
  projectType: string;
  token: string;
  collaborators: Array<Collaborator>;
  expiresAt?: string;
}

export interface ProjectHistoryItem {
  id: string;
  type: "round" | "payment";
  round: number;
  amount: string | number;
  recipient: string;
  ledgerCloseTime: number;
  txHash: string;
}

export interface ProjectHistoryResponse {
  items: ProjectHistoryItem[];
  nextCursor: string | null;
}

export interface ClaimableInfo {
  /** Cumulative amount this collaborator has claimed, across all rounds. Never label this "claimable" (#1848). */
  claimed: string | number;
  /** Push-based `distribute` rounds only; `claim` payouts don't advance this counter. */
  distributionRound: number;
  /** Most recent single `claim` payout amount, if any. */
  lastClaimAmount: string | number;
}

export interface TokenAllowlistState {
  admin: string | null;
  allowedTokenCount: number;
  tokens: string[];
  start: number;
  limit: number;
}

export interface AdminStatusState {
  admin: string | null;
  isPaused: boolean;
}

export interface UnallocatedBalanceState {
  token: string;
  unallocated: string;
}

export interface IdempotencyStats {
  conflictsTotal: number;
  replaysTotal: number;
}

export interface PayoutAttemptMetadata {
  txHash: string;
  projectId: string;
  /** Optional; the backend binds the attempt to the signed-in wallet. */
  sourceAccount?: string;
  /** Signed envelope (base64 XDR) so the backend can verify it in flight. */
  envelopeXdr?: string;
}

// ── Account settings (#1719) ─────────────────────────────────────────────────

/** `GET/PATCH /users/me` response. */
export interface AccountProfile {
  id: string;
  walletAddress: string;
  email: string | null;
  alias: string | null;
  role: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface NotificationPreference {
  category: string;
  enabled: boolean;
}

/** `GET/PUT /notifications/preferences` response. */
export interface NotificationPreferences {
  categories: string[];
  mandatoryCategories: string[];
  optionalCategories: string[];
  preferences: NotificationPreference[];
}

export interface WalletChallenge {
  challengeId: string;
  walletAddress: string;
  challenge: string;
  issuedAt: string;
  expiresAt: string;
}

export interface PayoutRecoveryStatus {
  txHash: string;
  projectId: string;
  sourceAccount: string;
  networkPassphrase: string;
  submittedAt: number;
  status: "pending" | "completed" | "failed";
  failureCode: string | null;
  failureLedger: number | null;
  lastCheckedAt: number | null;
}

/**
 * Simplified frontend-side system status, derived from the backend health
 * endpoint response.
 *
 * ── ASSUMED BACKEND CONTRACT (not yet merged upstream) ──────────────────────
 * As of this writing, `GET /health` (aliased `/health/ready`) returns
 * `{ status: "ready" | "not_ready", error?, message?, issues?, requestId? }`
 * with a 503 on `not_ready`. A parallel, separate piece of work is adding a
 * three-way `"ready" | "degraded" | "not_ready"` status (200 for
 * ready/degraded, 503 for not_ready) for a dependency-level breakdown. That
 * work is unmerged, so its exact final shape is unknown here — this is a
 * best-guess, tolerant mapping, not a byte-for-byte match to what the
 * backend ultimately ships:
 *   - "ready" / "ok"        -> "ok"          (fully operational)
 *   - "degraded"            -> "degraded"    (banner only; reads AND writes
 *                                             still work)
 *   - "not_ready" / "maintenance" / an unrecognized body on a 503
 *                           -> "maintenance" (banner + writes disabled;
 *                                             reads keep working)
 * Anything else (network error, timeout, unparseable JSON, unexpected
 * shape on a 2xx) fails open to "ok" so a broken health check never itself
 * breaks the app.
 */
export type SystemStatus = "ok" | "degraded" | "maintenance";

export interface SystemStatusResponse {
  status: SystemStatus;
  message?: string;
}

interface BuildSplitResponse {
  xdr: string;
  metadata: {
    networkPassphrase: string;
    contractId: string;
    operation?: string;
  };
}

export interface ListProjectsParams {
  start?: number;
  limit?: number;
  search?: string;
  type?: string;
}

/** One payout record from `GET /transactions/history` (#1752). */
export interface TransactionHistoryRecord {
  id: string;
  roundId: string;
  recipient: string;
  /** Exact amount as a decimal string; never converted to a float. */
  amount: string;
  token: string;
  /** Unix seconds. */
  timestamp: number;
  txHash: string;
  status: "pending" | "completed" | "failed";
}

export interface TransactionHistoryQuery {
  walletAddress?: string;
  /** Unix seconds, inclusive. */
  startDate?: number;
  /** Unix seconds, inclusive. */
  endDate?: number;
  status?: "pending" | "completed" | "failed";
  limit?: number;
  cursor?: string;
}

export interface TransactionHistoryPage {
  transactions: TransactionHistoryRecord[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface WithdrawUnallocatedPayload {
  admin: string;
  token: string;
  to: string;
  amount: number;
}

export interface WithdrawUnallocatedResponse extends BuildSplitResponse {
  metadata: BuildSplitResponse["metadata"] & {
    auditContext: {
      token: string;
      destination: string;
      amount: number;
      initiatedAt: string;
    };
  };
}

// ── Project lifecycle (#1728–#1731) ───────────────────────────────────────────

export interface ProjectActivityItem {
  id: string;
  projectId: string;
  actor: string;
  action: string;
  source: "off_chain";
  occurredAt: string;
  summary: string;
  changes: Record<string, unknown> | null;
}

export interface ProjectActivityPage {
  items: ProjectActivityItem[];
  nextCursor: string | null;
}

export interface ProjectArchivalEvent {
  id: string;
  archivedBy: string;
  archivedAt: string;
  reason: string | null;
  restoredBy: string | null;
  restoredAt: string | null;
}

export interface ProjectArchivalState {
  projectId: string;
  archived: boolean;
  archivedAt: string | null;
  archivedBy: string | null;
  reason: string | null;
  blockedActions: string[];
  allowedActions: string[] | null;
  canArchive: boolean;
  canRestore: boolean;
  events: ProjectArchivalEvent[];
}

export interface ProjectFinancialSnapshot {
  projectId: string;
  hasDeposits: boolean;
  hasDistributions: boolean;
  hasClaims: boolean;
  transactionCount: number;
  totalVolumeStroops?: string;
  outstandingBalanceStroops?: string;
  pendingActivityCount?: number;
}

export interface ProjectDeletionPreview {
  projectId: string;
  snapshot: ProjectFinancialSnapshot;
  blockers: string[];
  blocked: boolean;
  mode: "hard" | "soft" | null;
  reason: string;
  requiresConfirmation: boolean;
  confirmationPhrase: string;
}

export interface ProjectDeletionDecision {
  allowed: boolean;
  mode: "hard" | "soft" | null;
  reason: string;
  requiresConfirmation: boolean;
  confirmationPhrase: string;
}

export interface ProjectDeletionResult {
  success: boolean;
  role?: string;
  decision: ProjectDeletionDecision;
}

export interface ProjectExpirationState {
  projectId: string;
  createdAt: string;
  expiresAt: string | null;
}

export class ApiClient {
  private baseUrl: string;
  private defaultTimeout: number;

  constructor(baseUrl?: string, timeout?: number) {
    this.baseUrl = baseUrl ?? getEnv().NEXT_PUBLIC_API_BASE_URL;
    this.defaultTimeout = timeout ?? 30_000;
  }

  private toApiError(
    status: number,
    payload: unknown,
    fallback: string,
  ): ApiError {
    let message = `${fallback} (status ${status})`;
    let code: string | undefined;

    if (payload && typeof payload === "object") {
      const p = payload as Record<string, unknown>;
      if (typeof p.message === "string" && p.message.trim()) {
        message = p.message;
      }
      if (typeof p.error === "string" && p.error.trim()) {
        code = p.error;
      } else if (typeof p.code === "string" && p.code.trim()) {
        code = p.code;
      }
    }

    return new ApiError(status, message, code, payload ?? undefined);
  }

  /**
   * Determines whether a failed request should be retried.
   * 4xx client errors (except 429 Too Many Requests) are not retried —
   * they indicate a bad request that will not succeed on retry.
   */
  private shouldRetry(err: unknown): boolean {
    if (err instanceof ApiError) {
      // Retry on 429 (rate limit) and all 5xx server errors
      return err.status === 429 || err.isServerError;
    }
    if (err instanceof Error && /timed out/i.test(err.message)) {
      return false;
    }
    // Retry on transient network errors.
    return true;
  }

  private async requestJson<T>(
    path: string,
    fallbackMessage: string,
    init?: RequestInit & { timeout?: number; idempotent?: boolean; auth?: boolean },
  ): Promise<T> {
    // Only known-idempotent requests are retried; a lost response to a
    // mutation must not be replayed behind the user's back.
    const retryable = isIdempotentRequest(init);
    try {
      return await withRetry(
        async () => {
          const timeout = init?.timeout ?? this.defaultTimeout;
          const { timeout: _timeout, idempotent: _idempotent, auth, ...fetchInit } = init ?? {};
          if (auth) {
            // Authenticated routes send the wallet session's bearer token.
            const session = getSession();
            const headers = new Headers(fetchInit.headers);
            if (session) headers.set("Authorization", `Bearer ${session.token}`);
            fetchInit.headers = Object.fromEntries(headers.entries());
          }
          const controller = new AbortController();
          let timeoutId: ReturnType<typeof setTimeout> | undefined;

          try {
            const timeoutError = new Error(`Request timed out after ${timeout}ms: ${path}`);
            const response = await Promise.race([
              fetch(`${this.baseUrl}${path}`, {
                ...fetchInit,
                signal: controller.signal,
              }),
              new Promise<never>((_, reject) => {
                timeoutId = setTimeout(() => {
                  controller.abort();
                  reject(timeoutError);
                }, timeout);
              }),
            ]);

            const body = (await response.json().catch(() => null)) as unknown;
            if (!response.ok) {
              // An expired or revoked token is useless; drop it so the UI asks
              // the wallet to sign in again instead of retrying with it.
              if (auth && response.status === 401) clearSession();
              throw this.toApiError(response.status, body, fallbackMessage);
            }
            return body as T;
          } catch (err) {
            if (err instanceof DOMException && err.name === "AbortError") {
              throw new Error(`Request timed out after ${timeout}ms: ${path}`, { cause: err });
            }
            throw err;
          } finally {
            if (timeoutId) clearTimeout(timeoutId);
          }
        },
        retryable ? 3 : 1,
        500,
        (err) => retryable && this.shouldRetry(err),
      );
    } catch (err) {
      if (err instanceof Error) {
        Sentry.captureException(err, {
          tags: {
            section: "api-client",
            path,
            ...(err instanceof ApiError
              ? { httpStatus: String(err.status), errorCode: err.code ?? "unknown" }
              : {}),
          },
          extra: {
            fallbackMessage,
            init,
          },
        });
      }
      throw err;
    }
  }

  /**
   * `idempotencyKey` (#1266) is sent as `Idempotency-Key`. Reusing it for a
   * retry of the same payload makes the backend replay the original response
   * instead of building again, which also makes the automatic 5xx retries in
   * `requestJson` safe. A different payload with the same key gets a 409
   * `idempotency_key_conflict`.
   */
  async buildCreateSplitXdr(
    payload: CreateSplitPayload,
    options: { idempotencyKey?: string } = {},
  ): Promise<BuildSplitResponse> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
    return this.requestJson<BuildSplitResponse>(
      "/splits",
      "Failed to build split transaction",
      {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      },
    );
  }

  async buildDistributeXdr(
    projectId: string,
    sourceAddress: string,
  ): Promise<BuildSplitResponse> {
    return this.requestJson<BuildSplitResponse>(
      `/splits/${encodeURIComponent(projectId)}/distribute`,
      "Failed to build distribution transaction",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sourceAddress }),
      },
    );
  }

  async recordPayoutAttempt(payload: PayoutAttemptMetadata): Promise<PayoutRecoveryStatus> {
    return this.requestJson<PayoutRecoveryStatus>(
      "/transactions/recovery/attempts",
      "Failed to save payout recovery metadata",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        idempotent: true,
        auth: true,
      },
    );
  }

  async getPayoutRecoveryStatus(txHash: string): Promise<PayoutRecoveryStatus> {
    return this.requestJson<PayoutRecoveryStatus>(
      `/transactions/recovery/attempts/${encodeURIComponent(txHash)}`,
      "Failed to check payout recovery status",
      { auth: true },
    );
  }

  // ── Wallet sign-in and account settings (#1719) ────────────────────────────

  async requestWalletChallenge(walletAddress: string): Promise<WalletChallenge> {
    return this.requestJson<WalletChallenge>("/auth/wallet/challenge", "Failed to start wallet sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ walletAddress }),
    });
  }

  async verifyWalletChallenge(input: {
    walletAddress: string;
    challengeId: string;
    signature: string;
  }): Promise<AccountProfile & { token: string }> {
    return this.requestJson<AccountProfile & { token: string }>(
      "/auth/wallet/verify",
      "Failed to verify wallet sign-in",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
    );
  }

  async getAccountProfile(): Promise<AccountProfile> {
    return this.requestJson<AccountProfile>("/users/me", "Failed to load account settings", {
      auth: true,
    });
  }

  async updateAccountProfile(update: { alias: string }): Promise<AccountProfile> {
    return this.requestJson<AccountProfile>("/users/me", "Failed to save account settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(update),
      auth: true,
    });
  }

  async requestEmailChange(newEmail: string): Promise<{ success: boolean }> {
    return this.requestJson<{ success: boolean }>(
      "/auth/email-change/request",
      "Failed to request email change",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newEmail }),
        auth: true,
      },
    );
  }

  /** Completes the two-step email change; no bearer token — the link proves control. */
  async confirmEmailChange(token: string): Promise<{ success: boolean; email?: string }> {
    return this.requestJson<{ success: boolean; email?: string }>(
      "/auth/email-change/confirm",
      "Failed to confirm email change",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      },
    );
  }

  async getNotificationPreferences(): Promise<NotificationPreferences> {
    return this.requestJson<NotificationPreferences>(
      "/notifications/preferences",
      "Failed to load notification preferences",
      { auth: true },
    );
  }

  async updateNotificationPreferences(
    preferences: NotificationPreference[],
  ): Promise<NotificationPreferences> {
    return this.requestJson<NotificationPreferences>(
      "/notifications/preferences",
      "Failed to save notification preferences",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preferences }),
        auth: true,
      },
    );
  }

  async buildLockProjectXdr(
    projectId: string,
    owner: string,
  ): Promise<BuildSplitResponse> {
    return this.requestJson<BuildSplitResponse>(
      `/splits/${encodeURIComponent(projectId)}/lock`,
      "Failed to build lock transaction",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner }),
      },
    );
  }

  async buildDepositXdr(
    projectId: string,
    from: string,
    amount: number,
  ): Promise<BuildSplitResponse> {
    return this.requestJson<BuildSplitResponse>(
      `/splits/${encodeURIComponent(projectId)}/deposit`,
      "Failed to build deposit transaction",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ from, amount }),
      },
    );
  }

  async buildUpdateMetadataXdr(
    projectId: string,
    owner: string,
    title: string,
    projectType: string,
  ): Promise<BuildSplitResponse> {
    return this.requestJson<BuildSplitResponse>(
      `/splits/${encodeURIComponent(projectId)}/metadata`,
      "Failed to build metadata update transaction",
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner, title, projectType }),
      },
    );
  }

  async buildUpdateCollaboratorsXdr(
    projectId: string,
    owner: string,
    collaborators: Array<Collaborator>,
  ): Promise<BuildSplitResponse> {
    return this.requestJson<BuildSplitResponse>(
      `/splits/${encodeURIComponent(projectId)}/collaborators`,
      "Failed to build collaborators update transaction",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ owner, collaborators }),
      },
    );
  }

  async buildAllowTokenXdr(
    admin: string,
    token: string,
  ): Promise<BuildSplitResponse> {
    return this.requestJson<BuildSplitResponse>(
      "/splits/admin/allow-token",
      "Failed to build allow token transaction",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ admin, token }),
      },
    );
  }

  async buildDisallowTokenXdr(
    admin: string,
    token: string,
  ): Promise<BuildSplitResponse> {
    return this.requestJson<BuildSplitResponse>(
      "/splits/admin/disallow-token",
      "Failed to build disallow token transaction",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ admin, token }),
      },
    );
  }

  async buildPauseDistributionsXdr(
    admin: string,
  ): Promise<BuildSplitResponse> {
    return this.requestJson<BuildSplitResponse>(
      "/splits/admin/pause-distributions",
      "Failed to build pause transaction",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ admin }),
      },
    );
  }

  async buildUnpauseDistributionsXdr(
    admin: string,
  ): Promise<BuildSplitResponse> {
    return this.requestJson<BuildSplitResponse>(
      "/splits/admin/unpause-distributions",
      "Failed to build unpause transaction",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ admin }),
      },
    );
  }

  async buildWithdrawUnallocatedXdr(
    payload: WithdrawUnallocatedPayload,
  ): Promise<WithdrawUnallocatedResponse> {
    return this.requestJson<WithdrawUnallocatedResponse>(
      "/splits/admin/withdraw-unallocated",
      "Failed to build withdraw unallocated transaction",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
    );
  }

  // ── Project lifecycle (#1728–#1731) ───────────────────────────────────────
  // Every request identifies the wallet via `X-Stellar-Address`; the backend
  // resolves roles from stored project state, never from the body.

  private walletHeaders(address: string, json = false): Record<string, string> {
    const headers: Record<string, string> = { "X-Stellar-Address": address };
    if (json) headers["Content-Type"] = "application/json";
    return headers;
  }

  async getProjectActivity(
    projectId: string,
    requester: string,
    options: { cursor?: string | null; limit?: number } = {},
  ): Promise<ProjectActivityPage> {
    const query = new URLSearchParams();
    if (options.cursor) query.set("cursor", options.cursor);
    if (options.limit) query.set("limit", String(options.limit));
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return this.requestJson<ProjectActivityPage>(
      `/splits/${encodeURIComponent(projectId)}/activity${suffix}`,
      "Failed to fetch project activity",
      { headers: this.walletHeaders(requester) },
    );
  }

  async getProjectArchival(projectId: string, requester: string): Promise<ProjectArchivalState> {
    return this.requestJson<ProjectArchivalState>(
      `/splits/${encodeURIComponent(projectId)}/archival`,
      "Failed to fetch archival status",
      { headers: this.walletHeaders(requester) },
    );
  }

  async archiveProject(
    projectId: string,
    requester: string,
    reason?: string,
  ): Promise<ProjectArchivalState> {
    return this.requestJson<ProjectArchivalState>(
      `/splits/${encodeURIComponent(projectId)}/archive`,
      "Failed to archive project",
      {
        method: "POST",
        headers: this.walletHeaders(requester, true),
        body: JSON.stringify(reason ? { reason } : {}),
      },
    );
  }

  async restoreProject(projectId: string, requester: string): Promise<ProjectArchivalState> {
    return this.requestJson<ProjectArchivalState>(
      `/splits/${encodeURIComponent(projectId)}/restore`,
      "Failed to restore project",
      {
        method: "POST",
        headers: this.walletHeaders(requester, true),
        body: JSON.stringify({}),
      },
    );
  }

  async getProjectDeletionDecision(
    projectId: string,
    requester: string,
  ): Promise<{ role?: string; decision: ProjectDeletionPreview }> {
    return this.requestJson<{ role?: string; decision: ProjectDeletionPreview }>(
      `/collaboration/projects/${encodeURIComponent(projectId)}/deletion-decision`,
      "Failed to load deletion decision",
      { headers: this.walletHeaders(requester) },
    );
  }

  async deleteProject(
    projectId: string,
    requester: string,
    confirmationText: string,
  ): Promise<ProjectDeletionResult> {
    return this.requestJson<ProjectDeletionResult>(
      `/collaboration/projects/${encodeURIComponent(projectId)}/delete`,
      "Failed to delete project",
      {
        method: "POST",
        headers: this.walletHeaders(requester, true),
        body: JSON.stringify({ confirmed: true, confirmationText }),
      },
    );
  }

  async updateProjectExpiration(
    projectId: string,
    owner: string,
    expiresAt: string | null,
  ): Promise<ProjectExpirationState> {
    return this.requestJson<ProjectExpirationState>(
      `/splits/${encodeURIComponent(projectId)}/expiration`,
      "Failed to update project expiration",
      {
        method: "PATCH",
        headers: this.walletHeaders(owner, true),
        body: JSON.stringify({ owner, expiresAt }),
      },
    );
  }

  async getSplit(projectId: string): Promise<SplitProject> {
    const raw = await this.requestJson<Record<string, unknown>>(
      `/splits/${encodeURIComponent(projectId)}`,
      "Failed to fetch split project",
    );
    return mapProjectToCamelCase(raw);
  }

  /**
   * Fetches every project by paging through `GET /splits`. The backend caps
   * `limit` at 100 and defaults it to 10, so a single unparameterised call
   * would silently drop projects.
   */
  async getAllSplits(): Promise<SplitProject[]> {
    const pageSize = 100;
    const maxPages = 20;
    const all: SplitProject[] = [];
    for (let page = 0; page < maxPages; page++) {
      const batch = await this.listProjects({ start: page * pageSize, limit: pageSize });
      all.push(...batch);
      if (batch.length < pageSize) break;
    }
    return all;
  }

  async listProjects(
    params?: ListProjectsParams,
  ): Promise<SplitProject[]> {
    const query = new URLSearchParams();
    if (params?.start !== undefined) query.set("start", String(params.start));
    if (params?.limit !== undefined) query.set("limit", String(params.limit));
    if (params?.search !== undefined && params.search) query.set("search", params.search);
    if (params?.type !== undefined && params.type) query.set("type", params.type);
    const suffix = query.toString() ? `?${query.toString()}` : "";
    const body = await this.requestJson<unknown>(
      `/splits${suffix}`,
      "Failed to fetch projects",
    );
    return unwrapProjectList(body).map(mapProjectToCamelCase);
  }

  async getTransactionHistory(params: TransactionHistoryQuery = {}): Promise<TransactionHistoryPage> {
    const query = new URLSearchParams();
    if (params.walletAddress) query.set("walletAddress", params.walletAddress);
    if (params.startDate !== undefined) query.set("startDate", String(params.startDate));
    if (params.endDate !== undefined) query.set("endDate", String(params.endDate));
    if (params.status) query.set("status", params.status);
    if (params.limit !== undefined) query.set("limit", String(params.limit));
    if (params.cursor) query.set("cursor", params.cursor);
    const suffix = query.toString() ? `?${query.toString()}` : "";
    return this.requestJson<TransactionHistoryPage>(
      `/transactions/history${suffix}`,
      "Failed to fetch transaction history",
    );
  }

  async getClaimable(
    projectId: string,
    address: string,
  ): Promise<ClaimableInfo> {
    // The backend wraps the contract's `get_claimable` struct under a
    // `claimable` key, in the contract's own snake_case (#1848): flatten it
    // here so every caller sees one typed, camelCased shape.
    const body = await this.requestJson<{
      claimable?: {
        claimed?: string | number;
        distribution_round?: number;
        last_claim_amount?: string | number;
      };
    }>(
      `/splits/${encodeURIComponent(projectId)}/claimable/${encodeURIComponent(address)}`,
      "Failed to fetch claimable info",
    );
    const claimable = body?.claimable ?? {};
    return {
      claimed: claimable.claimed ?? 0,
      distributionRound: claimable.distribution_round ?? 0,
      lastClaimAmount: claimable.last_claim_amount ?? 0,
    };
  }

  /** Builds the unsigned XDR for the collaborator's own self-service `claim` (#1847). */
  async buildClaimXdr(
    projectId: string,
    claimer: string,
  ): Promise<BuildSplitResponse> {
    return this.requestJson<BuildSplitResponse>(
      `/splits/${encodeURIComponent(projectId)}/claim`,
      "Failed to build claim transaction",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ claimer }),
      },
    );
  }

  /**
   * Reads a token contract's decimal precision straight from its own
   * `decimals()` interface call (#1851) — never inferred from a symbol or
   * typed input. Throws (never defaults) when the read fails.
   */
  async getTokenDecimals(token: string): Promise<number> {
    const body = await this.requestJson<{ token: string; decimals: number }>(
      `/splits/token-metadata/${encodeURIComponent(token)}`,
      "Failed to read token precision",
    );
    return body.decimals;
  }

  async getProjectHistory(
    projectId: string,
    cursor?: string,
  ): Promise<ProjectHistoryResponse> {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    return this.requestJson<ProjectHistoryResponse>(
      `/splits/${encodeURIComponent(projectId)}/history${query}`,
      "Failed to fetch project history",
    );
  }

  async getTokenAllowlist(
    start = 0,
    limit = 100,
  ): Promise<TokenAllowlistState> {
    // The backend reports the total as `count` (AdminAllowlistResponseSchema).
    const body = await this.requestJson<{
      admin: string | null;
      count?: number;
      allowedTokenCount?: number;
      tokens?: string[];
    }>(
      `/splits/admin/allowlist?start=${start}&limit=${limit}`,
      "Failed to fetch token allowlist",
    );
    const tokens = Array.isArray(body?.tokens) ? body.tokens : [];
    return {
      admin: body?.admin ?? null,
      allowedTokenCount: body?.count ?? body?.allowedTokenCount ?? tokens.length,
      tokens,
      start,
      limit,
    };
  }

  async getAdminStatus(): Promise<AdminStatusState> {
    return this.requestJson<AdminStatusState>(
      "/splits/admin/status",
      "Failed to fetch admin status",
    );
  }

  async isTokenAllowed(
    token: string,
  ): Promise<{ token: string; isAllowed: boolean }> {
    return this.requestJson<{ token: string; isAllowed: boolean }>(
      `/splits/admin/is-token-allowed?token=${encodeURIComponent(token)}`,
      "Failed to check token allowlist status",
    );
  }

  async getAdminTokenCount(): Promise<{ count: number }> {
    return this.requestJson<{ count: number }>(
      "/splits/admin/token-count",
      "Failed to fetch allowed token count",
    );
  }

  async getUnallocatedBalance(
    token: string,
  ): Promise<UnallocatedBalanceState> {
    return this.requestJson<UnallocatedBalanceState>(
      `/splits/admin/unallocated?token=${encodeURIComponent(token)}`,
      "Failed to fetch unallocated balance",
    );
  }

  async getIdempotencyStats(): Promise<IdempotencyStats> {
    const raw = await this.requestJson<Record<string, unknown>>(
      "/ops/status",
      "Failed to fetch idempotency stats",
    );
    const idempotency = raw.idempotency as Record<string, unknown> | undefined;
    return {
      conflictsTotal: typeof idempotency?.conflictsTotal === "number" ? idempotency.conflictsTotal : 0,
      replaysTotal: typeof idempotency?.replaysTotal === "number" ? idempotency.replaysTotal : 0,
    };
  }

  /**
   * Fetches the backend's health/status endpoint and maps it to the
   * frontend's simplified `SystemStatus`. Never throws — a network error,
   * timeout, or unparseable response resolves to `{ status: "ok" }` (fail
   * open) rather than surfacing a fake maintenance banner because the
   * health check itself is broken. See `SystemStatusResponse` above for the
   * assumed backend contract this maps from.
   */
  async getSystemStatus(): Promise<SystemStatusResponse> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5_000);
    try {
      const response = await fetch(`${this.baseUrl}/health`, {
        signal: controller.signal,
      });
      const body = (await response.json().catch(() => null)) as unknown;
      return normalizeSystemStatus(body, response.status);
    } catch {
      // Network error, timeout, or abort — fail open rather than block the app.
      return { status: "ok" };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  // ── Ownership transfer ──────────────────────────────────────────────────────

  /**
   * Transfers project ownership (`POST /collaboration/projects/:id/transfer-ownership`).
   * The backend authorizes against `X-Stellar-Address` and its own owner
   * record, so the caller's view of who owns the project is never trusted.
   * Not retried: a lost response must not replay an irreversible action.
   */
  async transferProjectOwnership(
    projectId: string,
    newOwner: string,
    requesterAddress: string,
  ): Promise<OwnershipTransferResponse> {
    return this.requestJson<OwnershipTransferResponse>(
      `/collaboration/projects/${encodeURIComponent(projectId)}/transfer-ownership`,
      "Failed to transfer project ownership",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Stellar-Address": requesterAddress,
        },
        body: JSON.stringify({ newOwner }),
      },
    );
  }

  // ── Account email flows ─────────────────────────────────────────────────────

  /** Always resolves the same way for known and unknown emails (202). */
  async requestPasswordReset(email: string, resetUrlBase?: string): Promise<{ success: boolean }> {
    return this.requestJson<{ success: boolean }>(
      "/auth/password-reset/request",
      "Failed to request a password reset",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(resetUrlBase ? { email, resetUrlBase } : { email }),
      },
    );
  }

  async confirmPasswordReset(token: string, newPassword: string): Promise<PasswordResetConfirmResponse> {
    return this.requestJson<PasswordResetConfirmResponse>(
      "/auth/password-reset/confirm",
      "Failed to reset password",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, newPassword }),
      },
    );
  }

  /** Same response whether or not the email is registered; 429 while cooling down. */
  async resendEmailVerification(
    email: string,
    verifyUrlBase?: string,
  ): Promise<{ success: boolean; retryAfterSeconds?: number }> {
    return this.requestJson<{ success: boolean; retryAfterSeconds?: number }>(
      "/auth/email-verification/resend",
      "Failed to send verification email",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(verifyUrlBase ? { email, verifyUrlBase } : { email }),
      },
    );
  }

  async confirmEmailVerification(token: string): Promise<{ success: boolean; email?: string }> {
    return this.requestJson<{ success: boolean; email?: string }>(
      "/auth/email-verification/confirm",
      "Failed to verify email",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      },
    );
  }
}

export interface OwnershipTransferRecord {
  id: string;
  projectId: string;
  fromOwner: string;
  toOwner: string;
  authorizedBy: string;
  transferredAt: string;
}

export interface OwnershipAuditEntry {
  action: "ownership.transferred";
  projectId: string;
  fromOwner: string;
  toOwner: string;
  authorizedBy: string;
  at: string;
}

export interface OwnershipTransferResponse {
  transfer: OwnershipTransferRecord;
  isNewOwner: boolean;
  audit: OwnershipAuditEntry[];
}

export interface PasswordResetConfirmResponse {
  success: boolean;
  email?: string;
  sessionsRevoked?: boolean;
}

/**
 * Maps a raw `/health` response body (of whichever shape the backend
 * happens to send) to the frontend's simplified `SystemStatus`. Tolerant of
 * a missing/unexpected shape — falls open to "ok" unless the HTTP status
 * itself signals an outage (503).
 */
function normalizeSystemStatus(
  body: unknown,
  httpStatus: number,
): SystemStatusResponse {
  if (!body || typeof body !== "object") {
    return httpStatus === 503 ? { status: "maintenance" } : { status: "ok" };
  }

  const b = body as Record<string, unknown>;
  const rawStatus =
    typeof b.status === "string" ? b.status.toLowerCase() : "";
  const message = typeof b.message === "string" ? b.message : undefined;

  if (rawStatus === "ready" || rawStatus === "ok") {
    return { status: "ok", message };
  }
  if (rawStatus === "degraded") {
    return { status: "degraded", message };
  }
  if (rawStatus === "not_ready" || rawStatus === "maintenance") {
    return { status: "maintenance", message };
  }

  // Unrecognized status string: defer to the HTTP status code.
  return httpStatus === 503
    ? { status: "maintenance", message }
    : { status: "ok", message };
}

function stringFrom(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function numberFrom(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function booleanFrom(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}
/**
 * `GET /splits` responds with `{ projects, total, nextCursor }`. A bare array
 * is still accepted so older backends keep working.
 */
export function unwrapProjectList(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) return body as Record<string, unknown>[];
  if (body && typeof body === "object" && Array.isArray((body as { projects?: unknown }).projects)) {
    return (body as { projects: Record<string, unknown>[] }).projects;
  }
  throw new ApiError(502, "Unexpected response shape from /splits.", "invalid_response");
}

function mapProjectToCamelCase(p: Record<string, unknown>): SplitProject {
  const collaborators = Array.isArray(p.collaborators)
    ? (p.collaborators as Record<string, unknown>[])
    : [];

  return {
    projectId: stringFrom(p.projectId ?? p.project_id),
    title: stringFrom(p.title),
    projectType: stringFrom(p.projectType ?? p.project_type),
    token: stringFrom(p.token),
    owner: stringFrom(p.owner),
    locked: booleanFrom(p.locked),
    balance: stringFrom(p.balance, "0"),
    totalDistributed: stringFrom(p.totalDistributed ?? p.total_distributed, "0"),
    distributionRound: numberFrom(p.distributionRound ?? p.distribution_round),
    // Off-chain lifecycle metadata. `undefined` means the backend could not
    // report it (e.g. database outage); `null` means "none".
    ...(p.expiresAt === null || typeof p.expiresAt === "string"
      ? { expiresAt: p.expiresAt as string | null }
      : {}),
    ...(typeof p.archived === "boolean"
      ? {
          archived: p.archived,
          archivedAt: typeof p.archivedAt === "string" ? p.archivedAt : null,
        }
      : {}),
    collaborators: collaborators.map((c) => ({
      address: stringFrom(c.address),
      alias: stringFrom(c.alias),
      basisPoints: numberFrom(c.basisPoints ?? c.basis_points),
    })),
    participantPaymentStatuses: Array.isArray(p.participantPaymentStatuses)
      ? (p.participantPaymentStatuses as Record<string, unknown>[]).flatMap((status) => {
          const state = status.status;
          if (
            state !== "paid" &&
            state !== "pending" &&
            state !== "failed" &&
            state !== "unpaid"
          ) {
            return [];
          }
          const item: ParticipantPaymentStatus = {
            address: stringFrom(status.address),
            alias: typeof status.alias === "string" ? status.alias : null,
            basisPoints: numberFrom(status.basisPoints),
            status: state as ParticipantPaymentState,
            roundId: typeof status.roundId === "string" ? status.roundId : null,
            lastUpdated: numberFrom(status.lastUpdated, NaN),
          };
          return [{
            ...item,
            lastUpdated: Number.isFinite(item.lastUpdated) ? item.lastUpdated : null,
          }];
        })
      : p.participantPaymentStatuses === null
        ? null
        : undefined,
  };
}
