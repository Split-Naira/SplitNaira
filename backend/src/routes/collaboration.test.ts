import express from "express";
import request from "supertest";
import { Keypair } from "@stellar/stellar-sdk";
import { beforeEach, describe, expect, it } from "vitest";

import {
  collaborationRouter,
  setProjectDeletionSnapshotResolver,
  setProjectRoleContextResolver,
} from "./collaboration.js";
import { errorHandler, notFoundHandler } from "../middleware/error.js";
import { requestIdMiddleware } from "../middleware/request-id.js";
import {
  getProjectDeletionAuditLog,
  resetProjectDeletionAuditForTests,
} from "../services/collaboration/project-deletion.js";
import {
  registerInvitation,
  resetInvitationRegistryForTests,
} from "../services/collaboration/invitation-registry.js";
import { resetOwnershipTransferForTests } from "../services/splits/ownership-transfer.js";

const createApp = () => {
  const app = express();
  app.use(express.json());
  app.use(requestIdMiddleware);
  app.use("/collaboration", collaborationRouter);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
};

describe("collaboration workflow routes", () => {
  let owner: string;
  let admin: string;
  let stranger: string;
  let newOwner: string;

  beforeEach(() => {
    owner = Keypair.random().publicKey();
    admin = Keypair.random().publicKey();
    stranger = Keypair.random().publicKey();
    newOwner = Keypair.random().publicKey();
    resetInvitationRegistryForTests();
    resetOwnershipTransferForTests();
    resetProjectDeletionAuditForTests();
    setProjectRoleContextResolver(async () => ({
      owner,
      collaborators: [{ address: admin, role: "admin" }],
    }));
    setProjectDeletionSnapshotResolver(async (projectId) => ({
      projectId,
      hasDeposits: true,
      hasDistributions: false,
      hasClaims: false,
      transactionCount: 1,
    }));
  });

  it("requires the authenticated current owner and ignores client-supplied owner claims", async () => {
    const response = await request(createApp())
      .post("/collaboration/projects/project_1/transfer-ownership")
      .set("X-Stellar-Address", stranger)
      .send({ actor: owner, currentOwner: stranger, newOwner })
      .expect(403);

    expect(response.body.error).toBe("forbidden_not_owner");
  });

  it("transfers ownership for the authenticated current owner", async () => {
    const response = await request(createApp())
      .post("/collaboration/projects/project_1/transfer-ownership")
      .set("X-Stellar-Address", owner)
      .send({ actor: stranger, currentOwner: stranger, newOwner })
      .expect(200);

    expect(response.body.transfer).toMatchObject({
      fromOwner: owner,
      toOwner: newOwner,
      authorizedBy: owner,
    });
    expect(response.body.isNewOwner).toBe(true);
  });

  it("records the authenticated inviter and blocks unauthenticated invitations", async () => {
    await request(createApp())
      .post("/collaboration/projects/project_1/invitations")
      .send({ email: "person@example.com", tokenJti: "no-auth" })
      .expect(401);

    const response = await request(createApp())
      .post("/collaboration/projects/project_1/invitations")
      .set("X-Stellar-Address", admin)
      .send({
        email: "person@example.com",
        tokenJti: "invite-authenticated-admin",
        inviterWalletAddress: stranger,
      })
      .expect(201);

    expect(response.body.invitation.inviterWalletAddress).toBe(admin);
  });

  it("rejects expired invitation tokens at the API boundary", async () => {
    registerInvitation({
      email: "expired@example.com",
      tokenJti: "expired-token",
      projectId: "project_1",
      inviterWalletAddress: admin,
      ttlMs: 1,
      now: new Date("2020-01-01T00:00:00.000Z"),
    });

    const response = await request(createApp())
      .post("/collaboration/invitations/accept")
      .send({ tokenJti: "expired-token" })
      .expect(410);

    expect(response.body.error).toBe("invitation_expired");
  });

  it("uses server financial history and authenticated identity for deletion", async () => {
    const response = await request(createApp())
      .post("/collaboration/projects/project_1/delete")
      .set("X-Stellar-Address", owner)
      .send({
        actor: stranger,
        confirmed: true,
        confirmationText: "DELETE PROJECT",
        financial: {
          projectId: "project_1",
          hasDeposits: false,
          hasDistributions: false,
          hasClaims: false,
          transactionCount: 0,
        },
      })
      .expect(200);

    expect(response.body.decision.mode).toBe("soft");
    expect(getProjectDeletionAuditLog()[0].actor).toBe(owner);
    expect(getProjectDeletionAuditLog()[0].financial.hasDeposits).toBe(true);
  });

  describe("deletion decision preview (#1728)", () => {
    it("returns the server snapshot, mode and confirmation phrase without auditing", async () => {
      const response = await request(createApp())
        .get("/collaboration/projects/project_1/deletion-decision")
        .set("X-Stellar-Address", owner)
        .expect(200);

      expect(response.body.decision).toMatchObject({
        projectId: "project_1",
        blocked: false,
        blockers: [],
        mode: "soft",
        requiresConfirmation: true,
        confirmationPhrase: "DELETE PROJECT",
      });
      expect(response.body.decision.snapshot.hasDeposits).toBe(true);
      expect(getProjectDeletionAuditLog()).toHaveLength(0);
    });

    it("reports blockers for outstanding balances and pending activity", async () => {
      setProjectDeletionSnapshotResolver(async (projectId) => ({
        projectId,
        hasDeposits: true,
        hasDistributions: false,
        hasClaims: false,
        transactionCount: 2,
        outstandingBalanceStroops: "5000",
        pendingActivityCount: 1,
      }));
      const response = await request(createApp())
        .get("/collaboration/projects/project_1/deletion-decision")
        .set("X-Stellar-Address", owner)
        .expect(200);
      expect(response.body.decision.blocked).toBe(true);
      expect(response.body.decision.mode).toBeNull();
      expect(response.body.decision.blockers).toHaveLength(2);
    });

    it("refuses a confirmed delete while blockers remain", async () => {
      setProjectDeletionSnapshotResolver(async (projectId) => ({
        projectId,
        hasDeposits: false,
        hasDistributions: false,
        hasClaims: false,
        transactionCount: 0,
        outstandingBalanceStroops: "1",
      }));
      const response = await request(createApp())
        .post("/collaboration/projects/project_1/delete")
        .set("X-Stellar-Address", owner)
        .send({ confirmed: true, confirmationText: "DELETE PROJECT" })
        .expect(409);
      expect(response.body.decision.allowed).toBe(false);
      expect(response.body.decision.reason).toMatch(/stroops/);
    });

    it("returns 503 when no authoritative snapshot is available", async () => {
      setProjectDeletionSnapshotResolver(null);
      const response = await request(createApp())
        .get("/collaboration/projects/project_1/deletion-decision")
        .set("X-Stellar-Address", owner)
        .expect(503);
      expect(response.body.error).toBe("deletion_state_unavailable");
    });

    it("denies collaborators without the delete permission", async () => {
      await request(createApp())
        .get("/collaboration/projects/project_1/deletion-decision")
        .set("X-Stellar-Address", stranger)
        .expect((res) => {
          expect([401, 403]).toContain(res.status);
        });
    });
  });
});
