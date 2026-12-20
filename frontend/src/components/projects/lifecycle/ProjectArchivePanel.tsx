"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectArchivalState } from "@/lib/api-client";
import { sanitizeText } from "@/lib/security";
import {
  describeLifecycleError,
  getDefaultLifecycleClient,
  shortAddress,
  type LifecycleClient,
} from "./lifecycle-client";

const ACTION_LABELS: Record<string, string> = {
  fund: "Deposits",
  edit_collaborators: "Editing collaborators",
  distribute: "Distributions",
  cancel: "Cancelling the split",
  view: "Viewing project details",
  view_history: "Viewing payout and activity history",
  claim: "Claiming already-distributed funds",
};

const label = (action: string) => ACTION_LABELS[action] ?? action.replace(/_/g, " ");

interface ProjectArchivePanelProps {
  projectId: string;
  walletAddress: string | null;
  /** Reports the server's archival status so the parent can disable blocked actions. */
  onStatusChange?: (archived: boolean | null) => void;
  /** Called after a successful archive/restore so the parent can re-fetch lists. */
  onChanged?: () => Promise<void> | void;
  client?: LifecycleClient;
}

/**
 * Archived-state indicator and recovery actions (#1731). Archive/restore are
 * only offered when the backend says the requester may perform them, and the
 * displayed state is always the server's response — never emulated locally.
 */
