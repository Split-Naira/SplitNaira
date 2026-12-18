"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ApiError, requestPasswordReset } from "@/lib/api";
import { Link } from "@/i18n/navigation";
import { AccountShell, accountButtonClass, accountInputClass } from "./AccountShell";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The same confirmation is shown whether or not the email belongs to an
 * account, matching the backend's 202 for both, so the page can't be used to
 * find out which emails are registered.
 */
export const RESET_REQUEST_GENERIC_MESSAGE =
  "If an account exists for that email, we've sent a link to reset the password. Check your inbox and spam folder. The link expires soon and can only be used once.";

type Status = "idle" | "submitting" | "sent" | "error";

export function ForgotPasswordForm() {
  const ids = useId();
  const emailId = `${ids}-email`;
  const errorId = `${ids}-error`;
  const [email, setEmail] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<string | null>(null);
  const resultRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (status === "sent") resultRef.current?.focus();
  }, [status]);

  const onSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const value = email.trim();
    if (!EMAIL_PATTERN.test(value)) {
      setError("Enter a valid email address.");
      return;
    }
    setError(null);
    setStatus("submitting");
    try {
      await requestPasswordReset(value);
      setStatus("sent");
    } catch (err) {
      setStatus("error");
      setError(
        err instanceof ApiError && err.status === 429
          ? "Too many requests. Wait a few minutes and try again."
          : "We couldn't send the request right now. Check your connection and try again.",
      );
    }
  };

  if (status === "sent") {
    return (
      <AccountShell title="Check your email">
        <div ref={resultRef} tabIndex={-1} role="status" className="space-y-4 text-sm">
          <p>{RESET_REQUEST_GENERIC_MESSAGE}</p>
          <button
            type="button"
            onClick={() => setStatus("idle")}
            className="text-greenBright underline underline-offset-4"
          >
            Use a different email
          </button>
        </div>
      </AccountShell>
    );
  }

  return (
    <AccountShell
      title="Reset your password"
      description="Enter the email linked to your SplitNaira account and we'll send you a reset link."
    >
      <form onSubmit={onSubmit} noValidate className="space-y-4" aria-busy={status === "submitting"}>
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
            onChange={(e) => setEmail(e.target.value)}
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
        <button type="submit" disabled={status === "submitting"} className={accountButtonClass}>
          {status === "submitting" ? "Sending…" : "Send reset link"}
        </button>
      </form>
      <p className="mt-4 text-xs text-muted">
        Need to verify your email instead?{" "}
        <Link href="/verify-email" className="text-greenBright underline underline-offset-4">
          Resend a verification link
        </Link>
      </p>
    </AccountShell>
  );
}
