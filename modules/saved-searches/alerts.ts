/**
 * Saved search alerts: when a listing goes live for the first time, every tenant whose saved search (with alerts on)
 * matches it gets one notification (bell, push, and email unless they turned off the SAVED_SEARCHES category).
 *
 * Matching reuses the public search query (buildSearch + the same "homes I qualify for" and owner rating rules),
 * narrowed to the one listing, so an alert always agrees with what the tenant would see by running the search.
 * It runs after the owner's request has answered, so publishing never waits for it or fails because of it.
 */
import type { Prisma } from "../../generated/prisma/client";
import { formatINR, listingSearchSchema, type ListingSearch } from "../../contracts";
import { logger } from "../../lib/logger";
import { notify, type NotifyInput } from "../../lib/notify";
import { prisma } from "../../lib/prisma";
import { buildSearch, ownerRatingWhere } from "../listings/search";

const pending = new Set<Promise<void>>();

/** Starts the alert run for a newly published listing in the background. */
export function queueSavedSearchAlerts(listingId: string): void {
  const run: Promise<void> = alertSavedSearches(listingId)
    .then(
      () => undefined,
      (err: unknown) => logger.warn({ err, listingId }, "Saved search alerts failed"),
    )
    .finally(() => pending.delete(run));
  pending.add(run);
}

/** Tests: wait until every queued alert run has finished. */
export async function settleSavedSearchAlerts(): Promise<void> {
  while (pending.size) await Promise.all([...pending]);
}

/** Finds the tenants whose saved searches match this listing and notifies each of them once. Returns how many. */
export async function alertSavedSearches(listingId: string): Promise<number> {
  const listing = await prisma.listing.findUnique({
    where: { id: listingId },
    include: { property: { select: { ownerId: true, city: true, locality: true, owner: { select: { email: true } } } } },
  });
  if (!listing || listing.status !== "ACTIVE") return 0;

  const searches = await prisma.savedSearch.findMany({
    where: {
      alerts: true,
      // The owner's own tenant account (same email) never gets alerts for their own listing.
      user: { role: "TENANT", disabledAt: null, closedAt: null, email: { not: listing.property.owner.email } },
    },
    select: { id: true, name: true, filters: true, userId: true, user: { select: { trustScore: true } } },
    orderBy: { createdAt: "asc" },
  });

  const ownerRule = new Map<string, Prisma.ListingWhereInput | null>();
  const matched = new Map<string, string>(); // userId -> name of the first matching search
  for (const s of searches) {
    if (matched.has(s.userId)) continue;
    const parsed = listingSearchSchema.safeParse(s.filters ?? {});
    if (!parsed.success) continue;
    const f: ListingSearch = parsed.data;
    if (f.kind !== listing.kind) continue;

    const { where } = buildSearch(f);
    const and = where.AND as Prisma.ListingWhereInput[];
    if ((f.qualifies || f.qualifyScore) && f.kind === "RENT") {
      const mine = f.qualifyScore ?? s.user.trustScore ?? null;
      and.push(mine == null ? { minScore: null } : { OR: [{ minScore: null }, { minScore: { lte: mine } }] });
    }
    if (f.minOwnerRating != null) {
      const key = `${f.minOwnerRating}:${!!f.includeUnratedOwners}`;
      if (!ownerRule.has(key)) ownerRule.set(key, await ownerRatingWhere(f));
      const rule = ownerRule.get(key);
      if (rule) and.push(rule);
    }
    and.push({ id: listing.id });
    if (await prisma.listing.count({ where })) matched.set(s.userId, s.name);
  }
  if (!matched.size) return 0;

  const place = [listing.property.locality, listing.property.city].filter(Boolean).join(", ");
  const price =
    listing.kind === "RENT" ? `${formatINR(listing.rentPaise ?? 0)}/month` : formatINR(Number(listing.salePricePaise ?? listing.pricePaise));
  const notices: NotifyInput[] = [...matched].map(([userId, name]) => ({
    userId,
    type: "search.match",
    title: `New home for "${name}"`,
    body: `${listing.title} · ${place} · ${price}`,
    link: `/listings/${listing.id}`,
  }));
  // In chunks, so one huge run doesn't hold a transaction for long.
  for (let i = 0; i < notices.length; i += 200) await notify(notices.slice(i, i + 200));
  logger.info({ listingId, tenants: notices.length }, "Saved search alerts sent");
  return notices.length;
}
