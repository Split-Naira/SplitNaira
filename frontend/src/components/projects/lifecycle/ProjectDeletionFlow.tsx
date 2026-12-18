"use client";

import { useState } from "react";
import { ApiError, type ProjectDeletionDecision, type ProjectDeletionPreview } from "@/lib/api-client";
import { sanitizeText } from "@/lib/security";
import {
  describeLifecycleError,
  getDefaultLifecycleClient,
  type LifecycleClient,
} from "./lifecycle-client";

interface ProjectDeletionFlowProps {
  projectId: string;
  walletAddress: string | null;
  /** UI hint only; the backend resolves the role from stored project state. */
  isOwner: boolean;
  /** Called only after the server confirms the deletion. */
  onDeleted?: (decision: ProjectDeletionDecision) => void;
  client?: LifecycleClient;
}

type Phase = "idle" | "loading" | "review" | "submitting" | "done";

function readRefusal(error: unknown): ProjectDeletionDecision | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const body = error.body as { decision?: ProjectDeletionDecision } | undefined;
  return body?.decision ?? null;
}

/**
 * Project deletion decision flow (#1728).
 *
 * Everything shown here comes from the server: the financial snapshot, the
 * blocking reasons, the deletion mode and the confirmation phrase. The client
 * never computes its own snapshot, cannot submit while the server reports a
 * blocker, and only unlocks the submit button when the typed phrase matches
 * the server's phrase exactly. A refusal or failure leaves the project view
 * untouched.
 */
