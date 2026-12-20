import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { logger } from "../services/logger.js";

/**
 * A Stellar contract ID: `C` + 55 base32 characters.
 *
 * Issue #1502: the regex alone is a *format* check and nothing more. A value can
 * satisfy it and still be rejected by the network, because a StrKey carries a
 * trailing CRC-16 checksum over its own payload. The previous schema let such a
 * value through to startup, where the failure surfaced much later as an opaque
 * "contract not found" on the first real call.
 *
 * `StrKey.isValidContract` checks format *and* checksum. The regex is kept
 * alongside it purely to produce a precise message for the case it can explain:
 * wrong shape. The checksum case gets its own message, because "looks like a
 * contract ID but does not checksum" needs different advice from "is not
 * contract-shaped at all".
 */
const stellarContractIdSchema = z
  .string()
  .min(1, "CONTRACT_ID must not be empty - deploy the Soroban contract first")
  .regex(
    /^C[A-Z2-7]{55}$/,
    "CONTRACT_ID must be a Stellar contract address: 'C' followed by 55 base32 characters (A-Z, 2-7)",
  )
  .refine(
    (value) => StrKey.isValidContract(value),
    "CONTRACT_ID is well-formed but its StrKey checksum does not match. Copy it from the explorer or `stellar contract list` rather than transcribing it — a single wrong character passes a format check and then fails on-chain.",
  );

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function validateStellarEndpointUrl(
  value: string,
  key: string,
  options: { requireHttps: boolean },
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return `${key} must be a valid URL`;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return `${key} must use http or https`;
  }

  if (parsed.username || parsed.password) {
    return `${key} must not include URL credentials`;
  }

  if (parsed.protocol === "http:") {
    if (options.requireHttps) {
      return `${key} must use https in production`;
    }
    if (!isLoopbackHostname(parsed.hostname)) {
      return `${key} may use http only for loopback/local development endpoints`;
    }
  }

  return null;
}

const backendEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),

  PORT: z
    .string()
    .optional()
    .default("3001")
    .refine((val) => {
      const n = Number(val);
      return Number.isInteger(n) && n >= 1 && n <= 65535;
    }, "PORT must be a valid port number between 1 and 65535"),

  CORS_ORIGIN: z.string().optional(),
  LOG_LEVEL: z.string().optional().default("info"),
  LOG_FORMAT: z.enum(["json", "pretty"]).optional().default("pretty"),

  SENTRY_DSN: z.string().url("SENTRY_DSN must be a valid URL").optional(),
  SENTRY_ENVIRONMENT: z.string().optional(),
  SENTRY_SCRUB_WALLET_ADDRESSES: z
    .enum(["true", "false"])
    .optional()
    .default("true"),

    LOG_SCRUB_WALLET_ADDRESSES: z
  .enum(["true", "false"])
  .optional()
  .default(process.env.NODE_ENV === "production" ? "true" : "false"),

  PAYMENTS_ADMIN_API_KEY: z.string().optional(),
  PAYMENTS_ADMIN_WRITE_ENABLED: z
    .enum(["true", "false"])
    .optional()
    .default("true"),

  // Issue #1783: operator authorization grants and bounded backfill range.
  OPS_OPERATOR_GRANTS: z.string().optional(),
  OPS_BACKFILL_MAX_LEDGER_WINDOW: z
    .string()
    .optional()
    .refine(
      (val) => val === undefined || val.trim() === "" || (Number.isInteger(Number(val)) && Number(val) > 0),
      "OPS_BACKFILL_MAX_LEDGER_WINDOW must be a positive integer",
    ),

  // Email-flow token signing (#1736) and delivery provider selection (#1735).
  EMAIL_TOKEN_SECRET: z.string().optional(),
  EMAIL_TOKEN_SECRET_PREVIOUS: z.string().optional(),
  EMAIL_PROVIDER: z.enum(["console", "resend"]).optional(),
  EMAIL_FROM: z.string().optional(),
  RESEND_API_KEY: z.string().optional(),

  STRICT_RESPONSE_VALIDATION: z
    .enum(["true", "false"])
    .optional()
    .default("false"),

  DATABASE_URL: z
    .string()
    .url("DATABASE_URL must be a valid PostgreSQL connection string"),

  HORIZON_URL: z
    .string()
    .min(1, "HORIZON_URL must not be empty")
    .url("HORIZON_URL must be a valid URL, e.g. https://horizon-testnet.stellar.org"),

  SOROBAN_RPC_URL: z
    .string()
    .min(1, "SOROBAN_RPC_URL must not be empty")
    .url("SOROBAN_RPC_URL must be a valid URL, e.g. https://soroban-testnet.stellar.org"),

  // Optional comma-separated fallback endpoints. Parsed and URL-validated by the RPC health policy.
  SOROBAN_RPC_BACKUP_URLS: z.string().optional().default(""),

  SOROBAN_NETWORK_PASSPHRASE: z
    .string()
    .min(1, "SOROBAN_NETWORK_PASSPHRASE must not be empty"),

  CONTRACT_ID: stellarContractIdSchema,

  SIMULATOR_ACCOUNT: z
    .string()
    .min(1, "SIMULATOR_ACCOUNT must not be empty"),

  RATE_LIMIT_WINDOW_MS: z.string().optional(),
  RATE_LIMIT_MAX: z.string().optional(),

  WALLET_CHALLENGE_TTL_MS: z
    .string()
    .optional()
    .refine(
      (val) => val === undefined || (Number.isInteger(Number(val)) && Number(val) > 0),
      "WALLET_CHALLENGE_TTL_MS must be a positive integer",
    ),
  SHUTDOWN_FORCE_TIMEOUT_MS: z.string().optional(),

  READ_CACHE_TTL_MS: z
    .string()
    .optional()
    .refine(
      (val) => val === undefined || (Number.isInteger(Number(val)) && Number(val) > 0),
      "READ_CACHE_TTL_MS must be a positive integer",
    ),

  READ_CACHE_MAX_ENTRIES: z
    .string()
    .optional()
    .refine(
      (val) => val === undefined || (Number.isInteger(Number(val)) && Number(val) > 0),
      "READ_CACHE_MAX_ENTRIES must be a positive integer",
    ),

  DATABASE_POOL_MAX: z
    .string()
    .optional()
    .refine(
      (val) => val === undefined || (Number.isInteger(Number(val)) && Number(val) > 0),
      "DATABASE_POOL_MAX must be a positive integer",
    ),

  DATABASE_POOL_IDLE_MS: z
    .string()
    .optional()
    .refine(
      (val) => val === undefined || (Number.isInteger(Number(val)) && Number(val) > 0),
      "DATABASE_POOL_IDLE_MS must be a positive integer",
    ),

  DATABASE_POOL_CONN_TIMEOUT_MS: z
    .string()
    .optional()
    .refine(
      (val) => val === undefined || (Number.isInteger(Number(val)) && Number(val) > 0),
      "DATABASE_POOL_CONN_TIMEOUT_MS must be a positive integer",
    ),

  MAINNET_CONTRACT_ID: stellarContractIdSchema.optional(),

  RENDER_BACKEND_DEPLOY_HOOK_URL: z
    .string()
    .url("RENDER_BACKEND_DEPLOY_HOOK_URL must be a valid URL")
    .optional(),
}).superRefine((data, ctx) => {
  const requireHttps = data.NODE_ENV === "production";

  const horizonIssue = validateStellarEndpointUrl(data.HORIZON_URL, "HORIZON_URL", { requireHttps });
  if (horizonIssue) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["HORIZON_URL"], message: horizonIssue });
  }

  const rpcIssue = validateStellarEndpointUrl(data.SOROBAN_RPC_URL, "SOROBAN_RPC_URL", { requireHttps });
  if (rpcIssue) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["SOROBAN_RPC_URL"], message: rpcIssue });
  }

  const backups = data.SOROBAN_RPC_BACKUP_URLS
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
  for (const backup of backups) {
    const backupIssue = validateStellarEndpointUrl(backup, "SOROBAN_RPC_BACKUP_URLS", { requireHttps });
    if (backupIssue) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["SOROBAN_RPC_BACKUP_URLS"],
        message: backupIssue,
      });
      break;
    }
  }

  if (data.NODE_ENV === "production") {
    if (!data.CORS_ORIGIN || data.CORS_ORIGIN.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["CORS_ORIGIN"],
        message:
          "CORS_ORIGIN is required in production. Set it to a comma-separated list of allowed frontend origins (e.g. https://app.splitnaira.com).",
      });
    } else {
      const origins = data.CORS_ORIGIN.split(",").map((o) => o.trim());
      if (origins.includes("*")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["CORS_ORIGIN"],
          message:
            "CORS_ORIGIN must not contain '*' in production. Specify explicit frontend origin(s).",
        });
      }
    }

    if (!data.PAYMENTS_ADMIN_API_KEY || data.PAYMENTS_ADMIN_API_KEY.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["PAYMENTS_ADMIN_API_KEY"],
        message:
          "PAYMENTS_ADMIN_API_KEY is required in production to protect /splits/admin wallet and payment operations.",
      });
    }

    // Email-flow signing secret (#1736): fail closed, separate from JWT_SECRET.
    const KNOWN_DEV_EMAIL_SECRETS = new Set([
      "dev-email-secret",
      "secret",
      "changeme",
      "password",
      "email-token-secret",
    ]);
    const emailSecret = data.EMAIL_TOKEN_SECRET?.trim();
    if (!emailSecret) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["EMAIL_TOKEN_SECRET"],
        message:
          "EMAIL_TOKEN_SECRET is required in production. Set a dedicated secret of at least 32 characters, distinct from JWT_SECRET. Rotate via EMAIL_TOKEN_SECRET_PREVIOUS overlap.",
      });
    } else if (
      emailSecret.length < 32 ||
      KNOWN_DEV_EMAIL_SECRETS.has(emailSecret.toLowerCase()) ||
      emailSecret.toLowerCase().startsWith("dev-email")
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["EMAIL_TOKEN_SECRET"],
        message:
          "EMAIL_TOKEN_SECRET must be at least 32 characters and must not be a known development default.",
      });
    } else if (process.env.JWT_SECRET && emailSecret === process.env.JWT_SECRET) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["EMAIL_TOKEN_SECRET"],
        message:
          "EMAIL_TOKEN_SECRET must be distinct from JWT_SECRET so email-flow tokens can be rotated independently of API JWTs.",
      });
    }

    // Delivery provider (#1735): console is development/test only.
    if (!data.EMAIL_PROVIDER) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["EMAIL_PROVIDER"],
        message:
          'EMAIL_PROVIDER is required in production. Supported: "resend". "console" is development/test only.',
      });
    } else if (data.EMAIL_PROVIDER === "console") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["EMAIL_PROVIDER"],
        message:
          'EMAIL_PROVIDER=console is not allowed in production. Configure a real delivery provider (e.g. "resend").',
      });
    } else if (data.EMAIL_PROVIDER === "resend") {
      if (!data.RESEND_API_KEY?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["RESEND_API_KEY"],
          message: "RESEND_API_KEY is required when EMAIL_PROVIDER=resend.",
        });
      }
      if (!data.EMAIL_FROM?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["EMAIL_FROM"],
          message: "EMAIL_FROM is required when EMAIL_PROVIDER=resend.",
        });
      }
    }
  }
});

