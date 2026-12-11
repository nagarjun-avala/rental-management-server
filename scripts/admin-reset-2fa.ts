/**
 * Break-glass: switch off an admin's two-factor sign-in from the server shell, for when no super admin can sign in
 * to do it from the Admin team page (e.g. the only super admin lost their phone and recovery codes).
 *   npm run admin:2fa:reset -- someone@homeledger.in        (development, reads .env)
 *   npm run admin:2fa:reset:start -- someone@homeledger.in  (Render shell, after a build)
 * Signs the admin out everywhere and writes an audit entry (admin = the admin themselves, note says "server shell").
 */
import { writeAudit } from "../modules/admin/audit";
import { TWO_FACTOR_OFF, queueSecurityNotice } from "../modules/admin/two-factor";
import { sendQueuedEmails } from "../lib/email-outbox";
import { logger } from "../lib/logger";
import { prisma } from "../lib/prisma";

async function main() {
  const email = process.argv[2]?.trim().toLowerCase();
  if (!email) throw new Error("Usage: npm run admin:2fa:reset -- <admin email>");
  const admin = await prisma.admin.findUnique({ where: { email } });
  if (!admin) throw new Error(`No admin with email ${email}`);
  if (!admin.totpEnabledAt && !admin.totpPendingSecret) {
    logger.info({ email }, "Two-factor sign-in is already off for this admin");
    return;
  }
  await prisma.$transaction(async (tx) => {
    await tx.admin.update({ where: { id: admin.id }, data: TWO_FACTOR_OFF });
    await tx.adminRecoveryCode.deleteMany({ where: { adminId: admin.id } });
    await tx.adminSession.updateMany({ where: { adminId: admin.id, revokedAt: null }, data: { revokedAt: new Date() } });
    const entry = await writeAudit(tx, admin.id, null, {
      action: "admin.2fa.reset",
      targetType: "admin",
      targetId: admin.id,
      targetLabel: `${admin.name} · ${admin.email}`,
      note: "Reset from the server shell (npm run admin:2fa:reset)",
    });
    await queueSecurityNotice(tx, entry.id, admin.id);
  });
  logger.info({ email }, "Two-factor sign-in reset. The admin can sign in with their password and set it up again.");
  await sendQueuedEmails();
}

main()
  .catch((err) => {
    logger.error({ err }, "Could not reset two-factor sign-in");
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
