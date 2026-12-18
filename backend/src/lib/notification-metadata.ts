import type { NotificationCategory } from "../entities/Notification.js";

/**
 * Safe metadata contract for notifications (#1749).
 *
 * Producers may only attach a small, typed set of fields per event type or
 * category. Unknown keys, nested values, credential-like keys and URL-like
 * values are stripped before the metadata is stored or returned to a client.
 * Navigation links are never taken from metadata; they are built from an
 * allowlisted resource type and a validated resource identifier.
 */

const COMMON_METADATA_FIELDS = [
  "status",
  "amount",
  "token",
  "txHash",
  "projectId",
  "roundId",
  "changedAt",
] as const;

export const EVENT_METADATA_FIELDS: Record<string, readonly string[]> = {
  "payment.settled": ["amount", "token", "txHash", "status", "projectId", "roundId"],
  "payment.failed": ["amount", "token", "txHash", "status", "projectId", "roundId", "failureCode"],
  "payment.claimed": ["amount", "token", "txHash", "status", "projectId", "roundId"],
  "split.created": ["projectId", "title", "status"],
  "split.funded": ["projectId", "roundId", "amount", "token", "status"],
  "split.locked": ["projectId", "status"],
  "split.updated": ["projectId", "title", "status", "changedFields"],
  "split.cancelled": ["projectId", "status"],
  "split.completed": ["projectId", "status", "roundId"],
  "participant.invited": ["projectId", "role", "status"],
  "participant.joined": ["projectId", "role", "status"],
  "participant.removed": ["projectId", "role", "status"],
  "security.alert": ["alertType", "category", "changedAt"],
  "security.preference_updated": ["category", "status", "changedAt"],
  "system.announcement": ["announcementId", "status"],
};

export const CATEGORY_METADATA_FIELDS: Record<NotificationCategory, readonly string[]> = {
  security: ["alertType", "category", "status", "changedAt"],
  payment: ["amount", "token", "txHash", "status", "projectId", "roundId", "failureCode"],
  project: ["projectId", "title", "status", "changedFields", "amount", "token", "roundId"],
  participant: ["projectId", "role", "status", "changedFields"],
  system: ["announcementId", "status", "changedAt"],
};

/** Keys that must never be persisted or returned, regardless of event type. */
const SENSITIVE_KEY_PATTERN =
  /pass(word)?|secret|private|seed|mnemonic|api[-_]?key|authorization|cookie|session|signature|sign(ed)?[-_]?xdr|xdr|credential|access[-_]?token|refresh[-_]?token|bearer|jwt/i;

/** Values that look like an external or active-content URL. */
const URL_LIKE_PATTERN =
  /^[a-z][a-z0-9+.-]*:|^\/\/|^www\.|^[^@\s]+@[^@\s]+\.[^@\s]+$/i;

/** Values that look like raw secrets or signed payloads. */
const SECRET_VALUE_PATTERN =
  /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$|^S[A-Z2-7]{55}$|^Bearer\s+/i;

const MAX_STRING_LENGTH = 200;

