import { beforeEach, describe, expect, it, vi } from "vitest";

const {
    mockFetchProjectById,
    mockFetchProjectsFromContract,
    mockSimulateReadOnlyContractCall,
    mockAggregate,
} = vi.hoisted(() => ({
    mockFetchProjectById: vi.fn(),
    mockFetchProjectsFromContract: vi.fn(),
    mockSimulateReadOnlyContractCall: vi.fn(),
    mockAggregate: vi.fn(),
}));

vi.mock("../splits.service.js", () => ({
    fetchProjectById: mockFetchProjectById,
    fetchProjectsFromContract: mockFetchProjectsFromContract,
    simulateReadOnlyContractCall: mockSimulateReadOnlyContractCall,
}));
vi.mock("../PayoutHistoryService.js", () => ({
    createPayoutHistoryService: () => ({ getCreatorAnalytics: mockAggregate }),
}));
vi.mock("../stellar.js", () => ({
    invalidateCache: vi.fn(),
    invalidateCacheByPrefix: vi.fn(),
}));

import { getCreatorAnalytics } from "../creator-analytics.js";

const emptyAggregation = {
    totalsByToken: [],
    totalsByProject: [],
    completedPayoutsByBucket: [],
};

beforeEach(() => {
    vi.clearAllMocks();
    mockAggregate.mockResolvedValue(emptyAggregation);
});

describe("creator analytics project scope", () => {
    it("aggregates only projects owned by the verified wallet and pairs each project with its token", async () => {
        mockSimulateReadOnlyContractCall.mockResolvedValue(3);
        mockFetchProjectsFromContract
            .mockResolvedValueOnce([
                { projectId: "mine_a", owner: "GCREATOR", token: "CTOKEN_A" },
                { projectId: "other", owner: "GOTHER", token: "CTOKEN_B" },
                { project_id: "mine_c", owner: "GCREATOR", token: "CTOKEN_C" },
            ]);

        const result = await getCreatorAnalytics("GCREATOR", {
            startDate: 100,
            endDate: 200,
            bucket: "day",
        });

        expect(result.projectCount).toBe(2);
        expect(mockAggregate).toHaveBeenCalledWith({
            projectTokens: [
                { projectId: "mine_a", token: "CTOKEN_A" },
                { projectId: "mine_c", token: "CTOKEN_C" },
            ],
            startDate: 100,
            endDate: 200,
            bucket: "day",
            token: undefined,
        });
    });

    it("returns the same not-found error for missing and non-owned requested projects", async () => {
        mockFetchProjectById.mockResolvedValue({ projectId: "private", owner: "GOTHER", token: "CTOKEN" });

        await expect(getCreatorAnalytics("GCREATOR", {
            projectId: "private",
            startDate: 100,
            endDate: 200,
            bucket: "day",
        })).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(mockAggregate).not.toHaveBeenCalled();
    });

    it("rejects registry scans above the configured scan cap", async () => {
        mockSimulateReadOnlyContractCall.mockResolvedValue(5_001);

        await expect(getCreatorAnalytics("GCREATOR", {
            startDate: 100,
            endDate: 200,
            bucket: "day",
        })).rejects.toMatchObject({ code: "RESOURCE_LIMIT_EXCEEDED", statusCode: 413 });
        expect(mockFetchProjectsFromContract).not.toHaveBeenCalled();
        expect(mockAggregate).not.toHaveBeenCalled();
    });
});
