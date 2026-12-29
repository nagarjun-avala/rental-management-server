/**
 * Notification categories and email preferences. Every notification type belongs to one category; users can turn
 * off email for the optional categories. Essential categories (money, leases, disputes, account) always email,
 * because missing one can cost the user money or a deadline. In-app notifications (the bell) are never turned off.
 */
import { z } from "zod";

export const NOTIFICATION_CATEGORIES = ["RENT_REMINDERS", "PAYMENTS", "LEASES", "MAINTENANCE", "DISPUTES", "REVIEWS", "MESSAGES", "SAVED_SEARCHES", "ACCOUNT"] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export interface NotificationCategoryInfo {
  label: string;
  description: string;
  /** Essential categories can't be turned off. */
  essential: boolean;
  /** Only tenants get these (e.g. saved search alerts); hidden from owners' settings. */
  tenantOnly?: boolean;
}

export const NOTIFICATION_CATEGORY_INFO: Record<NotificationCategory, NotificationCategoryInfo> = {
  RENT_REMINDERS: { label: "Rent reminders", description: "New rent invoices, rent due in 3 days, and overdue rent.", essential: false },
  PAYMENTS: { label: "Payments and receipts", description: "Payments received, waiting for confirmation, confirmed or rejected, and deposit refunds.", essential: true },
  LEASES: { label: "Leases", description: "Leases sent, accepted or declined, notice given, and move-out inspections.", essential: true },
  MAINTENANCE: { label: "Maintenance", description: "Ticket updates, visits, fixes and repair bills.", essential: false },
  DISPUTES: { label: "Disputes", description: "Disputes opened, new messages and decisions.", essential: true },
  REVIEWS: { label: "Ratings and HomeTrust", description: "New ratings, rating windows and HomeTrust changes.", essential: false },
  MESSAGES: { label: "Messages", description: "New messages from your owner, tenant or applicant (one email until you read them).", essential: false },
  SAVED_SEARCHES: { label: "Saved search alerts", description: "New homes that match a search you saved (turn alerts off per search on the Saved searches page).", essential: false, tenantOnly: true },
  ACCOUNT: { label: "Account and verification", description: "KYC results, listing takedowns and account changes.", essential: true },
};

/** Which category a notification type (e.g. "ticket.raised") belongs to, by its prefix. */
const PREFIX_CATEGORY: Record<string, NotificationCategory> = {
  invoice: "RENT_REMINDERS",
  rent: "RENT_REMINDERS",
  payment: "PAYMENTS",
  deposit: "PAYMENTS",
  lease: "LEASES",
  inspection: "LEASES",
  ticket: "MAINTENANCE",
  expense: "MAINTENANCE",
  dispute: "DISPUTES",
  review: "REVIEWS",
  score: "REVIEWS",
  kyc: "ACCOUNT",
  listing: "ACCOUNT",
  account: "ACCOUNT",
  message: "MESSAGES",
  search: "SAVED_SEARCHES",
};

export function notificationCategory(type: string): NotificationCategory {
  return PREFIX_CATEGORY[type.split(".")[0] ?? ""] ?? "ACCOUNT";
}

export interface NotificationPreferenceDTO {
  category: NotificationCategory;
  label: string;
  description: string;
  essential: boolean;
  /** Email on for this category. Always true for essential categories. */
  email: boolean;
}

export interface NotificationPreferencesDTO {
  /** Where emails go (the account's sign-in email). */
  emailAddress: string;
  /** False when the server has no email provider set up yet: preferences are saved but nothing is sent. */
  emailDelivery: boolean;
  categories: NotificationPreferenceDTO[];
}

export const notificationPreferencesInputSchema = z.object({
  email: z.partialRecord(z.enum(NOTIFICATION_CATEGORIES), z.boolean()),
});
export type NotificationPreferencesInput = z.infer<typeof notificationPreferencesInputSchema>;

// ---------- Push notifications (mobile apps) ----------
/** Expo push token, e.g. ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]. */
const expoPushToken = z
  .string()
  .max(200)
  .regex(/^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,}\]$/, "Not an Expo push token");
export const PUSH_PLATFORMS = ["ios", "android"] as const;
/** POST /notifications/devices: this phone gets the signed-in account's notifications as pushes. */
export const pushDeviceSchema = z.object({ token: expoPushToken, platform: z.enum(PUSH_PLATFORMS) });
export type PushDeviceInput = z.infer<typeof pushDeviceSchema>;
/** DELETE /notifications/devices: stop pushes to this phone (sign out, or notifications turned off). */
export const pushDeviceRemoveSchema = z.object({ token: expoPushToken });
