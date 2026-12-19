import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * AddNotificationRetention1760000000021 (#1750)
 *
 * - `IDX_notifications_category_created` serves the retention job's bounded,
 *   ordered candidate scans (category, createdAt, id).
 * - `notification_archive` is the durable store mandatory (`payment`,
 *   `security`) notifications are copied to before they leave the hot table.
 *   It mirrors `notifications` plus `archivedAt`; the primary key on `id`
 *   makes re-archiving after an interrupted batch a no-op.
 */
export class AddNotificationRetention1760000000021 implements MigrationInterface {
  name = "AddNotificationRetention1760000000021";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_notifications_category_created" ON "notifications" ("category", "createdAt", "id")`
    );

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "notification_archive" (
        "id" uuid NOT NULL,
        "recipient" character varying(128) NOT NULL,
        "category" "notification_category_enum" NOT NULL,
        "title" character varying(200) NOT NULL,
        "body" character varying(1000) NOT NULL,
        "eventKey" character varying(200) NOT NULL,
        "source" character varying(64) NOT NULL,
        "resourceType" character varying(128),
        "resourceId" character varying(128),
        "metadata" jsonb,
        "readAt" TIMESTAMPTZ,
        "createdAt" TIMESTAMPTZ NOT NULL,
        "archivedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT "PK_notification_archive" PRIMARY KEY ("id")
      )
    `);

    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_notification_archive_recipient_created" ON "notification_archive" ("recipient", "createdAt" DESC)`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_notification_archive_recipient_created"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "notification_archive"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_notifications_category_created"`);
  }
}
