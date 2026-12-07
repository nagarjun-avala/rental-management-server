/** One-off billing run without Redis: `npm run billing:run [YYYY-MM-DD]`. */
import { logger } from "../lib/logger";
import { prisma } from "../lib/prisma";
import { runBilling } from "../modules/billing/service";

const asOf = process.argv[2] ? new Date(`${process.argv[2]}T00:00:00Z`) : undefined;
runBilling(asOf)
  .then((result) => logger.info({ result, asOf }, "Billing run finished"))
  .catch((err) => {
    logger.error({ err }, "Billing run failed");
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
