import "dotenv/config";
import { config } from "./config";
import { createApp } from "./app";
import { logger } from "./lib/logger";
import { prisma, warmUpDatabase } from "./lib/prisma";

const server = createApp().listen(config.PORT, () => {
  logger.info({ port: config.PORT }, `HomeLedger API listening on :${config.PORT}`);
  void warmUpDatabase();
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
