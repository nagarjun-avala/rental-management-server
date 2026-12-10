/**
 * Platform settings. Any admin can read them; changing them needs settings.manage (super admin).
 * Phase 3: the default repair credit cap (owners can override it per property).
 */
import { Router } from "express";
import { platformSettingsSchema, type PlatformSettingsDTO } from "../../contracts";
import { forgetLocal, invalidateNamespace } from "../../lib/cache";
import { parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { PLATFORM_SETTINGS_KEY } from "../maintenance/credit";
import { LISTING_NS } from "../listings/cache";
import { recordAudit } from "./audit";
import { currentAdmin, requirePermission } from "./guard";

export const adminSettingsRouter = Router();

async function dto(): Promise<PlatformSettingsDTO> {
  const [s, overrides] = await Promise.all([
    prisma.platformSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } }),
    prisma.property.count({ where: { repairCreditCapBps: { not: null }, deletedAt: null } }),
  ]);
  const by = s.updatedById ? await prisma.admin.findUnique({ where: { id: s.updatedById }, select: { id: true, name: true } }) : null;
  return { repairCreditCapBps: s.repairCreditCapBps, updatedAt: s.updatedById ? s.updatedAt.toISOString() : null, updatedBy: by, propertyOverrides: overrides };
}

adminSettingsRouter.get("/", async (_req, res) => {
  res.json(await dto());
});

adminSettingsRouter.put("/", requirePermission("settings.manage"), async (req, res) => {
  const me = currentAdmin(req);
  const input = parse(platformSettingsSchema, req.body);
  const before = await prisma.platformSettings.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
  await prisma.$transaction(async (tx) => {
    await tx.platformSettings.update({ where: { id: 1 }, data: { repairCreditCapBps: input.repairCreditCapBps, updatedById: me.id } });
    await recordAudit(tx, req, {
      action: "settings.update",
      targetType: "settings",
      targetId: "repairCreditCapBps",
      targetLabel: "Repair credit cap",
      note: `${before.repairCreditCapBps / 100}% → ${input.repairCreditCapBps / 100}% of monthly rent per invoice`,
    });
  });
  // Listing pages show the repair credit cap in force, which falls back to this default.
  await forgetLocal(PLATFORM_SETTINGS_KEY);
  await invalidateNamespace(LISTING_NS);
  res.json(await dto());
});