const SAFE_RESOURCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Allowlisted internal link builders. Unknown types produce no link. */
const RESOURCE_LINK_BUILDERS: Record<string, (id: string) => string> = {
  split: (id) => `/app?project=${encodeURIComponent(id)}`,
  project: (id) => `/app?project=${encodeURIComponent(id)}`,
  payment: (id) => `/receipts/${encodeURIComponent(id)}`,
  transaction: (id) => `/receipts/${encodeURIComponent(id)}`,
  participant: (id) => `/app?participant=${encodeURIComponent(id)}`,
  security: () => "/dashboard/settings",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn<T extends object>(obj: T, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function eventTypeOf(eventKey: string | null | undefined): string | null {
  if (!eventKey) return null;
  const prefix = eventKey.split(":")[0]?.trim().toLowerCase();
  return prefix && hasOwn(EVENT_METADATA_FIELDS, prefix) ? prefix : null;
}

function allowedFieldsFor(
  category: string,
  eventKey?: string | null,
): readonly string[] {
  const eventType = eventTypeOf(eventKey);
  if (eventType) return EVENT_METADATA_FIELDS[eventType]!;
  if (hasOwn(CATEGORY_METADATA_FIELDS, category)) {
    return CATEGORY_METADATA_FIELDS[category as NotificationCategory]!;
  }
  return COMMON_METADATA_FIELDS;
}

function sanitizeMetadataValue(value: unknown): string | number | boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;

  // Drop control characters and trim, then enforce a bounded length.
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (!cleaned || cleaned.length > MAX_STRING_LENGTH) return null;
  if (URL_LIKE_PATTERN.test(cleaned)) return null;
  if (SECRET_VALUE_PATTERN.test(cleaned)) return null;
  if (/[<>]/.test(cleaned)) return null;
  return cleaned;
}

/**
 * Returns a sanitized copy of producer metadata, or null when the input is
 * absent or not a plain object. Unknown/invalid fields are stripped rather
 * than rejected so older persisted rows and in-flight producers stay safe.
 */
export function sanitizeNotificationMetadata(
  metadata: unknown,
  options: { category?: string; eventKey?: string | null } = {},
): Record<string, string | number | boolean> | null {
  if (!isPlainObject(metadata)) return null;

  const allowed = new Set(
    allowedFieldsFor(options.category ?? "system", options.eventKey),
  );
  const sanitized: Record<string, string | number | boolean> = {};

  for (const [key, raw] of Object.entries(metadata)) {
    if (!allowed.has(key)) continue;
    if (SENSITIVE_KEY_PATTERN.test(key)) continue;
    const value = sanitizeMetadataValue(raw);
    if (value === null) continue;
    sanitized[key] = value;
  }

  return sanitized;
}

/** Builds an internal navigation link from an allowlisted resource type and ID. */
export function buildResourceLink(
  resourceType: string | null | undefined,
  resourceId: string | null | undefined,
): string | null {
  if (!resourceType || !resourceId) return null;
  const type = resourceType.trim().toLowerCase();
  if (!hasOwn(RESOURCE_LINK_BUILDERS, type)) return null;
  const builder = RESOURCE_LINK_BUILDERS[type]!;
  const id = resourceId.trim();
  if (!SAFE_RESOURCE_ID_PATTERN.test(id)) return null;
  return builder(id);
}

/**
 * Validates a persisted or incoming resource reference. Returns null when the
 * type is not allowlisted or the identifier contains unsafe characters.
 */
export function sanitizeNotificationResource(
  resourceType: string | null | undefined,
  resourceId: string | null | undefined,
): { type: string; id: string; link: string | null } | null {
  if (!resourceType || !resourceId) return null;
  const type = resourceType.trim().toLowerCase();
  if (!hasOwn(RESOURCE_LINK_BUILDERS, type)) return null;
  const id = resourceId.trim();
  if (!SAFE_RESOURCE_ID_PATTERN.test(id)) return null;
  return { type, id, link: buildResourceLink(type, id) };
}

export interface SerializableNotification {
  id: string;
  category: string;
  title: string;
  body: string;
  eventKey?: string | null;
  resourceType: string | null;
  resourceId: string | null;
  metadata: unknown;
  readAt: Date | null;
  createdAt: Date;
}

/**
 * Shapes a notification for the API (#1749).
 *
 * Metadata is filtered through the per-category/event contract on every read,
 * so rows persisted before validation existed cannot leak secrets or URLs.
 * The navigation link is always derived from the allowlisted resource builder,
 * never from stored metadata or a producer-provided URL.
 */
export function serializeNotification(notification: SerializableNotification) {
  const resource = sanitizeNotificationResource(
    notification.resourceType,
    notification.resourceId,
  );
  const metadata = sanitizeNotificationMetadata(notification.metadata, {
    category: notification.category,
    eventKey: notification.eventKey,
  });

  return {
    id: notification.id,
    category: notification.category,
    title: notification.title,
    body: notification.body,
    resource: resource ? { type: resource.type, id: resource.id } : null,
    link: resource?.link ?? null,
    metadata,
    read: notification.readAt !== null,
    readAt: notification.readAt?.toISOString() ?? null,
    createdAt: notification.createdAt.toISOString(),
  };
}
