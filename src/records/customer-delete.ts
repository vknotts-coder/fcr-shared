// @fcr/core/records — in-app CUSTOMER delete (block-if-anything, then soft-delete + 30-day recovery). #537 S3.
// Extracted from fcr-dispatch/src/lib/records/customer-delete.ts (2026-12-02, #537 port).
//
// Policy (Van, decision ① + the 2026-12-01 contact-cascade clarification): a customer is deletable ONLY when it
// is truly clean — no trucks, no trailers, no live contacts, no photo estimates. Decision ① said "block on any
// unit"; it was extended to contacts because the customer's SF object `FCR_Collision_Accounts__c` has
// `FCR_Collision_Contacts__c` as a master-detail child (cascadeDelete=true, verified live), so deleting a
// customer with contacts would irreversibly cascade-delete them in Salesforce. Trailers would be orphaned
// (orphan-lookup); trucks are restrictedDelete (SF blocks). Blocking on all of them keeps the eventual SF delete
// safe AND leaves no orphaned core row — the same "clean mistaken/duplicate entry only" spirit as the unit
// block-if-history.
//
// A delete SOFT-HIDES the row now (`deleted_at`, the existing reconcile column) + opens the 30-day window
// (`pending_delete_*`). The real Salesforce delete runs at purge (purge.ts). Nothing here touches SF. Verified
// 2026-12-01 nothing clears `deleted_at`, so the hide is stable against the forward sync with no sync change.
//
// Pool-injectable (`Queryable` + `CommitWithEvent`) so it runs under vitest against a copy-on-write Neon branch
// exactly as it does in the server action.

import type { Queryable, DeleteBlocker, BlockerSource, CommitWithEvent } from "./delete.js";
import { RECOVERY_WINDOW_DAYS, countBlockers, blockerGuard } from "./delete.js";

/**
 * The single source of truth for "what is under a customer." Each source matches rows referencing THIS customer
 * by its `sf_id` ($1), filtered to live rows (`deleted_at IS NULL`, and `is_test = false` where that column
 * exists — photo_estimate has no is_test). Drives BOTH the blocker count (UI) AND the atomic guard baked into
 * the soft-delete UPDATE, so the two can never drift (mirrors the unit `blockerSources`).
 *
 * EXHAUSTIVENESS (verified 2026-12-01 against information_schema): these are the ONLY fcr_core columns that hold
 * a customer sf_id — truck.fcr_collision_customer, trailer.fcr_collision_account, unit_contact.fcr_collision_account,
 * photo_estimate.customer_sf_id. The first three are exactly the FCR_ children of FCR_Collision_Accounts__c in
 * Salesforce (childRelationships describe: Truck/Trailer/Contacts — nothing else); photo_estimate is a
 * core-only denormalized reference (not an SF child) included so a purge can't leave a dangling customer_sf_id.
 * A new customer-referencing column MUST be added here (the enumeration test pins the known set).
 */
function blockerSources(custPh: string): BlockerSource[] {
  // ⚠ DUAL KEY (fcr-sales #51 review, CRITICAL): a customer's children link to it by EITHER the customer's
  // Salesforce id OR — for intake-created rows whose customer has no sf_id yet, and which are NOT rewritten
  // when reverse-sync later stamps one — the customer's internal row UUID. The consuming apps attach/render
  // children on exactly that dual key (e.g. fcr-sales `fetchCustomerDetail`: fcr_collision_customer = ANY[sf_id,
  // id]). Matching ONLY on sf_id here would compute ZERO blockers for a customer whose children are UUID-linked,
  // letting the delete orphan live children. So each child source matches the sf_id OR the customer's UUID,
  // resolved from the sf_id via a scalar subquery (keeps the single `custPh` = sf_id parameter — no signature
  // change, so every consumer gets the fix on repin). photo_estimate.customer_sf_id is a denormalized sf_id-only
  // column (never UUID-linked), so it stays single-key.
  //   ⚠ Set-membership (IN), NOT a scalar `= (SELECT …)`: fcr_core.customer.sf_id is NOT guaranteed unique
  //   (reconcile placeholder/duplicate rows exist — #69/d93a113, and every single-row read in this file caps
  //   with LIMIT 1 for that reason). A scalar subquery that resolved >1 row would raise "more than one row …"
  //   and abort BOTH the blocker count and the atomic UPDATE guard, breaking the delete. `IN` tolerates 0/1/many
  //   and is strictly MORE protective — a child linked to ANY customer row sharing this sf_id still blocks.
  const custUuidIn = `IN (SELECT id::text FROM fcr_core.customer WHERE sf_id = ${custPh})`;
  return [
    { label: "trucks", from: "fcr_core.truck", where: `(fcr_collision_customer = ${custPh} OR fcr_collision_customer ${custUuidIn}) AND deleted_at IS NULL AND is_test = false` },
    { label: "trailers", from: "fcr_core.trailer", where: `(fcr_collision_account = ${custPh} OR fcr_collision_account ${custUuidIn}) AND deleted_at IS NULL AND is_test = false` },
    { label: "contacts", from: "fcr_core.unit_contact", where: `(fcr_collision_account = ${custPh} OR fcr_collision_account ${custUuidIn}) AND deleted_at IS NULL AND is_test = false` },
    { label: "photo estimates", from: "fcr_core.photo_estimate", where: `customer_sf_id = ${custPh} AND deleted_at IS NULL` },
  ];
}

