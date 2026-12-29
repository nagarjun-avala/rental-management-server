import { Router } from "express";
import { inviteInputSchema } from "../../contracts";
import { param, parse } from "../../lib/http";
import { inviteClaimLimiter, leaseCreateLimiter } from "../../lib/rate-limit";
import { authUser, requireAuth, requireRole } from "../../middleware/auth";
import * as invites from "./service";

export const invitesRouter = Router();

/** Public: what the invite link shows before the person signs in or up. */
invitesRouter.get("/link/:token", inviteClaimLimiter, async (req, res) => {
  res.json(await invites.previewInvite(param(req, "token")));
});

invitesRouter.post("/link/:token/claim", inviteClaimLimiter, requireAuth, requireRole("TENANT"), async (req, res) => {
  res.json(await invites.claimInvite(param(req, "token"), authUser(req).sub));
});

invitesRouter.get("/", requireAuth, requireRole("OWNER"), async (req, res) => {
  res.json({ items: await invites.listInvites(authUser(req).sub) });
});

invitesRouter.post("/", requireAuth, requireRole("OWNER"), leaseCreateLimiter, async (req, res) => {
  res.status(201).json(await invites.createInvite(authUser(req).sub, parse(inviteInputSchema, req.body)));
});

invitesRouter.post("/:id/resend", requireAuth, requireRole("OWNER"), async (req, res) => {
  res.json(await invites.resendInvite(authUser(req).sub, param(req, "id")));
});

invitesRouter.post("/:id/cancel", requireAuth, requireRole("OWNER"), async (req, res) => {
  res.json(await invites.cancelInvite(authUser(req).sub, param(req, "id")));
});
