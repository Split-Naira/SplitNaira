import { describe, expect, it } from "vitest";
import {
  buildResourceLink,
  sanitizeNotificationMetadata,
  sanitizeNotificationResource,
  serializeNotification,
} from "../lib/notification-metadata.js";

const baseNotification = {
  id: "n-1",
  category: "payment",
  title: "Payment settled",
  body: "A payout settled.",
  eventKey: "payment.settled:payment:abc:",
  resourceType: "payment",
  resourceId: "a".repeat(64),
  metadata: null,
  readAt: null,
  createdAt: new Date("2026-01-02T03:04:05.000Z"),
};

describe("notification metadata validation (#1749)", () => {
  it("keeps allowed fields for the event type", () => {
    const result = sanitizeNotificationMetadata(
      { amount: "100.50", token: "USDC", status: "completed" },
      { category: "payment", eventKey: "payment.settled:payment:tx:" },
    );
    expect(result).toEqual({ amount: "100.50", token: "USDC", status: "completed" });
  });

  it("strips unknown fields for the event type", () => {
    const result = sanitizeNotificationMetadata(
      { status: "completed", evilField: "value", nested: { a: 1 } },
      { category: "payment", eventKey: "payment.settled:payment:tx:" },
    );
    expect(result).toEqual({ status: "completed" });
  });

  it("strips credentials and secret-like keys and values", () => {
    const result = sanitizeNotificationMetadata(
      {
        status: "completed",
        apiKey: "abc",
        password: "hunter2",
        signature: "rawsig",
        signedXdr: "AAAA",
        txHash: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdef",
      },
      { category: "payment", eventKey: "payment.settled:payment:tx:" },
    );
    expect(result).toEqual({ status: "completed" });
  });

  it("strips external and active-content URLs", () => {
    const result = sanitizeNotificationMetadata(
      {
        status: "completed",
        title: "https://evil.example/steal",
        projectId: "javascript:alert(1)",
        token: "//evil.example/x",
        changedFields: "<img src=x onerror=alert(1)>",
      },
      { category: "project", eventKey: "split.updated:split:1:" },
    );
    expect(result).toEqual({ status: "completed" });
  });

  it("handles malformed metadata without throwing", () => {
    expect(sanitizeNotificationMetadata(null)).toBeNull();
    expect(sanitizeNotificationMetadata("not-an-object")).toBeNull();
    expect(sanitizeNotificationMetadata(["a", "b"])).toBeNull();
    expect(sanitizeNotificationMetadata(42)).toBeNull();
  });

  it("returns an empty object after sanitizing an object with only bad fields", () => {
    expect(
      sanitizeNotificationMetadata(
        { password: "x", url: "https://example.com" },
        { category: "security", eventKey: "security.alert:security:1:" },
      ),
    ).toEqual({});
  });
});

describe("notification resource links (#1749)", () => {
  it("builds allowlisted links for valid project and transaction resources", () => {
    expect(buildResourceLink("split", "project-123")).toBe("/app?project=project-123");
    expect(buildResourceLink("payment", "a".repeat(64))).toBe(
      `/receipts/${"a".repeat(64)}`,
    );
  });

  it("returns null for unknown types or unsafe identifiers", () => {
    expect(buildResourceLink("unknown", "abc")).toBeNull();
    expect(buildResourceLink("split", "../admin")).toBeNull();
    expect(buildResourceLink("split", "https://evil.example")).toBeNull();
    expect(buildResourceLink("payment", "abc?x=1")).toBeNull();
    expect(buildResourceLink("split", "")).toBeNull();
  });

  it("sanitizes resource references", () => {
    expect(sanitizeNotificationResource("split", "abc")).toEqual({
      type: "split",
      id: "abc",
      link: "/app?project=abc",
    });
    expect(sanitizeNotificationResource("evil", "abc")).toBeNull();
    expect(sanitizeNotificationResource("split", "a/b")).toBeNull();
  });
});

describe("serializeNotification (#1749)", () => {
  it("returns sanitized metadata and a derived link for valid rows", () => {
    const result = serializeNotification({
      ...baseNotification,
      metadata: { amount: "10", token: "USDC", password: "nope" },
    });

    expect(result.resource).toEqual({ type: "payment", id: "a".repeat(64) });
    expect(result.link).toBe(`/receipts/${"a".repeat(64)}`);
    expect(result.metadata).toEqual({ amount: "10", token: "USDC" });
    expect(result.read).toBe(false);
  });

  it("handles legacy rows with unsanitized metadata and URL-like resources safely", () => {
    const result = serializeNotification({
      ...baseNotification,
      category: "project",
      eventKey: "split.created:split:proj-1:",
      resourceType: "split",
      resourceId: "https://evil.example",
      metadata: {
        status: "active",
        url: "https://evil.example",
        signature: "secret",
      },
    });

    expect(result.resource).toBeNull();
    expect(result.link).toBeNull();
    expect(result.metadata).toEqual({ status: "active" });
  });

  it("does not treat metadata-provided URLs as navigation targets", () => {
    const result = serializeNotification({
      ...baseNotification,
      resourceType: "split",
      resourceId: "proj-1",
      metadata: {
        amount: "5",
        projectId: "https://evil.example",
        status: "completed",
      },
    });

    expect(result.link).toBe("/app?project=proj-1");
    expect(result.metadata).toEqual({ amount: "5", status: "completed" });
  });
});
