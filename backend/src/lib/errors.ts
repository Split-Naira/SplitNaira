export enum ErrorType {
  CONTRACT = "CONTRACT",
  AUTH = "AUTH",
  VALIDATION = "VALIDATION",
  ACCOUNT_STATE = "ACCOUNT_STATE",
  RPC = "RPC",
  CONFLICT = "CONFLICT",
  INTERNAL = "INTERNAL"
}

export enum ErrorCode {
  // Contract Errors (mapped from SplitError)
  PROJECT_EXISTS = "PROJECT_EXISTS",
  NOT_FOUND = "NOT_FOUND",
  UNAUTHORIZED = "UNAUTHORIZED",
  INVALID_SPLIT = "INVALID_SPLIT",
  TOO_FEW_COLLABORATORS = "TOO_FEW_COLLABORATORS",
  ZERO_SHARE = "ZERO_SHARE",
  NO_BALANCE = "NO_BALANCE",
  ALREADY_LOCKED = "ALREADY_LOCKED",
  PROJECT_LOCKED = "PROJECT_LOCKED",
  DUPLICATE_COLLABORATOR = "DUPLICATE_COLLABORATOR",
  INVALID_AMOUNT = "INVALID_AMOUNT",
  TOKEN_NOT_ALLOWED = "TOKEN_NOT_ALLOWED",
  ADMIN_NOT_SET = "ADMIN_NOT_SET",
  ARITHMETIC_OVERFLOW = "ARITHMETIC_OVERFLOW",
  INSUFFICIENT_UNALLOCATED = "INSUFFICIENT_UNALLOCATED",
  DISTRIBUTIONS_PAUSED = "DISTRIBUTIONS_PAUSED",
  INVALID_ADMIN = "INVALID_ADMIN",

  // Account/Chain State
  ACCOUNT_NOT_FOUND = "ACCOUNT_NOT_FOUND",
  INSUFFICIENT_FUNDS = "INSUFFICIENT_FUNDS",
  CONTRACT_NOT_FOUND = "CONTRACT_NOT_FOUND",

  // System/Other
  VALIDATION_ERROR = "VALIDATION_ERROR",
  SIMULATION_FAILED = "SIMULATION_FAILED",
  RPC_CONNECTIVITY = "RPC_CONNECTIVITY",
  RESOURCE_LIMIT_EXCEEDED = "RESOURCE_LIMIT_EXCEEDED",
  INTERNAL_ERROR = "INTERNAL_ERROR",
  INVALID_EXPIRATION = "INVALID_EXPIRATION",
  EXPIRATION_BEFORE_CREATION = "EXPIRATION_BEFORE_CREATION",
  EXPIRATION_IN_PAST = "EXPIRATION_IN_PAST",
  SPLIT_EXPIRED = "SPLIT_EXPIRED",

  // Idempotency (Issue #888)
  IDEMPOTENCY_KEY_CONFLICT = "IDEMPOTENCY_KEY_CONFLICT",
  IDEMPOTENCY_KEY_IN_PROGRESS = "IDEMPOTENCY_KEY_IN_PROGRESS",

  // External Stellar RPC responses (Issue #1494)
  RPC_RESPONSE_INVALID = "RPC_RESPONSE_INVALID",
  RPC_UPSTREAM_ERROR = "RPC_UPSTREAM_ERROR"
}

export interface RemediationHint {
  message: string;
  action?: string;
  docsUrl?: string;
}

export class AppError extends Error {
  constructor(
    public type: ErrorType,
    public code: ErrorCode,
    message: string,
    public remediation?: RemediationHint,
    public details?: unknown
  ) {
    super(message);
    this.name = "AppError";
  }
}

/** One failed field in an external RPC response: where it is and what was wrong, never its value. */
export interface RpcResponseIssue {
  path: string;
  message: string;
}

/**
 * Issue #1494: a Soroban RPC response (or a contract value decoded from one)
 * did not match the schema the backend relies on. The payload is never
 * attached; only the RPC method and the failing field paths are kept, so the
 * error is safe to log and to return to clients. Surfaces as HTTP 502.
 */
export class RpcResponseValidationError extends AppError {
  readonly statusCode = 502;

  constructor(
    public readonly method: string,
    public readonly issues: RpcResponseIssue[]
  ) {
    super(
      ErrorType.RPC,
      ErrorCode.RPC_RESPONSE_INVALID,
      `Stellar RPC returned an invalid response for ${method}.`,
      { message: "The blockchain node returned an unexpected response. Retry shortly.", action: "Retry Request" },
      { method, fields: issues.map((issue) => issue.path) }
    );
    this.name = "RpcResponseValidationError";
  }
}

/**
 * Issue #1494: a well-formed JSON-RPC `error` object returned by Soroban RPC.
 * The Stellar SDK throws these as plain objects; we convert them into a typed
 * Error that keeps the upstream message and numeric JSON-RPC code.
 */
