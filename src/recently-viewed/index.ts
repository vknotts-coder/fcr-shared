// @fcr/core/recently-viewed — the per-user left-rail "Recently Viewed" store (fcr_core.recently_viewed),
// extracted from fcr-sales so every app runs the SAME query (epic fcr-dispatch#645 S1). Server-side (follows
// the user across devices), app-owned, owner-key-scoped, NOT SF-synced. viewed_at is upserted on each record
// open; the rail shows the newest N.
//
// INJECTION (same contract as @fcr/core/parts + /records): the DB is an injected Queryable; the owner key is
// resolved by the CALLER (app-namespaced ownerKey(principal)). No feature-flag gate, no React memoization here
// — the consumer gates on its shell flag + a deploy-order-safe to_regclass('fcr_core.recently_viewed') probe
// BEFORE calling these. fetchRecentlyViewed degrades to empty on a transient query error (it feeds the shell
// rail on every page and must never 500 it).
//
// The name join is to fcr_core.truck/trailer (present in every app's shared fcr_core); an app that shows only
// trucks simply gets no trailer rows from the UNION — safe to share as-is.

import type { Queryable } from "../rbac/index.js";

export type RecentType = "truck" | "trailer";
export type RecentUnit = { id: string; type: RecentType; name: string };

// Keep only the newest N per owner — recordView prunes beyond this so the row set can't grow unbounded.
export const RECENT_KEEP = 20;

/** Record that the owner opened a unit (upsert viewed_at = now), then OCCASIONALLY prune to the newest
 *  RECENT_KEEP. Caller guarantees the table exists + is gated. */
export async function recordView(db: Queryable, ownerKey: string, type: RecentType, id: string): Promise<void> {
  await db.query(
    "INSERT INTO fcr_core.recently_viewed (owner_account_id, record_type, record_id) VALUES ($1, $2, $3) " +
      "ON CONFLICT (owner_account_id, record_type, record_id) DO UPDATE SET viewed_at = now()",
    [ownerKey, type, id],
  );
  // Prune OCCASIONALLY (not on every open): the common record-open costs one write while growth stays bounded
  // (the list may transiently hold a few extra rows between prunes — fine, the read LIMITs to N anyway). NOT
  // folded into the upsert as a CTE: a data-modifying CTE's INSERT is invisible to the DELETE's subquery under
  // snapshot isolation, so it would prune the row just upserted.
  if (Math.random() < 0.2) {
    await db.query(
      "DELETE FROM fcr_core.recently_viewed WHERE owner_account_id = $1 AND (record_type, record_id) NOT IN " +
        "(SELECT record_type, record_id FROM fcr_core.recently_viewed WHERE owner_account_id = $1 ORDER BY viewed_at DESC LIMIT $2)",
      [ownerKey, RECENT_KEEP],
    );
  }
}

// Newest-viewed first, joined to the live unit table for the name (truck + trailer), capped at `limit`.
const RECENT_SQL =
  "SELECT type, id, name FROM ( " +
  "  SELECT rv.record_type AS type, t.id::text AS id, t.sf_name AS name, rv.viewed_at " +
  "    FROM fcr_core.recently_viewed rv JOIN fcr_core.truck t ON t.id = rv.record_id " +
  "   WHERE rv.owner_account_id = $1 AND rv.record_type = 'truck' AND t.deleted_at IS NULL " +
  "  UNION ALL " +
  "  SELECT rv.record_type, t.id::text, t.sf_name, rv.viewed_at " +
  "    FROM fcr_core.recently_viewed rv JOIN fcr_core.trailer t ON t.id = rv.record_id " +
  "   WHERE rv.owner_account_id = $1 AND rv.record_type = 'trailer' AND t.deleted_at IS NULL " +
  ") s ORDER BY viewed_at DESC LIMIT $2";

/** The newest units this owner viewed (with names). Degrades to empty on a query error. */
export async function fetchRecentlyViewed(db: Queryable, ownerKey: string, limit = 6): Promise<RecentUnit[]> {
  try {
    const r = await db.query<{ type: string; id: string; name: string }>(RECENT_SQL, [ownerKey, limit]);
    return r.rows.map((x) => ({ id: x.id, type: x.type === "trailer" ? "trailer" : "truck", name: x.name }));
  } catch (err) {
    console.error("[recently-viewed] fetchRecentlyViewed failed; rendering an empty rail section", err);
    return [];
  }
}
