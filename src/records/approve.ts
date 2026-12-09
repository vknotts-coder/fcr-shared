// @fcr/core/records — the ONE shared "estimate approved → status Approved" auto-move, consumed by
// fcr-estimating (truck record edit) and fcr-sales (the Estimate Approvals screen). App-local mirror of SF
// `FCR_Collision_Status_Flow`: when an estimate-approved DATE is newly entered/changed on a unit sitting at
// "Awaiting Approval", the unit auto-moves to "Approved" (the customer cleared the estimate → on to repair).
//
// Extracted from fcr-estimating/src/lib/records/approved-move.ts (2026-12-09, SCOPE fcr-sales Estimate
// Approvals) so estimating and sales share ONE implementation and the legal-source guard can't drift. The only
// difference from the estimating original is the per-TYPE trigger column (trucks and trailers name the approved
// date differently) — estimating's `isLegalTransition(before.status, "Approved")` reduces exactly to
// `before.status === "Awaiting Approval"` (Approved's only legal board source), so that single check is inlined
// here and this module needs none of estimating's board/lane model.
//
// The move INJECTS status="Approved" into the SAME form, so the status change rides the one atomic updateUnit
// write (validation + optimistic concurrency + event_log + reverse-sync via dispatch_dirty_cols) — never a
// separate raw UPDATE. It does NOT touch status_date: the engine stamps it (today) and SF's own flow stamps
// Status_Date__c when the reverse-synced approved date lands, forward-syncing back, so status_date converges via
// SF with no second write a reverse-sync tick could strand (the #73 Awaiting-Approval reasoning).
//
// Guards (identical shape to the estimating original):
//  - `live` — gated on the SAME flag as the approved-date write (estimating: estimateEditEnabled(); sales:
//    SALES_APPROVE_LIVE). The approved date is a flag-gated/dark-stripped column; without this a crafted POST
//    could fire the status move while the date itself is never stored.
//  - SOURCE = "Awaiting Approval" ONLY — so an approved date entered on a unit still in Estimating (never sent
//    for approval) or already past Approved can't jump/yank its status or reverse-sync an illegal Status.
//  - CHANGED-only — fires only when the submitted approved date differs from its stored value (mirrors SF's
//    IsChanged), so re-saving an unrelated field on a unit that already has the date does not re-move it.

// Reuse the package's shared `Queryable` DB-handle type and `UnitKind` union from the sibling record module,
// rather than redeclaring them here (package convention — same import the purge/customer/contact modules use).
import type { Queryable, UnitKind } from "./delete.js";

/** Minimal structural view of the submitted form — a FormData satisfies it — so this package needs no DOM lib. */
export type FormLike = { get(key: string): unknown; set(key: string, value: string): void };

/** The unit types this move applies to — the shared `@fcr/core/records` union (kept as a named alias so the
 *  public `@fcr/core/records` export name `ApproveUnitKind` is preserved for call sites). */
export type ApproveUnitKind = UnitKind;

/** The estimate-approved DATE column per unit type — the field whose new/changed value means "customer
 *  approved". Truck uses `estimate_approved`; trailer uses `estimate_approved_date` (both reverse-synced to SF).
 *  A typed-union key (never caller-controlled text) → the interpolation into SQL below is injection-safe. */
export const APPROVED_TRIGGER_BY_TYPE: Record<ApproveUnitKind, string> = {
  truck: "estimate_approved",
  trailer: "estimate_approved_date",
};

/** The status an approved estimate moves the unit INTO, and its only legal source. The spelling matches the
 *  estimating board lanes AND the SF Status restricted picklist (a reverse-synced mismatch dead-letters). */
export const APPROVED_STATUS = "Approved";
export const APPROVED_SOURCE_STATUS = "Awaiting Approval";

/**
 * Decide whether the estimate-approved auto-move fires. When it does, MUTATES `formData` (injects
 * status="Approved") and returns true; the caller then runs its one atomic updateUnit write and back-fills any
 * milestones for the persisted status. No-op (returns false, formData untouched) when the flag is off, no
 * approved date is submitted, the date is unchanged from storage, the unit is missing, or its stored status is
 * not "Awaiting Approval".
 */
export async function decideApprovedMove(
  q: Queryable,
  opts: { type: ApproveUnitKind; id: string; formData: FormLike; live: boolean },
): Promise<boolean> {
  const { type, id, formData, live } = opts;
  if (!live) return false; // gated with the approved-date write — can't fire while the date write is dark

  const trigger = APPROVED_TRIGGER_BY_TYPE[type]; // typed-union lookup → injection-safe
  const submitted = (formData.get(trigger) ?? "").toString().trim();
  if (!submitted) return false; // no approved date submitted (or cleared) → no move

  const table = type === "truck" ? "fcr_core.truck" : "fcr_core.trailer";
  const { rows } = await q.query<{ trig: string | null; status: string | null }>(
    `SELECT ${trigger}::text AS trig, status FROM ${table} WHERE id = $1 AND deleted_at IS NULL`,
    [id],
  );
  const before = rows[0];
  if (!before) return false;

  if (submitted === (before.trig ?? "")) return false; // CHANGED-only (mirrors SF IsChanged)
  if (before.status !== APPROVED_SOURCE_STATUS) return false; // only legal source is "Awaiting Approval"

  formData.set("status", APPROVED_STATUS); // ride the same atomic updateUnit write
  return true;
}
