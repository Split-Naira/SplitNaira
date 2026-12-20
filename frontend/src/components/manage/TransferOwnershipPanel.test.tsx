import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const transferProjectOwnership = vi.fn();

vi.mock("@/lib/api", async () => {
  const { ApiError } = await import("@/lib/api-client");
  return {
    ApiError,
    transferProjectOwnership: (...args: unknown[]) => transferProjectOwnership(...args),
  };
});

import { ApiError } from "@/lib/api-client";
import { TransferOwnershipPanel } from "./TransferOwnershipPanel";

const OWNER = "GDIWNGRENC27W3HNHVMST7XVDTA35LUT6XMJYWEGKE4OBW4H34GVN4QH";
const NEW_OWNER = "GBJQ7NTWYRTJCLULZPHOH4BADJEAL7OM4KLK3A2EKZYKGM2P6XSKHITQ";

function renderPanel(overrides: Partial<React.ComponentProps<typeof TransferOwnershipPanel>> = {}) {
  const onTransferred = vi.fn().mockResolvedValue(undefined);
  const utils = render(
    <TransferOwnershipPanel
      projectId="proj-1"
      currentOwner={OWNER}
      requesterAddress={OWNER}
      canTransfer
      onTransferred={onTransferred}
      {...overrides}
    />,
  );
  return { ...utils, onTransferred };
}

async function goToReview(user: ReturnType<typeof userEvent.setup>, destination = NEW_OWNER) {
  await user.click(screen.getByRole("button", { name: "Start Transfer" }));
  await user.type(screen.getByLabelText("New owner wallet address"), destination);
  await user.click(screen.getByRole("button", { name: "Review Transfer" }));
}

describe("TransferOwnershipPanel", () => {
  beforeEach(() => {
    transferProjectOwnership.mockReset();
  });

  it("renders nothing for non-owners", () => {
    const { container } = renderPanel({ canTransfer: false });
    expect(container).toBeEmptyDOMElement();
  });

  it("blocks invalid and same-owner destinations before review", async () => {
    const user = userEvent.setup();
    renderPanel();
    await goToReview(user, "not-an-address");
    expect(screen.getByRole("alert")).toHaveTextContent(/valid Stellar account address/);

    await user.clear(screen.getByLabelText("New owner wallet address"));
    await user.type(screen.getByLabelText("New owner wallet address"), OWNER);
    await user.click(screen.getByRole("button", { name: "Review Transfer" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/different account/);
    expect(screen.queryByTestId("transfer-review-to")).not.toBeInTheDocument();
  });

  it("shows current and validated destination owner and requires explicit confirmation", async () => {
    const user = userEvent.setup();
    renderPanel();
    await goToReview(user, NEW_OWNER.toLowerCase());

    expect(screen.getByTestId("transfer-review-from")).toHaveTextContent(OWNER);
    expect(screen.getByTestId("transfer-review-to")).toHaveTextContent(NEW_OWNER);
    expect(screen.getByText(/This action is irreversible/i)).toBeInTheDocument();

    const confirm = screen.getByRole("button", { name: "Transfer Ownership" });
    expect(confirm).toBeDisabled();
    await user.click(screen.getByLabelText(/cannot be undone/));
    expect(confirm).toBeDisabled();
    await user.type(screen.getByLabelText(/to confirm/), "transfer");
    expect(confirm).toBeDisabled();
    await user.clear(screen.getByLabelText(/to confirm/));
    await user.type(screen.getByLabelText(/to confirm/), "TRANSFER");
    expect(confirm).toBeEnabled();
    expect(transferProjectOwnership).not.toHaveBeenCalled();
  });

  it("shows pending then success and refreshes from the server", async () => {
    let resolve!: (value: unknown) => void;
    transferProjectOwnership.mockReturnValue(new Promise((r) => (resolve = r)));
    const user = userEvent.setup();
    const { onTransferred } = renderPanel();
    await goToReview(user);
    await user.click(screen.getByLabelText(/cannot be undone/));
    await user.type(screen.getByLabelText(/to confirm/), "TRANSFER");
    await user.click(screen.getByRole("button", { name: "Transfer Ownership" }));

    expect(screen.getByText(/Transferring ownership/)).toBeInTheDocument();
    expect(transferProjectOwnership).toHaveBeenCalledWith("proj-1", NEW_OWNER, OWNER);

    resolve({
      transfer: {
        id: "t1",
        projectId: "proj-1",
        fromOwner: OWNER,
        toOwner: NEW_OWNER,
        authorizedBy: OWNER,
        transferredAt: "2026-12-18T10:00:00.000Z",
      },
      isNewOwner: true,
      audit: [],
    });

    expect(await screen.findByTestId("transfer-success")).toHaveTextContent(NEW_OWNER);
    await waitFor(() => expect(onTransferred).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/refreshed from the server/)).toBeInTheDocument();
  });

  it("keeps the success notice after the refresh removes owner rights", async () => {
    transferProjectOwnership.mockResolvedValue({
      transfer: {
        id: "t1",
        projectId: "proj-1",
        fromOwner: OWNER,
        toOwner: NEW_OWNER,
        authorizedBy: OWNER,
        transferredAt: "2026-12-18T10:00:00.000Z",
      },
      isNewOwner: true,
      audit: [],
    });
    const user = userEvent.setup();
    const { rerender, onTransferred } = renderPanel();
    await goToReview(user);
    await user.click(screen.getByLabelText(/cannot be undone/));
    await user.type(screen.getByLabelText(/to confirm/), "TRANSFER");
    await user.click(screen.getByRole("button", { name: "Transfer Ownership" }));
    await screen.findByTestId("transfer-success");

    rerender(
      <TransferOwnershipPanel
        projectId="proj-1"
        currentOwner={NEW_OWNER}
        requesterAddress={OWNER}
        canTransfer={false}
        onTransferred={onTransferred}
      />,
    );
    expect(screen.getByTestId("transfer-success")).toBeInTheDocument();
  });

  it("shows a failure state with a server-mapped message", async () => {
    transferProjectOwnership.mockImplementation(async () => {
      throw new ApiError(403, "Only the current owner may transfer ownership", "forbidden_not_owner");
    });
    const user = userEvent.setup();
    const { onTransferred } = renderPanel();
    await goToReview(user);
    await user.click(screen.getByLabelText(/cannot be undone/));
    await user.type(screen.getByLabelText(/to confirm/), "TRANSFER");
    await user.click(screen.getByRole("button", { name: "Transfer Ownership" }));

    expect(await screen.findByTestId("transfer-failure")).toHaveTextContent(/Only the current owner/);
    expect(onTransferred).not.toHaveBeenCalled();
  });
});
