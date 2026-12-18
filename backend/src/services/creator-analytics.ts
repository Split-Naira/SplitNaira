import { AppError, ErrorCode, ErrorType, RpcResponseValidationError } from "../lib/errors.js";
import { projectIdParamSchema } from "../schemas/splits.js";
import { contractU32Schema } from "../schemas/stellar-rpc.schemas.js";
import { decodeContractValue } from "./rpc-response-validation.js";
import { fetchProjectById, fetchProjectsFromContract, simulateReadOnlyContractCall } from "./splits.service.js";
import { invalidateCache, invalidateCacheByPrefix } from "./stellar.js";
import {
    createPayoutHistoryService,
    type CreatorAnalyticsFilters,
    type CreatorAnalyticsResult,
} from "./PayoutHistoryService.js";

export const MAX_CREATOR_ANALYTICS_PROJECTS = 500;
/** Maximum contract-wide project pages scanned to discover owner projects. */
export const MAX_CREATOR_ANALYTICS_SCAN_PROJECTS = 5_000;
const PROJECT_PAGE_SIZE = 100;

interface AnalyticsProject {
    projectId: string;
    owner: string;
    token: string;
}

function projectFields(value: unknown): AnalyticsProject | null {
    if (!value || typeof value !== "object") return null;
    const row = value as Record<string, unknown>;
    const projectId = row.projectId ?? row.project_id;
    const owner = row.owner;
    const token = row.token;
    if (
        typeof projectId !== "string" ||
        !projectIdParamSchema.safeParse(projectId).success ||
        typeof owner !== "string" ||
        typeof token !== "string"
    ) {
        return null;
    }
    return { projectId, owner, token };
}

function notFound(): AppError {
    return new AppError(ErrorType.RPC, ErrorCode.NOT_FOUND, "Creator analytics scope not found.");
}

function ownedProjectLimitError(): AppError {
    const error = new AppError(
        ErrorType.VALIDATION,
        ErrorCode.RESOURCE_LIMIT_EXCEEDED,
        `Creator analytics is limited to ${MAX_CREATOR_ANALYTICS_PROJECTS} owned projects per request. Request a single projectId or reduce the creator project count.`,
    );
    Object.assign(error, { statusCode: 413 });
    return error;
}

function projectScanLimitError(): AppError {
    const error = new AppError(
        ErrorType.VALIDATION,
        ErrorCode.RESOURCE_LIMIT_EXCEEDED,
        `Creator project discovery is limited to scanning ${MAX_CREATOR_ANALYTICS_SCAN_PROJECTS} projects. Request a single projectId.`,
    );
    Object.assign(error, { statusCode: 413 });
    return error;
}

async function getOwnerProjects(walletAddress: string, projectId?: string): Promise<AnalyticsProject[]> {
    if (projectId) {
        // Ownership gates access to private aggregate data. Bypass the shared
        // public project cache so a recent ownership transfer takes effect now.
        invalidateCache(`project:${projectId}`);
        const project = projectFields(await fetchProjectById(projectId));
        if (!project || project.owner !== walletAddress) throw notFound();
        return [project];
    }

    const countRetval = await simulateReadOnlyContractCall("get_project_count");
    if (!countRetval) {
        throw new RpcResponseValidationError("simulateTransaction:get_project_count", [
            { path: "retval", message: "expected a project count" },
        ]);
    }
    const count = decodeContractValue(
        "simulateTransaction:get_project_count",
        contractU32Schema,
        countRetval,
    );
    if (count > MAX_CREATOR_ANALYTICS_SCAN_PROJECTS) throw projectScanLimitError();

    // The shared list cache is suitable for public browsing, not authorization:
    // a stale owner field could disclose creator analytics after a transfer.
    invalidateCacheByPrefix("list_projects:");

    const owned: AnalyticsProject[] = [];
    for (let start = 0; start < count; start += PROJECT_PAGE_SIZE) {
        const expectedLength = Math.min(PROJECT_PAGE_SIZE, count - start);
        const page = await fetchProjectsFromContract(
            start,
            expectedLength,
        );
        if (!Array.isArray(page) || page.length !== expectedLength) {
            throw new RpcResponseValidationError("simulateTransaction:list_projects", [
                { path: "retval", message: "project page did not match the requested bounded page size" },
            ]);
        }
        for (const candidate of page) {
            const project = projectFields(candidate);
            if (!project) {
                throw new RpcResponseValidationError("simulateTransaction:list_projects", [
                    { path: "project", message: "expected project id, owner, and token" },
                ]);
            }
            if (project.owner === walletAddress) {
                owned.push(project);
                if (owned.length > MAX_CREATOR_ANALYTICS_PROJECTS) throw ownedProjectLimitError();
            }
        }
    }
    return owned;
}

/**
 * Resolve creator ownership from Soroban, then aggregate only matching project
 * and token pairs in PostgreSQL. No caller-supplied wallet or project list is
 * trusted as authorization, and transaction rows are never loaded into JS.
 */
export async function getCreatorAnalytics(
    walletAddress: string,
    filters: Omit<CreatorAnalyticsFilters, "projectTokens"> & { projectId?: string },
): Promise<CreatorAnalyticsResult & { projectCount: number }> {
    const projects = await getOwnerProjects(walletAddress, filters.projectId);
    const result = await createPayoutHistoryService().getCreatorAnalytics({
        projectTokens: projects.map(({ projectId, token }) => ({ projectId, token })),
        startDate: filters.startDate,
        endDate: filters.endDate,
        bucket: filters.bucket,
        token: filters.token,
    });
    return { ...result, projectCount: projects.length };
}
