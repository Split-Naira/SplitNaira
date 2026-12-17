import { Router, type NextFunction, type Request, type Response } from "express";
import { AppError, ErrorCode, ErrorType } from "../lib/errors.js";
import { authJwtMiddleware, requireVerifiedWallet } from "../middleware/auth-jwt.js";
import { creatorAnalyticsLimiter } from "../middleware/rate-limit.js";
import {
    creatorAnalyticsQuerySchema,
    creatorAnalyticsResponseSchema,
} from "../schemas/creator-analytics.schemas.js";
import { getCreatorAnalytics } from "../services/creator-analytics.js";
import { logger } from "../services/logger.js";

export const creatorAnalyticsRouter = Router();

/**
 * GET /transactions/creator-analytics
 * Requires a JWT minted after signed wallet challenge verification.
 */
creatorAnalyticsRouter.get(
    "/",
    creatorAnalyticsLimiter,
    authJwtMiddleware,
    requireVerifiedWallet,
    async (req: Request, res: Response, next: NextFunction) => {
        try {
            const parsed = creatorAnalyticsQuerySchema.safeParse(req.query);
            if (!parsed.success) {
                throw new AppError(
                    ErrorType.VALIDATION,
                    ErrorCode.VALIDATION_ERROR,
                    "Invalid creator analytics query.",
                    undefined,
                    parsed.error.flatten(),
                );
            }

            const result = await getCreatorAnalytics(req.user!.walletAddress, parsed.data);
            const response = creatorAnalyticsResponseSchema.parse({
                range: { startDate: parsed.data.startDate, endDate: parsed.data.endDate },
                bucket: parsed.data.bucket,
                projectCount: result.projectCount,
                totalsByToken: result.totalsByToken,
                totalsByProject: result.totalsByProject,
                completedPayoutsByBucket: result.completedPayoutsByBucket,
            });

            logger.info("Creator analytics generated", {
                requestId: res.locals.requestId,
                projectCount: result.projectCount,
                tokenGroups: result.totalsByToken.length,
                projectGroups: result.totalsByProject.length,
                bucketGroups: result.completedPayoutsByBucket.length,
            });
            res.setHeader("Cache-Control", "private, no-store");
            return res.status(200).json(response);
        } catch (error) {
            return next(error);
        }
    },
);
