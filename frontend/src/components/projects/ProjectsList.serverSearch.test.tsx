/* @vitest-environment jsdom */

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import {
  MAX_PROJECT_SEARCH_LENGTH,
  ProjectsList,
  normalizeProjectSearch,
} from "./ProjectsList";
import type { SplitProject } from "@/lib/stellar";
import type { WalletState } from "@/lib/wallet";

const wallet: WalletState = { connected: false, address: null, network: "testnet" };

const project = (id: string, title: string, alias = "Alice", address = "GADDR"): SplitProject => ({
  projectId: id,
  title,
  projectType: "App",
  token: "",
  owner: "GOWNER",
  collaborators: [{ address, alias, basisPoints: 10_000 }],
  locked: false,
  totalDistributed: "0",
  distributionRound: 0,
  balance: "0",
});

function props(projectsList: SplitProject[], extra: Record<string, unknown> = {}) {
  return {
    wallet,
    selectedProjectId: null,
    setSelectedProjectId: vi.fn(),
    projectsList,
    onFetchProjectsList: vi.fn().mockResolvedValue(undefined),
    isLoadingProjectsList: false,
    projectsListError: null,
    isProjectsListStale: false,
    hasMoreProjects: false,
    fetchedProject: null,
    setFetchedProject: vi.fn(),
    fetchHistory: vi.fn().mockResolvedValue(undefined),
    isLoadingHistory: false,
    history: [],
    historyError: null,
    isHistoryStale: false,
    historyCursor: null,
    setShowDistributeModal: vi.fn(),
    adminStatus: null,
    receipt: null,
    sorobanSplitFlowBusy: false,
    getExplorerUrl: vi.fn().mockReturnValue("https://example.com"),
    getExplorerLabel: vi.fn().mockReturnValue("Explorer"),
    ...extra,
  };
}

const searchInput = () => screen.getByRole("textbox", { name: /search projects/i });

describe("normalizeProjectSearch", () => {
  it("matches the backend normalization", () => {
    expect(normalizeProjectSearch("  Lagos   NIGHTS ")).toBe("lagos nights");
    expect(normalizeProjectSearch("ＡＢＣ")).toBe("abc");
  });
});

describe("ProjectsList server-side search (#1751)", () => {
  it("sends the debounced, normalized query once typing stops", async () => {
    const onSearchChange = vi.fn();
    const user = userEvent.setup();
    render(<ProjectsList {...props([project("P1", "First")], { onSearchChange })} />);

    await user.type(searchInput(), "  Hidden   GEM");
    await waitFor(() => expect(onSearchChange).toHaveBeenCalledWith("hidden gem"));
    // Intermediate keystrokes are not sent individually.
    expect(onSearchChange).toHaveBeenCalledTimes(1);
  });

  it("does not send a query on mount", async () => {
    const onSearchChange = vi.fn();
    render(<ProjectsList {...props([project("P1", "First")], { onSearchChange })} />);
    await new Promise((r) => setTimeout(r, 400));
    expect(onSearchChange).not.toHaveBeenCalled();
  });

  it("sends an empty query when the search is cleared so the list resets", async () => {
    const onSearchChange = vi.fn();
    const user = userEvent.setup();
    render(<ProjectsList {...props([project("P1", "First")], { onSearchChange })} />);

    await user.type(searchInput(), "gem");
    await waitFor(() => expect(onSearchChange).toHaveBeenLastCalledWith("gem"));
    await user.click(screen.getAllByRole("button", { name: /clear search/i })[0]);
    await waitFor(() => expect(onSearchChange).toHaveBeenLastCalledWith(""));
  });

  it("shows a match the server returns that was not in the first loaded page", async () => {
    // Page 1 holds ten unrelated projects; the match lives on the server only.
    const firstPage = Array.from({ length: 10 }, (_, i) => project(`P${i}`, `Project ${i}`));
    const serverMatch = project("P420", "Hidden Gem");

    function Harness() {
      const [list, setList] = useState(firstPage);
      return (
        <ProjectsList
          {...props(list, {
            onSearchChange: (q: string) => setList(q ? [serverMatch] : firstPage),
          })}
        />
      );
    }

    const user = userEvent.setup();
    render(<Harness />);
    expect(screen.queryByText("Hidden Gem")).not.toBeInTheDocument();

    await user.type(searchInput(), "hidden gem");
    expect(await screen.findByText("Hidden Gem")).toBeInTheDocument();
    expect(screen.queryByText("Project 0")).not.toBeInTheDocument();
  });

  it("matches by project ID locally as the server does", async () => {
    const user = userEvent.setup();
    render(<ProjectsList {...props([project("alpha_id", "One"), project("beta_id", "Two")])} />);
    await user.type(searchInput(), "beta_id");
    expect(screen.getByText("Two")).toBeInTheDocument();
    expect(screen.queryByText("One")).not.toBeInTheDocument();
  });

  it("bounds the query length in the input", () => {
    render(<ProjectsList {...props([])} />);
    expect(searchInput()).toHaveAttribute("maxLength", String(MAX_PROJECT_SEARCH_LENGTH));
  });
});
