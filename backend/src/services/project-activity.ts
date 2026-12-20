/**
 * Project activity timeline (#1729).
 *
 * Reads the persisted `ProjectEditHistory` rows for a project and turns them
 * into a safe, paginated timeline. Every entry here is an *off-chain*
 * application event (metadata edits, collaborator edits, expiry changes,
 * archive/restore). On-chain contract events are served separately by
 * `GET /splits/:projectId/history`, and the `source` field keeps the two
 * apart for clients that render them side by side.
 *
 * Pagination is keyset-based on `(createdAt DESC, id DESC)` so that rows
 * written while a client is paging never shift or duplicate earlier pages.
 */

import { ProjectEditHistory } from "../entities/ProjectEditHistory.js";
import { getDataSource } from "./database.js";

export const ACTIVITY_DEFAULT_LIMIT = 20;
export const ACTIVITY_MAX_LIMIT = 100;

export const REDACTED = "[REDACTED]";

/**
 * Keys whose values must never leave the server, matched case-insensitively
 * anywhere inside the key name (`walletSecret`, `authToken`, `signedXdr` …).
 */
const SENSITIVE_KEY_PATTERN =
  /secret|token|signature|signed|private|seed|mnemonic|password|passphrase|jwt|xdr|credential|session|cookie|email|phone|ip(address)?$|apikey|api_key|authorization/i;

const MAX_DEPTH = 4;
const MAX_STRING_LENGTH = 200;

export interface ProjectActivityItem {
  id: string;
  projectId: string;
  actor: string;
  action: string;
  /** Always `off_chain` for edit-history rows; on-chain events come from `/history`. */
  source: "off_chain";
  occurredAt: string;
  summary: string;
  changes: Record<string, unknown> | null;
}

export interface ProjectActivityPage {
  items: ProjectActivityItem[];
  nextCursor: string | null;
}

interface ActivityCursor {
  createdAt: string;
  id: string;
}

export class InvalidActivityCursorError extends Error {
  constructor() {
    super("Invalid activity cursor.");
    this.name = "InvalidActivityCursorError";
  }
}

export function encodeActivityCursor(cursor: ActivityCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeActivityCursor(raw: string): ActivityCursor {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as ActivityCursor).createdAt === "string" &&
      typeof (parsed as ActivityCursor).id === "string" &&
      !Number.isNaN(new Date((parsed as ActivityCursor).createdAt).getTime())
    ) {
      return parsed as ActivityCursor;
    }
  } catch {
    // fall through
  }
  throw new InvalidActivityCursorError();
}

/** Looks like a Stellar secret seed (S + 55 base32 chars). */
function looksLikeSecretSeed(value: string): boolean {
  return /^S[A-Z2-7]{55}$/.test(value);
}

function looksLikeEmail(value: string): boolean {
  return /[^\s@]+@[^\s@]+\.[^\s@]+/.test(value);
}

/**
 * Recursively redacts credential-like keys and values. Unknown structures
 * are truncated rather than passed through so a malformed row cannot leak a
 * large blob to every collaborator.
 */
export function redactActivityValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "string") {
    if (looksLikeSecretSeed(value) || looksLikeEmail(value)) return REDACTED;
    return value.length > MAX_STRING_LENGTH ? `${value.slice(0, MAX_STRING_LENGTH)}…` : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactActivityValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY_PATTERN.test(key) ? REDACTED : redactActivityValue(inner, depth + 1);
    }
    return out;
  }
  return REDACTED;
}

function redactActor(actor: string): string {
  if (looksLikeEmail(actor) || looksLikeSecretSeed(actor)) return REDACTED;
  return actor;
}

const ACTION_LABELS: Record<string, string> = {
  "split.created": "Project created",
  "project.locked": "Project locked",
  "metadata.updated": "Metadata updated",
  "collaborators.updated": "Collaborators updated",
  "expiration.configured": "Expiration set",
  "expiration.updated": "Expiration updated",
  "expiration.cleared": "Expiration cleared",
  "expiration.reached": "Project expired",
  "project.archived": "Project archived",
  "project.restored": "Project restored",
};

/** One-line, already-redacted description suitable for a timeline row. */
export function summarizeActivity(
  action: string,
  changes: Record<string, unknown> | null,
): string {
  const label = ACTION_LABELS[action] ?? action.replace(/[._]/g, " ");
  if (!changes) return label;

  if (action.startsWith("expiration.")) {
    const expiresAt = changes.expiresAt;
    return typeof expiresAt === "string" ? `${label}: ${expiresAt}` : label;
  }
  if (action === "collaborators.updated" && Array.isArray(changes.collaborators)) {
    return `${label}: ${changes.collaborators.length} collaborator(s)`;
  }
  const fields = Object.keys(changes).filter(
    (key) => key !== "onChain" && changes[key] !== REDACTED,
  );
  return fields.length > 0 ? `${label} (${fields.join(", ")})` : label;
}

export function toActivityItem(entry: ProjectEditHistory): ProjectActivityItem {
  const changes = entry.changes
    ? (redactActivityValue(entry.changes) as Record<string, unknown>)
    : null;
  return {
    id: entry.id,
    projectId: entry.projectId,
    actor: redactActor(entry.actor),
    action: entry.action,
    source: "off_chain",
    occurredAt: entry.createdAt.toISOString(),
    summary: summarizeActivity(entry.action, changes),
    changes,
  };
}

/**
 * Returns one page of a project's off-chain activity, newest first.
 * The query is always scoped to `projectId`; authorization happens in the
 * route before this is called.
 */
export async function listProjectActivity(
  projectId: string,
  options: { cursor?: string; limit?: number } = {},
): Promise<ProjectActivityPage> {
  const limit = Math.min(
    Math.max(1, Math.trunc(options.limit ?? ACTIVITY_DEFAULT_LIMIT)),
    ACTIVITY_MAX_LIMIT,
  );
  const cursor = options.cursor ? decodeActivityCursor(options.cursor) : null;

  const qb = getDataSource()
    .getRepository(ProjectEditHistory)
    .createQueryBuilder("h")
    .where("h.projectId = :projectId", { projectId })
    // Prepared-but-unconfirmed transactions and internal projection rows are
    // not history (see project-history.ts / project-expiration.ts).
    .andWhere("h.action NOT LIKE :intentPrefix", { intentPrefix: "intent.%" })
    .andWhere("h.action <> :projection", { projection: "expiration.state" })
    .orderBy("h.createdAt", "DESC")
    .addOrderBy("h.id", "DESC")
    .take(limit + 1);

  if (cursor) {
    qb.andWhere("(h.createdAt < :cAt OR (h.createdAt = :cAt AND h.id < :cId))", {
      cAt: new Date(cursor.createdAt),
      cId: cursor.id,
    });
  }

  const rows = await qb.getMany();
  return paginateActivityRows(rows, limit);
}

/** Split out so ordering/cursor behaviour is testable without a database. */
export function paginateActivityRows(
  rows: ProjectEditHistory[],
  limit: number,
): ProjectActivityPage {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor =
    rows.length > limit && last
      ? encodeActivityCursor({ createdAt: last.createdAt.toISOString(), id: last.id })
      : null;
  return { items: page.map(toActivityItem), nextCursor };
}
