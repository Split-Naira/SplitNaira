import { describe, expect, it } from "vitest";
import {
  REDACTED,
  decodeActivityCursor,
  encodeActivityCursor,
  InvalidActivityCursorError,
  paginateActivityRows,
  redactActivityValue,
  summarizeActivity,
  toActivityItem,
} from "../services/project-activity.js";
import type { ProjectEditHistory } from "../entities/ProjectEditHistory.js";

function row(id: string, iso: string, overrides: Partial<ProjectEditHistory> = {}): ProjectEditHistory {
  return {
    id,
    projectId: "p1",
    actor: "GOWNER",
    action: "metadata.updated",
    createdAt: new Date(iso),
    changes: { title: "New" },
    ...overrides,
  } as ProjectEditHistory;
}

describe("project activity redaction (#1729)", () => {
  it("redacts credential-like keys at any depth", () => {
    const out = redactActivityValue({
      title: "ok",
      signedXdr: "AAAA",
      authToken: "t",
      nested: { walletSecret: "x", signature: "sig", email: "a@b.co", keep: 1 },
    }) as Record<string, unknown>;
    expect(out.title).toBe("ok");
    expect(out.signedXdr).toBe(REDACTED);
    expect(out.authToken).toBe(REDACTED);
    expect(out.nested).toEqual({
      walletSecret: REDACTED,
      signature: REDACTED,
      email: REDACTED,
      keep: 1,
    });
  });

  it("redacts secret seeds and email addresses hidden in values", () => {
    const seed = `S${"A".repeat(55)}`;
    expect(redactActivityValue({ note: seed })).toEqual({ note: REDACTED });
    expect(redactActivityValue({ note: "contact me at user@example.com" })).toEqual({ note: REDACTED });
  });

  it("redacts e-mail actors but keeps wallet actors", () => {
    expect(toActivityItem(row("1", "2026-01-01T00:00:00Z", { actor: "user@example.com" })).actor).toBe(REDACTED);
    expect(toActivityItem(row("1", "2026-01-01T00:00:00Z")).actor).toBe("GOWNER");
  });

  it("labels every item as an off-chain event", () => {
    expect(toActivityItem(row("1", "2026-01-01T00:00:00Z")).source).toBe("off_chain");
  });

  it("summarizes without echoing redacted fields", () => {
    expect(summarizeActivity("metadata.updated", { title: "x", token: REDACTED })).toBe(
      "Metadata updated (title)",
    );
    expect(summarizeActivity("expiration.cleared", { expiresAt: null })).toBe("Expiration cleared");
    expect(summarizeActivity("collaborators.updated", { collaborators: [{}, {}] })).toBe(
      "Collaborators updated: 2 collaborator(s)",
    );
  });
});

describe("project activity pagination (#1729)", () => {
  it("round-trips cursors and rejects malformed ones", () => {
    const cursor = encodeActivityCursor({ createdAt: "2026-01-01T00:00:00.000Z", id: "abc" });
    expect(decodeActivityCursor(cursor)).toEqual({ createdAt: "2026-01-01T00:00:00.000Z", id: "abc" });
    expect(() => decodeActivityCursor("not-a-cursor")).toThrow(InvalidActivityCursorError);
    expect(() =>
      decodeActivityCursor(Buffer.from(JSON.stringify({ createdAt: "nope", id: "x" })).toString("base64url")),
    ).toThrow(InvalidActivityCursorError);
  });

  it("returns a cursor pointing at the last row only when more rows exist", () => {
    const rows = [
      row("c", "2026-01-03T00:00:00Z"),
      row("b", "2026-01-02T00:00:00Z"),
      row("a", "2026-01-01T00:00:00Z"),
    ];
    const page = paginateActivityRows(rows, 2);
    expect(page.items.map((i) => i.id)).toEqual(["c", "b"]);
    expect(decodeActivityCursor(page.nextCursor!)).toEqual({
      createdAt: "2026-01-02T00:00:00.000Z",
      id: "b",
    });

    const last = paginateActivityRows(rows.slice(2), 2);
    expect(last.items.map((i) => i.id)).toEqual(["a"]);
    expect(last.nextCursor).toBeNull();
  });
});
