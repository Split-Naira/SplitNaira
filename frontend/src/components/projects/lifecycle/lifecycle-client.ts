
import { ApiClient, ApiError } from "@/lib/api-client";

/**
 * The subset of ApiClient used by lifecycle panels.
 * Panels receive it as a prop so tests can inject a fake
 * client without stubbing `fetch`.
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
  if (!sharedClient) {
    sharedClient = new ApiClient();
  }

  return sharedClient;
}

/**
 * Maps request failures to short, user-facing messages.
 */
export function describeLifecycleError(
  error: unknown,
  fallback: string,
): string {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 401:
      case 403:
        return "You are not authorized to perform this action on this project.";

      case 404:
        return "This project could not be found.";

      case 503:
        return error.message || "This information is temporarily unavailable.";

      default:
        return error.message || fallback;
    }
  }

  if (error instanceof Error && error.message) {
    return error.message;
  }

  return fallback;
}

export function shortAddress(address: string): string {
  if (address.length <= 12) {
    return address;
  }

  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}