export function ProjectDeletionFlow({
  projectId,
  walletAddress,
  isOwner,
  onDeleted,
  client = getDefaultLifecycleClient(),
}: ProjectDeletionFlowProps) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [preview, setPreview] = useState<ProjectDeletionPreview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<ProjectDeletionDecision | null>(null);
  const [typed, setTyped] = useState("");
  const [result, setResult] = useState<ProjectDeletionDecision | null>(null);

  if (!isOwner || !walletAddress) return null;

  const loadDecision = async () => {
    setPhase("loading");
    setLoadError(null);
    setSubmitError(null);
    setRefusal(null);
    setTyped("");
    try {
      const response = await client.getProjectDeletionDecision(projectId, walletAddress);
      setPreview(response.decision);
      setPhase("review");
    } catch (error) {
      setPreview(null);
      setLoadError(describeLifecycleError(error, "Could not load the deletion decision."));
      setPhase("idle");
    }
  };

  const cancel = () => {
    setPhase("idle");
    setPreview(null);
    setTyped("");
    setSubmitError(null);
    setRefusal(null);
  };

  const phrase = preview?.confirmationPhrase ?? "";
  const phraseMatches = !preview?.requiresConfirmation || typed === phrase;
  const canSubmit = Boolean(preview) && !preview?.blocked && phraseMatches && phase === "review";

  const submit = async () => {
    if (!preview || preview.blocked || !phraseMatches) return;
    setPhase("submitting");
    setSubmitError(null);
    setRefusal(null);
    try {
      const response = await client.deleteProject(projectId, walletAddress, typed);
      setResult(response.decision);
      setPhase("done");
      onDeleted?.(response.decision);
    } catch (error) {
      const decision = readRefusal(error);
      if (decision) setRefusal(decision);
      setSubmitError(describeLifecycleError(error, "The project could not be deleted."));
      setPhase("review");
    }
  };

  const snapshot = preview?.snapshot;

  return (
    <section
      aria-labelledby={`deletion-heading-${projectId}`}
      className="rounded-2xl border border-red-400/20 bg-red-500/5 p-5 space-y-4"
      data-testid="project-deletion-flow"
    >
      <h3 id={`deletion-heading-${projectId}`} className="text-xs font-bold uppercase tracking-[0.2em] text-red-300">
        Delete Project
      </h3>

      {phase === "done" && result ? (
        <p role="status" className="text-sm text-ink">
          {result.mode === "soft"
            ? "The project was soft-deleted. Its financial audit trail is retained."
            : "The project was deleted."}
        </p>
      ) : phase === "idle" || phase === "loading" ? (
        <>
          <p className="text-[11px] text-muted">
            The server checks balances and pending activity before deletion is allowed.
          </p>
          {loadError && (
            <p role="alert" className="text-[11px] text-red-300">
              {loadError}
            </p>
          )}
          <button
            type="button"
            onClick={() => void loadDecision()}
            disabled={phase === "loading"}
            className="premium-button rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-2 text-[10px] font-bold uppercase tracking-widest text-red-300 disabled:opacity-40"
          >
            {phase === "loading" ? "Checking…" : loadError ? "Retry deletion check" : "Review deletion"}
          </button>
        </>
      ) : preview ? (
        <div className="space-y-4">
          {snapshot && (
            <dl className="grid grid-cols-2 gap-2 text-[11px]" data-testid="deletion-snapshot">
              <dt className="text-muted">Outstanding balance</dt>
              <dd className="text-ink text-right">
                {snapshot.outstandingBalanceStroops !== undefined
                  ? `${Number(snapshot.outstandingBalanceStroops).toLocaleString()} stroops`
                  : "Not reported"}
              </dd>
              <dt className="text-muted">Pending activity</dt>
              <dd className="text-ink text-right">
                {snapshot.pendingActivityCount !== undefined ? snapshot.pendingActivityCount : "Not reported"}
              </dd>
              <dt className="text-muted">Recorded transactions</dt>
              <dd className="text-ink text-right">{snapshot.transactionCount}</dd>
              <dt className="text-muted">Financial history</dt>
              <dd className="text-ink text-right">
                {[
                  snapshot.hasDeposits && "deposits",
                  snapshot.hasDistributions && "distributions",
                  snapshot.hasClaims && "claims",
                ]
                  .filter(Boolean)
                  .join(", ") || "none"}
              </dd>
            </dl>
          )}

          <p className="text-[11px] text-muted">{sanitizeText(preview.reason)}</p>

          {preview.blocked ? (
            <div role="alert" className="space-y-1" data-testid="deletion-blockers">
              <p className="text-[11px] font-bold text-red-300">Deletion is blocked:</p>
              <ul className="list-disc pl-5 text-[11px] text-red-200">
                {preview.blockers.map((blocker) => (
                  <li key={blocker}>{sanitizeText(blocker)}</li>
                ))}
              </ul>
            </div>
          ) : (
            preview.requiresConfirmation && (
              <label className="block space-y-1 text-[11px] text-muted" htmlFor={`deletion-confirm-${projectId}`}>
                <span>
                  Type <strong className="font-mono text-ink">{phrase}</strong> to confirm
                  {preview.mode === "soft" ? " soft deletion" : " permanent deletion"}.
                </span>
                <input
                  id={`deletion-confirm-${projectId}`}
                  value={typed}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => setTyped(event.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-white/5 px-3 py-2 font-mono text-sm text-ink"
                />
              </label>
            )
          )}

          {submitError && (
            <div role="alert" className="space-y-1">
              <p className="text-[11px] text-red-300">{submitError}</p>
              {refusal && <p className="text-[11px] text-red-200">{sanitizeText(refusal.reason)}</p>}
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => void submit()}
              disabled={!canSubmit}
              className="premium-button rounded-xl bg-red-500 px-4 py-2 text-[10px] font-bold uppercase tracking-widest text-white disabled:cursor-not-allowed disabled:opacity-30"
            >
              {phase === "submitting" ? "Deleting…" : "Delete project"}
            </button>
            <button
              type="button"
              onClick={() => void loadDecision()}
              disabled={phase === "submitting"}
              className="premium-button rounded-xl border border-white/10 px-4 py-2 text-[10px] font-bold uppercase tracking-widest text-muted"
            >
              Re-check
            </button>
            <button
              type="button"
              onClick={cancel}
              disabled={phase === "submitting"}
              className="premium-button rounded-xl border border-white/10 px-4 py-2 text-[10px] font-bold uppercase tracking-widest text-muted"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
