/**
 * Cache namespaces for public listing reads (lib/cache.ts):
 *   listings:search  GET /listings pages and GET /listings/map pins, keyed by the parsed filters (and the score used for "homes I qualify for")
 *   listings:detail  GET /listings/:id as a non-owner sees it
 * Owners always get a fresh read of their own listing. Anything that changes what a listing page or search card
 * shows (listing edits and status moves, property edits and photos, takedowns, leases letting a home, home ratings,
 * the platform repair credit cap) calls invalidateListings(). Owner score and rating changes ride on the TTL.
 */
import { invalidateNamespace } from "../../lib/cache";

export const SEARCH_NS = "listings:search";
export const LISTING_NS = "listings:detail";

export function invalidateListings() {
  return invalidateNamespace(SEARCH_NS, LISTING_NS);
}
