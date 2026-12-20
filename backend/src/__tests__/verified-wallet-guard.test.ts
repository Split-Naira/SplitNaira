import { describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import { requireVerifiedWallet } from "../middleware/auth-jwt.js";

describe("requireVerifiedWallet", () => {
    it("rejects address-only or legacy JWT identities", () => {
        const json = vi.fn();
        const status = vi.fn(() => ({ json }));
        const next = vi.fn();
        const req = { user: { walletAddress: "GEXAMPLE" } } as unknown as Request;
        const res = { locals: {}, status } as unknown as Response;

        requireVerifiedWallet(req, res, next as NextFunction);

        expect(status).toHaveBeenCalledWith(401);
        expect(json).toHaveBeenCalledWith(expect.objectContaining({ code: "WALLET_VERIFICATION_REQUIRED" }));
        expect(next).not.toHaveBeenCalled();
    });

    it("allows only a token with signed-wallet verification provenance", () => {
        const next = vi.fn();
        const req = { user: { walletAddress: "GEXAMPLE", walletVerified: true } } as unknown as Request;
        const res = { locals: {} } as Response;

        requireVerifiedWallet(req, res, next as NextFunction);

        expect(next).toHaveBeenCalledOnce();
    });
});
