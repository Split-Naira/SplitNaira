import type { ReactNode } from "react";
import { Link } from "@/i18n/navigation";

/** Path of the wallet sign-in screen every account page links back to. */
export const WALLET_SIGN_IN_PATH = "/app";

export const accountInputClass =
  "w-full rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-sm text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-greenBright aria-[invalid=true]:border-red-400/60";

export const accountButtonClass =
  "premium-button w-full rounded-2xl bg-greenBright px-6 py-4 text-xs font-black uppercase tracking-[0.2em] text-[#0a0a09] disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white";

export function AccountShell({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-6 py-16 text-ink">
      <div className="glass-card rounded-[2rem] p-8">
        <h1 className="font-display text-2xl tracking-tight">{title}</h1>
        {description && <p className="mt-2 text-sm text-muted">{description}</p>}
        <div className="mt-6">{children}</div>
      </div>
      <nav aria-label="Account" className="mt-6 text-center text-sm">
        <Link
          href={WALLET_SIGN_IN_PATH}
          className="font-bold text-greenBright underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-greenBright"
        >
          ← Back to wallet sign-in
        </Link>
      </nav>
    </main>
  );
}

/**
 * Removes a one-time token from the address bar once it has been read, so it
 * isn't kept in history, bookmarks or screenshots of the URL.
 */
export function stripTokenFromUrl(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has("token")) return;
  url.searchParams.delete("token");
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
}
