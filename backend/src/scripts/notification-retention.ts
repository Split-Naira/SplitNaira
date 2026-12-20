/**
 * Notification retention job (#1750).
 *
 * Applies NOTIFICATION_RETENTION_POLICY (services/notification-retention.ts):
 * archives old read payment/security notices to `notification_archive` and
 * deletes old operational notices, in bounded, restartable batches.
 *
 * Run standalone:
 *   cd backend && npx tsx src/scripts/notification-retention.ts --dry-run
 *   cd backend && npx tsx src/scripts/notification-retention.ts --batch-size 500 --max-batches 200
 *   add --json for a machine-readable summary
 *
 * Exit code: 0 on success, 1 on failure, 2 when --max-batches stopped the run
 * early (schedule it again; it resumes where it left off).
 *
 * See docs/notification-retention.md.
 */
import "reflect-metadata";
import { fileURLToPath } from "url";
import type { DataSource } from "typeorm";
import { initDatabase, closeDatabase } from "../services/database.js";
import { logger } from "../services/logger.js";
import {
  createTypeOrmRetentionStore,
  runNotificationRetention,
  type RetentionRunResult,
} from "../services/notification-retention.js";

export interface RetentionCliArgs {
  dryRun: boolean;
  json: boolean;
  batchSize?: number;
  maxBatches?: number;
}

export function parseRetentionArgs(argv: string[]): RetentionCliArgs {
  const value = (flag: string): number | undefined => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const n = Number(argv[i + 1]);
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error(`${flag} must be a positive integer, got ${JSON.stringify(argv[i + 1])}`);
    }
    return n;
  };
  return {
    dryRun: argv.includes("--dry-run"),
    json: argv.includes("--json"),
    batchSize: value("--batch-size"),
    maxBatches: value("--max-batches"),
  };
}

export function exitCodeForRetention(result: RetentionRunResult): number {
  return result.truncated ? 2 : 0;
}

export async function runCli(argv: string[] = process.argv): Promise<number> {
  let args: RetentionCliArgs;
  try {
    args = parseRetentionArgs(argv);
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  let dataSource: DataSource;
  try {
    dataSource = await initDatabase();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error("Failed to connect to the database", { error: message });
    return 1;
  }

  try {
    const result = await runNotificationRetention({
      store: createTypeOrmRetentionStore(dataSource),
      dryRun: args.dryRun,
      batchSize: args.batchSize,
      maxBatches: args.maxBatches,
    });
    if (args.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      for (const c of result.categories) {
        logger.info("notification retention", {
          dryRun: result.dryRun,
          category: c.category,
          action: c.action,
          matched: c.matched,
          archived: c.archived,
          deleted: c.deleted,
          readCutoff: c.readCutoff,
          unreadCutoff: c.unreadCutoff,
        });
      }
      logger.info("notification retention finished", {
        dryRun: result.dryRun,
        batches: result.batches,
        truncated: result.truncated,
      });
    }
    return exitCodeForRetention(result);
  } finally {
    await closeDatabase();
  }
}

const __filename = fileURLToPath(import.meta.url);
const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith("notification-retention.ts") ||
    process.argv[1].endsWith("notification-retention.js") ||
    process.argv[1] === __filename);

if (isDirectRun) {
  runCli()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("Unexpected error running notification retention", { error: message });
      process.exitCode = 1;
    });
}
