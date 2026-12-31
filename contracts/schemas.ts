import { z } from "zod";
import {
  ENQUIRY_STATUSES,
  FURNISHING,
  LEASE_STATUSES,
  LATE_FEE_CAP_TYPES,
  LISTING_KINDS,
  LISTING_STATUSES,
  PROPERTY_TYPES,
  SIGNUP_ROLES,
  ADMIN_ACTIONS,
  DISABLE_REASONS,
  REPORT_REASONS,
  TAKEDOWN_REASONS,
  ADMIN_ROLES,
  TENANT_PREFERENCES,
} from "./enums";
import { signupConsentFields } from "./legal";

/** Integer paise, non-negative, capped at ₹100 crore to catch unit mistakes. */
export const paise = z.number().int().nonnegative().max(100_00_00_000_00);
/** Paise that fit a Postgres INT (≈ ₹2.1 crore): rent, deposit, fees. */
export const intPaise = z.number().int().nonnegative().max(2_147_483_647);
const isoDate = z.coerce.date();
const id = z.string().min(1).max(64);
const indianPhone = z
  .string()
  .regex(/^(\+91)?[6-9]\d{9}$/, "Enter a 10-digit Indian mobile number");
const pincode = z.string().regex(/^[1-9]\d{5}$/, "Enter a 6-digit PIN code");

// ---------- Auth ----------
/** Password rule for owner and tenant accounts (sign-up, reset, change). Admins need 12+ (adminPasswordRule). */
/** bcrypt only reads the first 72 bytes, so longer passwords are refused rather than silently cut. */
const BCRYPT_MAX = "Too long: at most 72 bytes (72 English letters, fewer in other scripts)";
const fitsBcrypt = (s: string) => new TextEncoder().encode(s).length <= 72;
export const passwordRule = z.string().min(8, "At least 8 characters").max(72, "At most 72 characters").refine(fitsBcrypt, BCRYPT_MAX);
export const PASSWORD_MIN_LENGTH = 8;

export const registerSchema = z.object({
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().toLowerCase().email(),
  phone: indianPhone.optional(),
  password: passwordRule,
  role: z.enum(SIGNUP_ROLES),
  // Separate, unticked checkboxes on the sign-up form; each consent is logged with its text version.
  ...signupConsentFields,
});
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1).max(128),
});
export type LoginInput = z.infer<typeof loginSchema>;

/** Body of /auth/refresh and /auth/logout from a native client; optional `refreshToken` on /auth/password/change. */
export const nativeRefreshSchema = z.object({ refreshToken: z.string().min(20).max(512) });
export type NativeRefreshInput = z.infer<typeof nativeRefreshSchema>;

/** POST /auth/password/forgot. Always answers 202 with the same body, whether or not the email has an account. */
export const forgotPasswordSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email address").max(254),
});
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;

/** POST /auth/password/reset, with the token from the emailed link (it arrives in the link's #fragment). */
export const resetPasswordSchema = z.object({
  token: z.string().min(20).max(200),
  password: passwordRule,
});
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;

/** POST /auth/password/change (signed in). Other sessions are signed out; this one stays. */
export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Enter your current password").max(128),
  newPassword: passwordRule,
});
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

/** Minutes a password reset link stays valid. */
export const PASSWORD_RESET_TTL_MINUTES = 30;

// ---------- Profile (Settings → Profile) ----------
const profileName = z.string().trim().min(2, "At least 2 characters").max(80, "At most 80 characters");
const newEmail = z.string().trim().toLowerCase().email("Enter a valid email address").max(254);

/** PATCH /auth/me. Send only what changes; phone null (or "") removes it. Email changes go through /auth/email/change. */
export const updateProfileSchema = z
  .object({
    name: profileName.optional(),
    phone: z
      .union([indianPhone, z.literal(""), z.null()])
      .optional()
      .transform((v) => (v === "" ? null : v)),
  })
  .refine((v) => v.name !== undefined || v.phone !== undefined, "Change your name or phone number");
export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;

/**
 * POST /auth/email/change and /admin/auth/email/change. Emails a confirmation link to the new address; the email
 * only changes once that link is opened. Needs the current password.
 */
