/** One-off billing run without Redis: `npm run billing:run [YYYY-MM-DD]`. */
import { prisma } from "../lib/prisma";
import { runBilling } from "../modules/billing/service";

const asOf = process.argv[2] ? new Date(`${process.argv[2]}T00:00:00Z`) : undefined;
runBilling(asOf)
  .then((r) => console.log(r))
  .finally(() => prisma.$disconnect());
