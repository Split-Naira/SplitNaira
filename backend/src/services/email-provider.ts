import crypto from "crypto";
import jwt, { type SignOptions } from "jsonwebtoken";
import { logger } from "./logger.js";

/** Documented minimum length for a production email-flow signing secret. */
export const EMAIL_TOKEN_SECRET_MIN_LENGTH = 32;

const KNOWN_DEV_EMAIL_SECRETS = new Set([
  "dev-email-secret",
  "secret",
  "changeme",
  "password",
  "email-token-secret",
]);

const PASSWORD_RESET_TOKEN_TTL = (process.env.PASSWORD_RESET_TOKEN_TTL || "30m") as SignOptions["expiresIn"];
const INVITATION_TOKEN_TTL = (process.env.INVITATION_TOKEN_TTL || "7d") as SignOptions["expiresIn"];
const EMAIL_VERIFICATION_TOKEN_TTL = (process.env.EMAIL_VERIFICATION_TOKEN_TTL || "24h") as SignOptions["expiresIn"];
const EMAIL_CHANGE_TOKEN_TTL = (process.env.EMAIL_CHANGE_TOKEN_TTL || "24h") as SignOptions["expiresIn"];

/**
 * Resolve the dedicated email-flow signing secret (#1736).
 *
 * Production fails closed: no fallback to JWT_SECRET or a development default.
 * Test/development keeps the historical fallbacks so local setup stays simple.
 */
export function resolveEmailTokenSecret(): string {
  const raw = process.env.EMAIL_TOKEN_SECRET;
  const isProduction = process.env.NODE_ENV === "production";

  if (isProduction) {
    const secret = raw?.trim() ?? "";
    if (!secret) {
      throw new Error(
        "EMAIL_TOKEN_SECRET is required in production. Set a dedicated secret (at least 32 characters) separate from JWT_SECRET.",
      );
    }
    if (KNOWN_DEV_EMAIL_SECRETS.has(secret.toLowerCase()) || secret.toLowerCase().startsWith("dev-email")) {
      throw new Error("EMAIL_TOKEN_SECRET must not be a known development default in production.");
    }
    if (secret.length < EMAIL_TOKEN_SECRET_MIN_LENGTH) {
      throw new Error(
        `EMAIL_TOKEN_SECRET must be at least ${EMAIL_TOKEN_SECRET_MIN_LENGTH} characters in production.`,
      );
    }
    if (process.env.JWT_SECRET && secret === process.env.JWT_SECRET) {
      throw new Error(
        "EMAIL_TOKEN_SECRET must be distinct from JWT_SECRET so email-flow tokens can be rotated independently.",
      );
    }
    return secret;
  }

  return raw || process.env.JWT_SECRET || "dev-email-secret";
}

/**
 * Secrets accepted when verifying, newest first. `EMAIL_TOKEN_SECRET_PREVIOUS`
 * stays valid for the overlap window after a rotation so outstanding links
 * keep working until they expire.
 */
function emailTokenSecretsForVerify(): string[] {
  const current = resolveEmailTokenSecret();
  const previous = process.env.EMAIL_TOKEN_SECRET_PREVIOUS?.trim();
  if (previous && previous !== current) {
    return [current, previous];
  }
  return [current];
}

/**
 * A URL that is safe to write to logs: origin and path only. Confirmation and
 * reset links carry their token in the query string, and a logged token is a
 * usable credential (#1450).
 */
export function redactUrlForLog(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "[invalid-url]";
  }
}

