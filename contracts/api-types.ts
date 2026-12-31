import type {
  EnquiryStatus,
  Furnishing,
  LeaseStatus,
  LateFeeCapType,
  ListingKind,
  ListingStatus,
  PropertyType,
  Role,
  TenantPreference,
  ReportReason,
  ReportStatus,
  AdminRole,
  AdminPermission,
} from "./enums";

// Response shapes returned by the API (dates are ISO strings over the wire).

export interface UserDTO {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  role: Role;
  createdAt: string;
}

/** An email change waiting for its confirmation link to be opened (GET /auth/email/change, /admin/auth/email/change). */
export interface PendingEmailChangeDTO {
  newEmail: string;
  expiresAt: string;
}

export interface EmailChangeStatusDTO {
  pending: PendingEmailChangeDTO | null;
  /** False when the server has no email provider: email changes can't be confirmed, so the form is off. */
  emailEnabled: boolean;
}

/** POST /auth/email/confirm and /admin/auth/email/confirm. */
export interface EmailChangedDTO {
  email: string;
}

export interface AuthResponse {
  accessToken: string;
  user: UserDTO;
  /** Only for native clients (X-HomeLedger-Client: native). Browsers get an httpOnly cookie instead. */
  refreshToken?: string;
}

export interface PhotoDTO {
  id: string;
  url: string;
  sortOrder: number;
}

export interface PropertyDTO {
  id: string;
  ownerId: string;
  title: string;
  type: PropertyType;
  addressLine1: string;
  addressLine2: string | null;
  locality: string;
  city: string;
  state: string;
  pincode: string;
  latitude: number | null;
  longitude: number | null;
  bedrooms: number;
  bathrooms: number;
  areaSqft: number | null;
  floor: number | null;
  totalFloors: number | null;
  furnishing: Furnishing;
  amenities: string[];
  photos: PhotoDTO[];
  createdAt: string;
}

/** Public view of a property: no street address until a lease exists. */
export type PublicPropertyDTO = Omit<PropertyDTO, "addressLine1" | "addressLine2" | "ownerId">;

export interface ListingDTO {
  /** Phase 3, listing detail only (rent): the repair credit cap in force for this property, basis points. */
  repairCreditCapBps?: number;
  id: string;
  kind: ListingKind;
  status: ListingStatus;
  title: string;
  description: string;
  availableFrom: string;
  houseRules: string[];
  rentPaise: number | null;
  depositPaise: number | null;
  maintenancePaise: number | null;
  minLeaseMonths: number | null;
  preferredTenants: TenantPreference | null;
  petsAllowed: boolean | null;
  salePricePaise: number | null;
  priceNegotiable: boolean | null;
  publishedAt: string | null;
  createdAt: string;
  property: PublicPropertyDTO & Partial<Pick<PropertyDTO, "addressLine1" | "addressLine2" | "ownerId">>;
  owner: { id: string; name: string };
  /** Phase 4 (rent): optional minimum HomeTrust score for applicants. */
  minScore: number | null;
  /** Phase 4, listing detail only: the owner's HomeTrust score (null until computed). */
  ownerScore?: { score: number; band: string; lowConfidence: boolean } | null;
  /** Phase 5, listing detail only: the owner's verification badges and rating summary. */
  ownerTrust?: { badges: string[]; rating: { average: number | null; count: number } | null };
  /** Reviews: the home's own star rating from past tenants (search results and detail). */
  homeRating?: { average: number | null; count: number };
  /** Reviews: the owner's rating from tenants (search results and detail; owner ratings are public). */
  ownerRating?: { average: number | null; count: number };
  /** Owner/admin view only: set when HomeLedger took the listing down. */
  takedown?: { at: string; reason: string } | null;
}

