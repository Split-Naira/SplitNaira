"use client";

import { useEffect, useRef, useState } from "react";
import { ApiError, confirmEmailChange } from "@/lib/api";
import { Link } from "@/i18n/navigation";
import {
  AccountShell,
  WALLET_SIGN_IN_PATH,
  accountButtonClass,
  stripTokenFromUrl,
} from "./AccountShell";

type ConfirmStatus = "ready" | "confirming" | "confirmed" | "invalid_link" | "error";

/**
 * Email-change confirmation (#1724). Valid, expired, reused, and unknown
 * tokens share one recovery path. The one-time token is consumed only on an
 * explicit click so a mail scanner cannot use it up. Tokens are stripped from
 * the URL and never written to logs or analytics.
 */
export function ConfirmEmailChangeView({ token }: { token: string | null }) {
  const [confirmToken] = useState(token);
  const [status, setStatus] = useState<ConfirmStatus>(token ? "ready" : "invalid_link");
  const [confirmedEmail, setConfirmedEmail] = useState<string | null>(null);
  const resultRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    stripTokenFromUrl();
  }, []);

  useEffect(() => {
    if (status === "confirmed" || status === "error" || status === "invalid_link") {
      resultRef.current?.focus();
    }
  }, [status]);

  const onConfirm = async () => {
    if (!confirmToken || status === "confirming") return;
    setStatus("confirming");
    try {
      const result = await confirmEmailChange(confirmToken);
      setConfirmedEmail(result.email ?? null);
      setStatus("confirmed");
    } catch (err) {
      setStatus(
        err instanceof ApiError && err.code === "invalid_or_expired_token" ? "invalid_link" : "error",
      );
    }
  };

  if (status === "confirmed") {
    return (
      <AccountShell title="Email updated">
        <div ref={resultRef} tabIndex={-1} role="status" className="space-y-4 text-sm">
          <p>
            {confirmedEmail
              ? `Your account email is now ${confirmedEmail}.`
              : "Your account email has been updated."}
          </p>
          <Link href={WALLET_SIGN_IN_PATH} className={`${accountButtonClass} block text-center`}>
            Continue
          </Link>
        </div>
      </AccountShell>
    );
  }

  if (status === "invalid_link") {
    return (
      <AccountShell
        title={confirmToken ? "Link invalid or expired" : "Confirm your email"}
        description={
          confirmToken
            ? "This confirmation link is invalid, has expired, or has already been used. Request a new change from account settings."
            : "This page needs a confirmation link from your email."
        }
      >
        <div ref={resultRef} tabIndex={-1} role="alert" className="space-y-4 text-sm">
          <Link href="/dashboard/settings" className={`${accountButtonClass} block text-center`}>
            Go to account settings
          </Link>
        </div>
      </AccountShell>
    );
  }

  return (
    <AccountShell
      title="Confirm email change"
      description="Confirm control of the new address to update your account email."
    >
      <div className="space-y-4" aria-busy={status === "confirming"}>
        {status === "error" && (
          <div ref={resultRef} tabIndex={-1} role="alert" className="text-xs text-red-300">
            We couldn't confirm your email change right now. Try again in a moment.
          </div>
        )}
        <button
          type="button"
          onClick={onConfirm}
          disabled={status === "confirming"}
          className={accountButtonClass}
        >
          {status === "confirming" ? "Confirming…" : "Confirm new email"}
        </button>
      </div>
    </AccountShell>
  );
}