/** `someone@example.com` -> `s***@example.com`: enough for the owner to recognise it. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

export interface EmailProvider {
  sendPasswordResetEmail(input: {
    to: string;
    token: string;
    resetUrl: string;
    locale?: string;
  }): Promise<void>;
  sendInvitationEmail(input: {
    to: string;
    token: string;
    inviteUrl: string;
    inviterWalletAddress?: string;
    locale?: string;
  }): Promise<void>;
  sendVerificationEmail(input: {
    to: string;
    token: string;
    verifyUrl: string;
  }): Promise<void>;
  /** Sent to the NEW address; the change only happens when its link is used (#1448). */
  sendEmailChangeConfirmationEmail(input: {
    to: string;
    token: string;
    confirmUrl: string;
  }): Promise<void>;
  /**
   * Sent to the PRIOR address so its owner can spot an unwanted change (#1448).
   * `requested`: a change was asked for, nothing has changed yet.
   * `completed`: the address on the account is now the new one.
   */
  sendEmailChangeNoticeEmail(input: {
    to: string;
    kind: "requested" | "completed";
    newEmailMasked: string;
  }): Promise<void>;
}

export const LOCALIZED_EMAIL_SUBJECTS: Record<string, { reset: string; invite: string }> = {
  en: { reset: "Reset your SplitNaira password", invite: "You've been invited to collaborate on SplitNaira" },
  fr: { reset: "Réinitialiser votre mot de passe SplitNaira", invite: "Vous avez été invité à collaborer sur SplitNaira" },
  es: { reset: "Restablecer su contraseña de SplitNaira", invite: "Has sido invitado a colaborar en SplitNaira" },
  ha: { reset: "Sake saita kalmar sirri ta SplitNaira", invite: "An gayyace ku don haɗin gwiwa akan SplitNaira" },
  yo: { reset: "Atunse ọrọ igbaniwọle SplitNaira rẹ", invite: "A ti pè ọ lati ṣiṣẹ pọ lori SplitNaira" },
  ig: { reset: "Tọgharia okwu mbanye SplitNaira gị", invite: "A kpọọla gị ka gị na SplitNaira rụkọọ ọrụ" },
};

export function getLocalizedSubjects(locale: string = "en") {
  return LOCALIZED_EMAIL_SUBJECTS[locale] || LOCALIZED_EMAIL_SUBJECTS["en"]!;
}

class ConsoleEmailProvider implements EmailProvider {
  async sendPasswordResetEmail(input: { to: string; token: string; resetUrl: string; locale?: string }): Promise<void> {
    const subjects = getLocalizedSubjects(input.locale);
    logger.info("Password reset email queued", {
      to: input.to,
      resetUrl: input.resetUrl,
      subject: subjects.reset,
      locale: input.locale || "en",
      tokenHash: crypto.createHash("sha256").update(input.token).digest("hex"),
    });
  }

  async sendInvitationEmail(input: {
    to: string;
    token: string;
    inviteUrl: string;
    inviterWalletAddress?: string;
    locale?: string;
  }): Promise<void> {
    const subjects = getLocalizedSubjects(input.locale);
    logger.info("Invitation email queued", {
      to: input.to,
      inviteUrl: input.inviteUrl,
      subject: subjects.invite,
      locale: input.locale || "en",
      inviterWalletAddress: input.inviterWalletAddress,
      tokenHash: crypto.createHash("sha256").update(input.token).digest("hex"),
    });
  }

  async sendVerificationEmail(input: { to: string; token: string; verifyUrl: string }): Promise<void> {
    logger.info("Email verification email queued", {
      to: input.to,
      verifyUrl: redactUrlForLog(input.verifyUrl),
      tokenHash: crypto.createHash("sha256").update(input.token).digest("hex"),
    });
  }

  async sendEmailChangeConfirmationEmail(input: { to: string; token: string; confirmUrl: string }): Promise<void> {
    logger.info("Email change confirmation email queued", {
      to: input.to,
      confirmUrl: redactUrlForLog(input.confirmUrl),
      tokenHash: crypto.createHash("sha256").update(input.token).digest("hex"),
    });
  }

  async sendEmailChangeNoticeEmail(input: {
    to: string;
    kind: "requested" | "completed";
    newEmailMasked: string;
  }): Promise<void> {
    logger.info("Email change notice queued", {
      to: input.to,
      kind: input.kind,
      newEmail: input.newEmailMasked,
    });
  }
}