/** One home on the search map (GET /listings/map). Coordinates are the public ones, rounded to about 1 km. */
export interface MapPinDTO {
  id: string;
  kind: ListingKind;
  title: string;
  latitude: number;
  longitude: number;
  /** Monthly rent for RENT, sale price for SALE, in paise. */
  pricePaise: number;
  bedrooms: number;
  locality: string;
  city: string;
  photoUrl: string | null;
}
export interface ListingMapDTO {
  pins: MapPinDTO[];
  /** Homes that match the filters and the map box (pins holds at most MAP_PIN_LIMIT of them). */
  total: number;
  /** Homes that match the filters but have no map pin yet (only counted without a map box). */
  unpinned: number;
}

export interface Paginated<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

export interface EnquiryDTO {
  id: string;
  listingId: string;
  status: EnquiryStatus;
  message: string;
  phone: string | null;
  moveInDate: string | null;
  createdAt: string;
  listing: { id: string; title: string; kind: ListingKind; minScore?: number | null };
  fromUser: { id: string; name: string; email: string };
  /** Phase 4: score when the tenant applied, whether it's shared now, and any offer made instead of the minimum. */
  scoreAtApply: number | null;
  scoreShared: boolean;
  offerKind: "HIGHER_DEPOSIT" | "GUARANTOR" | null;
  offerNote: string | null;
  /** Phase 5, owner lists only: the applicant's verification badges and rating summary. */
  /** Rating is null once the viewer may no longer see this tenant's ratings (D5.2: e.g. the enquiry was declined). */
  applicantTrust?: { badges: string[]; rating: { average: number | null; count: number } | null };
}

export interface LeaseDTO {
  id: string;
  status: LeaseStatus;
  listingId: string;
  propertyId: string;
  ownerId: string;
  tenantId: string;
  startDate: string;
  endDate: string;
  rentPaise: number;
  depositPaise: number;
  maintenancePaise: number;
  rentDueDay: number;
  noticePeriodDays: number;
  lockInMonths: number;
  escalationBps: number;
  lateFeeGraceDays: number;
  lateFeePerDayPaise: number;
  /** Owner's late fee cap per invoice (see lateFeeCapFor / lateFeeTermsText in billing contracts). */
  lateFeeCapType: LateFeeCapType;
  lateFeeCapBps: number;
  lateFeeCapPaise: number;
  /** Repair credit cap in force now: the property's override, else the admins' platform default (Phase 3). */
  repairCreditCapBps: number;
  ackHoursUrgent: number;
  ackHoursNormal: number;
  depositRefundDays: number;
  terms: string;
  sentAt: string | null;
  tenantAcceptedAt: string | null;
  noticeGivenAt: string | null;
  noticeGivenById: string | null;
  moveOutDate: string | null;
  endedAt: string | null;
  createdAt: string;
  property: { id: string; title: string; locality: string; city: string; addressLine1: string };
  owner: { id: string; name: string; email: string };
  tenant: { id: string; name: string; email: string };
  /** Renewal: the lease this one follows on from. */
  renewedFromId: string | null;
  /** The live renewal of this lease, if any (draft renewals are hidden from the tenant). */
  renewal: { id: string; status: LeaseStatus; startDate: string } | null;
  /** True once the renewal is accepted: this lease runs to its end date, then the renewal takes over. */
  renewed: boolean;
  /** Renewal whose deposit is already held from the earlier lease (only any increase is billed). */
  depositCarried: boolean;
}

export type InviteStatus = "PENDING" | "ACCEPTED" | "CANCELLED" | "EXPIRED";

/** An owner's invite, as the owner sees it (GET /invites). */
export interface InviteDTO {
  id: string;
  status: InviteStatus;
  name: string | null;
  email: string | null;
  phone: string | null;
  listingId: string;
  propertyId: string;
  propertyTitle: string;
  rentPaise: number;
  depositPaise: number;
  startDate: string;
  endDate: string;
  /** The sign-up link to share. Null once the invite is used, cancelled or expired. */
  url: string | null;
  /** An email was queued to the invitee (false when there's no email address or email is off). */
  emailed: boolean;
  expiresAt: string;
  leaseId: string | null;
  createdAt: string;
}

