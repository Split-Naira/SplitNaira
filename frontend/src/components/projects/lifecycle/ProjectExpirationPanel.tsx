"use client";

import { useState } from "react";
import { clsx } from "clsx";
import {
  EXPIRED_ALLOWED_OPERATIONS,
  EXPIRED_BLOCKED_OPERATIONS,
  getExpirationStatus,
  getLocalTimeZoneLabel,
  isoToLocalInput,
  validateExpirationInput,
} from "@/lib/project-expiration";
import {
  describeLifecycleError,
  getDefaultLifecycleClient,
  type LifecycleClient,
} from "./lifecycle-client";

interface ProjectExpirationPanelProps {
  projectId: string;
  /** Authoritative value from the backend. `undefined` = could not be loaded. */
  expiresAt: string | null | undefined;
  walletAddress: string | null;
  /** UI hint only; the backend re-checks ownership on every update. */
  isOwner: boolean;
  /** Re-fetches the project after a successful update. */
  onUpdated?: () => Promise<void> | void;
  client?: LifecycleClient;
  /** Injectable clock for tests. */
  now?: () => Date;
}

const STATUS_LABEL = {
  unknown: "Expiry status unavailable",
  none: "No expiry",
  active: "Active",
  expired: "Expired",
} as const;

const STATUS_STYLE = {
  unknown: "border-white/10 bg-white/5 text-muted",
  none: "border-white/10 bg-white/5 text-muted",
  active: "border-greenBright/30 bg-greenBright/10 text-greenBright",
  expired: "border-red-400/30 bg-red-500/10 text-red-300",
} as const;

function formatDeadline(iso: string) {
  const date = new Date(iso);
  return {
    local: date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }),
    utc: date.toISOString().replace(".000Z", "Z"),
  };
}

