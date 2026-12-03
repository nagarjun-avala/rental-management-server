// Keep these in sync with prisma/schema.prisma enums.
export const ROLES = ["OWNER", "TENANT", "ADMIN"] as const;
export type Role = (typeof ROLES)[number];
/** Roles a person can pick at sign-up. ADMIN is created by seed/ops only. */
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
  ADMIN: "Admin",
};
export const label = (v: string) => LABELS[v] ?? v;

/** Each frontend identifies itself so the server can scope logins and refresh cookies per app. */
export const APPS = ["owner", "tenant"] as const;
export type AppName = (typeof APPS)[number];
export const APP_HEADER = "x-homeledger-app";
