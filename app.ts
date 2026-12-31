import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import helmet from "helmet";
import { config } from "./config";
import { APP_HEADER, CLIENT_HEADER } from "./contracts";
import { globalLimiter } from "./lib/rate-limit";
import { jsonReplacer } from "./lib/serialize";
import { errorHandler, notFoundHandler } from "./middleware/error-handler";
import { REQUEST_ID_HEADER, requestLogger } from "./middleware/request-logger";
import { cronRouter } from "./modules/cron/routes";
import { adminRouter } from "./modules/admin/routes";
import { authRouter } from "./modules/auth/routes";
import { enquiriesRouter } from "./modules/enquiries/routes";
import { leasesRouter } from "./modules/leases/routes";
import { invitesRouter } from "./modules/invites/routes";
import { listingsRouter } from "./modules/listings/routes";
import { propertiesRouter } from "./modules/properties/routes";
import { invoicesRouter, paymentsRouter, payoutAccountRouter } from "./modules/billing/routes";
import { webhooksRouter } from "./modules/billing/webhooks";
import { utilityChargesRouter } from "./modules/billing/utilities";
import { savedHomesRouter } from "./modules/saved-homes/routes";
import { savedSearchesRouter } from "./modules/saved-searches/routes";
import { localUploadsEnabled, uploadsRouter } from "./modules/uploads/routes";
import { disputesRouter } from "./modules/maintenance/disputes";
import { expensesRouter } from "./modules/maintenance/expenses";
import { moveoutRouter } from "./modules/maintenance/moveout";
import { ticketsRouter } from "./modules/maintenance/tickets";
import { vendorsRouter } from "./modules/maintenance/vendors";
import { ownerExpensesRouter, ownerProfitRouter } from "./modules/owner-expenses/routes";
import { conversationsRouter } from "./modules/messages/routes";
import { notificationsRouter } from "./modules/notifications/routes";
import { emailRouter } from "./modules/notifications/unsubscribe";
import { refreshPartiesAfter, resolvers } from "./modules/scores/hooks";
import { scoresRouter } from "./modules/scores/routes";
import { reviewsRouter, usersRouter } from "./modules/reviews/routes";
import { kycRouter, referencesRouter } from "./modules/kyc/routes";
import { agreementRouter, ownerReportsRouter, receiptsRouter } from "./modules/documents/routes";

export function createApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.set("json replacer", jsonReplacer);
  app.disable("x-powered-by");

  // First, so every later middleware and handler has req.log with the request ID.
  app.use(requestLogger);
  // Flood protection per IP, before any other work (OWASP API4). Route-level limits are tighter.
  app.use(globalLimiter);
  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
  app.use(
    cors({
      origin: config.corsOrigins,
      credentials: true,
      allowedHeaders: ["Content-Type", "Authorization", APP_HEADER, CLIENT_HEADER, REQUEST_ID_HEADER],
      exposedHeaders: [REQUEST_ID_HEADER],
    }),
  );
  if (localUploadsEnabled) app.use("/uploads", uploadsRouter);
  // Webhooks need the raw body for signature checks, so they mount before the JSON parser.
  app.use("/webhooks", webhooksRouter);
  // One-click unsubscribe links in emails (signed token, no sign-in).
  app.use("/email", emailRouter);
  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });
  // Scheduled jobs triggered over HTTP when there is no worker (off unless CRON_SECRET is set).
  app.use("/cron", cronRouter);
  // Phase 4: after a successful change on one of these, refresh the HomeTrust scores of the people involved.
  app.use("/tickets", refreshPartiesAfter(resolvers.tickets));
  app.use("/expenses", refreshPartiesAfter(resolvers.expenses));
  app.use("/leases", refreshPartiesAfter(resolvers.leases));
  app.use("/invoices", refreshPartiesAfter(resolvers.invoices));
  app.use("/payments", refreshPartiesAfter(resolvers.payments));
  app.use("/disputes", refreshPartiesAfter(resolvers.disputes));
  app.use("/admin/disputes", refreshPartiesAfter(resolvers.disputes));
  app.use("/admin/listings", refreshPartiesAfter(resolvers.listings));
  app.use("/auth", authRouter);
  app.use("/properties", propertiesRouter);
  app.use("/listings", listingsRouter);
  app.use("/enquiries", enquiriesRouter);
  app.use("/saved-searches", savedSearchesRouter);
  app.use("/saved-homes", savedHomesRouter);
  app.use("/leases", leasesRouter);
  app.use("/invites", invitesRouter);
  // Phase 3: /leases/:id/credit, /inspections/:kind, /deposit (after leasesRouter, which owns /leases/:id itself).
  app.use("/leases", moveoutRouter);
  app.use("/tickets", ticketsRouter);
  app.use("/vendors", vendorsRouter);
  app.use("/expenses", expensesRouter);
  app.use("/disputes", disputesRouter);
  app.use("/notifications", notificationsRouter);
  // Direct messages between an owner and a tenant.
  app.use("/conversations", conversationsRouter);
  app.use("/scores", scoresRouter);
  // Phase 5: reviews, KYC and references, agreement, receipts, owner reports.
  app.use("/reviews", reviewsRouter);
  app.use("/users", usersRouter);
  app.use("/kyc", kycRouter);
  app.use("/references", referencesRouter);
  app.use("/leases", agreementRouter);
  app.use("/receipts", receiptsRouter);
  app.use("/reports", ownerReportsRouter);
  // Owner expenses (property tax, society fees...) and the profit report.
  app.use("/owner-expenses", ownerExpensesRouter);
  app.use("/reports", ownerProfitRouter);
  app.use("/invoices", invoicesRouter);
  app.use("/payments", paymentsRouter);
  app.use("/utility-charges", utilityChargesRouter);
  app.use("/payout-account", payoutAccountRouter);
  app.use("/admin", adminRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