export const emailChangeSchema = z.object({
  newEmail,
  currentPassword: z.string().min(1, "Enter your current password").max(128),
});
export type EmailChangeInput = z.infer<typeof emailChangeSchema>;

/** POST /auth/email/confirm and /admin/auth/email/confirm, with the token from the emailed link's #fragment. */
export const confirmEmailChangeSchema = z.object({ token: z.string().min(20).max(200) });
export type ConfirmEmailChangeInput = z.infer<typeof confirmEmailChangeSchema>;

/** Minutes an email change confirmation link stays valid (same as a reset link). */
export const EMAIL_CHANGE_TTL_MINUTES = PASSWORD_RESET_TTL_MINUTES;

// ---------- Properties ----------
export const propertyInputSchema = z.object({
  title: z.string().trim().min(3).max(120),
  type: z.enum(PROPERTY_TYPES),
  addressLine1: z.string().trim().min(3).max(200),
  addressLine2: z.string().trim().max(200).optional(),
  locality: z.string().trim().min(2).max(100),
  city: z.string().trim().min(2).max(80),
  state: z.string().trim().min(2).max(80),
  pincode,
  /** Map pin. Send both or neither; null on an edit removes the pin. Public pages round it to about 1 km. */
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  bedrooms: z.number().int().min(0).max(20),
  bathrooms: z.number().int().min(0).max(20),
  areaSqft: z.number().int().positive().max(1_000_000).optional(),
  floor: z.number().int().min(-5).max(200).optional(),
  totalFloors: z.number().int().min(0).max(200).optional(),
  furnishing: z.enum(FURNISHING),
  amenities: z.array(z.string().trim().min(1).max(40)).max(40).default([]),
});
export type PropertyInput = z.infer<typeof propertyInputSchema>;
export const propertyUpdateSchema = propertyInputSchema.partial();

export const photoUploadRequestSchema = z.object({
  contentType: z.enum(["image/jpeg", "image/png", "image/webp"]),
  sizeBytes: z.number().int().positive().max(10 * 1024 * 1024, "Max 10 MB per photo"),
});
export const photoReorderSchema = z.object({ photoIds: z.array(id).min(1).max(50) });

// ---------- Listings ----------
const listingBase = z.object({
  propertyId: id,
  title: z.string().trim().min(5).max(140),
  description: z.string().trim().max(5000).default(""),
  availableFrom: isoDate,
  houseRules: z.array(z.string().trim().min(1).max(200)).max(30).default([]),
});

export const rentListingSchema = listingBase.extend({
  kind: z.literal("RENT"),
  rentPaise: intPaise.positive(),
  depositPaise: intPaise,
  maintenancePaise: intPaise.default(0),
  minLeaseMonths: z.number().int().min(1).max(60).default(11),
  preferredTenants: z.enum(TENANT_PREFERENCES).default("ANY"),
  petsAllowed: z.boolean().default(false),
  /** Phase 4: optional minimum HomeTrust score for applicants (a guide, not a hard block). */
  minScore: z.number().int().min(300).max(900).nullable().default(null),
});

export const saleListingSchema = listingBase.extend({
  kind: z.literal("SALE"),
  salePricePaise: paise.positive(),
  priceNegotiable: z.boolean().default(true),
});

export const listingInputSchema = z.discriminatedUnion("kind", [rentListingSchema, saleListingSchema]);
export type ListingInput = z.infer<typeof listingInputSchema>;

/** Kind and property cannot change after creation. */
export const listingUpdateSchema = z
  .object({
    title: z.string().trim().min(5).max(140),
    description: z.string().trim().max(5000),
    availableFrom: isoDate,
    houseRules: z.array(z.string().trim().min(1).max(200)).max(30),
    rentPaise: intPaise.positive(),
    depositPaise: intPaise,
    maintenancePaise: intPaise,
    minLeaseMonths: z.number().int().min(1).max(60),
    preferredTenants: z.enum(TENANT_PREFERENCES),
    petsAllowed: z.boolean(),
    minScore: z.number().int().min(300).max(900).nullable(),
    salePricePaise: paise.positive(),
    priceNegotiable: z.boolean(),
  })
  .partial();
export type ListingUpdate = z.infer<typeof listingUpdateSchema>;

