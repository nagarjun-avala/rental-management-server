// Keep these in sync with prisma/schema.prisma enums.
/** Owner and tenant accounts. HomeLedger staff are not users: see ADMIN_ROLES. */
export const ROLES = ["OWNER", "TENANT"] as const;
export type Role = (typeof ROLES)[number];
/** Roles a person can pick at sign-up. */
export const SIGNUP_ROLES = ["OWNER", "TENANT"] as const;

export const PROPERTY_TYPES = ["APARTMENT", "INDEPENDENT_HOUSE", "VILLA", "STUDIO", "PG_ROOM", "PLOT"] as const;
export type PropertyType = (typeof PROPERTY_TYPES)[number];

export const FURNISHING = ["UNFURNISHED", "SEMI_FURNISHED", "FULLY_FURNISHED"] as const;
export type Furnishing = (typeof FURNISHING)[number];

export const LISTING_KINDS = ["RENT", "SALE"] as const;
export type ListingKind = (typeof LISTING_KINDS)[number];

export const LISTING_STATUSES = ["DRAFT", "ACTIVE", "PAUSED", "LET", "SOLD", "ARCHIVED"] as const;
export type ListingStatus = (typeof LISTING_STATUSES)[number];

export const TENANT_PREFERENCES = ["ANY", "FAMILY", "BACHELORS", "WORKING_PROFESSIONALS", "STUDENTS"] as const;
export type TenantPreference = (typeof TENANT_PREFERENCES)[number];

export const ENQUIRY_STATUSES = ["NEW", "RESPONDED", "SHORTLISTED", "REJECTED", "CLOSED"] as const;
export type EnquiryStatus = (typeof ENQUIRY_STATUSES)[number];

export const LEASE_STATUSES = ["DRAFT", "PENDING_TENANT", "ACTIVE", "NOTICE", "ENDED", "CANCELLED"] as const;
export type LeaseStatus = (typeof LEASE_STATUSES)[number];

/** How the owner caps the late fee on one rent invoice: no cap, a share of that invoice's rent, or a fixed amount. */
export const LATE_FEE_CAP_TYPES = ["NONE", "PERCENT_OF_RENT", "FIXED"] as const;
export type LateFeeCapType = (typeof LATE_FEE_CAP_TYPES)[number];

export const LABELS: Record<string, string> = {
  APARTMENT: "Apartment",
  INDEPENDENT_HOUSE: "Independent house",
  VILLA: "Villa",
  STUDIO: "Studio",
  PG_ROOM: "PG / room",
  PLOT: "Plot",
  UNFURNISHED: "Unfurnished",
  SEMI_FURNISHED: "Semi-furnished",
  FULLY_FURNISHED: "Fully furnished",
  RENT: "For rent",
  SALE: "For sale",
  ANY: "Anyone",
  FAMILY: "Family",
  BACHELORS: "Bachelors",
  WORKING_PROFESSIONALS: "Working professionals",
  STUDENTS: "Students",
  DRAFT: "Draft",
  ACTIVE: "Active",
  PAUSED: "Paused",
  LET: "Let out",
  SOLD: "Sold",
  ARCHIVED: "Archived",
  PENDING_TENANT: "Awaiting tenant",
  NOTICE: "Notice period",
  ENDED: "Ended",
  CANCELLED: "Cancelled",
  NEW: "New",
  RESPONDED: "Responded",
  SHORTLISTED: "Shortlisted",
  REJECTED: "Rejected",
  CLOSED: "Closed",
  OWNER: "Owner",
  TENANT: "Tenant",
};
export const label = (v: string) => LABELS[v] ?? v;

