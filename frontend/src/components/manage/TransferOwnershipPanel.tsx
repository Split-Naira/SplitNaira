"use client";

import { useId, useRef, useState, useEffect } from "react";
import { ApiError, transferProjectOwnership, type OwnershipTransferRecord } from "@/lib/api";
import {
  OWNERSHIP_TRANSFER_CONFIRMATION_PHRASE,
  describeTransferError,
  isTransferConfirmationValid,
  validateTransferDestination,
} from "@/lib/ownership-transfer";

type Step = "idle" | "form" | "review" | "pending" | "success" | "failure";

export interface TransferOwnershipPanelProps {
  projectId: string;
  /** Owner as currently known to the client; the server re-checks it. */
  currentOwner: string;
  /** Connected wallet address, sent as `X-Stellar-Address`. */
  requesterAddress: string | null;
  /** Whether the connected wallet owns the project. */
  canTransfer: boolean;
  /** Disables the flow while another wallet action is in progress. */
  disabled?: boolean;
  /** Re-reads the project from the server once the transfer is confirmed. */
  onTransferred: () => Promise<void>;
}

const buttonBase =
  "premium-button rounded-2xl px-6 py-3 text-[10px] font-bold uppercase tracking-widest transition disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-greenBright";

export function TransferOwnershipPanel({
  projectId,
  currentOwner,
  requesterAddress,
  canTransfer,
  disabled = false,
  onTransferred,
}: TransferOwnershipPanelProps) {
  const ids = useId();
  const destinationId = `${ids}-destination`;
  const destinationErrorId = `${ids}-destination-error`;
  const acknowledgeId = `${ids}-acknowledge`;
  const phraseId = `${ids}-phrase`;
  const headingId = `${ids}-heading`;

  const [step, setStep] = useState<Step>("idle");
  const [destinationInput, setDestinationInput] = useState("");
  const [destinationError, setDestinationError] = useState<string | null>(null);
  const [destination, setDestination] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [confirmationText, setConfirmationText] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [record, setRecord] = useState<OwnershipTransferRecord | null>(null);
  const [refreshState, setRefreshState] = useState<"idle" | "refreshing" | "done" | "failed">("idle");

  const statusRef = useRef<HTMLDivElement>(null);
  const inFlight = useRef(false);

  // Move focus to the outcome so screen-reader and keyboard users land on it.
  useEffect(() => {
    if (step === "success" || step === "failure") statusRef.current?.focus();
  }, [step]);

  // Keep a finished transfer visible even after the refresh shows the
  // connected wallet is no longer the owner.
  if (!canTransfer && step !== "success") return null;

  const reset = () => {
    setStep("idle");
    setDestinationInput("");
    setDestinationError(null);
    setDestination(null);
    setAcknowledged(false);
    setConfirmationText("");
    setErrorMessage(null);
  };

  const onContinue = (event: React.FormEvent) => {
    event.preventDefault();
    const result = validateTransferDestination(destinationInput, currentOwner);
    if (!result.ok) {
      setDestinationError(result.message);
      return;
    }
    setDestinationError(null);
    setDestination(result.address);
    setAcknowledged(false);
    setConfirmationText("");
    setStep("review");
  };

  const canConfirm =
    acknowledged &&
    isTransferConfirmationValid(confirmationText) &&
    Boolean(destination) &&
    Boolean(requesterAddress) &&
    !disabled;

  const onConfirm = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!canConfirm || !destination || !requesterAddress || inFlight.current) return;
    inFlight.current = true;
    setStep("pending");
    setErrorMessage(null);
    try {
      const response = await transferProjectOwnership(projectId, destination, requesterAddress);
      if (!response.isNewOwner) {
        setErrorMessage(
          "The server did not confirm the new owner. Refresh the project to check its current owner before retrying.",
        );
        setStep("failure");
        return;
      }
      setRecord(response.transfer);
      setStep("success");
      setRefreshState("refreshing");
      try {
        await onTransferred();
        setRefreshState("done");
      } catch {
        setRefreshState("failed");
      }
    } catch (error) {
      setErrorMessage(
        error instanceof ApiError
          ? describeTransferError(error.code, error.status)
          : describeTransferError(undefined, undefined),
      );
      setStep("failure");
    } finally {
      inFlight.current = false;
    }
  };

  return (
    <section
      aria-labelledby={headingId}
      className="mt-10 rounded-[2rem] border border-red-400/20 bg-red-500/5 p-6 md:p-8"
      data-testid="transfer-ownership-panel"
    >
      <h3 id={headingId} className="text-xs font-bold uppercase text-red-200 border-l-2 border-red-400 pl-4">
        Transfer Ownership
      </h3>

      {step === "idle" && (
        <div className="mt-4 space-y-4">
          <p className="text-sm text-muted">
            Hand this project to another wallet. The new owner gets full control and you lose your owner
            permissions. This cannot be undone by you.
          </p>
          <button
            type="button"
            onClick={() => setStep("form")}
            disabled={disabled || !requesterAddress}
            className={`${buttonBase} border border-red-400/30 bg-red-500/10 text-red-300 hover:bg-red-500/20`}
          >
            Start Transfer
          </button>
        </div>
      )}

      {step === "form" && (
        <form className="mt-4 space-y-4" onSubmit={onContinue} noValidate>
          <div className="space-y-1">
            <p className="text-[10px] font-bold uppercase tracking-widest text-muted">Current owner</p>
            <p className="font-mono text-xs break-all" data-testid="transfer-current-owner">{currentOwner}</p>
          </div>
          <div className="space-y-2">
            <label htmlFor={destinationId} className="text-[10px] font-bold uppercase tracking-widest text-muted">
              New owner wallet address
            </label>
            <input
              id={destinationId}
              value={destinationInput}
              onChange={(e) => {
                setDestinationInput(e.target.value);
                if (destinationError) setDestinationError(null);
              }}
              autoComplete="off"
              spellCheck={false}
              placeholder="G..."
              aria-invalid={Boolean(destinationError)}
              aria-describedby={destinationError ? destinationErrorId : undefined}
              className="w-full rounded-2xl border border-white/10 bg-white/5 px-4 py-3 font-mono text-xs"
            />
            {destinationError && (
              <p id={destinationErrorId} role="alert" className="text-[11px] text-red-300">
                {destinationError}
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="submit" className={`${buttonBase} bg-white text-[#0a0a09]`}>
              Review Transfer
            </button>
            <button type="button" onClick={reset} className={`${buttonBase} border border-white/10 bg-white/5 text-ink`}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {step === "review" && destination && (
        <form className="mt-4 space-y-5" onSubmit={onConfirm} aria-describedby={`${ids}-implications`}>
          <dl className="grid gap-3 rounded-2xl border border-white/10 bg-black/20 p-4 text-xs">
            <div>
              <dt className="text-[10px] font-bold uppercase tracking-widest text-muted">Project</dt>
              <dd className="font-mono break-all">{projectId}</dd>
            </div>
            <div>
              <dt className="text-[10px] font-bold uppercase tracking-widest text-muted">Current owner</dt>
              <dd className="font-mono break-all" data-testid="transfer-review-from">{currentOwner}</dd>
            </div>
            <div>
              <dt className="text-[10px] font-bold uppercase tracking-widest text-muted">New owner (validated)</dt>
              <dd className="font-mono break-all text-greenBright" data-testid="transfer-review-to">{destination}</dd>
            </div>
          </dl>

          <div id={`${ids}-implications`} className="rounded-2xl border border-red-400/30 bg-red-500/10 p-4 text-xs text-red-100">
            <p className="font-bold uppercase tracking-widest text-[10px] text-red-300">This action is irreversible</p>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>The new owner can edit metadata, change collaborators, lock the project and transfer it again.</li>
              <li>You lose all owner permissions immediately. Only the new owner can transfer it back.</li>
              <li>Double-check the address: ownership sent to a wallet nobody controls cannot be recovered.</li>
            </ul>
          </div>

          <div className="flex items-start gap-3">
            <input
              id={acknowledgeId}
              type="checkbox"
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
              className="mt-1"
            />
            <label htmlFor={acknowledgeId} className="text-xs">
              I understand that transferring ownership cannot be undone by me.
            </label>
          </div>

          <div className="space-y-2">
            <label htmlFor={phraseId} className="text-[10px] font-bold uppercase tracking-widest text-muted">
              Type <span className="font-mono text-red-300">{OWNERSHIP_TRANSFER_CONFIRMATION_PHRASE}</span> to confirm
            </label>
            <input
              id={phraseId}
              value={confirmationText}
              onChange={(e) => setConfirmationText(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              className="w-full rounded-2xl border border-white/10 bg-white/5 px-4 py-3 font-mono text-xs"
            />
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="submit"
              disabled={!canConfirm}
              className={`${buttonBase} border border-red-400/40 bg-red-500/20 text-red-200 hover:bg-red-500/30`}
            >
              Transfer Ownership
            </button>
            <button
              type="button"
              onClick={() => setStep("form")}
              className={`${buttonBase} border border-white/10 bg-white/5 text-ink`}
            >
              Back
            </button>
            <button type="button" onClick={reset} className={`${buttonBase} border border-white/10 bg-white/5 text-ink`}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {step === "pending" && (
        <div className="mt-4" role="status" aria-live="polite" aria-busy="true">
          <p className="text-xs font-bold uppercase tracking-widest text-amber-300">
            Transferring ownership… Do not close this page.
          </p>
        </div>
      )}

      {step === "success" && record && (
        <div
          ref={statusRef}
          tabIndex={-1}
          role="status"
          aria-live="polite"
          className="mt-4 space-y-3 rounded-2xl border border-greenBright/30 bg-greenBright/10 p-4 text-xs"
          data-testid="transfer-success"
        >
          <p className="font-bold uppercase tracking-widest text-[10px] text-greenBright">Ownership transferred</p>
          <p>
            The server confirmed <span className="font-mono break-all">{record.toOwner}</span> as the new owner
            (from <span className="font-mono break-all">{record.fromOwner}</span>) at{" "}
            <time dateTime={record.transferredAt}>{new Date(record.transferredAt).toLocaleString()}</time>.
          </p>
          <p className="text-muted">
            {refreshState === "refreshing" && "Refreshing project from the server…"}
            {refreshState === "done" && "Project details refreshed from the server."}
            {refreshState === "failed" && "Could not refresh the project automatically. Fetch it again to see the latest state."}
          </p>
        </div>
      )}

      {step === "failure" && (
        <div
          ref={statusRef}
          tabIndex={-1}
          role="alert"
          className="mt-4 space-y-3 rounded-2xl border border-red-400/30 bg-red-500/10 p-4 text-xs"
          data-testid="transfer-failure"
        >
          <p className="font-bold uppercase tracking-widest text-[10px] text-red-300">Transfer failed</p>
          <p>{errorMessage}</p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => {
                setErrorMessage(null);
                setStep("review");
              }}
              className={`${buttonBase} border border-white/10 bg-white/5 text-ink`}
            >
              Back to Review
            </button>
            <button type="button" onClick={reset} className={`${buttonBase} border border-white/10 bg-white/5 text-ink`}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
