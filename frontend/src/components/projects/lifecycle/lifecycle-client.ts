import { ApiClient, ApiError } from "@/lib/api-client";

/**
 * The subset of ApiClient the lifecycle panels use. Panels take it as a prop
 * so tests can inject a fake without stubbing `fetch`.
 */
export type LifecycleClient = Pick<
  ApiClient,
  | "getProjectActivity"
  | "getProjectArchival"
  | "archiveProject"
  | "restoreProject"
  | "getProjectDeletionDecision"
  | "deleteProject"
  | "updateProjectExpiration"
>;

let sharedClient: LifecycleClient | null = null;

export function getDefaultLifecycleClient(): LifecycleClient {
  sharedClient ??= new ApiClient();
  return sharedClient;
}

/** Maps a request failure to a short, user-facing message. */
export function describeLifecycleError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) {
      return "You are not authorized to perform this action on this project.";
    }
    if (error.status === 404) return "This project could not be found.";
    if (error.status === 503) return error.message || "This information is temporarily unavailable.";
    return error.message || fallback;
  }
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

export function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}
