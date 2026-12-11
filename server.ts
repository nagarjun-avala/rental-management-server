import "dotenv/config";
import { config } from "./config";
import { createApp } from "./app";
import { cacheEnabled } from "./lib/cache";
import { startEmailSender } from "./lib/email-outbox";
import { logger } from "./lib/logger";
import { prisma, warmUpDatabase } from "./lib/prisma";
import { trimStoredPans } from "./modules/kyc/service";

const server = createApp().listen(config.PORT, () => {
  logger.info({ port: config.PORT }, `HomeLedger API listening on :${config.PORT}`);
  void warmUpDatabase();
  // Tenants' full PAN isn't stored any more: trim any left from before (no-op once done).
  trimStoredPans()
    .then((r) => (r.documents || r.profiles) && logger.info(r, "Trimmed stored tenant PANs to last 4 digits"))
    .catch((err) => logger.error({ err }, "Couldn't trim stored tenant PANs"));
  // Read cache: connect now (Redis) so the first requests can use it.
  cacheEnabled();
  // Emails: sends queued notification emails (also done by the worker; either alone is enough).
  startEmailSender(config.EMAIL_SWEEP_SECONDS);
  logger.info({ driver: config.emailDriver, everySeconds: config.EMAIL_SWEEP_SECONDS }, `Email notifications: ${config.emailDriver === "none" ? "off (no provider set)" : config.emailDriver}`);
});

async function shutdown(signal: NodeJS.Signals) {
  logger.info({ signal }, "Shutting down");
  server.close();
  await prisma.$disconnect();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason }, "Unhandled promise rejection");
});
process.on("uncaughtException", (err) => {
  logger.fatal({ err }, "Uncaught exception");
  process.exit(1);
});