/**
 * Production delivery via the Resend HTTP API. Credentials come only from
 * environment/secret storage; message bodies and tokens are never logged.
 */
class ResendEmailProvider implements EmailProvider {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly apiUrl: string = process.env.EMAIL_API_URL || "https://api.resend.com",
  ) {}

  private async send(input: { to: string; subject: string; text: string; html?: string }): Promise<void> {
    const response = await fetch(`${this.apiUrl.replace(/\/+$/, "")}/emails`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: this.from,
        to: [input.to],
        subject: input.subject,
        text: input.text,
        ...(input.html ? { html: input.html } : {}),
      }),
    });

    if (!response.ok) {
      const providerRequestId = response.headers.get("x-resend-request-id") || undefined;
      throw new Error(
        `Email provider rejected the message (status ${response.status}${providerRequestId ? `, request ${providerRequestId}` : ""})`,
      );
    }
  }

  async sendPasswordResetEmail(input: { to: string; token: string; resetUrl: string; locale?: string }): Promise<void> {
    const subjects = getLocalizedSubjects(input.locale);
    await this.send({
      to: input.to,
      subject: subjects.reset,
      text: `Reset your SplitNaira password:\n${input.resetUrl}\n\nIf you did not request this, you can ignore this email.`,
    });
  }

  async sendInvitationEmail(input: {
    to: string;
    token: string;
    inviteUrl: string;
    inviterWalletAddress?: string;
    locale?: string;
  }): Promise<void> {
    const subjects = getLocalizedSubjects(input.locale);
    await this.send({
      to: input.to,
      subject: subjects.invite,
      text: `You've been invited to collaborate on SplitNaira.\n\nOpen the invite:\n${input.inviteUrl}`,
    });
  }

  async sendVerificationEmail(input: { to: string; token: string; verifyUrl: string }): Promise<void> {
    await this.send({
      to: input.to,
      subject: "Verify your SplitNaira email",
      text: `Confirm this email address belongs to you:\n${input.verifyUrl}\n\nIf you did not create a SplitNaira account, you can ignore this email.`,
    });
  }

  async sendEmailChangeConfirmationEmail(input: { to: string; token: string; confirmUrl: string }): Promise<void> {
    await this.send({
      to: input.to,
      subject: "Confirm your new SplitNaira email",
      text: `Confirm this new email address to finish changing your SplitNaira account email:\n${input.confirmUrl}\n\nIf you did not request this change, do not open the link.`,
    });
  }

  async sendEmailChangeNoticeEmail(input: {
    to: string;
    kind: "requested" | "completed";
    newEmailMasked: string;
  }): Promise<void> {
    const subject =
      input.kind === "requested"
        ? "SplitNaira email change requested"
        : "Your SplitNaira email was changed";
    const body =
      input.kind === "requested"
        ? `An email change to ${input.newEmailMasked} was requested for your SplitNaira account. Nothing has changed yet. If this was not you, secure your account.`
        : `Your SplitNaira account email is now ${input.newEmailMasked}. If this was not you, secure your account immediately.`;
    await this.send({ to: input.to, subject, text: body });
  }
}

export type EmailProviderName = "console" | "resend";

const SUPPORTED_EMAIL_PROVIDERS: ReadonlySet<string> = new Set(["console", "resend"]);

export function resolveEmailProviderName(): EmailProviderName {
  const raw = (process.env.EMAIL_PROVIDER ?? "").trim().toLowerCase();
  const isProduction = process.env.NODE_ENV === "production";

  if (!raw) {
    if (isProduction) {
      throw new Error(
        'EMAIL_PROVIDER is required in production. Supported: "resend". "console" is development/test only.',
      );
    }
    return "console";
  }

  if (!SUPPORTED_EMAIL_PROVIDERS.has(raw)) {
    throw new Error(
      `Unsupported EMAIL_PROVIDER "${raw}". Supported providers: ${[...SUPPORTED_EMAIL_PROVIDERS].join(", ")}.`,
    );
  }

  if (isProduction && raw === "console") {
    throw new Error(
      'EMAIL_PROVIDER=console is not allowed in production. Configure a real delivery provider (e.g. "resend").',
    );
  }

  return raw as EmailProviderName;
}

