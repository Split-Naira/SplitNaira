import { MigrationInterface, QueryRunner } from "typeorm";

/** Issue #1798: serves newest-first keyset pagination of project history. */
export class AddProjectHistoryPaginationIndex1760000000020 implements MigrationInterface {
  name = "AddProjectHistoryPaginationIndex1760000000020";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_project_edit_history_project_created_id" ON "project_edit_history" ("project_id", "created_at" DESC, "id" DESC)`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX IF EXISTS "public"."IDX_project_edit_history_project_created_id"`
    );
  }
}