/**
 * Count what BLOCKS deleting a customer. One entry per referencing surface that has rows (empty ⇒ a clean
 * customer, safe to delete). Built from `blockerSources`, so it enumerates exactly what the UPDATE guard does.
 */
export async function customerDeleteBlockers(client: Queryable, customerSfId: string): Promise<DeleteBlocker[]> {
  return countBlockers(client, blockerSources("$1"), [customerSfId]);
}

export type CustomerDeleteResult =
  | { ok: true; purgeAt: string }
  | { ok: false; reason: "blocked"; blockers: DeleteBlocker[] }
  | { ok: false; reason: "not_found" };

/**
 * Soft-delete a customer: refuse if anything is under it (block-if-anything), else set `deleted_at` + the 30-day
 * pending-delete window in ONE audited mutation. The clean condition is ALSO re-checked ATOMICALLY in the
 * UPDATE's WHERE (`NOT (EXISTS … OR …)` from the same `blockerSources`), so a row created between the count and
 * the write can't slip a non-clean customer through; the effect is confirmed by read-back (the events commit
 * returns no row count). Keyed on `sf_id`; the uuid is resolved from the pre-read for the audit resourceId.
 */
export async function softDeleteCustomer(
  commit: CommitWithEvent,
  client: Queryable,
  args: { customerSfId: string; actorLabel: string },
): Promise<CustomerDeleteResult> {
  const blockers = await customerDeleteBlockers(client, args.customerSfId);
  if (blockers.length > 0) return { ok: false, reason: "blocked", blockers };

  const { rows: pre } = await client.query<{ id: string; sf_name: string | null }>(
    `SELECT id, sf_name FROM fcr_core.customer WHERE sf_id = $1 AND deleted_at IS NULL LIMIT 1`,
    [args.customerSfId],
  );
  const preRow = pre[0];
  if (!preRow) return { ok: false, reason: "not_found" };

  const guard = blockerGuard(blockerSources("$1"));

  await commit(
    {
      source: "app",
      resourceType: "customer",
      resourceId: preRow.id,
      action: "record.delete",
      actor: { label: args.actorLabel },
      changes: [],
      metadata: { name: preRow.sf_name, recoveryWindowDays: RECOVERY_WINDOW_DAYS },
    },
    {
      text: `UPDATE fcr_core.customer
                SET deleted_at = NOW(),
                    pending_delete_at = NOW(),
                    pending_delete_by = $2,
                    pending_delete_purge_at = NOW() + ($3 || ' days')::interval,
                    updated_at = NOW()
              WHERE sf_id = $1 AND deleted_at IS NULL AND NOT (${guard})`,
      params: [args.customerSfId, args.actorLabel, String(RECOVERY_WINDOW_DAYS)],
    },
  );

  const { rows: post } = await client.query<{ pending_delete_at: string | null }>(
    `SELECT pending_delete_at::text AS pending_delete_at FROM fcr_core.customer WHERE sf_id = $1 LIMIT 1`,
    [args.customerSfId],
  );
  if (!post[0] || post[0].pending_delete_at === null) {
    // 0-row UPDATE: a unit/contact/estimate was created onto it, or it was concurrently deleted.
    const raceBlockers = await customerDeleteBlockers(client, args.customerSfId);
    return raceBlockers.length > 0
      ? { ok: false, reason: "blocked", blockers: raceBlockers }
      : { ok: false, reason: "not_found" };
  }
  return { ok: true, purgeAt: new Date(Date.now() + RECOVERY_WINDOW_DAYS * 86400_000).toISOString() };
}

/**
 * Restore a customer deleted within its recovery window. Guarded on `pending_delete_at IS NOT NULL` so it can
 * ONLY un-hide an APP-initiated pending delete — never a reconcile soft-delete (a row SF already deleted). Also
 * bounded on `purge_at > NOW()` so a customer already being purged can't be resurrected (mirrors restoreUnit).
 */
export async function restoreCustomer(
  commit: CommitWithEvent,
  client: Queryable,
  args: { customerSfId: string; actorLabel: string },
): Promise<{ ok: boolean }> {
  const { rows: pre } = await client.query<{ id: string; sf_name: string | null }>(
    `SELECT id, sf_name FROM fcr_core.customer WHERE sf_id = $1 AND pending_delete_at IS NOT NULL AND pending_delete_purge_at > NOW() LIMIT 1`,
    [args.customerSfId],
  );
  const preRow = pre[0];
  if (!preRow) return { ok: false };

  await commit(
    {
      source: "app",
      resourceType: "customer",
      resourceId: preRow.id,
      action: "record.restore",
      actor: { label: args.actorLabel },
      changes: [],
      metadata: { name: preRow.sf_name },
    },
    {
      text: `UPDATE fcr_core.customer
                SET deleted_at = NULL, pending_delete_at = NULL, pending_delete_by = NULL,
                    pending_delete_purge_at = NULL, updated_at = NOW()
              WHERE sf_id = $1 AND pending_delete_at IS NOT NULL AND pending_delete_purge_at > NOW()`,
      params: [args.customerSfId],
    },
  );
  return { ok: true };
}
