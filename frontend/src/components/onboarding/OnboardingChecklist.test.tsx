/* @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OnboardingChecklist } from "./OnboardingChecklist";
import type { SplitProject } from "@/lib/stellar";
import type { WalletState } from "@/lib/wallet";

const ME = "GCREATOR";
const connected: WalletState = { connected: true, address: ME, network: "TESTNET" };
const disconnected: WalletState = { connected: false, address: null, network: null };

function project(overrides: Partial<SplitProject> = {}): SplitProject {
  return {
    projectId: "p1",
    title: "Track",
    projectType: "music",
    token: "CTOKEN",
    owner: ME,
    collaborators: [],
    locked: false,
    totalDistributed: "0",
    distributionRound: 0,
    balance: "0",
    ...overrides,
  };
}

function renderChecklist(props: Partial<Parameters<typeof OnboardingChecklist>[0]> = {}) {
  const onNavigate = vi.fn();
  const utils = render(
    <OnboardingChecklist
      wallet={connected}
      projects={[]}
      isLoading={false}
      onNavigate={onNavigate}
      networkMismatch={false}
      {...props}
    />,
  );
  return { ...utils, onNavigate };
}

const status = (id: string) => screen.getByTestId(`onboarding-step-${id}`).getAttribute("data-status");

describe("OnboardingChecklist", () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(cleanup);

  it("new account with a disconnected wallet only offers connecting", () => {
    renderChecklist({ wallet: disconnected });
    expect(screen.getByText(/0 of 5 steps complete/)).toBeInTheDocument();
    expect(status("connect-wallet")).toBe("available");
    expect(status("first-deposit")).toBe("blocked");
    expect(screen.queryByRole("button", { name: "Go to deposit" })).not.toBeInTheDocument();
    expect(screen.getAllByText("Connect your wallet first.").length).toBeGreaterThan(0);
  });

  it("partially completed flow shows the next action", () => {
    const { onNavigate } = renderChecklist({ projects: [project()] });
    expect(screen.getByText(/3 of 5 steps complete/)).toBeInTheDocument();
    expect(status("allocate-collaborators")).toBe("complete");
    fireEvent.click(screen.getByRole("button", { name: "Go to deposit" }));
    expect(onNavigate).toHaveBeenCalledWith("manage");
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "3");
  });

  it("is hidden once every step is complete (returning user)", () => {
    const { container } = renderChecklist({
      projects: [project({ totalDistributed: "100", distributionRound: 1 })],
    });
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing while project data is loading", () => {
    const { container } = renderChecklist({ isLoading: true });
    expect(container).toBeEmptyDOMElement();
  });

  it("warns and disables fund movement on the wrong network", () => {
    renderChecklist({ networkMismatch: true, projects: [project({ balance: "50" })] });
    expect(screen.getByRole("alert")).toHaveTextContent(/different network/);
    expect(status("first-distribution")).toBe("blocked");
    expect(screen.queryByRole("button", { name: "Go to distribute" })).not.toBeInTheDocument();
  });

  it("steps are dismissible and can be restored", () => {
    renderChecklist({ projects: [project()] });
    fireEvent.click(screen.getByRole("button", { name: 'Dismiss "Make your first deposit"' }));
    expect(screen.queryByTestId("onboarding-step-first-deposit")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show 1 dismissed step" }));
    expect(screen.getByTestId("onboarding-step-first-deposit")).toBeInTheDocument();
  });

  it("hiding persists so a returning user can resume later", () => {
    const first = renderChecklist({ projects: [project()] });
    fireEvent.click(screen.getByRole("button", { name: "Hide for now" }));
    expect(screen.getByRole("button", { name: /Resume getting started \(3\/5\)/ })).toBeInTheDocument();
    first.unmount();

    // A later visit with the same wallet stays collapsed...
    renderChecklist({ projects: [project()] });
    const resume = screen.getByRole("button", { name: /Resume getting started/ });
    fireEvent.click(resume);
    // ...and resuming brings the checklist back.
    expect(screen.getByText("Getting started")).toBeInTheDocument();
  });

  it("progress reflects on-chain state, not clicks", () => {
    const { rerender, onNavigate } = renderChecklist({ projects: [] });
    fireEvent.click(screen.getByRole("button", { name: "Create split" }));
    expect(onNavigate).toHaveBeenCalledWith("create");
    // Clicking does not complete the step...
    expect(status("allocate-collaborators")).toBe("available");
    // ...only the project appearing on-chain does.
    rerender(
      <OnboardingChecklist
        wallet={connected}
        projects={[project()]}
        isLoading={false}
        onNavigate={onNavigate}
        networkMismatch={false}
      />,
    );
    expect(status("allocate-collaborators")).toBe("complete");
  });

  it("is responsive-safe: every step is rendered as a list item", () => {
    renderChecklist();
    expect(screen.getAllByRole("listitem")).toHaveLength(5);
  });
});