// ---------- Listing reports and admin moderation ----------
export const REPORT_REASONS = [
  "MISLEADING_PHOTOS",
  "WRONG_PRICE",
  "FAKE_LISTING",
  "OFF_PLATFORM_PAYMENT",
  "DISCRIMINATORY",
  "DUPLICATE",
  "OTHER",
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const REPORT_STATUSES = ["OPEN", "DISMISSED", "ACTIONED"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/** Why an admin disabled an account. Stored on the user and in the audit log. */
export const DISABLE_REASONS = ["FRAUD", "FAKE_ENQUIRIES", "ABUSE", "DUPLICATE_ACCOUNT", "USER_REQUEST", "OTHER"] as const;
export type DisableReason = (typeof DISABLE_REASONS)[number];

/** Why an admin took a listing down. Shown to the owner. */
export const TAKEDOWN_REASONS = [
  "MISLEADING_PHOTOS",
  "WRONG_PRICE",
  "FAKE_LISTING",
  "OFF_PLATFORM_PAYMENT",
  "DISCRIMINATORY",
  "DUPLICATE",
  "OTHER",
] as const;
export type TakedownReason = (typeof TAKEDOWN_REASONS)[number];

export const ADMIN_ACTIONS = [
  "user.disable",
  "user.enable",
  "user.sessions.revoke",
  "listing.takedown",
  "listing.restore",
  "listing.reports.dismiss",
  "admin.create",
  "admin.role.change",
  "admin.disable",
  "admin.enable",
  "admin.password.change",
  "admin.name.change",
  "admin.email.change",
  "admin.2fa.enable",
  "admin.2fa.disable",
  "admin.2fa.recovery_codes.regenerate",
  "admin.2fa.recovery_code.use",
  "admin.2fa.reset",
  "admin.password.temporary",
  "user.email.change",
  "user.account.close",
  "payment.refund",
  "invoice.void",
  "billing.run",
  "payout.activate",
  "payout.suspend",
  "dispute.assign",
  "dispute.resolve",
  "settings.update",
  "score.appeal.uphold",
  "score.appeal.reject",
  "score.serious_event",
  "kyc.approve",
  "kyc.reject",
  "review.hide",
  "review.unhide",
  "review.reports.dismiss",
  "report.schedule",
  "report.run",
] as const;
export type AdminAction = (typeof ADMIN_ACTIONS)[number];

export const MODERATION_LABELS: Record<string, string> = {
  MISLEADING_PHOTOS: "Misleading photos",
  WRONG_PRICE: "Wrong or changing price",
  FAKE_LISTING: "Fake or unavailable listing",
  OFF_PLATFORM_PAYMENT: "Asks for money off the platform",
  DISCRIMINATORY: "Discriminatory rules",
  DUPLICATE: "Duplicate",
  OTHER: "Other",
  OPEN: "Open",
  DISMISSED: "Dismissed",
  ACTIONED: "Actioned",
  FRAUD: "Fraud or fake documents",
  FAKE_ENQUIRIES: "Fake or spam enquiries",
  ABUSE: "Abusive behaviour",
  DUPLICATE_ACCOUNT: "Duplicate account",
  USER_REQUEST: "User asked to close the account",
  "user.disable": "Disabled account",
  "user.enable": "Re-enabled account",
  "user.sessions.revoke": "Signed out all sessions",
  "payment.refund": "Refunded payment",
  "invoice.void": "Voided invoice",
  "billing.run": "Ran billing",
  "payout.activate": "Linked owner payout account",
  "payout.suspend": "Suspended owner payouts",
  "dispute.assign": "Assigned dispute",
  "dispute.resolve": "Decided dispute",
  "settings.update": "Changed platform settings",
  "score.appeal.uphold": "Upheld score appeal",
  "score.appeal.reject": "Rejected score appeal",
  "score.serious_event": "Recorded serious score event",
  "kyc.approve": "Approved KYC document",
  "kyc.reject": "Rejected KYC document",
  "review.hide": "Hid review comment",
  "review.unhide": "Restored review comment",
  "review.reports.dismiss": "Dismissed review reports",
  "report.schedule": "Changed report schedule",
  "report.run": "Ran report",
  "listing.takedown": "Took down listing",
  "listing.restore": "Restored listing",
  "listing.reports.dismiss": "Dismissed reports",
  "admin.create": "Added admin",
  "admin.role.change": "Changed admin role",
  "admin.disable": "Disabled admin",
  "admin.password.change": "Changed own password",
  "admin.name.change": "Changed own name",
  "admin.email.change": "Changed own email",
  "admin.2fa.enable": "Turned on two-factor sign-in",
  "admin.2fa.disable": "Turned off two-factor sign-in",
  "admin.2fa.recovery_codes.regenerate": "Made new recovery codes",
  "admin.2fa.recovery_code.use": "Signed in with a recovery code",
  "admin.2fa.reset": "Reset admin's two-factor sign-in",
  "admin.password.temporary": "Set temporary password for admin",
  "user.email.change": "Changed account email (self-service)",
  "user.account.close": "Closed own account and erased personal data (self-service)",
  "admin.enable": "Re-enabled admin",
  SUPER_ADMIN: "Super admin",
  TRUST_SAFETY: "Trust and safety",
  SUPPORT: "Support",
  FINANCE: "Finance",
};
export const moderationLabel = (v: string) => MODERATION_LABELS[v] ?? v;

/** Each frontend identifies itself so the server can scope logins and refresh cookies per app. */
export const APPS = ["owner", "tenant"] as const;
export type AppName = (typeof APPS)[number];
/** The admin console sends X-HomeLedger-App: admin on its own /admin/auth routes. */
export const ADMIN_APP = "admin";
export const APP_HEADER = "x-homeledger-app";
/**
 * The mobile apps send X-HomeLedger-Client: native. They have no cookie jar they can rely on, so the refresh token
 * comes back in the JSON body and goes up in the body of /auth/refresh, /auth/logout and /auth/password/change.
 * Native refresh never reads the cookie, so a browser session can't be turned into a readable token.
 */
export const CLIENT_HEADER = "x-homeledger-client";
export const NATIVE_CLIENT = "native";

// ---------- Admin roles and permissions ----------
export const ADMIN_ROLES = ["SUPER_ADMIN", "TRUST_SAFETY", "SUPPORT", "FINANCE"] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

export const ADMIN_PERMISSIONS = [
  "users.read",
  "users.disable",
  "users.sessions",
  "listings.read",
  "listings.moderate",
  "audit.read",
  "admins.manage",
  "payments.read",
  "payments.manage",
  "disputes.read",
  "disputes.manage",
  "settings.manage",
  "scores.read",
  "scores.manage",
  "scores.serious",
  "kyc.read",
  "kyc.manage",
  "reports.read",
  "reports.manage",
] as const;
export type AdminPermission = (typeof ADMIN_PERMISSIONS)[number];

/** Single source of truth for what each admin role may do. The server enforces it; the console uses it to hide actions. */
export const ADMIN_ROLE_PERMISSIONS: Record<AdminRole, readonly AdminPermission[]> = {
  SUPER_ADMIN: ADMIN_PERMISSIONS,
  TRUST_SAFETY: ["users.read", "users.disable", "users.sessions", "listings.read", "listings.moderate", "audit.read", "disputes.read", "disputes.manage", "scores.read", "scores.manage", "kyc.read", "kyc.manage", "reports.read"],
  SUPPORT: ["users.read", "users.sessions", "listings.read", "payments.read", "disputes.read", "scores.read", "kyc.read"],
  FINANCE: ["users.read", "listings.read", "audit.read", "payments.read", "payments.manage", "disputes.read", "disputes.manage", "reports.read"],
};
export const ADMIN_ROLE_SUMMARY: Record<AdminRole, string> = {
  SUPER_ADMIN: "Everything, including adding admins, changing roles, platform settings and serious score events",
  TRUST_SAFETY: "Disable accounts, moderate listings, decide disputes and score appeals, read the audit log",
  SUPPORT: "Look up users, listings, payments, disputes and scores, sign users out of their devices",
  FINANCE: "Payments and ledger: refunds, voiding invoices, running billing, deciding disputes; read the audit log",
};
export const adminCan = (role: AdminRole, p: AdminPermission) => ADMIN_ROLE_PERMISSIONS[role].includes(p);