export function createEmailProvider(name: EmailProviderName = resolveEmailProviderName()): EmailProvider {
  if (name === "console") {
    return new ConsoleEmailProvider();
  }
  if (name === "resend") {
    const apiKey = process.env.RESEND_API_KEY?.trim();
    const from = process.env.EMAIL_FROM?.trim();
    if (!apiKey) {
      throw new Error("RESEND_API_KEY is required when EMAIL_PROVIDER=resend.");
    }
    if (!from) {
      throw new Error("EMAIL_FROM is required when EMAIL_PROVIDER=resend.");
    }
    return new ResendEmailProvider(apiKey, from);
  }
  throw new Error(`Unsupported EMAIL_PROVIDER "${name}".`);
}

let provider: EmailProvider | null = null;

type EmailTokenPurpose = "password_reset" | "invitation" | "email_verification" | "email_change";

const TOKEN_TTL_BY_PURPOSE: Record<EmailTokenPurpose, SignOptions["expiresIn"]> = {
  password_reset: PASSWORD_RESET_TOKEN_TTL,
  invitation: INVITATION_TOKEN_TTL,
  email_verification: EMAIL_VERIFICATION_TOKEN_TTL,
  email_change: EMAIL_CHANGE_TOKEN_TTL,
};

export interface EmailFlowTokenClaims {
  /**
   * Session version the token was issued against (#1446). Password reset
   * tokens carry it so a confirm only succeeds once: the confirm bumps the
   * version, which makes the same token stale.
   */
  sv?: number;
  /**
   * Unique token id (#1444). Present on email verification tokens so each
   * issued link is distinguishable even when two links are created in the
   * same second.
   */
  jti?: string;
  /** User id an email-change token was issued for. */
  uid?: string;
  /** Normalized email address an email-change token replaces. */
  prev?: string;
}

export function signEmailFlowToken(
  email: string,
  purpose: EmailTokenPurpose,
  claims: EmailFlowTokenClaims = {}
): string {
  return jwt.sign({ email, purpose, ...claims }, resolveEmailTokenSecret(), {
    expiresIn: TOKEN_TTL_BY_PURPOSE[purpose],
  });
}

export function verifyEmailFlowToken(
  token: string,
  expectedPurpose: EmailTokenPurpose
): ({ email: string } & EmailFlowTokenClaims) | null {
  const secrets = emailTokenSecretsForVerify();
  for (const secret of secrets) {
    try {
      const payload = jwt.verify(token, secret) as {
        email?: string;
        purpose?: string;
        sv?: unknown;
        jti?: unknown;
        uid?: unknown;
        prev?: unknown;
      };
      if (payload.purpose !== expectedPurpose || !payload.email) {
        return null;
      }

      return {
        email: payload.email,
        ...(typeof payload.sv === "number" ? { sv: payload.sv } : {}),
        ...(typeof payload.jti === "string" ? { jti: payload.jti } : {}),
        ...(typeof payload.uid === "string" ? { uid: payload.uid } : {}),
        ...(typeof payload.prev === "string" ? { prev: payload.prev } : {}),
      };
    } catch {
      // Try the previous secret during a rotation overlap, then give up.
    }
  }
  return null;
}

export function getEmailProvider(): EmailProvider {
  if (!provider) {
    provider = createEmailProvider();
  }
  return provider;
}

/** Test seam: inject a provider (or reset to null to re-read env). */
export function setEmailProvider(next: EmailProvider | null): void {
  provider = next;
}