/** What someone holding an invite link sees before signing in (GET /invites/link/:token). */
export interface InvitePreviewDTO {
  status: InviteStatus;
  ownerName: string;
  propertyTitle: string;
  locality: string;
  city: string;
  rentPaise: number;
  depositPaise: number;
  startDate: string;
  endDate: string;
  /** Masked, e.g. "as***@gmail.com": the account that claims the invite must have this email. */
  emailHint: string | null;
  /** Last four digits; checked only for invites with no email. */
  phoneHint: string | null;
}

export interface InviteClaimDTO {
  leaseId: string;
}

export interface SavedSearchDTO {
  id: string;
  name: string;
  filters: Record<string, unknown>;
  /** Alerts on: a new home matching these filters sends a notification. */
  alerts: boolean;
  createdAt: string;
}

/** A home the tenant saved (the heart). The listing as search shows it, plus when it was saved. */
export interface SavedHomeDTO {
  listing: ListingDTO;
  savedAt: string;
  /** False once the home is let, sold, paused or taken down: the card says it's no longer available. */
  available: boolean;
}

export interface SavedHomesDTO {
  items: SavedHomeDTO[];
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
}

// ---------- Admin ----------

export interface AdminDTO {
  id: string;
  name: string;
  email: string;
  role: AdminRole;
  permissions: AdminPermission[];
  isActive: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  /** Two-factor sign-in (authenticator app) is on. */
  twoFactorEnabled: boolean;
  /** Signed in with a temporary password from a super admin: must choose a new password before anything else. */
  mustChangePassword: boolean;
}

export interface AdminAuthResponse {
  accessToken: string;
  admin: AdminDTO;
}

/** POST /admin/auth/login when the admin has 2FA on: no session yet; send the code to /admin/auth/login/2fa. */
export interface AdminTwoFactorChallenge {
  twoFactorRequired: true;
  challengeToken: string;
  expiresAt: string;
}

export type AdminLoginResponse = AdminAuthResponse | AdminTwoFactorChallenge;

export interface AdminTwoFactorStatusDTO {
  enabled: boolean;
  enabledAt: string | null;
  /** Unused recovery codes left. */
  recoveryCodesLeft: number;
}

/** POST /admin/auth/2fa/setup: scan the QR (or type the key), then confirm with a code. */
export interface AdminTwoFactorSetupDTO {
  /** Base32 key, for typing into the app by hand. */
  secret: string;
  otpauthUrl: string;
  /** The otpauth link as an SVG QR code. */
  qrSvg: string;
}

/** Shown once: after turning 2FA on, or after making new codes. */
export interface AdminRecoveryCodesDTO {
  codes: string[];
  status: AdminTwoFactorStatusDTO;
}

/** POST /admin/team/:id/temporary-password: shown once to the super admin, who passes it on. */
export interface AdminTemporaryPasswordDTO {
  temporaryPassword: string;
  expiresAt: string;
  admin: AdminDTO;
}

export interface AuditEntryDTO {
  id: string;
  action: string;
  targetType: "user" | "listing" | "admin" | string;
  targetId: string;
  targetLabel: string;
  reason: string | null;
  note: string | null;
  ip: string | null;
  createdAt: string;
  /** Null for self-service account changes an owner or tenant made themselves (user.email.change). */
  admin: { id: string; name: string } | null;
}

export interface AdminStatsDTO {
  users: { total: number; owners: number; tenants: number; disabled: number; newLast30Days: number };
  admins: { active: number };
  listings: { live: number; newLast30Days: number; reported: number; takenDown: number };
  leases: { active: number; notice: number; pending: number; newLast30Days: number };
  /** One entry per day, oldest first, last 30 days. */
  signups: { date: string; owners: number; tenants: number }[];
  liveListingsByCity: { city: string; count: number }[];
  recentActivity: AuditEntryDTO[];
  /** Phase 2: rent paid this calendar month (online + confirmed offline), India time. */
  rent: { month: string; collectedPaise: number; payments: number; overdueInvoices: number };
  /** Phase 3: disputes waiting for HomeLedger, and tickets past their response time. */
  disputes: { open: number; unassigned: number };
  tickets: { open: number; breached: number };
  /** Phase 5: KYC documents waiting, and open review reports. */
  kyc: { pending: number; oldestWaitingHours: number };
  reviews: { openReports: number };
}