export class RpcJsonRpcError extends AppError {
  readonly statusCode = 502;

  constructor(
    public readonly method: string,
    public readonly rpcCode: number,
    message: string
  ) {
    super(ErrorType.RPC, ErrorCode.RPC_UPSTREAM_ERROR, message, {
      message: "The blockchain node rejected the request.",
      action: "Retry Request"
    }, { method, rpcCode });
    this.name = "RpcJsonRpcError";
  }
}

const CONTRACT_ERROR_MAP: Record<number, { code: ErrorCode; message: string; remediation: RemediationHint }> = {
  1: {
    code: ErrorCode.PROJECT_EXISTS,
    message: "Project ID already exists on-chain",
    remediation: { message: "Choose a unique project ID and try again.", action: "Change Project ID" }
  },
  2: {
    code: ErrorCode.NOT_FOUND,
    message: "Project ID not found",
    remediation: { message: "The requested project does not exist on the network.", action: "Verify ID" }
  },
  3: {
    code: ErrorCode.UNAUTHORIZED,
    message: "Caller is not the project owner",
    remediation: { message: "Only the project owner can perform this action.", action: "Switch Wallet" }
  },
  4: {
    code: ErrorCode.INVALID_SPLIT,
    message: "Basis points do not sum to exactly 10,000",
    remediation: { message: "Ensure all collaborator shares sum to exactly 100%.", action: "Fix Shares" }
  },
  5: {
    code: ErrorCode.TOO_FEW_COLLABORATORS,
    message: "Fewer than 2 collaborators provided",
    remediation: { message: "A split project must have at least 2 collaborators.", action: "Add Collaborator" }
  },
  6: {
    code: ErrorCode.ZERO_SHARE,
    message: "A collaborator was assigned 0 basis points",
    remediation: { message: "Every collaborator must have a non-zero share.", action: "Update Shares" }
  },
  7: {
    code: ErrorCode.NO_BALANCE,
    message: "Target project holds no balance to distribute",
    remediation: { message: "Wait for funds to be deposited before distributing.", action: "Deposit Funds" }
  },
  8: {
    code: ErrorCode.ALREADY_LOCKED,
    message: "Project is already locked",
    remediation: { message: "This project has already been locked and cannot be modified further." }
  },
  9: {
    code: ErrorCode.PROJECT_LOCKED,
    message: "Project is locked; splits cannot be updated",
    remediation: { message: "Locked projects cannot have their collaborator list updated." }
  },
  10: {
    code: ErrorCode.DUPLICATE_COLLABORATOR,
    message: "Duplicate collaborator address detected",
    remediation: { message: "Ensure each collaborator address is unique.", action: "Remove Duplicates" }
  },
  11: {
    code: ErrorCode.INVALID_AMOUNT,
    message: "Amount is invalid",
    remediation: { message: "The provided amount must be positive and within valid ranges.", action: "Check Amount" }
  },
  12: {
    code: ErrorCode.TOKEN_NOT_ALLOWED,
    message: "Token is not in the allowlist",
    remediation: { message: "This contract only supports specific tokens.", action: "Use Allowed Token" }
  },
  13: {
    code: ErrorCode.ADMIN_NOT_SET,
    message: "Contract admin not configured",
    remediation: { message: "The contract is not fully initialized. Contact support.", action: "Contact Support" }
  },
  14: {
    code: ErrorCode.ARITHMETIC_OVERFLOW,
    message: "Calculation overflow occurred",
    remediation: { message: "An internal math error occurred. This may be due to extremely large amounts." }
  },
  15: {
    code: ErrorCode.INSUFFICIENT_UNALLOCATED,
    message: "Insufficient unallocated balance",
    remediation: { message: "Requested withdrawal exceeds the available unallocated funds." }
  },
  16: {
    code: ErrorCode.DISTRIBUTIONS_PAUSED,
    message: "Distributions are paused",
    remediation: { message: "The admin has temporarily paused all distributions.", action: "Try Later" }
  },
  23: {
    code: ErrorCode.INVALID_ADMIN,
    message: "Invalid contract admin",
    remediation: { message: "The proposed admin cannot authorize calls. Use a Stellar account (ideally multisig), not the contract address." }
  }
};

const CONTRACT_ERROR_PATTERN = /Error\(Contract, Code\((\d+)\)\)/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }

  if (isRecord(err) && typeof err.message === "string") {
    return err.message;
  }

  return String(err);
}

function getErrorStack(err: unknown): string | undefined {
  if (err instanceof Error) {
    return err.stack;
  }

  if (isRecord(err) && typeof err.stack === "string") {
    return err.stack;
  }

  return undefined;
}

