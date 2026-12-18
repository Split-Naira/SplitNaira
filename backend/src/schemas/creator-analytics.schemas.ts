import { z } from "zod";
import { projectIdParamSchema, stellarAddressSchema } from "./splits.js";

export const MAX_CREATOR_ANALYTICS_RANGE_SECONDS = 366 * 24 * 60 * 60;
export const MAX_CREATOR_ANALYTICS_BUCKETS = 366;

function utcBucketIndex(timestamp: number, bucket: "day" | "week" | "month"): number {
    const date = new Date(timestamp * 1000);
    if (bucket === "month") return date.getUTCFullYear() * 12 + date.getUTCMonth();
    const day = Math.floor(timestamp / (24 * 60 * 60));
    if (bucket === "day") return day;
    const mondayOffset = (new Date(day * 24 * 60 * 60 * 1000).getUTCDay() + 6) % 7;
    return Math.floor((day - mondayOffset) / 7);
}

/** Bounded creator analytics query; timestamps are Unix seconds and endDate is exclusive. */
export const creatorAnalyticsQuerySchema = z
    .object({
        projectId: projectIdParamSchema.optional(),
        startDate: z.coerce.number().int().positive(),
        endDate: z.coerce.number().int().positive(),
        bucket: z.enum(["day", "week", "month"]).default("day"),
        token: stellarAddressSchema.optional(),
    })
    .strict()
    .superRefine((query, ctx) => {
        if (query.endDate <= query.startDate) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["endDate"],
                message: "endDate must be later than startDate",
            });
        }
        if (query.endDate - query.startDate > MAX_CREATOR_ANALYTICS_RANGE_SECONDS) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["endDate"],
                message: "Analytics date range cannot exceed 366 days",
            });
        }
        if (query.endDate > query.startDate) {
            const bucketCount =
                utcBucketIndex(query.endDate - 1, query.bucket) -
                utcBucketIndex(query.startDate, query.bucket) +
                1;
            if (bucketCount > MAX_CREATOR_ANALYTICS_BUCKETS) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["endDate"],
                    message: `Analytics queries cannot return more than ${MAX_CREATOR_ANALYTICS_BUCKETS} buckets`,
                });
            }
        }
        if (query.endDate > Math.floor(Date.now() / 1000) + 60) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["endDate"],
                message: "endDate cannot be in the future",
            });
        }
    });

export type CreatorAnalyticsQuery = z.infer<typeof creatorAnalyticsQuerySchema>;

export const creatorAnalyticsResponseSchema = z.object({
    range: z.object({ startDate: z.number().int(), endDate: z.number().int() }).strict(),
    bucket: z.enum(["day", "week", "month"]),
    totalsByToken: z.array(z.object({
        token: z.string(),
        status: z.enum(["pending", "completed", "failed"]),
        amount: z.string(),
        count: z.string(),
    }).strict()),
    totalsByProject: z.array(z.object({
        projectId: z.string(),
        token: z.string(),
        status: z.enum(["pending", "completed", "failed"]),
        amount: z.string(),
        count: z.string(),
    }).strict()),
    completedPayoutsByBucket: z.array(z.object({
        bucketStart: z.string().datetime(),
        token: z.string(),
        amount: z.string(),
        count: z.string(),
    }).strict()),
    projectCount: z.number().int().nonnegative(),
}).strict();