export const listingStatusChangeSchema = z.object({
  status: z.enum(["ACTIVE", "PAUSED", "ARCHIVED", "SOLD"]),
});

// ---------- Search ----------
const boolParam = z
  .union([z.boolean(), z.enum(["true", "false", "1", "0"])])
  .transform((v) => v === true || v === "true" || v === "1");
const csv = <T extends readonly [string, ...string[]]>(values: T) =>
  z
    .union([z.array(z.enum(values)), z.string()])
    .transform((v) => (Array.isArray(v) ? v : v.split(",").filter(Boolean)))
    .pipe(z.array(z.enum(values)));

export const SEARCH_SORTS = ["newest", "price_asc", "price_desc", "available_soonest", "rating"] as const;

/** Query-string filters for GET /listings. Prices are paise. */
export const listingSearchSchema = z.object({
  kind: z.enum(LISTING_KINDS).default("RENT"),
  q: z.string().trim().max(100).optional(),
  city: z.string().trim().max(80).optional(),
  locality: z.string().trim().max(100).optional(),
  minPrice: z.coerce.number().int().nonnegative().optional(),
  maxPrice: z.coerce.number().int().nonnegative().optional(),
  minBedrooms: z.coerce.number().int().min(0).max(20).optional(),
  propertyTypes: csv(PROPERTY_TYPES).optional(),
  furnishing: csv(FURNISHING).optional(),
  preferredTenants: z.enum(TENANT_PREFERENCES).optional(),
  petsAllowed: boolParam.optional(),
  availableBy: isoDate.optional(),
  /** Phase 4 (signed-in tenants): only listings whose minimum score is at or below my HomeTrust score. */
  qualifies: boolParam.optional(),
  /** Phase 4: same filter with the score given (the tenant app's server-rendered search passes the tenant's own score). */
  qualifyScore: z.coerce.number().int().min(300).max(900).optional(),
  /** Reviews: only homes whose tenants rated them at least this (1-5). */
  minHomeRating: z.coerce.number().min(1).max(5).optional(),
  /** With minHomeRating: also keep homes that have no reviews yet. */
  includeUnrated: boolParam.optional(),
  /** Reviews: only homes whose owner's tenant rating is at least this (1-5). Owner ratings are public (D5.2). */
  minOwnerRating: z.coerce.number().min(1).max(5).optional(),
  /** With minOwnerRating: also keep homes whose owner has no reviews yet. */
  includeUnratedOwners: boolParam.optional(),
  /** Map search: only homes pinned inside this box (degrees). Send all four or none (checked by searchBoundsIssue). */
  north: z.coerce.number().min(-90).max(90).optional(),
  south: z.coerce.number().min(-90).max(90).optional(),
  east: z.coerce.number().min(-180).max(180).optional(),
  west: z.coerce.number().min(-180).max(180).optional(),
  sort: z.enum(SEARCH_SORTS).default("newest"),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(20),
});
export type ListingSearch = z.infer<typeof listingSearchSchema>;

/** Most pins GET /listings/map returns at once; zoom in to see the rest. */
export const MAP_PIN_LIMIT = 300;

/** The map box, when all four edges are given (null when none are). */
export function searchBounds(f: Pick<ListingSearch, "north" | "south" | "east" | "west">) {
  if (f.north == null || f.south == null || f.east == null || f.west == null) return null;
  return { north: f.north, south: f.south, east: f.east, west: f.west };
}
/** Why the map box is unusable, or null. Kept out of the schema so savedSearchInputSchema can still .omit() it. */
export function searchBoundsIssue(f: Pick<ListingSearch, "north" | "south" | "east" | "west">): string | null {
  const given = [f.north, f.south, f.east, f.west].filter((v) => v != null).length;
  if (given === 0) return null;
  if (given < 4) return "Send north, south, east and west together";
  if (f.south! > f.north!) return "south must be below north";
  if (f.west! > f.east!) return "west must be left of east";
  return null;
}
export type ListingSearchQuery = z.input<typeof listingSearchSchema>;

