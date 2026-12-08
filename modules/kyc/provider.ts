/**
 * KYC check providers (D5.1). Today every document goes to the admin KYC queue ("manual"). Advaith asked
 * (2026-12-08) that automatic checks can be added later: Aadhaar via DigiLocker or offline e-KYC XML, PAN
 * verification, bank penny-drop, or a provider API that wraps them. A provider implements KycProvider and is
 * picked by KYC_PROVIDER; nothing else changes:
 *   - submit() runs right after a user submits a document. It may return a decision (APPROVE with extracted
 *     fields, or REJECT with a reason) or null to leave the document in the admin queue (low confidence, outage).
 *   - The decision goes through the same decideDocument() as an admin's, with verifiedBy = provider name, so
 *     badges, HomeTrust events, notifications and the audit trail work the same way.
 *   - Providers that answer later (webhooks, DigiLocker redirects) call decideDocument() from their own route.
 * Never store a full Aadhaar number: providers must return only the last 4 digits and a masked name.
 */
import type { KycDocument } from "../../generated/prisma/client";
import { config } from "../../config";

export interface ProviderDecision {
  decision: "APPROVE" | "REJECT";
  reason?: string;
  legalName?: string;
  last4?: string;
  monthlyIncomePaise?: number;
  expiresAt?: Date;
  /** Raw provider reference (request id), kept in kyc_documents.extracted.provider. */
  reference?: string;
}

export interface KycProvider {
  name: string;
  submit(doc: KycDocument): Promise<ProviderDecision | null>;
}

const manual: KycProvider = {
  name: "manual",
  async submit() {
    return null; // stays PENDING for the admin queue
  },
};

const providers: Record<typeof config.KYC_PROVIDER, KycProvider> = { manual };
export const kycProvider = (): KycProvider => providers[config.KYC_PROVIDER];
