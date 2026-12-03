import "dotenv/config";
import { config } from "./config";
import { createApp } from "./app";
import { prisma } from "./lib/prisma";

const server = createApp().listen(config.PORT, () => {
  console.log(`HomeLedger API listening on :${config.PORT}`);
});

async function shutdown() {
  server.close();
  await prisma.$disconnect();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
