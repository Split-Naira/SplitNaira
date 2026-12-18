/* @vitest-environment jsdom */

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api-client";
import type {
  ProjectActivityPage,
  ProjectArchivalState,
  ProjectDeletionPreview,
  ProjectDeletionDecision,
} from "@/lib/api-client";
import { ProjectExpirationPanel } from "./ProjectExpirationPanel";
import { ProjectActivityTimeline } from "./ProjectActivityTimeline";
import { ProjectArchivePanel } from "./ProjectArchivePanel";
import { ProjectDeletionFlow } from "./ProjectDeletionFlow";
import type { LifecycleClient } from "./lifecycle-client";

const OWNER = "GOWNERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function makeClient(overrides: Partial<LifecycleClient> = {}): LifecycleClient {
  return {
    getProjectActivity: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    getProjectArchival: vi.fn(),
    archiveProject: vi.fn(),
    restoreProject: vi.fn(),
    getProjectDeletionDecision: vi.fn(),
    deleteProject: vi.fn(),
    updateProjectExpiration: vi.fn(),
    ...overrides,
  } as LifecycleClient;
}

const NOW = new Date("2026-06-15T12:00:00.000Z");
const now = () => NOW;

// ── #1730 expiration ───────────────────────────────────────────────────────

describe("ProjectExpirationPanel (#1730)", () => {
  it("shows no-expiry, active and expired states from the authoritative value", () => {
    const client = makeClient();
    const { rerender } = render(
      <ProjectExpirationPanel projectId="p1" expiresAt={null} walletAddress={null} isOwner={false} client={client} now={now} />,
    );
    expect(screen.getByTestId("expiration-status").dataset.status).toBe("none");

    rerender(
      <ProjectExpirationPanel projectId="p1" expiresAt="2026-07-01T00:00:00.000Z" walletAddress={null} isOwner={false} client={client} now={now} />,
    );
    expect(screen.getByTestId("expiration-status").dataset.status).toBe("active");
    expect(screen.getByText(/UTC: 2026-07-01T00:00:00Z/)).toBeTruthy();

    rerender(
      <ProjectExpirationPanel projectId="p1" expiresAt="2026-06-01T00:00:00.000Z" walletAddress={OWNER} isOwner client={client} now={now} />,
    );
    expect(screen.getByTestId("expiration-status").dataset.status).toBe("expired");
    expect(screen.getByText(/No longer available:/).textContent).toMatch(/Claims/);
    // Expired projects cannot be re-configured (backend returns 410).
    expect(screen.queryByRole("button", { name: /expiration/i })).toBeNull();
  });

  it("hides management controls from non-owners", () => {
    render(
      <ProjectExpirationPanel projectId="p1" expiresAt={null} walletAddress={OWNER} isOwner={false} client={makeClient()} now={now} />,
    );
    expect(screen.queryByRole("button", { name: /set expiration/i })).toBeNull();
  });

  it("rejects past dates locally without calling the API", async () => {
    const client = makeClient();
    render(
      <ProjectExpirationPanel projectId="p1" expiresAt={null} walletAddress={OWNER} isOwner client={client} now={now} />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Set expiration" }));
    const input = screen.getByLabelText(/New deadline/);
    await user.clear(input);
    await user.type(input, "2020-01-01T10:00");
    await user.click(screen.getByRole("button", { name: "Save expiration" }));
    expect(screen.getByRole("alert").textContent).toMatch(/future/);
    expect(client.updateProjectExpiration).not.toHaveBeenCalled();
  });

  it("sends the local deadline as UTC and refreshes project state", async () => {
    const updateProjectExpiration = vi.fn().mockImplementation(async (_id, _owner, expiresAt) => ({
      projectId: "p1",
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt,
    }));
    const onUpdated = vi.fn().mockResolvedValue(undefined);
    render(
      <ProjectExpirationPanel
        projectId="p1"
        expiresAt={null}
        walletAddress={OWNER}
        isOwner
        onUpdated={onUpdated}
        client={makeClient({ updateProjectExpiration })}
        now={now}
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Set expiration" }));
    const input = screen.getByLabelText(/New deadline/);
    await user.clear(input);
    await user.type(input, "2026-12-31T23:30");
    await user.click(screen.getByRole("button", { name: "Save expiration" }));

    const expected = new Date(2026, 11, 31, 23, 30).toISOString();
    await waitFor(() => expect(updateProjectExpiration).toHaveBeenCalledWith("p1", OWNER, expected));
    expect(onUpdated).toHaveBeenCalled();
    expect(await screen.findByText("Expiration saved.")).toBeTruthy();
    expect(screen.getByTestId("expiration-status").dataset.status).toBe("active");
  });

  it("clears the expiration", async () => {
    const updateProjectExpiration = vi.fn().mockResolvedValue({
      projectId: "p1",
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: null,
    });
    render(
      <ProjectExpirationPanel
        projectId="p1"
        expiresAt="2026-07-01T00:00:00.000Z"
        walletAddress={OWNER}
        isOwner
        client={makeClient({ updateProjectExpiration })}
        now={now}
      />,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Clear expiration" }));
    await waitFor(() => expect(updateProjectExpiration).toHaveBeenCalledWith("p1", OWNER, null));
    expect(await screen.findByText("Expiration cleared.")).toBeTruthy();
    expect(screen.getByTestId("expiration-status").dataset.status).toBe("none");
  });

  it("surfaces an unauthorized update and keeps the form", async () => {
    const updateProjectExpiration = vi
      .fn()
      .mockRejectedValue(new ApiError(401, "Caller is not the project owner", "UNAUTHORIZED"));
    render(
      <ProjectExpirationPanel
        projectId="p1"
        expiresAt={null}
        walletAddress={OWNER}
        isOwner
        client={makeClient({ updateProjectExpiration })}
        now={now}
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Set expiration" }));
    const input = screen.getByLabelText(/New deadline/);
    await user.clear(input);
    await user.type(input, "2026-12-31T23:30");
    await user.click(screen.getByRole("button", { name: "Save expiration" }));
    expect(await screen.findByText(/not authorized/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save expiration" })).toBeTruthy();
  });

  it("flags stale data when the refresh after saving fails", async () => {
    const updateProjectExpiration = vi.fn().mockResolvedValue({
      projectId: "p1",
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: null,
    });
    render(
      <ProjectExpirationPanel
        projectId="p1"
        expiresAt="2026-07-01T00:00:00.000Z"
        walletAddress={OWNER}
        isOwner
        onUpdated={vi.fn().mockRejectedValue(new Error("network down"))}
        client={makeClient({ updateProjectExpiration })}
        now={now}
      />,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Clear expiration" }));
    expect(await screen.findByText(/may be stale/)).toBeTruthy();
  });

  it("disables changes when the expiry could not be loaded", () => {
    render(
      <ProjectExpirationPanel projectId="p1" expiresAt={undefined} walletAddress={OWNER} isOwner client={makeClient()} now={now} />,
    );
    expect(screen.getByTestId("expiration-status").dataset.status).toBe("unknown");
    expect(screen.queryByRole("button", { name: /expiration/i })).toBeNull();
  });
});

// ── #1729 activity timeline ────────────────────────────────────────────────

function activityPage(ids: string[], nextCursor: string | null): ProjectActivityPage {
  return {
    items: ids.map((id, i) => ({
      id,
      projectId: "p1",
      actor: OWNER,
      action: "metadata.updated",
      source: "off_chain" as const,
      occurredAt: new Date(Date.UTC(2026, 0, 10 - i)).toISOString(),
      summary: `Metadata updated ${id}`,
      changes: null,
    })),
    nextCursor,
  };
}

describe("ProjectActivityTimeline (#1729)", () => {
  it("asks for a wallet before loading", () => {
    const client = makeClient();
    render(<ProjectActivityTimeline projectId="p1" walletAddress={null} client={client} />);
    expect(screen.getByText(/Connect a wallet/)).toBeTruthy();
    expect(client.getProjectActivity).not.toHaveBeenCalled();
  });

  it("renders off-chain items in server order and pages with the cursor", async () => {
    const getProjectActivity = vi
      .fn()
      .mockResolvedValueOnce(activityPage(["e3", "e2"], "cursor-1"))
      .mockResolvedValueOnce(activityPage(["e2", "e1"], null));
    render(<ProjectActivityTimeline projectId="p1" walletAddress={OWNER} pageSize={2} client={makeClient({ getProjectActivity })} />);

    expect(await screen.findByText("Metadata updated e3")).toBeTruthy();
    expect(screen.getAllByText("Off-chain").length).toBe(2);
    await userEvent.setup().click(screen.getByRole("button", { name: "Load older activity" }));
    await screen.findByText("Metadata updated e1");

    expect(getProjectActivity).toHaveBeenLastCalledWith("p1", OWNER, { cursor: "cursor-1", limit: 2 });
    // The duplicated e2 row from the overlapping page is shown once.
    expect(screen.getAllByTestId("activity-item").map((el) => el.textContent)).toHaveLength(3);
    expect(screen.queryByRole("button", { name: "Load older activity" })).toBeNull();
  });

  it("shows an empty state", async () => {
    render(<ProjectActivityTimeline projectId="p1" walletAddress={OWNER} client={makeClient()} />);
    expect(await screen.findByText(/No recorded activity/)).toBeTruthy();
  });

  it("explains unauthorized access and retries after a failure", async () => {
    const getProjectActivity = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(403, "forbidden", "forbidden"))
      .mockResolvedValueOnce(activityPage(["e1"], null));
    render(<ProjectActivityTimeline projectId="p1" walletAddress={OWNER} client={makeClient({ getProjectActivity })} />);
    expect(await screen.findByText(/not authorized/)).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Metadata updated e1")).toBeTruthy();
  });
});

// ── #1731 archive ──────────────────────────────────────────────────────────

function archivalState(overrides: Partial<ProjectArchivalState> = {}): ProjectArchivalState {
  return {
    projectId: "p1",
    archived: false,
    archivedAt: null,
    archivedBy: null,
    reason: null,
    blockedActions: [],
    allowedActions: null,
    canArchive: false,
    canRestore: false,
    events: [],
    ...overrides,
  };
}

const ARCHIVED = archivalState({
  archived: true,
  archivedAt: "2026-06-01T00:00:00.000Z",
  archivedBy: OWNER,
  reason: "wound down",
  blockedActions: ["fund", "distribute"],
  allowedActions: ["view", "claim"],
  events: [
    {
      id: "a1",
      archivedBy: OWNER,
      archivedAt: "2026-06-01T00:00:00.000Z",
      reason: "wound down",
      restoredBy: null,
      restoredAt: null,
    },
  ],
});

describe("ProjectArchivePanel (#1731)", () => {
  it("shows archived status with blocked and available operations to collaborators, without restore", async () => {
    const onStatusChange = vi.fn();
    render(
      <ProjectArchivePanel
        projectId="p1"
        walletAddress={OWNER}
        onStatusChange={onStatusChange}
        client={makeClient({ getProjectArchival: vi.fn().mockResolvedValue(ARCHIVED) })}
      />,
    );
    expect((await screen.findByTestId("archive-status")).textContent).toBe("Archived");
    expect(screen.getByText(/Blocked while archived: Deposits, Distributions/)).toBeTruthy();
    expect(screen.getByText(/Still available:/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Restore project" })).toBeNull();
    expect(onStatusChange).toHaveBeenCalledWith(true);
  });

  it("restores through the backend and shows the server's new state", async () => {
    const restoreProject = vi.fn().mockResolvedValue(archivalState({ canArchive: true }));
    const onChanged = vi.fn();
    render(
      <ProjectArchivePanel
        projectId="p1"
        walletAddress={OWNER}
        onChanged={onChanged}
        client={makeClient({
          getProjectArchival: vi.fn().mockResolvedValue({ ...ARCHIVED, canRestore: true }),
          restoreProject,
        })}
      />,
    );
    await userEvent.setup().click(await screen.findByRole("button", { name: "Restore project" }));
    await waitFor(() => expect(screen.getByTestId("archive-status").textContent).toBe("Active"));
    expect(restoreProject).toHaveBeenCalledWith("p1", OWNER);
    expect(onChanged).toHaveBeenCalled();
  });

  it("keeps the archived state and re-reads it when restore fails", async () => {
    const getProjectArchival = vi.fn().mockResolvedValue({ ...ARCHIVED, canRestore: true });
    render(
      <ProjectArchivePanel
        projectId="p1"
        walletAddress={OWNER}
        client={makeClient({
          getProjectArchival,
          restoreProject: vi.fn().mockRejectedValue(new ApiError(500, "boom")),
        })}
      />,
    );
    await userEvent.setup().click(await screen.findByRole("button", { name: "Restore project" }));
    expect(await screen.findByText("boom")).toBeTruthy();
    expect(screen.getByTestId("archive-status").textContent).toBe("Archived");
    await waitFor(() => expect(getProjectArchival).toHaveBeenCalledTimes(2));
  });

  it("archives with a reason after confirmation", async () => {
    const archiveProject = vi.fn().mockResolvedValue(ARCHIVED);
    render(
      <ProjectArchivePanel
        projectId="p1"
        walletAddress={OWNER}
        client={makeClient({
          getProjectArchival: vi.fn().mockResolvedValue(archivalState({ canArchive: true })),
          archiveProject,
        })}
      />,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Archive project" }));
    await user.type(screen.getByLabelText(/Reason/), "wound down");
    await user.click(screen.getByRole("button", { name: "Confirm archive" }));
    await waitFor(() => expect(archiveProject).toHaveBeenCalledWith("p1", OWNER, "wound down"));
    expect(screen.getByTestId("archive-status").textContent).toBe("Archived");
  });

  it("shows a retryable error and reports unknown status when loading fails", async () => {
    const onStatusChange = vi.fn();
    const getProjectArchival = vi
      .fn()
      .mockRejectedValueOnce(new ApiError(503, "Archival status could not be loaded."))
      .mockResolvedValueOnce(archivalState());
    render(
      <ProjectArchivePanel
        projectId="p1"
        walletAddress={OWNER}
        onStatusChange={onStatusChange}
        client={makeClient({ getProjectArchival })}
      />,
    );
    expect(await screen.findByText("Archival status could not be loaded.")).toBeTruthy();
    expect(onStatusChange).toHaveBeenCalledWith(null);
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    expect((await screen.findByTestId("archive-status")).textContent).toBe("Active");
  });
});

// ── #1728 deletion ─────────────────────────────────────────────────────────

function preview(overrides: Partial<ProjectDeletionPreview> = {}): ProjectDeletionPreview {
  return {
    projectId: "p1",
    snapshot: {
      projectId: "p1",
      hasDeposits: true,
      hasDistributions: false,
      hasClaims: false,
      transactionCount: 3,
      outstandingBalanceStroops: "0",
      pendingActivityCount: 0,
    },
    blockers: [],
    blocked: false,
    mode: "soft",
    reason: "Project has financial history; it will be soft-deleted.",
    requiresConfirmation: true,
    confirmationPhrase: "DELETE PROJECT",
    ...overrides,
  };
}

describe("ProjectDeletionFlow (#1728)", () => {
  let onDeleted: ReturnType<typeof vi.fn<(decision: ProjectDeletionDecision) => void>>;
  beforeEach(() => {
    onDeleted = vi.fn<(decision: ProjectDeletionDecision) => void>();
  });

  it("is not offered to non-owners", () => {
    render(<ProjectDeletionFlow projectId="p1" walletAddress={OWNER} isOwner={false} client={makeClient()} />);
    expect(screen.queryByTestId("project-deletion-flow")).toBeNull();
  });

  it("requires the exact server phrase before deleting (allowed case)", async () => {
    const deleteProject = vi.fn().mockResolvedValue({
      success: true,
      decision: { allowed: true, mode: "soft", reason: "ok", requiresConfirmation: true, confirmationPhrase: "DELETE PROJECT" },
    });
    render(
      <ProjectDeletionFlow
        projectId="p1"
        walletAddress={OWNER}
        isOwner
        onDeleted={onDeleted}
        client={makeClient({
          getProjectDeletionDecision: vi.fn().mockResolvedValue({ decision: preview() }),
          deleteProject,
        })}
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Review deletion" }));
    expect(await screen.findByTestId("deletion-snapshot")).toBeTruthy();
    const submit = screen.getByRole("button", { name: "Delete project" });
    expect(submit).toHaveProperty("disabled", true);

    const input = screen.getByLabelText(/to confirm/);
    await user.type(input, "delete project");
    expect(submit).toHaveProperty("disabled", true);
    await user.clear(input);
    await user.type(input, "DELETE PROJECT");
    expect(submit).toHaveProperty("disabled", false);
    await user.click(submit);

    await waitFor(() => expect(deleteProject).toHaveBeenCalledWith("p1", OWNER, "DELETE PROJECT"));
    expect(onDeleted).toHaveBeenCalled();
    expect(await screen.findByText(/soft-deleted/)).toBeTruthy();
  });

  it("shows server blockers and never enables deletion (blocked case)", async () => {
    const deleteProject = vi.fn();
    render(
      <ProjectDeletionFlow
        projectId="p1"
        walletAddress={OWNER}
        isOwner
        client={makeClient({
          getProjectDeletionDecision: vi.fn().mockResolvedValue({
            decision: preview({
              blocked: true,
              mode: null,
              blockers: ["Project still holds 500 stroops."],
              snapshot: { ...preview().snapshot, outstandingBalanceStroops: "500" },
            }),
          }),
          deleteProject,
        })}
      />,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Review deletion" }));
    expect(await screen.findByText("Project still holds 500 stroops.")).toBeTruthy();
    expect(screen.queryByLabelText(/to confirm/)).toBeNull();
    expect(screen.getByRole("button", { name: "Delete project" })).toHaveProperty("disabled", true);
    expect(deleteProject).not.toHaveBeenCalled();
  });

  it("explains an unavailable snapshot and allows retrying the check", async () => {
    const getProjectDeletionDecision = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(503, "Project financial history could not be verified.", "deletion_state_unavailable"),
      )
      .mockResolvedValueOnce({ decision: preview() });
    render(
      <ProjectDeletionFlow
        projectId="p1"
        walletAddress={OWNER}
        isOwner
        client={makeClient({ getProjectDeletionDecision })}
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Review deletion" }));
    expect(await screen.findByText(/could not be verified/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Retry deletion check" }));
    expect(await screen.findByTestId("deletion-snapshot")).toBeTruthy();
  });

  it("handles an unauthorized decision request", async () => {
    render(
      <ProjectDeletionFlow
        projectId="p1"
        walletAddress={OWNER}
        isOwner
        client={makeClient({
          getProjectDeletionDecision: vi.fn().mockRejectedValue(new ApiError(403, "forbidden", "forbidden")),
        })}
      />,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Review deletion" }));
    expect(await screen.findByText(/not authorized/)).toBeTruthy();
  });

  it("keeps the review open with the server's reason when deletion is refused, and allows a retry", async () => {
    const deleteProject = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError(409, "Project deletion is blocked; see decision for the reasons.", "deletion_blocked", {
          decision: {
            allowed: false,
            mode: null,
            reason: "1 pending transaction(s) must settle.",
            requiresConfirmation: true,
            confirmationPhrase: "DELETE PROJECT",
          },
        }),
      )
      .mockResolvedValueOnce({
        success: true,
        decision: { allowed: true, mode: "hard", reason: "ok", requiresConfirmation: true, confirmationPhrase: "DELETE PROJECT" },
      });
    render(
      <ProjectDeletionFlow
        projectId="p1"
        walletAddress={OWNER}
        isOwner
        onDeleted={onDeleted}
        client={makeClient({
          getProjectDeletionDecision: vi.fn().mockResolvedValue({ decision: preview() }),
          deleteProject,
        })}
      />,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Review deletion" }));
    await user.type(await screen.findByLabelText(/to confirm/), "DELETE PROJECT");
    await user.click(screen.getByRole("button", { name: "Delete project" }));

    expect(await screen.findByText("1 pending transaction(s) must settle.")).toBeTruthy();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(screen.getByTestId("deletion-snapshot")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Delete project" }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("The project was deleted.")).toBeTruthy();
  });
});