export function ProjectArchivePanel({
  projectId,
  walletAddress,
  onStatusChange,
  onChanged,
  client = getDefaultLifecycleClient(),
}: ProjectArchivePanelProps) {
  const [state, setState] = useState<ProjectArchivalState | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [confirmingArchive, setConfirmingArchive] = useState(false);
  const requestKey = useRef(0);
  const statusCallback = useRef(onStatusChange);
  statusCallback.current = onStatusChange;

  const load = useCallback(async () => {
    if (!walletAddress) return;
    const key = ++requestKey.current;
    setLoading(true);
    setLoadError(null);
    try {
      const next = await client.getProjectArchival(projectId, walletAddress);
      if (key !== requestKey.current) return;
      setState(next);
      statusCallback.current?.(next.archived);
    } catch (error) {
      if (key !== requestKey.current) return;
      setLoadError(describeLifecycleError(error, "Could not load archival status."));
      statusCallback.current?.(null);
    } finally {
      if (key === requestKey.current) setLoading(false);
    }
  }, [client, projectId, walletAddress]);

  useEffect(() => {
    setState(null);
    void load();
  }, [load]);

  const runAction = async (action: "archive" | "restore") => {
    if (!walletAddress) return;
    setBusy(true);
    setActionError(null);
    try {
      const next =
        action === "archive"
          ? await client.archiveProject(projectId, walletAddress, reason.trim() || undefined)
          : await client.restoreProject(projectId, walletAddress);
      setState(next);
      statusCallback.current?.(next.archived);
      setConfirmingArchive(false);
      setReason("");
      await onChanged?.();
    } catch (error) {
      setActionError(
        describeLifecycleError(
          error,
          action === "archive" ? "Could not archive the project." : "Could not restore the project.",
        ),
      );
      // The server may have changed state under us (e.g. another tab
      // restored it); re-read instead of guessing.
      void load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-labelledby={`archive-heading-${projectId}`}
      className="rounded-2xl border border-white/5 bg-white/2 p-5 space-y-4"
      data-testid="project-archive-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id={`archive-heading-${projectId}`} className="text-xs font-bold uppercase tracking-[0.2em] text-muted">
          Archive Status
        </h3>
        {state && (
          <span
            data-testid="archive-status"
            className={
              state.archived
                ? "rounded-full border border-amber-400/30 bg-amber-400/10 px-3 py-1 text-[10px] font-bold uppercase tracking-widest text-amber-200"
                : "rounded-full border border-greenBright/30 bg-greenBright/10 px-3 py-1 text-[10px] font-bold uppercase tracking-widest text-greenBright"
            }
          >
            {state.archived ? "Archived" : "Active"}
          </span>
        )}
      </div>

      {!walletAddress && (
        <p className="text-[11px] text-muted">Connect a wallet that owns or collaborates on this project to see its archive status.</p>
      )}

      {loading && !state && <p className="text-[11px] text-muted">Loading archive status…</p>}

      {loadError && (
        <div role="alert" className="space-y-2">
          <p className="text-[11px] text-red-300">{loadError}</p>
          {state && <p className="text-[11px] text-amber-300">Showing the last known status; it may be stale.</p>}
          <button
            type="button"
            onClick={() => void load()}
            className="text-[10px] font-bold uppercase tracking-widest text-red-300 hover:text-red-200"
          >
            Retry
          </button>
        </div>
      )}

      {state?.archived && (
        <div className="space-y-2 text-xs">
          <p className="text-ink">
            Archived{state.archivedAt ? ` on ${new Date(state.archivedAt).toLocaleString()}` : ""}
            {state.archivedBy ? ` by ${shortAddress(state.archivedBy)}` : ""}.
          </p>
          {state.reason && <p className="text-muted">Reason: {sanitizeText(state.reason)}</p>}
          {state.blockedActions.length > 0 && (
            <p className="text-muted">
              Blocked while archived: {state.blockedActions.map(label).join(", ")}.
            </p>
          )}
          {state.allowedActions && state.allowedActions.length > 0 && (
            <p className="text-muted">
              Still available: {state.allowedActions.map(label).join(", ")}. Payout history and financial records stay visible.
            </p>
          )}
        </div>
      )}

      {actionError && (
        <p role="alert" className="text-[11px] text-red-300">
          {actionError}
        </p>
      )}

      {state?.canRestore && (
        <button
          type="button"
          onClick={() => void runAction("restore")}
          disabled={busy}
          className="premium-button rounded-xl bg-greenBright px-4 py-2 text-[10px] font-bold uppercase tracking-widest text-[#0a0a09] disabled:opacity-40"
        >
          {busy ? "Restoring…" : "Restore project"}
        </button>
      )}

      {state?.canArchive && !confirmingArchive && (
        <button
          type="button"
          onClick={() => setConfirmingArchive(true)}
          className="premium-button rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-[10px] font-bold uppercase tracking-widest text-ink hover:bg-white/10"
        >
          Archive project
        </button>
      )}

      {state?.canArchive && confirmingArchive && (
        <div className="space-y-3">
          <p className="text-[11px] text-muted">
            Archiving hides the project from the active list and blocks deposits, distributions and collaborator edits until it is restored. History stays visible.
          </p>
          <label className="block space-y-1 text-[11px] text-muted" htmlFor={`archive-reason-${projectId}`}>
            <span>Reason (optional)</span>
            <input
              id={`archive-reason-${projectId}`}
              value={reason}
              maxLength={500}
              onChange={(event) => setReason(event.target.value)}
              className="w-full rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-sm text-ink"
            />
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void runAction("archive")}
              disabled={busy}
              className="premium-button rounded-xl border border-amber-400/30 bg-amber-400/10 px-4 py-2 text-[10px] font-bold uppercase tracking-widest text-amber-200 disabled:opacity-40"
            >
              {busy ? "Archiving…" : "Confirm archive"}
            </button>
            <button
              type="button"
              onClick={() => setConfirmingArchive(false)}
              disabled={busy}
              className="premium-button rounded-xl border border-white/10 px-4 py-2 text-[10px] font-bold uppercase tracking-widest text-muted"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {state && state.events.length > 0 && (
        <details className="text-[11px] text-muted">
          <summary className="cursor-pointer">Archive history ({state.events.length})</summary>
          <ul className="mt-2 space-y-1">
            {state.events.map((event) => (
              <li key={event.id}>
                Archived {new Date(event.archivedAt).toLocaleString()} by {shortAddress(event.archivedBy)}
                {event.restoredAt && event.restoredBy
                  ? ` · restored ${new Date(event.restoredAt).toLocaleString()} by ${shortAddress(event.restoredBy)}`
                  : ""}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
