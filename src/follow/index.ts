// @fcr/core/follow — the per-user record "Follow" store (fcr_core.record_follow), extracted from fcr-sales so
// every app runs the SAME query (epic fcr-dispatch#645 S1). App-owned, owner-key-scoped, NOT SF-synced — a
// follow is a private display preference. Hard-delete toggle (unfollow = DELETE).
//
// INJECTION (same contract as @fcr/core/parts + /records): the DB is an injected Queryable; the owner key is
// resolved by the CALLER (app-namespaced ownerKey(principal)). `recordType` is a free string here — the SET of
// valid types is an APP concern (sales allows truck/trailer/customer/contact; parts only truck), so each app
// keeps its own union + guard and passes a validated value. This package carries no feature-flag gate and no
// React memoization: the consumer gates on its shell flag + a deploy-order-safe to_regclass('fcr_core.record_follow')
// probe BEFORE calling these (so the surface stays inert until the migration runs), and memoizes as it sees fit.
//
// NOT extracted (they stay app-side): the record-href parsers (/units/<type>/<id> vs /trucks/<id> differ per
// app) and the object-specific "Following (N)" count joins (each mirrors that app's registry baseWhere).

import type { Queryable } from "../rbac/index.js";

/** Is this owner following this record? Caller guarantees the table exists + is gated. */
export async function isFollowing(db: Queryable, ownerKey: string, recordType: string, id: string): Promise<boolean> {
  const r = await db.query(
    "SELECT 1 FROM fcr_core.record_follow WHERE owner_account_id = $1 AND record_type = $2 AND record_id = $3",
    [ownerKey, recordType, id],
  );
  // node-postgres / @neondatabase both surface rowCount; fall back to rows.length for a bare Queryable.
  const res = r as { rowCount?: number | null; rows: unknown[] };
  return (res.rowCount ?? res.rows.length) > 0;
}

/** Which of `ids` (of one type) the owner follows — ONE query for a whole list page, so a per-row Follow
 *  control needs no per-row probe. Empty when `ids` is empty. Both sides compared as uuid; the returned set is
 *  keyed as text so it matches the record ids the caller derives from the grid's hrefs. */
export async function followedIdsAmong(
  db: Queryable,
  ownerKey: string,
  recordType: string,
  ids: string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const r = await db.query<{ record_id: string }>(
    "SELECT record_id::text AS record_id FROM fcr_core.record_follow " +
      "WHERE owner_account_id = $1 AND record_type = $2 AND record_id = ANY($3::uuid[])",
    [ownerKey, recordType, ids],
  );
  return new Set(r.rows.map((x) => x.record_id));
}

/** ALL record ids of one type this owner follows (as text uuids), for scoping a "Following" list to the
 *  followed set via the report engine's restrict scope. A soft-deleted/test record whose id is still here is
 *  harmless: the object's baseWhere drops it from the list, it just never renders. */
export async function allFollowedIds(db: Queryable, ownerKey: string, recordType: string): Promise<string[]> {
  const r = await db.query<{ record_id: string }>(
    "SELECT record_id::text AS record_id FROM fcr_core.record_follow WHERE owner_account_id = $1 AND record_type = $2",
    [ownerKey, recordType],
  );
  return r.rows.map((x) => x.record_id);
}

/** Follow a record (idempotent). */
export async function followRecord(db: Queryable, ownerKey: string, recordType: string, id: string): Promise<void> {
  await db.query(
    "INSERT INTO fcr_core.record_follow (owner_account_id, record_type, record_id) VALUES ($1, $2, $3) " +
      "ON CONFLICT (owner_account_id, record_type, record_id) DO NOTHING",
    [ownerKey, recordType, id],
  );
}

/** Unfollow a record (idempotent). */
export async function unfollowRecord(db: Queryable, ownerKey: string, recordType: string, id: string): Promise<void> {
  await db.query(
    "DELETE FROM fcr_core.record_follow WHERE owner_account_id = $1 AND record_type = $2 AND record_id = $3",
    [ownerKey, recordType, id],
  );
}
