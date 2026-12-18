"use client";

/**
 * Account settings (#1719).
 *
 * Shows the connected wallet from wallet context and loads the persisted
 * profile (`GET /users/me`) and notification preferences
 * (`GET /notifications/preferences`) for the signed-in wallet. Nothing is
 * reported as saved until the server confirms it.
 *
 * Concurrent edits: only fields the user actually changed are sent. Before
 * the alias is written, the profile is re-read; if another session changed it
 * since this page loaded, the save stops with a conflict instead of
 * overwriting. Preference updates are per-category upserts, so untouched
 * categories are never sent.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { Input } from "../Input";
import { useWallet } from "../../hooks/useWallet";
import {
  ApiError,
  getAccountProfile,
  getNotificationPreferences,
  requestEmailChange,
  signInWithWallet,
  updateAccountProfile,
  updateNotificationPreferences,
  type AccountProfile,
  type NotificationPreferences,
} from "../../lib/api";
import { getSessionToken, subscribeSession } from "../../lib/auth-session";
import { signMessageWithWallet } from "../../lib/wallet";

const ALIAS_MAX = 64;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const CATEGORY_LABELS: Record<string, string> = {
  security: "Security alerts",
  payment: "Payment updates",
  project_activity: "Project activity",
  participant_activity: "Collaborator activity",
  marketing: "Product news",
};

type LoadState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; profile: AccountProfile; preferences: NotificationPreferences };

type SaveState =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved"; message: string }
  | { kind: "error"; message: string }
  | { kind: "conflict" };

interface FormValues {
  alias: string;
  email: string;
  preferences: Record<string, boolean>;
}

interface FieldErrors {
  alias?: string;
  email?: string;
}

function toFormValues(profile: AccountProfile, preferences: NotificationPreferences): FormValues {
  return {
    alias: profile.alias ?? "",
    email: profile.email ?? "",
    preferences: Object.fromEntries(preferences.preferences.map((p) => [p.category, p.enabled])),
  };
}

export function validateSettings(values: FormValues, initialEmail: string): FieldErrors {
  const errors: FieldErrors = {};
  const alias = values.alias.trim();
  if (!alias) errors.alias = "Alias is required.";
  else if (alias.length > ALIAS_MAX) errors.alias = `Alias must be at most ${ALIAS_MAX} characters.`;

  const email = values.email.trim();
  if (email !== initialEmail.trim() && !EMAIL_PATTERN.test(email)) {
    errors.email = "Enter a valid email address.";
  }
  return errors;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError || error instanceof Error) return error.message || fallback;
  return fallback;
}

function useSessionToken(walletAddress: string | null): string | null {
  const [token, setToken] = useState<string | null>(() =>
    walletAddress ? getSessionToken(walletAddress) : null,
  );
  useEffect(() => {
    setToken(walletAddress ? getSessionToken(walletAddress) : null);
    return subscribeSession(() => setToken(walletAddress ? getSessionToken(walletAddress) : null));
  }, [walletAddress]);
  return token;
}

export function SettingsView() {
  const { wallet, connect, loading: walletLoading } = useWallet();
  const walletAddress = wallet.connected ? wallet.address : null;
  const token = useSessionToken(walletAddress);

  if (!walletAddress) {
    return (
      <div className="max-w-lg mx-auto py-8 space-y-4">
        <p>Connect your wallet to manage your account settings.</p>
        <button
          type="button"
          onClick={() => void connect()}
          disabled={walletLoading}
          className="bg-blue-600 text-white px-4 py-2 rounded hover:bg-blue-700 disabled:opacity-60"
        >
          {walletLoading ? "Connecting…" : "Connect wallet"}
        </button>
      </div>
    );
  }

  if (!token) return <SignInPrompt walletAddress={walletAddress} />;

  // Keyed by wallet + session so a new sign-in always starts from fresh data.
  return <SettingsForm key={`${walletAddress}:${token}`} walletAddress={walletAddress} />;
}

function SignInPrompt({ walletAddress }: { walletAddress: string }) {
  const [state, setState] = useState<{ kind: "idle" | "signing" } | { kind: "error"; message: string }>({
    kind: "idle",
  });

  const onSignIn = async () => {
    setState({ kind: "signing" });
    try {
      await signInWithWallet(walletAddress, signMessageWithWallet);
      // The session listener swaps this prompt for the settings form.
    } catch (error) {
      setState({ kind: "error", message: errorMessage(error, "Sign-in failed. Please try again.") });
    }
  };

  return (
    <div className="max-w-lg mx-auto py-8 space-y-4">
      <p>
        Sign in with your wallet to load your saved settings. Your wallet will ask you to sign a
        one-time message; this does not submit a transaction.
      </p>
      <button
        type="button"
        onClick={() => void onSignIn()}
        disabled={state.kind === "signing"}
        aria-busy={state.kind === "signing"}
        className="bg-blue-600 text-white px-4 py-2 rounded hover:bg-blue-700 disabled:opacity-60"
      >
        {state.kind === "signing" ? "Waiting for wallet…" : "Sign in with wallet"}
      </button>
      {state.kind === "error" && (
        <p role="alert" className="text-sm text-red-600">
          {state.message}
        </p>
      )}
    </div>
  );
}

function SettingsForm({ walletAddress }: { walletAddress: string }) {
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });
  const [values, setValues] = useState<FormValues | null>(null);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [save, setSave] = useState<SaveState>({ kind: "idle" });
  const loadSeq = useRef(0);
  const savingRef = useRef(false);
  const statusId = useId();
  const prefsHeadingId = useId();

  const fetchSettings = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoad({ kind: "loading" });
    setSave({ kind: "idle" });
    try {
      const [profile, preferences] = await Promise.all([
        getAccountProfile(),
        getNotificationPreferences(),
      ]);
      if (seq !== loadSeq.current) return; // a newer load superseded this one
      setLoad({ kind: "ready", profile, preferences });
      setValues(toFormValues(profile, preferences));
      setErrors({});
    } catch (error) {
      if (seq !== loadSeq.current) return;
      setLoad({ kind: "error", message: errorMessage(error, "Could not load your settings.") });
    }
  }, []);

  useEffect(() => {
    void fetchSettings();
  }, [fetchSettings]);

  const baseline = useMemo(
    () => (load.kind === "ready" ? toFormValues(load.profile, load.preferences) : null),
    [load],
  );

  const changedPreferences = useMemo(() => {
    if (!baseline || !values) return [];
    return Object.entries(values.preferences)
      .filter(([category, enabled]) => baseline.preferences[category] !== enabled)
      .map(([category, enabled]) => ({ category, enabled }));
  }, [baseline, values]);

  const aliasChanged = Boolean(baseline && values && values.alias.trim() !== baseline.alias);
  const emailChanged = Boolean(
    baseline && values && values.email.trim().toLowerCase() !== baseline.email.trim().toLowerCase(),
  );
  const dirty = aliasChanged || emailChanged || changedPreferences.length > 0;

  if (load.kind === "loading") {
    return (
      <div className="max-w-lg mx-auto py-8" role="status" aria-live="polite">
        Loading settings…
      </div>
    );
  }

  if (load.kind === "error" || !values || !baseline) {
    return (
      <div className="max-w-lg mx-auto py-8 space-y-4">
        <p role="alert" className="text-red-600">
          {load.kind === "error" ? load.message : "Could not load your settings."}
        </p>
        <button
          type="button"
          onClick={() => void fetchSettings()}
          className="bg-blue-600 text-white px-4 py-2 rounded hover:bg-blue-700"
        >
          Retry
        </button>
      </div>
    );
  }

  const { profile, preferences } = load;

  const update = (patch: Partial<FormValues>) => {
    setValues((prev) => (prev ? { ...prev, ...patch } : prev));
    if (save.kind === "saved" || save.kind === "error") setSave({ kind: "idle" });
  };

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (savingRef.current || !dirty) return;

    const fieldErrors = validateSettings(values, baseline.email);
    setErrors(fieldErrors);
    if (Object.keys(fieldErrors).length > 0) {
      setSave({ kind: "error", message: "Fix the highlighted fields and try again." });
      return;
    }

    savingRef.current = true;
    setSave({ kind: "saving" });
    let nextProfile = profile;
    let nextPreferences = preferences;
    const notes: string[] = [];
    try {
      if (aliasChanged) {
        // Stop instead of overwriting a change made in another session.
        const latest = await getAccountProfile();
        if (latest.updatedAt !== profile.updatedAt && (latest.alias ?? "") !== baseline.alias) {
          setSave({ kind: "conflict" });
          return;
        }
        nextProfile = await updateAccountProfile({ alias: values.alias.trim() });
      }
      if (changedPreferences.length > 0) {
        nextPreferences = await updateNotificationPreferences(changedPreferences);
      }
      if (emailChanged) {
        await requestEmailChange(values.email.trim());
        notes.push(
          `We sent a confirmation link to ${values.email.trim()}. Your email changes once you confirm it. If it does not arrive, request the change again from this page.`,
        );
      }
      setLoad({ kind: "ready", profile: nextProfile, preferences: nextPreferences });
      // The stored email only changes once the new address is confirmed, so
      // the field returns to the current address (the note names the new one).
      setValues(toFormValues(nextProfile, nextPreferences));
      setSave({ kind: "saved", message: ["Settings saved.", ...notes].join(" ") });
    } catch (error) {
      // Keep whatever the server already confirmed as the new baseline, so
      // only the parts that failed stay marked as unsaved.
      setLoad({ kind: "ready", profile: nextProfile, preferences: nextPreferences });
      if (error instanceof ApiError && error.status === 400) {
        setErrors((prev) => ({ ...prev, ...(emailChanged ? { email: error.message } : {}) }));
      }
      setSave({ kind: "error", message: errorMessage(error, "Could not save your settings.") });
    } finally {
      savingRef.current = false;
    }
  };

  const statusText =
    save.kind === "saving"
      ? "Saving…"
      : save.kind === "saved"
        ? save.message
        : save.kind === "error"
          ? save.message
          : save.kind === "conflict"
            ? "These settings were changed in another session. Reload to see the latest values before saving."
            : dirty
              ? "You have unsaved changes."
              : "";

  const mandatory = new Set(preferences.mandatoryCategories);

  return (
    <form
      className="max-w-lg mx-auto py-8 space-y-8"
      onSubmit={(event) => void onSubmit(event)}
      aria-describedby={statusId}
      noValidate
    >
      <section aria-labelledby={`${statusId}-profile`}>
        <h2 id={`${statusId}-profile`} className="text-xl font-semibold mb-4">
          Profile
        </h2>
        <div className="space-y-4">
          <Input label="Wallet Address" value={walletAddress} readOnly disabled />
          <Input
            label="Alias"
            value={values.alias}
            maxLength={ALIAS_MAX}
            required
            error={errors.alias}
            onChange={(e) => update({ alias: e.target.value })}
          />
          <Input
            label="Email"
            type="email"
            autoComplete="email"
            value={values.email}
            error={errors.email}
            hint="Changing your email sends a confirmation link to the new address."
            onChange={(e) => update({ email: e.target.value })}
          />
        </div>
      </section>

      <section>
        <fieldset aria-labelledby={prefsHeadingId}>
          <legend id={prefsHeadingId} className="text-xl font-semibold mb-4">
            Email notifications
          </legend>
          <div className="space-y-3">
            {preferences.categories.map((category) => {
              const required = mandatory.has(category);
              const inputId = `${statusId}-pref-${category}`;
              return (
                <div key={category} className="flex items-center gap-3">
                  <input
                    id={inputId}
                    type="checkbox"
                    className="h-5 w-5"
                    checked={required ? true : Boolean(values.preferences[category])}
                    disabled={required}
                    aria-describedby={required ? `${inputId}-required` : undefined}
                    onChange={(e) =>
                      update({ preferences: { ...values.preferences, [category]: e.target.checked } })
                    }
                  />
                  <label htmlFor={inputId}>{CATEGORY_LABELS[category] ?? category}</label>
                  {required && (
                    <span id={`${inputId}-required`} className="text-xs text-gray-500">
                      Required for account safety
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </fieldset>
      </section>

      <div className="flex items-center gap-4">
        <button
          type="submit"
          disabled={!dirty || save.kind === "saving"}
          aria-busy={save.kind === "saving"}
          className="bg-blue-600 text-white px-4 py-2 rounded hover:bg-blue-700 disabled:opacity-60"
        >
          {save.kind === "saving" ? "Saving…" : "Save settings"}
        </button>
        {(save.kind === "conflict" || save.kind === "error") && (
          <button
            type="button"
            onClick={() => void fetchSettings()}
            className="px-4 py-2 rounded border border-gray-300"
          >
            {save.kind === "conflict" ? "Reload settings" : "Discard and reload"}
          </button>
        )}
      </div>
      <p
        id={statusId}
        role={save.kind === "error" || save.kind === "conflict" ? "alert" : "status"}
        aria-live={save.kind === "error" || save.kind === "conflict" ? "assertive" : "polite"}
        className={
          save.kind === "error" || save.kind === "conflict" ? "text-sm text-red-600" : "text-sm text-gray-600"
        }
      >
        {statusText}
      </p>
    </form>
  );
}
