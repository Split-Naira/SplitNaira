/**
 * Transaction-attempt retention job (#1787).
 *
 * Applies the retention policy from services/transaction-attempt-retention.ts:
 * archives old completed/failed+confirmed records to `transaction_attempt_archive`
 * and hard-deletes diagnostics-only failed records, in bounded, restartable batches.
 *
 * Run standalone:
 *   cd backend && npx tsx src/scripts/transaction-attempt-retention.ts --dry-run
 *   cd backend && npx tsx src/scripts/transaction-attempt-retention.ts \
 *                   --batch-size 500 --max-batches 200
 *   add --json for a machine-readable summary
 *
 * Exit code:
 *   0 – completed normally
 *   1 – error (database, config, or unexpected)
 *   2 – stopped early because --max-batches was reached (run again to continue)
 *
 * See docs/transaction-attempt-retention.md.
 */

import "reflect-metadata";
import { fileURLToPath } from "url";
import type { DataSource } from "typeorm";
import { initDatabase, closeDatabase } from "../services/database.js";
import { logger } from "../services/logger.js";
import {
  createTypeOrmAttemptRetentionStore,
  runTransactionAttemptRetention,
  type AttemptRetentionResult,
} from "../services/transaction-attempt-retention.js";

export interface AttemptRetentionCliArgs {
  dryRun: boolean;
  json: boolean;
  batchSize?: number;
  maxBatches?: number;
  retentionDays?: number;
  diagnosticDays?: number;
}

export function parseAttemptRetentionArgs(argv: string[]): AttemptRetentionCliArgs {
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
    retentionDays: value("--retention-days"),
    diagnosticDays: value("--diagnostic-days"),
  };
}

export function exitCodeForAttemptRetention(result: AttemptRetentionResult): number {
  return result.truncated ? 2 : 0;
}

export async function runCli(argv: string[] = process.argv): Promise<number> {
  let args: AttemptRetentionCliArgs;
  try {
    args = parseAttemptRetentionArgs(argv);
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
    const result = await runTransactionAttemptRetention({
      store: createTypeOrmAttemptRetentionStore(dataSource),
      dryRun: args.dryRun,
      batchSize: args.batchSize,
      maxBatches: args.maxBatches,
      retentionDays: args.retentionDays,
      diagnosticDays: args.diagnosticDays,
    });
    if (args.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      for (const p of result.passes) {
        logger.info("transaction-attempt retention pass", {
          dryRun: result.dryRun,
          status: p.status,
          withoutHash: p.withoutHash,
          olderThan: p.olderThan,
          matched: p.matched,
          archived: p.archived,
          deleted: p.deleted,
        });
      }
      logger.info("transaction-attempt retention finished", {
        dryRun: result.dryRun,
        batches: result.batches,
        truncated: result.truncated,
      });
    }
    return exitCodeForAttemptRetention(result);
  } finally {
    await closeDatabase();
  }
}

const __filename = fileURLToPath(import.meta.url);
const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith("transaction-attempt-retention.ts") ||
    process.argv[1].endsWith("transaction-attempt-retention.js") ||
    process.argv[1] === __filename);

if (isDirectRun) {
  runCli()
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("Unexpected error running transaction-attempt retention", { error: message });
      process.exitCode = 1;
    });
}