export type BackendEnv = z.infer<typeof backendEnvSchema>;

export function validateEnv(): BackendEnv {
  const result = backendEnvSchema.safeParse(process.env);

  if (!result.success) {
    const lines = result.error.issues.map((issue) => {
      const key = issue.path.join(".") || "unknown";
      return `  x  ${key}: ${issue.message}`;
    });

    throw new Error(
      [
        "[env] Server cannot start - fix the following environment variable issues:",
        ...lines,
        "",
        "Copy backend/.env.example to backend/.env and fill in the missing values."
      ].join("\n")
    );
  }

  return result.data;
}

let cachedEnv: BackendEnv | null = null;

export function getEnv(): BackendEnv {
  if (!cachedEnv) {
    cachedEnv = validateEnv();
  }
  return cachedEnv;
}

export function clearEnvCache(): void {
  cachedEnv = null;
}

export interface EnvIssue {
  key: string;
  message: string;
}

export type EnvDiagnosticsResult =
  | { ok: true }
  | { ok: false; issues: EnvIssue[] };

export function getEnvDiagnostics(): EnvDiagnosticsResult {
  const result = backendEnvSchema.safeParse(process.env);

  if (result.success) {
    return { ok: true };
  }

  return {
    ok: false,
    issues: result.error.issues.map((issue) => ({
      key: issue.path.join(".") || "unknown",
      message: issue.message
    }))
  };
}

