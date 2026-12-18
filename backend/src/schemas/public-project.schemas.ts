import { z } from "zod";
import { projectIdParamSchema } from "./splits.js";

/**
 * Deliberately minimal fields for a public, locked project share page.
 * Wallet addresses, collaborators' account IDs, balances, payout history,
 * and internal/off-chain metadata are intentionally absent.
 */
export const publicProjectSummarySchema = z
  .object({
    projectId: projectIdParamSchema,
    title: z.string().max(128),
    projectType: z.string().max(32),
    locked: z.literal(true),
    collaborators: z.array(
      z.object({
        alias: z.string().max(100),
        basisPoints: z.number().int().min(0).max(10_000),
      }).strict(),
    ).max(100),
  })
  .strict();

export type PublicProjectSummary = z.infer<typeof publicProjectSummarySchema>;