export const savedSearchInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  filters: listingSearchSchema.omit({ page: true, pageSize: true }).partial(),
  /** Alerts: notify me when a new home matches (bell, push, and email unless turned off). On by default. */
  alerts: z.boolean().default(true),
});
export const savedSearchUpdateSchema = z
  .object({ name: z.string().trim().min(1).max(80).optional(), alerts: z.boolean().optional() })
  .refine((v) => v.name !== undefined || v.alerts !== undefined, { message: "Nothing to change" });

// ---------- Enquiries ----------
export const enquiryInputSchema = z.object({
  message: z.string().trim().min(5).max(2000),
  phone: indianPhone.optional(),
  /** Rent only: when the tenant would like to move in. */
  moveInDate: isoDate.optional(),
  /** Phase 4: let this listing's owner see my HomeTrust score and breakdown (revocable). */
  shareScore: z.boolean().default(false),
  /** Phase 4: below the listing's minimum score, offer a higher deposit or a guarantor instead. */
  offerKind: z.enum(["HIGHER_DEPOSIT", "GUARANTOR"]).optional(),
  offerNote: z.string().trim().max(500).optional(),
});
export const enquiryStatusSchema = z.object({ status: z.enum(ENQUIRY_STATUSES) });

// ---------- Leases ----------
/** Checks the late fee cap fields agree with the chosen cap type. Shared by create and draft edits. */
export function lateFeeCapIssue(v: { lateFeeCapType: string; lateFeeCapBps: number; lateFeeCapPaise: number }): { message: string; path: string[] } | null {
  if (v.lateFeeCapType === "PERCENT_OF_RENT" && v.lateFeeCapBps < 1) return { message: "Enter the cap as a share of rent, above 0%", path: ["lateFeeCapBps"] };
  if (v.lateFeeCapType === "FIXED" && v.lateFeeCapPaise < 100) return { message: "Enter a cap of at least ₹1", path: ["lateFeeCapPaise"] };
  return null;
}

const leaseTermShape = {
    startDate: isoDate,
    endDate: isoDate,
    rentPaise: intPaise.positive(),
    depositPaise: intPaise,
    maintenancePaise: intPaise.default(0),
    /** Day of month rent is due, 1-28 so it exists in every month. */
    rentDueDay: z.number().int().min(1).max(28).default(5),
    noticePeriodDays: z.number().int().min(0).max(180).default(30),
    lockInMonths: z.number().int().min(0).max(36).default(0),
    /** Annual escalation in basis points, e.g. 500 = 5%. */
    escalationBps: z.number().int().min(0).max(5000).default(500),
    lateFeeGraceDays: z.number().int().min(0).max(30).default(3),
    lateFeePerDayPaise: intPaise.default(0),
    /** Owner's late fee cap per invoice: none, a share of that invoice's rent, or a fixed amount. */
    lateFeeCapType: z.enum(LATE_FEE_CAP_TYPES).default("NONE"),
    /** PERCENT_OF_RENT: basis points of the invoice's rent, 1-10000 (0.01% to 100%). */
    lateFeeCapBps: z.number().int().min(0).max(10000).default(0),
    /** FIXED: most late fee one invoice can carry, in paise. */
    lateFeeCapPaise: intPaise.default(0),
    /** Cap on tenant repair credits per month, basis points of one month's rent (whiteboard: 30%). */
    repairCreditCapBps: z.number().int().min(0).max(10000).default(3000),
    ackHoursUrgent: z.number().int().min(1).max(72).default(4),
    ackHoursNormal: z.number().int().min(1).max(168).default(48),
    depositRefundDays: z.number().int().min(1).max(90).default(30),
    terms: z.string().trim().max(20000).default(""),
};

type TermsCheck = { startDate: Date; endDate: Date; lateFeeCapType: (typeof LATE_FEE_CAP_TYPES)[number]; lateFeeCapBps: number; lateFeeCapPaise: number };
const checkTerms = (v: TermsCheck, ctx: z.RefinementCtx) => {
  if (v.endDate <= v.startDate) ctx.addIssue({ code: "custom", message: "End date must be after start date", path: ["endDate"] });
  const issue = lateFeeCapIssue(v);
  if (issue) ctx.addIssue({ code: "custom", ...issue });
};

export const leaseInputSchema = z
  .object({
    listingId: id,
    /** Tenant is identified by email; they must already have a tenant account (else invite them). */
    tenantEmail: z.string().trim().toLowerCase().email(),
    enquiryId: id.optional(),
    ...leaseTermShape,
  })
  .superRefine(checkTerms);
