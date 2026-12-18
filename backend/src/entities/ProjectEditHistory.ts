import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index
} from "typeorm";

@Entity("project_edit_history")
// The migration creates this index with created_at and id descending (#1798).
@Index("IDX_project_edit_history_project_created_id", ["projectId", "createdAt", "id"])
export class ProjectEditHistory {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ name: "project_id", type: "varchar", length: 64 })
  @Index("IDX_project_edit_history_project_id")
  projectId!: string;

  @Column({ type: "varchar", length: 128 })
  actor!: string;

  @Column({ type: "varchar", length: 128 })
  action!: string;

  @CreateDateColumn({ name: "created_at", type: "timestamptz" })
  createdAt!: Date;

  @Column({ type: "jsonb", nullable: true })
  changes!: Record<string, unknown> | null;
}