export function printEnvDiagnostics(): void {
  const vars: Array<{ key: string; required: boolean }> = [
    { key: "NODE_ENV", required: false },
    { key: "PORT", required: false },
    { key: "CORS_ORIGIN", required: false },
    { key: "LOG_LEVEL", required: false },
    { key: "LOG_FORMAT", required: false },
    { key: "SENTRY_DSN", required: false },
    { key: "SENTRY_ENVIRONMENT", required: false },
    { key: "PAYMENTS_ADMIN_API_KEY", required: false },
    { key: "PAYMENTS_ADMIN_WRITE_ENABLED", required: false },
    { key: "OPS_OPERATOR_GRANTS", required: false },
    { key: "OPS_BACKFILL_MAX_LEDGER_WINDOW", required: false },
    { key: "EMAIL_TOKEN_SECRET", required: false },
    { key: "EMAIL_TOKEN_SECRET_PREVIOUS", required: false },
    { key: "EMAIL_PROVIDER", required: false },
    { key: "EMAIL_FROM", required: false },
    { key: "RESEND_API_KEY", required: false },
    { key: "STRICT_RESPONSE_VALIDATION", required: false },
    { key: "DATABASE_URL", required: true },
    { key: "HORIZON_URL", required: true },
    { key: "SOROBAN_RPC_URL", required: true },
    { key: "SOROBAN_RPC_BACKUP_URLS", required: false },
    { key: "SOROBAN_NETWORK_PASSPHRASE", required: true },
    { key: "CONTRACT_ID", required: true },
    { key: "SIMULATOR_ACCOUNT", required: true },
    { key: "MAINNET_CONTRACT_ID", required: false },
    { key: "RENDER_BACKEND_DEPLOY_HOOK_URL", required: false },
    { key: "DATABASE_POOL_MAX", required: false },
    { key: "DATABASE_POOL_IDLE_MS", required: false },
    { key: "DATABASE_POOL_CONN_TIMEOUT_MS", required: false },
    { key: "READ_CACHE_TTL_MS", required: false },
    { key: "READ_CACHE_MAX_ENTRIES", required: false }
  ];

  logger.info("[env] Environment diagnostics:");

  for (const { key, required } of vars) {
    const raw = process.env[key];
    const present = raw !== undefined && raw.trim().length > 0;

    let marker: string;
    if (present) {
      marker = "ok";
    } else if (required) {
      marker = "MISSING";
    } else {
      marker = "(default)";
    }

    const display = present ? ` = ${truncate(raw)}` : "";
    logger.info(`  ${marker}  ${key}${display}`);
  }

  const corsRaw = process.env.CORS_ORIGIN;
  if (corsRaw) {
    const origins = corsRaw.split(",").map((o) => o.trim());
    logger.info(`  CORS_ORIGIN resolved to: ${JSON.stringify(origins)}`);
  }
}

function truncate(value: string, max = 48): string {
  return value.length > max ? `${value.slice(0, max)}...` : value;
}
