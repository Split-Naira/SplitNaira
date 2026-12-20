"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ApiError, confirmPasswordReset } from "@/lib/api";
import { Link } from "@/i18n/navigation";
import {
  AccountShell,
  WALLET_SIGN_IN_PATH,
  accountButtonClass,
  accountInputClass,
  stripTokenFromUrl,
} from "./AccountShell";

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;

export function validateNewPassword(password: string, confirmation: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return `Password must be at most ${MAX_PASSWORD_LENGTH} characters.`;
  }
  if (password !== confirmation) {
    return "Passwords do not match.";
  }
  return null;
}

type Status = "idle" | "submitting" | "success" | "invalid_link" | "error";

export function ResetPasswordForm({ token }: { token: string | null }) {
  const ids = useId();
  const passwordId = `${ids}-password`;
  const confirmId = `${ids}-confirm`;
  const hintId = `${ids}-hint`;
  const errorId = `${ids}-error`;

  // Held in state so the token survives removing it from the address bar.
  const [resetToken] = useState(token);
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [status, setStatus] = useState<Status>(token ? "idle" : "invalid_link");
  const [error, setError] = useState<string | null>(null);
  const resultRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    stripTokenFromUrl();
  }, []);

  useEffect(() => {
    if (status === "success" || status === "invalid_link") resultRef.current?.focus();
  }, [status]);

  const onSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!resetToken) return;
    const problem = validateNewPassword(password, confirmation);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    setStatus("submitting");
    try {
      await confirmPasswordReset(resetToken, password);
      setPassword("");
      setConfirmation("");
      setStatus("success");
    } catch (err) {
      if (err instanceof ApiError && err.code === "invalid_or_expired_token") {
        setStatus("invalid_link");
        return;
      }
      setStatus("error");
      setError(
        err instanceof ApiError && err.status === 400
          ? err.message
          : "We couldn't reset your password right now. Try again in a moment.",
      );
    }
  };

  if (status === "success") {
    return (
      <AccountShell title="Password updated">
        <div ref={resultRef} tabIndex={-1} role="status" className="space-y-4 text-sm">
          <p>Your password has been reset. For your security, every existing session has been signed out.</p>
          <Link href={WALLET_SIGN_IN_PATH} className={`${accountButtonClass} block text-center`}>
            Sign in with your wallet
          </Link>
        </div>
      </AccountShell>
    );
  }

  if (status === "invalid_link") {
    return (
      <AccountShell title="Link invalid or expired">
        <div ref={resultRef} tabIndex={-1} role="alert" className="space-y-4 text-sm">
          <p>This password reset link is invalid, has expired, or has already been used.</p>
          <Link href="/forgot-password" className={`${accountButtonClass} block text-center`}>
            Request a new link
          </Link>
        </div>
      </AccountShell>
    );
  }

  return (
    <AccountShell title="Choose a new password" description="Resetting your password signs you out everywhere.">
      <form onSubmit={onSubmit} noValidate className="space-y-4" aria-busy={status === "submitting"}>
        <div className="space-y-2">
          <label htmlFor={passwordId} className="block text-xs font-bold uppercase tracking-widest text-muted">
            New password
          </label>
          <input
            id={passwordId}
            type="password"
            name="new-password"
            autoComplete="new-password"
            required
            minLength={MIN_PASSWORD_LENGTH}
            maxLength={MAX_PASSWORD_LENGTH}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? `${hintId} ${errorId}` : hintId}
            className={accountInputClass}
          />
          <p id={hintId} className="text-xs text-muted">
            At least {MIN_PASSWORD_LENGTH} characters.
          </p>
        </div>
        <div className="space-y-2">
          <label htmlFor={confirmId} className="block text-xs font-bold uppercase tracking-widest text-muted">
            Confirm new password
          </label>
          <input
            id={confirmId}
            type="password"
            name="confirm-password"
            autoComplete="new-password"
            required
            value={confirmation}
            onChange={(e) => setConfirmation(e.target.value)}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? errorId : undefined}
            className={accountInputClass}
          />
        </div>
        {error && (
          <p id={errorId} role="alert" className="text-xs text-red-300">
            {error}
          </p>
        )}
        <button type="submit" disabled={status === "submitting"} className={accountButtonClass}>
          {status === "submitting" ? "Saving…" : "Reset password"}
        </button>
      </form>
    </AccountShell>
  );
}
