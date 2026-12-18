import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Issue #1734: lease and backoff columns for the scheduled payout-attempt
 * reconciliation worker. All columns are nullable or defaulted, so existing
 * rows become immediately eligible and the change is backward compatible.
 */
export class AddTransactionAttemptReconcileLease1760000000019 implements MigrationInterface {
  name = "AddTransactionAttemptReconcileLease1760000000019";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "transaction_attempts"
        ADD COLUMN IF NOT EXISTS "leaseOwner" character varying(64),
        ADD COLUMN IF NOT EXISTS "leaseExpiresAt" bigint,
        ADD COLUMN IF NOT EXISTS "nextCheckAt" bigint,
        ADD COLUMN IF NOT EXISTS "checkFailures" integer NOT NULL DEFAULT 0
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_transaction_attempts_reconcile" ON "transaction_attempts" ("status", "nextCheckAt")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_transaction_attempts_reconcile"`);
    await queryRunner.query(`
      ALTER TABLE "transaction_attempts"
        DROP COLUMN IF EXISTS "checkFailures",
        DROP COLUMN IF EXISTS "nextCheckAt",
        DROP COLUMN IF EXISTS "leaseExpiresAt",
        DROP COLUMN IF EXISTS "leaseOwner"
    `);
  }
}
