// @fcr/core/favorites — the per-user left-rail Favorites store (fcr_core.favorite), extracted from
// fcr-sales so every app's shell runs the SAME query (epic fcr-dispatch#645 S1). App-owned, owner-key-scoped,
// NOT SF-synced. `ref` is the stable dedup key (a record 'truck:<uuid>'/'trailer:<uuid>', or a listview url
// path); label + href are captured at pin time so the rail renders without a join.
//
// INJECTION (same contract as @fcr/core/parts + /records): the DB is an injected Queryable and the owner key
// is resolved by the CALLER (each app's ownerKey(principal) — app-namespaced, e.g. "sales:"/"parts:"). This
// package carries NO app wiring: no feature-flag gate, no owner-key derivation, no React request-memoization.
// The consumer keeps those app concerns in a thin wrapper — it gates on its shell flag + a deploy-order-safe
// to_regclass('fcr_core.favorite') probe BEFORE calling these, and memoizes as it sees fit. These functions
// assume the table exists and the caller is gated; listFavorites additionally degrades to empty on a transient
// query error, because it feeds the shell rail on every page and must never 500 it.

import type { Queryable } from "../rbac/index.js";

export type FavoriteKind = "record" | "listview";
export type Favorite = { kind: FavoriteKind; ref: string; label: string; href: string };

/** The owner's favorites, newest-pinned first. Degrades to empty on a query error rather than throwing. */
export async function listFavorites(db: Queryable, ownerKey: string): Promise<Favorite[]> {
  try {
    const r = await db.query<{ kind: string; ref: string; label: string; href: string }>(
      "SELECT kind, ref, label, href FROM fcr_core.favorite WHERE owner_account_id = $1 ORDER BY created_at DESC",
      [ownerKey],
    );
    return r.rows.map((x) => ({ kind: x.kind === "listview" ? "listview" : "record", ref: x.ref, label: x.label, href: x.href }));
  } catch (err) {
    console.error("[favorites] listFavorites failed; rendering an empty rail section", err);
    return [];
  }
}

/** Pin a favorite (idempotent — re-pinning refreshes the label/href). */
export async function addFavorite(
  db: Queryable,
  ownerKey: string,
  kind: FavoriteKind,
  ref: string,
  label: string,
  href: string,
): Promise<void> {
  await db.query(
    "INSERT INTO fcr_core.favorite (owner_account_id, kind, ref, label, href) VALUES ($1, $2, $3, $4, $5) " +
      "ON CONFLICT (owner_account_id, ref) DO UPDATE SET kind = EXCLUDED.kind, label = EXCLUDED.label, href = EXCLUDED.href",
    [ownerKey, kind, ref, label, href],
  );
}

/** Unpin a favorite (idempotent). */
export async function removeFavorite(db: Queryable, ownerKey: string, ref: string): Promise<void> {
  await db.query("DELETE FROM fcr_core.favorite WHERE owner_account_id = $1 AND ref = $2", [ownerKey, ref]);
}
