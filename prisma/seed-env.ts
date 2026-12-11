/**
 * Imported first by prisma/seed.ts, before anything reads config: the demo history the seed writes (invoices,
 * payments, tickets) raises notifications, and those must never be emailed, even when .env has SMTP or Resend set.
 */
process.env.EMAIL_DRIVER = "none";