function getSimulationResultError(err: unknown): string | undefined {
  if (!isRecord(err)) {
    return undefined;
  }

  const simulationResult = err.simulationResult;
  if (isRecord(simulationResult) && typeof simulationResult.error === "string") {
    return simulationResult.error;
  }

  const response = err.response;
  if (!isRecord(response) || !Array.isArray(response.results)) {
    return undefined;
  }

  const [firstResult] = response.results;
  if (isRecord(firstResult) && typeof firstResult.error === "string") {
    return firstResult.error;
  }

  return undefined;
}

function createAppError(
  type: ErrorType,
  code: ErrorCode,
  message: string,
  remediation: RemediationHint,
  details?: Record<string, unknown>
): AppError {
  return new AppError(type, code, message, remediation, details);
}

function createRawErrorAppError(
  type: ErrorType,
  code: ErrorCode,
  message: string,
  remediation: RemediationHint,
  rawError: string
): AppError {
  return createAppError(type, code, message, remediation, { rawError });
}

function translateRawSorobanError(rawError: string): AppError | null {
  const contractErrorCodeMatch = rawError.match(CONTRACT_ERROR_PATTERN);
  if (contractErrorCodeMatch) {
    const code = parseInt(contractErrorCodeMatch[1], 10);
    const mapped = CONTRACT_ERROR_MAP[code];

    if (mapped) {
      return createRawErrorAppError(
        ErrorType.CONTRACT,
        mapped.code,
        mapped.message,
        mapped.remediation,
        rawError
      );
    }
  }

  if (rawError.includes("Error(Auth,")) {
    return createRawErrorAppError(
      ErrorType.AUTH,
      ErrorCode.UNAUTHORIZED,
      "Stellar authorization failed",
      { message: "The transaction signature or authorization is invalid.", action: "Re-authenticate Wallet" },
      rawError
    );
  }

  if (rawError.includes("Error(Storage, Code(MissingValue))")) {
    return createRawErrorAppError(
      ErrorType.ACCOUNT_STATE,
      ErrorCode.CONTRACT_NOT_FOUND,
      "Contract or state value not found",
      { message: "The contract or required data is missing from the network.", action: "Verify Deployment" },
      rawError
    );
  }

  if (rawError.includes("Error(Budget,")) {
    return createRawErrorAppError(
      ErrorType.RPC,
      ErrorCode.RESOURCE_LIMIT_EXCEEDED,
      "Soroban resource limit exceeded",
      { message: "The transaction requires more resources than allowed.", action: "Increase Fees" },
      rawError
    );
  }

  return null;
}

export function translateSorobanError(err: unknown): AppError {
  // Already typed at the RPC boundary; re-translating would turn them into a
  // generic 500. (Contract errors arrive in a simulation's `error` field, not
  // as JSON-RPC errors, so nothing below applies to these.)
  if (err instanceof RpcResponseValidationError || err instanceof RpcJsonRpcError) {
    return err;
  }

  const errorMessage = getErrorMessage(err);

  // 1. Handle HTTP/RPC connectivity issues
  if (errorMessage.includes("fetch failed") || errorMessage.includes("ECONNREFUSED") || errorMessage.includes("Network Error")) {
    return createAppError(
      ErrorType.RPC,
      ErrorCode.RPC_CONNECTIVITY,
      "Unable to connect to Soroban RPC",
      { message: "The blockchain node is currently unreachable.", action: "Check Network Status" }
    );
  }

  // 2. Handle Simulation Failures (Host & Contract Errors)
  const simulationResultError = getSimulationResultError(err);
  const rawError = simulationResultError || errorMessage;

  if (rawError) {
    const translatedRawError = translateRawSorobanError(rawError);
    if (translatedRawError) {
      return translatedRawError;
    }

    if (simulationResultError) {
      return createAppError(
        ErrorType.RPC,
        ErrorCode.SIMULATION_FAILED,
        "Soroban simulation failed",
        { message: "The network could not simulate this transaction.", action: "Retry Request" },
        { rawError, originalError: err }
      );
    }
  }

  // 3. Handle specific account errors
  if (errorMessage.includes("account not found") || errorMessage.includes("op_no_trust")) {
    return createAppError(
      ErrorType.ACCOUNT_STATE,
      ErrorCode.ACCOUNT_NOT_FOUND,
      "Stellar account not found or missing trustline",
      { message: "Ensure your account is funded and has a trustline for the token.", action: "Fund Account" }
    );
  }

  // 4. Handle generic "not found" which might be a project or contract
  if (errorMessage.includes("not found")) {
    return createAppError(
      ErrorType.ACCOUNT_STATE,
      ErrorCode.CONTRACT_NOT_FOUND,
      "Resource not found",
      { message: "The requested resource could not be found on the network.", action: "Check Identifier" },
      { originalError: err }
    );
  }

  // 5. Default Internal Error
  return createAppError(
    ErrorType.INTERNAL,
    ErrorCode.INTERNAL_ERROR,
    errorMessage || "An unexpected error occurred",
    { message: "Our team has been notified. Please try again later." },
    { stack: getErrorStack(err), originalError: err }
  );
}