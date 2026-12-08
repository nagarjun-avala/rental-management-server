import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import helmet from "helmet";
import { config } from "./config";
import { APP_HEADER } from "./contracts";
import { jsonReplacer } from "./lib/serialize";
import { errorHandler, notFoundHandler } from "./middleware/error-handler";
import { REQUEST_ID_HEADER, requestLogger } from "./middleware/request-logger";
import { adminRouter } from "./modules/admin/routes";
import { authRouter } from "./modules/auth/routes";
import { enquiriesRouter } from "./modules/enquiries/routes";
import { leasesRouter } from "./modules/leases/routes";
import { listingsRouter } from "./modules/listings/routes";
import { propertiesRouter } from "./modules/properties/routes";
import { invoicesRouter, paymentsRouter, payoutAccountRouter } from "./modules/billing/routes";
import { webhooksRouter } from "./modules/billing/webhooks";
import { savedSearchesRouter } from "./modules/saved-searches/routes";
import { localUploadsEnabled, uploadsRouter } from "./modules/uploads/routes";
import { disputesRouter } from "./modules/maintenance/disputes";
import { expensesRouter } from "./modules/maintenance/expenses";
import { moveoutRouter } from "./modules/maintenance/moveout";
import { ticketsRouter } from "./modules/maintenance/tickets";
import { vendorsRouter } from "./modules/maintenance/vendors";
import { notificationsRouter } from "./modules/notifications/routes";

export function createApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.set("json replacer", jsonReplacer);
  app.disable("x-powered-by");

  // First, so every later middleware and handler has req.log with the request ID.
  app.use(requestLogger);
  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
  app.use(
    cors({
      origin: config.corsOrigins,
      credentials: true,
      allowedHeaders: ["Content-Type", "Authorization", APP_HEADER, REQUEST_ID_HEADER],
      exposedHeaders: [REQUEST_ID_HEADER],
    }),
  );
  if (localUploadsEnabled) app.use("/uploads", uploadsRouter);
  // Webhooks need the raw body for signature checks, so they mount before the JSON parser.
  app.use("/webhooks", webhooksRouter);
  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });
  app.use("/auth", authRouter);
  app.use("/properties", propertiesRouter);
  app.use("/listings", listingsRouter);
  app.use("/enquiries", enquiriesRouter);
  app.use("/saved-searches", savedSearchesRouter);
  app.use("/leases", leasesRouter);
  // Phase 3: /leases/:id/credit, /inspections/:kind, /deposit (after leasesRouter, which owns /leases/:id itself).
  app.use("/leases", moveoutRouter);
  app.use("/tickets", ticketsRouter);
  app.use("/vendors", vendorsRouter);
  app.use("/expenses", expensesRouter);
  app.use("/disputes", disputesRouter);
  app.use("/notifications", notificationsRouter);
  app.use("/invoices", invoicesRouter);
  app.use("/payments", paymentsRouter);
  app.use("/payout-account", payoutAccountRouter);
  app.use("/admin", adminRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
