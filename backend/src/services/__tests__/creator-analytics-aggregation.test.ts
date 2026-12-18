import { beforeEach, describe, expect, it, vi } from "vitest";

const { queryMock, dataSourceMock } = vi.hoisted(() => {
    const query = vi.fn();
    const transaction = vi.fn(async (_isolation: string, callback: (manager: { query: typeof query }) => Promise<unknown>) =>
        callback({ query }),
    );
    return { queryMock: query, dataSourceMock: { query, transaction } };
});

vi.mock("../database.js", () => ({ getDataSource: () => dataSourceMock }));

import { createPayoutHistoryService } from "../PayoutHistoryService.js";

describe("creator analytics SQL aggregation", () => {
    beforeEach(() => {
        queryMock.mockReset();
        dataSourceMock.transaction.mockClear();
    });

    it("aggregates exact amounts in SQL by token, project, status, and UTC bucket", async () => {
        queryMock
            .mockResolvedValueOnce([{ token: "CTOKEN_A", status: "completed", amount: "12345678901234567890.123", count: "2" }])
            .mockResolvedValueOnce([{ projectId: "project_1", token: "CTOKEN_A", status: "completed", amount: "12345678901234567890.123", count: "2" }])
            .mockResolvedValueOnce([{ bucketStart: "2026-01-01T00:00:00Z", token: "CTOKEN_A", amount: "12345678901234567890.123", count: "2" }]);

        const result = await createPayoutHistoryService().getCreatorAnalytics({
            projectTokens: [{ projectId: "project_1", token: "CTOKEN_A" }],
            startDate: 1_767_225_600,
            endDate: 1_767_312_000,
            bucket: "day",
        });

        expect(result.totalsByToken[0]?.amount).toBe("12345678901234567890.123");
        expect(result.completedPayoutsByBucket[0]?.token).toBe("CTOKEN_A");
        expect(queryMock).toHaveBeenCalledTimes(4);
        expect(queryMock.mock.calls[0]?.[0]).toBe("SET LOCAL statement_timeout = '5000ms'");
        const aggregateCalls = queryMock.mock.calls.slice(1);
        for (const [sql, params] of aggregateCalls) {
            expect(sql).toContain("SUM(\"amount\"::numeric)::text");
            expect(sql).toContain("unnest($1::varchar[], $2::varchar[])");
            expect(sql).toContain("\"timestamp\" >= $3 AND \"timestamp\" < $4");
            expect(params[0]).toEqual(["project_1"]);
            expect(params[1]).toEqual(["CTOKEN_A"]);
            expect(sql).not.toContain("SELECT * FROM \"transactions\"");
        }
        expect(queryMock.mock.calls[2]?.[0]).toContain("AT TIME ZONE 'UTC'");
        expect(queryMock.mock.calls[2]?.[0]).toContain("\"status\" = 'completed'");
    });

    it("keeps unlike token totals in separate SQL groups", async () => {
        queryMock
            .mockResolvedValueOnce([
                { token: "CTOKEN_A", status: "completed", amount: "10", count: "1" },
                { token: "CTOKEN_B", status: "completed", amount: "25", count: "1" },
            ])
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([]);

        const result = await createPayoutHistoryService().getCreatorAnalytics({
            projectTokens: [
                { projectId: "project_a", token: "CTOKEN_A" },
                { projectId: "project_b", token: "CTOKEN_B" },
            ],
            startDate: 100,
            endDate: 200,
            bucket: "day",
        });

        expect(result.totalsByToken).toEqual([
            { token: "CTOKEN_A", status: "completed", amount: "10", count: "1" },
            { token: "CTOKEN_B", status: "completed", amount: "25", count: "1" },
        ]);
        expect(queryMock.mock.calls[1]?.[0]).toContain('GROUP BY "token", "status"');
    });

    it("does not query transaction history when no owned projects exist", async () => {
        const result = await createPayoutHistoryService().getCreatorAnalytics({
            projectTokens: [],
            startDate: 1,
            endDate: 2,
            bucket: "day",
        });

        expect(result).toEqual({ totalsByToken: [], totalsByProject: [], completedPayoutsByBucket: [] });
        expect(queryMock).not.toHaveBeenCalled();
    });

    it("rejects analytics scopes with excessive token-by-bucket result groups", async () => {
        const projectTokens = Array.from({ length: 30 }, (_, index) => ({
            projectId: `project_${index}`,
            token: `token_${index}`,
        }));

        await expect(createPayoutHistoryService().getCreatorAnalytics({
            projectTokens,
            startDate: 1_767_225_600,
            endDate: 1_767_225_600 + 366 * 86_400,
            bucket: "day",
        })).rejects.toMatchObject({ code: "RESOURCE_LIMIT_EXCEEDED", statusCode: 413 });
        expect(queryMock).not.toHaveBeenCalled();
    });
});