export function ProjectExpirationPanel({
  projectId,
  expiresAt: expiresAtProp,
  walletAddress,
  isOwner,
  onUpdated,
  client = getDefaultLifecycleClient(),
  now = () => new Date(),
}: ProjectExpirationPanelProps) {
  const [editing, setEditing] = useState(false);
  const [inputValue, setInputValue] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // The PATCH response is authoritative. Show it until the parent passes a
  // freshly fetched value (any change to the prop supersedes it).
  const [override, setOverride] = useState<{ base: string | null | undefined; value: string | null } | null>(null);
  const expiresAt = override && override.base === expiresAtProp ? override.value : expiresAtProp;

  const status = getExpirationStatus(expiresAt, now());
  const timeZone = getLocalTimeZoneLabel();
  const canManage = isOwner && Boolean(walletAddress) && status !== "expired" && status !== "unknown";

  const startEditing = () => {
    setInputValue(isoToLocalInput(expiresAt ?? null));
    setValidationError(null);
    setSubmitError(null);
    setNotice(null);
    setEditing(true);
  };

  const submit = async (nextExpiresAt: string | null) => {
    if (!walletAddress) return;
    setBusy(true);
    setSubmitError(null);
    setRefreshError(null);
    try {
      const result = await client.updateProjectExpiration(projectId, walletAddress, nextExpiresAt);
      setOverride({ base: expiresAtProp, value: result.expiresAt });
    } catch (error) {
      // Keep the form open with the owner's input so they can correct it.
      setSubmitError(describeLifecycleError(error, "Could not update the expiration."));
      setBusy(false);
      return;
    }
    setEditing(false);
    setNotice(nextExpiresAt ? "Expiration saved." : "Expiration cleared.");
    try {
      await onUpdated?.();
    } catch (error) {
      setRefreshError(
        describeLifecycleError(error, "Saved, but the project could not be refreshed."),
      );
    } finally {
      setBusy(false);
    }
  };

  const onSave = () => {
    const result = validateExpirationInput(inputValue, now());
    if (!result.ok) {
      setValidationError(result.error);
      return;
    }
    setValidationError(null);
    void submit(result.iso);
  };

  const deadline = typeof expiresAt === "string" ? formatDeadline(expiresAt) : null;

  return (
    <section
      aria-labelledby={`expiration-heading-${projectId}`}
      className="rounded-2xl border border-white/5 bg-white/2 p-5 space-y-4"
      data-testid="project-expiration-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3
          id={`expiration-heading-${projectId}`}
          className="text-xs font-bold uppercase tracking-[0.2em] text-muted"
        >
          Expiration
        </h3>
        <span
          data-testid="expiration-status"
          data-status={status}
          className={clsx(
            "rounded-full border px-3 py-1 text-[10px] font-bold uppercase tracking-widest",
            STATUS_STYLE[status],
          )}
        >
          {STATUS_LABEL[status]}
        </span>
      </div>

      {deadline ? (
        <p className="text-sm text-ink">
          {status === "expired" ? "Expired on " : "Expires on "}
          <time dateTime={expiresAt ?? undefined}>{deadline.local}</time>{" "}
          <span className="text-muted">({timeZone})</span>
          <span className="block font-mono text-[10px] text-muted">UTC: {deadline.utc}</span>
        </p>
      ) : status === "none" ? (
        <p className="text-sm text-muted">This project does not expire.</p>
      ) : (
        <p className="text-sm text-amber-300">
          The expiration could not be loaded. Changes are disabled until it is available.
        </p>
      )}

      {status === "expired" && (
        <div role="status" className="rounded-xl border border-red-400/20 bg-red-500/5 p-3 text-xs space-y-2">
          <p className="font-bold text-red-300">This project has expired.</p>
          <p className="text-muted">
            No longer available: {EXPIRED_BLOCKED_OPERATIONS.join(", ")}.
          </p>
          <p className="text-muted">Still available: {EXPIRED_ALLOWED_OPERATIONS.join(", ")}.</p>
        </div>
      )}

      {status === "active" && (
        <p className="text-[11px] text-muted">
          After the deadline, {EXPIRED_BLOCKED_OPERATIONS.slice(0, 3).join(", ").toLowerCase()} close
          for this project.
        </p>
      )}

      {notice && (
        <p role="status" className="text-[11px] font-bold text-greenBright">
          {notice}
        </p>
      )}
      {refreshError && (
        <p role="alert" className="text-[11px] text-amber-300">
          {refreshError} The value shown may be stale.
        </p>
      )}

      {canManage && !editing && (
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={startEditing}
            className="premium-button rounded-xl border border-white/10 bg-white/5 px-4 py-2 text-[10px] font-bold uppercase tracking-widest text-ink hover:bg-white/10"
          >
            {expiresAt ? "Change expiration" : "Set expiration"}
          </button>
          {expiresAt && (
            <button
              type="button"
              onClick={() => void submit(null)}
              disabled={busy}
              className="premium-button rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-2 text-[10px] font-bold uppercase tracking-widest text-red-300 disabled:opacity-40"
            >
              Clear expiration
            </button>
          )}
        </div>
      )}

      {canManage && editing && (
        <div className="space-y-3">
          <label className="block space-y-1 text-[11px] text-muted" htmlFor={`expiration-input-${projectId}`}>
            <span>New deadline (your local time, {timeZone})</span>
            <input
              id={`expiration-input-${projectId}`}
              type="datetime-local"
              value={inputValue}
              onChange={(event) => setInputValue(event.target.value)}
              aria-invalid={validationError ? true : undefined}
              aria-describedby={validationError ? `expiration-error-${projectId}` : undefined}
              className="w-full rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-sm text-ink"
            />
          </label>
          {validationError && (
            <p id={`expiration-error-${projectId}`} role="alert" className="text-[11px] text-red-300">
              {validationError}
            </p>
          )}
          {submitError && (
            <p role="alert" className="text-[11px] text-red-300">
              {submitError}
            </p>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onSave}
              disabled={busy}
              className="premium-button rounded-xl bg-greenBright px-4 py-2 text-[10px] font-bold uppercase tracking-widest text-[#0a0a09] disabled:opacity-40"
            >
              {busy ? "Saving…" : "Save expiration"}
            </button>
            <button
              type="button"
              onClick={() => setEditing(false)}
              disabled={busy}
              className="premium-button rounded-xl border border-white/10 px-4 py-2 text-[10px] font-bold uppercase tracking-widest text-muted"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {!editing && submitError && (
        <p role="alert" className="text-[11px] text-red-300">
          {submitError}
        </p>
      )}

      {isOwner && !walletAddress && (
        <p className="text-[11px] text-muted">Connect the owner wallet to manage the expiration.</p>
      )}
    </section>
  );
}
