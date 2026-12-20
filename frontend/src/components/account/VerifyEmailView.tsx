"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ApiError, confirmEmailVerification, resendEmailVerification } from "@/lib/api";
import { Link } from "@/i18n/navigation";
import {
  AccountShell,
  WALLET_SIGN_IN_PATH,
  accountButtonClass,
  accountInputClass,
  stripTokenFromUrl,
} from "./AccountShell";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Same text for registered, unregistered and already-verified emails. */
export const VERIFICATION_RESEND_GENERIC_MESSAGE =
  "If that email belongs to an account that still needs verifying, we've sent a new verification link. Any earlier link no longer works.";

type ConfirmStatus = "ready" | "confirming" | "verified" | "invalid_link" | "error";

/**
 * Confirmation waits for an explicit click instead of firing on page load, so
 * a mail scanner that opens the link can't use up the single-use token.
 */
export function VerifyEmailView({ token }: { token: string | null }) {
  const [verifyToken] = useState(token);
  const [status, setStatus] = useState<ConfirmStatus>(token ? "ready" : "invalid_link");
  const resultRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    stripTokenFromUrl();
  }, []);

  useEffect(() => {
    if (status === "verified" || status === "error") resultRef.current?.focus();
  }, [status]);

  const onConfirm = async () => {
    if (!verifyToken || status === "confirming") return;
    setStatus("confirming");
    try {
      await confirmEmailVerification(verifyToken);
      setStatus("verified");
    } catch (err) {
      setStatus(err instanceof ApiError && err.code === "invalid_or_expired_token" ? "invalid_link" : "error");
    }
  };

  if (status === "verified") {
    return (
      <AccountShell title="Email verified">
        <div ref={resultRef} tabIndex={-1} role="status" className="space-y-4 text-sm">
          <p>Thanks — your email address is confirmed.</p>
          <Link href={WALLET_SIGN_IN_PATH} className={`${accountButtonClass} block text-center`}>
            Continue to wallet sign-in
          </Link>
        </div>
      </AccountShell>
    );
  }

  if (status === "invalid_link") {
    return (
      <AccountShell
        title={verifyToken ? "Link invalid or expired" : "Verify your email"}
        description={
          verifyToken
            ? "This verification link is invalid, has expired, or has already been used. Request a new one below."
            : "Enter your email to get a new verification link."
        }
      >
        <ResendVerificationForm />
      </AccountShell>
    );
  }

  return (
    <AccountShell title="Confirm your email" description="Confirm that this email address belongs to you.">
      <div className="space-y-4" aria-busy={status === "confirming"}>
        {status === "error" && (
          <div ref={resultRef} tabIndex={-1} role="alert" className="text-xs text-red-300">
            We couldn&apos;t verify your email right now. Try again in a moment.
          </div>
        )}
        <button type="button" onClick={onConfirm} disabled={status === "confirming"} className={accountButtonClass}>
          {status === "confirming" ? "Verifying…" : "Verify my email"}
        </button>
      </div>
    </AccountShell>
  );
}

export function ResendVerificationForm() {
  const ids = useId();
  const emailId = `${ids}-email`;
  const errorId = `${ids}-error`;
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const value = email.trim();
    if (!EMAIL_PATTERN.test(value)) {
      setError("Enter a valid email address.");
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      await resendEmailVerification(value);
      setSent(true);
    } catch (err) {
      // The cooldown applies to every email alike, so saying so leaks nothing.
      setError(
        err instanceof ApiError && err.status === 429
          ? err.message || "Please wait before requesting another verification email."
          : "We couldn't send the request right now. Check your connection and try again.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4" aria-busy={submitting}>
      <div className="space-y-2">
        <label htmlFor={emailId} className="block text-xs font-bold uppercase tracking-widest text-muted">
          Email address
        </label>
        <input
          id={emailId}
          type="email"
          name="email"
          autoComplete="email"
          inputMode="email"
          required
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            setSent(false);
          }}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? errorId : undefined}
          className={accountInputClass}
        />
        {error && (
          <p id={errorId} role="alert" className="text-xs text-red-300">
            {error}
          </p>
        )}
      </div>
      {sent && (
        <p role="status" className="text-sm">
          {VERIFICATION_RESEND_GENERIC_MESSAGE}
        </p>
      )}
      <button type="submit" disabled={submitting} className={accountButtonClass}>
        {submitting ? "Sending…" : "Send verification link"}
      </button>
    </form>
  );
}
