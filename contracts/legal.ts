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