export type LeaseInput = z.infer<typeof leaseInputSchema>;

/** Just the lease's terms: a renewal of an existing lease (POST /leases/:id/renew). */
export const leaseTermsSchema = z.object(leaseTermShape).superRefine(checkTerms);
export type LeaseTermsInput = z.infer<typeof leaseTermsSchema>;

/** Invite someone without a tenant account yet, by email, mobile number or both (POST /invites). */
export const inviteInputSchema = z
  .object({
    listingId: id,
    name: z.string().trim().max(80).optional(),
    email: z.string().trim().toLowerCase().email("Enter a valid email address").max(254).optional(),
    phone: indianPhone.optional(),
    ...leaseTermShape,
  })
  .superRefine((v, ctx) => {
    checkTerms(v, ctx);
    if (!v.email && !v.phone) ctx.addIssue({ code: "custom", message: "Enter their email or mobile number", path: ["email"] });
  });
export type InviteInput = z.infer<typeof inviteInputSchema>;

/** A renewal can be drafted once the lease is this close to its end date (or has ended). */
export const RENEWAL_WINDOW_DAYS = 90;

export const leaseNoticeSchema = z.object({
  /** Last day of tenancy requested by whoever gives notice. */
  moveOutDate: isoDate,
  reason: z.string().trim().max(1000).optional(),
});

export const statusEnums = { LEASE_STATUSES, LISTING_STATUSES };

// ---------- Listing reports (any signed-in user) ----------
export const listingReportSchema = z.object({
  reason: z.enum(REPORT_REASONS),
  details: z.string().trim().max(1000).default(""),
});
export type ListingReportInput = z.infer<typeof listingReportSchema>;

// ---------- Admin ----------
const page = z.coerce.number().int().min(1).max(10_000).default(1);
const pageSize = z.coerce.number().int().min(1).max(100).default(20);
const note = z.string().trim().max(1000).optional();

/**
 * Step-up check for super admins' team actions (add an admin, change role or status, temporary password, 2FA reset):
 * the acting admin's own password, plus a code from their authenticator app (or a recovery code) when their 2FA is on.
 */
export const adminStepUpFields = {
  currentPassword: z.string().min(1, "Enter your password to confirm").max(128),
  code: z.string().trim().min(6, "Enter a code from your authenticator app or a recovery code").max(20).optional(),
};
export const adminStepUpSchema = z.object(adminStepUpFields);
export type AdminStepUpInput = z.infer<typeof adminStepUpSchema>;
export const STEP_UP_CODE_REQUIRED = "STEP_UP_CODE_REQUIRED";

export const adminUsersQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  role: z.enum(["OWNER", "TENANT"]).optional(),
  status: z.enum(["active", "disabled"]).optional(),
  page,
  pageSize,
});
export type AdminUsersQuery = z.infer<typeof adminUsersQuerySchema>;

export const adminSetActiveSchema = z.discriminatedUnion("isActive", [
  z.object({ isActive: z.literal(false), reason: z.enum(DISABLE_REASONS), note }),
  z.object({ isActive: z.literal(true), note }),
]);
export type AdminSetActiveInput = z.infer<typeof adminSetActiveSchema>;

export const adminNoteSchema = z.object({ note });
export type AdminNoteInput = z.infer<typeof adminNoteSchema>;

export const ADMIN_LISTING_TABS = ["ALL", "REPORTED", "LIVE", "TAKEN_DOWN"] as const;
export const adminListingsQuerySchema = z.object({
  tab: z.enum(ADMIN_LISTING_TABS).default("ALL"),
  q: z.string().trim().max(100).optional(),
  city: z.string().trim().max(80).optional(),
  page,
  pageSize,
});
export type AdminListingsQuery = z.infer<typeof adminListingsQuerySchema>;

export const adminTakedownSchema = z.object({ reason: z.enum(TAKEDOWN_REASONS), note });
export type AdminTakedownInput = z.infer<typeof adminTakedownSchema>;

