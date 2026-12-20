/**
 * Authoritative project history from confirmed on-chain events.
 *
 * The `/splits` routes only build unsigned transactions. Writing history at
 * that point recorded changes that may never happen: the wallet can refuse to
 * sign, the network can reject the transaction, or it is never submitted.
 * Those routes now store `intent.*` rows only (see project-history.ts).
 *
 * The event listener calls `recordConfirmedProjectMutation` for each confirmed
 * `project_created`, `project_locked`, `metadata_updated` and
 * `collaborators_updated` contract event. The details written come from the
 * confirmed transaction's own invocation arguments, never from the request
 * that prepared it. Every row carries `onChain.txHash`, and a txHash is
 * recorded at most once per action, so re-polling a batch is safe.
 */
import {
  FeeBumpTransaction,
  Address,
  TransactionBuilder,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";

import { ProjectEditHistory } from "../entities/ProjectEditHistory.js";
import { getDataSource } from "./database.js";
import { logger } from "./logger.js";
import { findSplitCreationIntentExpiry, recordSplitCreated } from "./project-expiration.js";
import { fetchProjectById } from "./splits.service.js";

export const CONFIRMED_MUTATION_EVENTS = {
  project_created: { action: "split.created", contractFunction: "create_project" },
  project_locked: { action: "project.locked", contractFunction: "lock_project" },
  metadata_updated: { action: "metadata.updated", contractFunction: "update_project_metadata" },
  collaborators_updated: {
    action: "collaborators.updated",
    contractFunction: "update_collaborators",
  },
} as const;

export type ConfirmedMutationEvent = keyof typeof CONFIRMED_MUTATION_EVENTS;

/** Contract parameter names, in order, for each mutation function. */
const FUNCTION_PARAMS: Record<string, readonly string[]> = {
  create_project: ["owner", "projectId", "title", "projectType", "token", "collaborators"],
  lock_project: ["projectId", "owner"],
  update_project_metadata: ["projectId", "owner", "title", "projectType"],
  update_collaborators: ["projectId", "owner", "collaborators"],
};

export function isConfirmedMutationEvent(name: string): name is ConfirmedMutationEvent {
  return Object.prototype.hasOwnProperty.call(CONFIRMED_MUTATION_EVENTS, name);
}

function normalizeCollaborators(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((entry) => {
    if (!entry || typeof entry !== "object") return entry;
    const record = entry as Record<string, unknown>;
    return {
      address: String(record.address ?? ""),
      alias: record.alias,
      basisPoints: Number(record.basis_points ?? record.basisPoints),
    };
  });
}

function toPlain(value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

/**
 * Decodes the arguments of the invocation of `contractFunction` on
 * `contractId` for `projectId` inside a confirmed transaction envelope.
 * Returns null when the envelope holds no such invocation.
 */
export function decodeMutationInvocation(
  envelopeXdr: string | xdr.TransactionEnvelope,
  networkPassphrase: string,
  contractId: string,
  contractFunction: string,
  projectId: string,
): Record<string, unknown> | null {
  let outer;
  try {
    outer = TransactionBuilder.fromXDR(envelopeXdr, networkPassphrase);
  } catch {
    return null;
  }
  const tx = outer instanceof FeeBumpTransaction ? outer.innerTransaction : outer;
  const params = FUNCTION_PARAMS[contractFunction];
  if (!params) return null;

  for (const op of tx.operations) {
    if (op.type !== "invokeHostFunction") continue;
    if (op.func.switch().name !== "hostFunctionTypeInvokeContract") continue;
    const invocation = op.func.invokeContract();
    try {
      if (Address.fromScAddress(invocation.contractAddress()).toString() !== contractId) continue;
    } catch {
      continue;
    }
    if (invocation.functionName().toString() !== contractFunction) continue;

    const decoded: Record<string, unknown> = {};
    invocation.args().forEach((arg, index) => {
      const name = params[index];
      if (!name) return;
      try {
        decoded[name] = toPlain(scValToNative(arg));
      } catch {
        decoded[name] = null;
      }
    });
    if (decoded.projectId !== projectId) continue;
    if ("collaborators" in decoded) {
      decoded.collaborators = normalizeCollaborators(decoded.collaborators);
    }
    return decoded;
  }
  return null;
}

export interface ConfirmedMutationInput {
  eventName: ConfirmedMutationEvent;
  projectId: string;
  txHash: string;
  ledger?: number;
  ledgerClosedAt: string;
  /** Owner address from the `project_created` event value, when present. */
  eventOwner?: string;
}

export interface ConfirmedMutationContext {
  contractId: string;
  networkPassphrase: string;
  getTransaction(txHash: string): Promise<{ status: string; envelopeXdr?: string | xdr.TransactionEnvelope }>;
}

/** Narrow persistence seam so the listener can be tested without Postgres. */
export interface ConfirmedMutationStore {
  hasConfirmedRow(projectId: string, action: string, txHash: string): Promise<boolean>;
  saveConfirmedRow(row: {
    projectId: string;
    actor: string;
    action: string;
    changes: Record<string, unknown>;
  }): Promise<void>;
  recordCreation(
    projectId: string,
    owner: string,
    createdAt: Date,
    details: Record<string, unknown>,
  ): Promise<void>;
  resolveOwner(projectId: string): Promise<string | undefined>;
}

export const defaultConfirmedMutationStore: ConfirmedMutationStore = {
  async hasConfirmedRow(projectId, action, txHash) {
    const count = await getDataSource()
      .getRepository(ProjectEditHistory)
      .createQueryBuilder("h")
      .where("h.projectId = :projectId", { projectId })
      .andWhere("h.action = :action", { action })
      .andWhere("h.changes -> 'onChain' ->> 'txHash' = :txHash", { txHash })
      .getCount();
    return count > 0;
  },
  async saveConfirmedRow(row) {
    const repo = getDataSource().getRepository(ProjectEditHistory);
    await repo.save(repo.create(row));
  },
  async recordCreation(projectId, owner, createdAt, details) {
    const expiresAt = await findSplitCreationIntentExpiry(projectId, owner);
    await recordSplitCreated(projectId, owner, expiresAt, { createdAt, details });
  },
  async resolveOwner(projectId) {
    const project = (await fetchProjectById(projectId)) as Record<string, unknown> | null;
    return project && typeof project.owner === "string" ? project.owner : undefined;
  },
};

/**
 * Writes the authoritative history row for one confirmed contract event.
 * Returns false when the txHash was already recorded for this action.
 * Throws on persistence or RPC failure so the listener retries the batch
 * without advancing its cursor.
 */
export async function recordConfirmedProjectMutation(
  input: ConfirmedMutationInput,
  context: ConfirmedMutationContext,
  store: ConfirmedMutationStore = defaultConfirmedMutationStore,
): Promise<boolean> {
  const { action, contractFunction } = CONFIRMED_MUTATION_EVENTS[input.eventName];
  const txHash = input.txHash.toLowerCase();

  if (await store.hasConfirmedRow(input.projectId, action, txHash)) {
    return false;
  }

  const observed = await context.getTransaction(txHash);
  const args =
    observed.status === "SUCCESS" && observed.envelopeXdr
      ? decodeMutationInvocation(
          observed.envelopeXdr,
          context.networkPassphrase,
          context.contractId,
          contractFunction,
          input.projectId,
        )
      : null;
  if (!args) {
    logger.warn("Confirmed project mutation has no decodable invocation; recording without details", {
      action,
      projectId: input.projectId,
      txHash,
      rpcStatus: observed.status,
    });
  }

  const onChain = {
    txHash,
    ...(input.ledger !== undefined ? { ledger: input.ledger } : {}),
    ledgerClosedAt: input.ledgerClosedAt,
  };
  const argOwner = typeof args?.owner === "string" ? args.owner : undefined;
  const actor =
    input.eventOwner ?? argOwner ?? (await store.resolveOwner(input.projectId)) ?? "unknown";

  const details: Record<string, unknown> = {};
  switch (input.eventName) {
    case "project_created":
      if (args) {
        details.title = args.title;
        details.projectType = args.projectType;
        details.token = args.token;
        details.collaborators = args.collaborators;
      }
      await store.recordCreation(input.projectId, actor, new Date(input.ledgerClosedAt), {
        ...details,
        onChain,
      });
      return true;
    case "project_locked":
      details.locked = true;
      break;
    case "metadata_updated":
      if (args) {
        details.title = args.title;
        details.projectType = args.projectType;
      }
      break;
    case "collaborators_updated":
      if (args) details.collaborators = args.collaborators;
      break;
  }

  await store.saveConfirmedRow({
    projectId: input.projectId,
    actor,
    action,
    changes: { ...details, onChain },
  });
  return true;
}
