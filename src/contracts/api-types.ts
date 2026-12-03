import type {
  EnquiryStatus,
  Furnishing,
  LeaseStatus,
  ListingKind,
  ListingStatus,
  PropertyType,
  Role,
  TenantPreference,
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

export interface AuthResponse {
  accessToken: string;
  user: UserDTO;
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
  listing: { id: string; title: string; kind: ListingKind };
  fromUser: { id: string; name: string; email: string };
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
  repairCreditCapBps: number;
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
}

export interface SavedSearchDTO {
  id: string;
  name: string;
  filters: Record<string, unknown>;
  createdAt: string;
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
}