export interface AdminUserRowDTO {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  role: Role;
  isActive: boolean;
  disabledReason: string | null;
  createdAt: string;
  lastLoginAt: string | null;
  propertyCount: number;
  activeLeaseCount: number;
}

export interface AdminUserListDTO extends Paginated<AdminUserRowDTO> {
  counts: { all: number; owners: number; tenants: number; disabled: number };
}

export interface AdminUserDetailDTO extends AdminUserRowDTO {
  disabledAt: string | null;
  sessions: { activeCount: number; devices: { app: string; userAgent: string | null; lastUsedAt: string }[] };
  enquiryCount: number;
  reportsFiled: number;
  properties: {
    id: string;
    title: string;
    locality: string;
    city: string;
    listing: { id: string; status: ListingStatus; kind: ListingKind; pricePaise: number; openReports: number } | null;
    tenant: { id: string; name: string } | null;
  }[];
  leases: {
    id: string;
    status: LeaseStatus;
    role: "OWNER" | "TENANT";
    propertyTitle: string;
    counterparty: { id: string; name: string };
    rentPaise: number;
    startDate: string;
    endDate: string;
  }[];
  history: AuditEntryDTO[];
  /** Phase 3: tickets on this user's leases (as owner or tenant), newest first, and response-time misses. */
  tickets?: {
    open: number;
    breached: number;
    items: { id: string; number: string; title: string; urgency: string; status: string; property: string; ackBreached: boolean; resolveBreached: boolean; createdAt: string }[];
  };
  /** Phase 3: disputes this user raised or is named in. */
  disputes?: { id: string; number: string; kind: string; status: string; amountPaise: number | null; createdAt: string }[];
  /** The same person's account in the other role (same email), if they have one. Separate account: own password, KYC and score. */
  linkedAccount: { id: string; role: Role; name: string; isActive: boolean } | null;
}

export interface ListingReportDTO {
  id: string;
  reason: ReportReason;
  details: string;
  status: ReportStatus;
  createdAt: string;
  reporter: { id: string; name: string; role: Role };
}

export interface AdminListingRowDTO {
  id: string;
  title: string;
  kind: ListingKind;
  status: ListingStatus;
  pricePaise: number;
  locality: string;
  city: string;
  coverUrl: string | null;
  owner: { id: string; name: string; email: string };
  openReports: number;
  latestReportReason: ReportReason | null;
  takedown: { at: string; reason: string } | null;
  createdAt: string;
}

export interface AdminListingListDTO extends Paginated<AdminListingRowDTO> {
  counts: { all: number; reported: number; live: number; takenDown: number };
  cities: string[];
}

export interface AdminListingDetailDTO {
  listing: ListingDTO;
  owner: { id: string; name: string; email: string; isActive: boolean };
  enquiryCount: number;
  reports: ListingReportDTO[];
  history: AuditEntryDTO[];
}

export interface AdminAuditListDTO extends Paginated<AuditEntryDTO> {
  admins: { id: string; name: string }[];
}

/** One deployed app's version: package.json version plus the short git commit it was built from, when the host tells us. */
export interface AppVersionDTO {
  version: string;
  commit: string | null;
}

/** GET /admin/system/versions. A frontend that could not be reached in time is null. */
export interface AdminVersionsDTO {
  api: AppVersionDTO;
  tenant: AppVersionDTO | null;
  owner: AppVersionDTO | null;
}

/** Path where the tenant and owner apps publish their AppVersionDTO. */
export const APP_VERSION_PATH = "/version.json";
