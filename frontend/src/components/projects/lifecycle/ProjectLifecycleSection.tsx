"use client";

import type { SplitProject } from "@/lib/stellar";
import type { ProjectDeletionDecision } from "@/lib/api-client";
import { ProjectExpirationPanel } from "./ProjectExpirationPanel";
import { ProjectArchivePanel } from "./ProjectArchivePanel";
import { ProjectActivityTimeline } from "./ProjectActivityTimeline";
import { ProjectDeletionFlow } from "./ProjectDeletionFlow";
import type { LifecycleClient } from "./lifecycle-client";

interface ProjectLifecycleSectionProps {
  project: SplitProject;
  walletAddress: string | null;
  onProjectUpdated?: () => Promise<void> | void;
  onArchivalStatusChange?: (archived: boolean | null) => void;
  onDeleted?: (decision: ProjectDeletionDecision) => void;
  client?: LifecycleClient;
}

/**
 * Project lifecycle management (#1728–#1731): expiration, archive status,
 * off-chain activity timeline and the deletion decision flow.
 */
export function ProjectLifecycleSection({
  project,
  walletAddress,
  onProjectUpdated,
  onArchivalStatusChange,
  onDeleted,
  client,
}: ProjectLifecycleSectionProps) {
  // UI hint only — every write is re-authorized by the backend.
  const isOwner = Boolean(walletAddress) && walletAddress === project.owner;
  return (
    <div className="mt-10 grid gap-6 md:grid-cols-2" data-testid="project-lifecycle-section">
      <div className="space-y-6">
        <ProjectExpirationPanel
          projectId={project.projectId}
          expiresAt={project.expiresAt}
          walletAddress={walletAddress}
          isOwner={isOwner}
          onUpdated={onProjectUpdated}
          client={client}
        />
        <ProjectArchivePanel
          projectId={project.projectId}
          walletAddress={walletAddress}
          onStatusChange={onArchivalStatusChange}
          onChanged={onProjectUpdated}
          client={client}
        />
        <ProjectDeletionFlow
          projectId={project.projectId}
          walletAddress={walletAddress}
          isOwner={isOwner}
          onDeleted={onDeleted}
          client={client}
        />
      </div>
      <ProjectActivityTimeline
        projectId={project.projectId}
        walletAddress={walletAddress}
        client={client}
      />
    </div>
  );
}
