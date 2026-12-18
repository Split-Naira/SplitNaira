import { describe, expect, it } from "vitest";
import { creatorAnalyticsQuerySchema } from "./creator-analytics.schemas.js";

describe("creator analytics query bounds", () => {
    it("accepts bounded date ranges and defaults to daily buckets", () => {
        const now = Math.floor(Date.now() / 1000);
        const parsed = creatorAnalyticsQuerySchema.parse({
            startDate: now - 86_400,
            endDate: now,
        });

        expect(parsed.bucket).toBe("day");
    });

    it("rejects inverted, future, or overlong ranges and malformed project IDs", () => {
        const now = Math.floor(Date.now() / 1000);
        expect(creatorAnalyticsQuerySchema.safeParse({ startDate: now, endDate: now - 1 }).success).toBe(false);
        expect(creatorAnalyticsQuerySchema.safeParse({ startDate: now - 400 * 86_400, endDate: now }).success).toBe(false);
        expect(creatorAnalyticsQuerySchema.safeParse({ startDate: now - 60, endDate: now + 3_600 }).success).toBe(false);
        expect(creatorAnalyticsQuerySchema.safeParse({ projectId: "bad/id", startDate: now - 60, endDate: now }).success).toBe(false);
    });

    it("caps the actual number of calendar buckets at 366", () => {
        const middayUtc = Date.UTC(2025, 0, 1, 12) / 1000;
        expect(creatorAnalyticsQuerySchema.safeParse({
            startDate: middayUtc,
            endDate: middayUtc + 366 * 86_400,
            bucket: "day",
        }).success).toBe(false);
    });
});
