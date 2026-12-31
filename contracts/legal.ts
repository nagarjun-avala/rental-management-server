import { z } from "zod";

/**
 * Consent and legal documents (DPDP Act 2023 style consent: separate, specific, logged).
 *
 * Each purpose a user consents to has a version. The version of the text the user saw is stored with every consent
 * (consent_records). When a text changes in a way that needs fresh consent, bump its version here: signed-in users
 * whose latest consent for that purpose is an older version are asked again (GET /auth/consents → missing).
 *
 * The texts are DRAFTS pending lawyer review (LEGAL_TEXTS_ARE_DRAFT). Drop the "-draft" suffix when the reviewed
 * text goes live, which also asks every user to consent again.
 */
export const CONSENT_PURPOSES = ["TERMS", "PRIVACY", "HOMETRUST"] as const;
export type ConsentPurpose = (typeof CONSENT_PURPOSES)[number];

export const CONSENT_VERSIONS: Record<ConsentPurpose, string> = {
  TERMS: "2026-12-11-draft",
  PRIVACY: "2026-12-11-draft",
  HOMETRUST: "2026-12-11-draft",
};

/** Version of the "Share my HomeTrust score" text on the enquiry form, stored on each score share. */
export const SCORE_SHARE_CONSENT_VERSION = "2026-12-11-draft";

/** True while the Terms, Privacy and consent texts await lawyer review. The apps show a draft banner. */
export const LEGAL_TEXTS_ARE_DRAFT = true;

export const CONSENT_LABELS: Record<ConsentPurpose, string> = {
  TERMS: "Terms of use",
  PRIVACY: "Personal data consent (Privacy notice)",
  HOMETRUST: "HomeTrust score from your HomeLedger activity",
};

/** Sign-up: one checkbox per purpose, each must be ticked by the user (never pre-ticked). */
export const signupConsentFields = {
  acceptTerms: z.literal(true, { error: "Tick to accept the terms of use" }),
  acceptPrivacy: z.literal(true, { error: "Tick to consent to the use of your personal data" }),
  acceptHomeTrust: z.literal(true, { error: "Tick to agree to your HomeTrust score being calculated" }),
};

/** POST /auth/consents: give (or renew, after a text changed) consent for these purposes. */
export const giveConsentsSchema = z.object({
  purposes: z.array(z.enum(CONSENT_PURPOSES)).min(1).max(CONSENT_PURPOSES.length),
});
export type GiveConsentsInput = z.infer<typeof giveConsentsSchema>;

export interface ConsentRecordDTO {
  id: string;
  purpose: ConsentPurpose;
  version: string;
  givenAt: string;
  withdrawnAt: string | null;
}

/** GET /auth/consents */
export interface ConsentStatusDTO {
  /** Current version of each text. */
  current: Record<ConsentPurpose, string>;
  /** Purposes with no live consent to the current version: the app asks for these before going on. */
  missing: ConsentPurpose[];
  /** Every consent the user gave, newest first. */
  records: ConsentRecordDTO[];
}

// ---------- Your data: download, withdraw consent and close the account (Settings → Privacy) ----------

/** POST /auth/me/close: withdraw every consent, close the account and erase personal data. */
export const closeAccountSchema = z.object({
  password: z.string().min(1, "Enter your password").max(128),
  confirm: z.literal("DELETE", { error: "Type DELETE to confirm" }),
});
export type CloseAccountInput = z.infer<typeof closeAccountSchema>;

export interface ClosureBlockerDTO {
  kind: "LEASE" | "INVOICE" | "PAYMENT" | "DISPUTE" | "DEPOSIT" | "REPAIR_BILL";
  label: string;
  /** App path where the user can settle it. */
  link: string;
}

/** GET /auth/me/close: whether the account can be closed now, and what happens to the data. */
export interface AccountClosureCheckDTO {
  canClose: boolean;
  /** Open items that have to be settled first. */
  blockers: ClosureBlockerDTO[];
}

/** What closing an account erases and what is kept (shown on Settings → Privacy, matches the Privacy notice). */
export const ACCOUNT_CLOSURE_ERASES = [
  "Your name, email address, phone number and password, replaced with \"Deleted user\"",
  "Your verification documents and their numbers (PAN, last 4 digits, income), and your references",
  "Your UPI ID, saved searches, notifications and email preferences, and the expenses you recorded for your homes (owners)",
  "Your enquiry messages, the messages you sent to owners or tenants, and any score you are sharing",
  "Your live listings (owners), which are taken down",
] as const;
export const ACCOUNT_CLOSURE_KEEPS = [
  "Leases, rent invoices, payments and their proofs, deposit settlements and the rent ledger, linked to \"Deleted user\": the other party needs them and tax and accounting law may require them",
  "Repair tickets, repair bills and dispute decisions on those leases, for the same reason",
  "Ratings and comments you gave, shown with your name removed",
  "HomeTrust score events, which can't be edited, and the record of your consents and their withdrawal",
  "Security and audit logs",
] as const;
