import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * AddTransactionAttemptRetention1760000000022 (#1787)
 *
 * - `IDX_transaction_attempts_submitted_status` on (status, submittedAt, id)
 *   serves the retention job's bounded, ordered candidate scans.
 * - `transaction_attempt_archive` is the durable store for completed and
 *   failed+confirmed records. It mirrors `transaction_attempts` plus an
 *   `archivedAt` column. The primary key on `id` makes re-archiving after an
 *   interrupted batch a no-op (INSERT … ON CONFLICT DO NOTHING).
 */
export class AddTransactionAttemptRetention1760000000022 implements MigrationInterface {
  name = "AddTransactionAttemptRetention1760000000022";

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Index to support retention-job candidate scans:
    //   WHERE status IN ('completed','failed') AND submittedAt < $cutoff
    //   ORDER BY submittedAt, id  LIMIT $batchSize
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_tx_attempts_submitted_status"
        ON "transaction_attempts" ("status", "submittedAt", "id")
    `);

    // Durable archive for financial-evidence rows.
    // Mirrors all columns of transaction_attempts so the archive is a full
    // audit trail; archivedAt records when the row was purged from the hot table.
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "transaction_attempt_archive" (
        "id"               uuid NOT NULL,
        "txHash"           character varying(64)  NOT NULL,
        "projectId"        character varying(32)  NOT NULL,
        "sourceAccount"    character varying(128) NOT NULL,
        "networkPassphrase" character varying(128) NOT NULL,
        "submittedAt"      bigint NOT NULL,
        "status"           "public"."transaction_attempts_status_enum" NOT NULL,
        "failureCode"      character varying(64),
        "failureLedger"    bigint,
        "lastCheckedAt"    bigint,
        "leaseOwner"       character varying(64),
        "leaseExpiresAt"   bigint,
        "nextCheckAt"      bigint,
        "checkFailures"    integer NOT NULL DEFAULT 0,
        "archivedAt"       TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_transaction_attempt_archive" PRIMARY KEY ("id")
      )
    `);

    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_tx_attempt_archive_project"
        ON "transaction_attempt_archive" ("projectId", "submittedAt")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_tx_attempt_archive_project"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "transaction_attempt_archive"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_tx_attempts_submitted_status"`);
  }
}