export const adminAuditQuerySchema = z.object({
  action: z.enum(ADMIN_ACTIONS).optional(),
  adminId: z.string().max(64).optional(),
  targetId: z.string().max(64).optional(),
  q: z.string().trim().max(100).optional(),
  days: z.coerce.number().int().min(1).max(3650).optional(),
  page,
  pageSize,
});
export type AdminAuditQuery = z.infer<typeof adminAuditQuerySchema>;

// ---------- Admin accounts ----------
export const adminLoginSchema = loginSchema;

export const adminPasswordRule = z.string().min(12, "At least 12 characters").max(72, "At most 72 characters").refine(fitsBcrypt, BCRYPT_MAX);
export const ADMIN_PASSWORD_MIN_LENGTH = 12;

export const adminCreateSchema = z.object({
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().toLowerCase().email(),
  role: z.enum(ADMIN_ROLES),
  password: adminPasswordRule,
  ...adminStepUpFields,
});
export type AdminCreateInput = z.infer<typeof adminCreateSchema>;

export const adminUpdateSchema = z
  .object({ role: z.enum(ADMIN_ROLES).optional(), isActive: z.boolean().optional(), note, ...adminStepUpFields })
  .refine((v) => v.role !== undefined || v.isActive !== undefined, "Change the role or the status");
export type AdminUpdateInput = z.infer<typeof adminUpdateSchema>;

/** POST /admin/auth/password: an admin changes their own password. Their other sessions are signed out. */
export const adminChangePasswordSchema = z.object({
  currentPassword: z.string().min(1, "Enter your current password").max(128),
  newPassword: adminPasswordRule,
});
export type AdminChangePasswordInput = z.infer<typeof adminChangePasswordSchema>;

/** PATCH /admin/auth/me: an admin changes their own name. Email changes go through /admin/auth/email/change. */
export const adminUpdateProfileSchema = z.object({ name: profileName });
export type AdminUpdateProfileInput = z.infer<typeof adminUpdateProfileSchema>;

// ---------- Admin two-factor sign-in and temporary passwords ----------
/** How many one-time recovery codes an admin gets when turning on 2FA (or making new ones). */
export const TWO_FACTOR_RECOVERY_CODE_COUNT = 10;
/** A temporary password set by a super admin works for this long, and only to choose a new password. */
export const TEMPORARY_PASSWORD_TTL_HOURS = 72;
/** The second sign-in step must be finished within this many minutes of the password step. */
export const TWO_FACTOR_CHALLENGE_TTL_MINUTES = 5;

const totpCode = z.string().trim().regex(/^\d{3}\s?\d{3}$/, "Enter the 6-digit code from your authenticator app");
const recoveryCode = z.string().trim().min(8, "Enter one of your recovery codes").max(20, "Enter one of your recovery codes");

/** POST /admin/auth/login/2fa: the second step, with a code from the app or one recovery code. */
export const adminLoginTwoFactorSchema = z
  .object({ challengeToken: z.string().min(10).max(2000), code: totpCode.optional(), recoveryCode: recoveryCode.optional() })
  .refine((v) => Boolean(v.code) !== Boolean(v.recoveryCode), "Enter a code from your authenticator app or a recovery code");
export type AdminLoginTwoFactorInput = z.infer<typeof adminLoginTwoFactorSchema>;

/** POST /admin/auth/2fa/enable and /admin/auth/2fa/recovery-codes: a current code from the app. */
export const adminTwoFactorCodeSchema = z.object({ code: totpCode });
export type AdminTwoFactorCodeInput = z.infer<typeof adminTwoFactorCodeSchema>;

/** POST /admin/auth/2fa/disable: the password plus a code from the app (or a recovery code). */
export const adminTwoFactorDisableSchema = z.object({
  currentPassword: z.string().min(1, "Enter your current password").max(128),
  code: z.string().trim().min(6, "Enter a code from your authenticator app or a recovery code").max(20),
});
export type AdminTwoFactorDisableInput = z.infer<typeof adminTwoFactorDisableSchema>;

/** POST /admin/team/:id/temporary-password and /admin/team/:id/2fa/reset (super admins). */
export const adminTeamSecuritySchema = z.object({ note, ...adminStepUpFields });
export type AdminTeamSecurityInput = z.infer<typeof adminTeamSecuritySchema>;
