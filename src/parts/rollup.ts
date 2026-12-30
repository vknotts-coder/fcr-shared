// @fcr/core/parts — TRUCK back-order-parts child→parent ROLLUP (W3, SF-decommission cutover).
//
// WHY THIS EXISTS: today Salesforce owns these four PARENT truck fields. When a child
// `FCR_Collision_Parts_on_Backorder__c` row is created/edited, two SF record-triggered flows stamp the parent
// truck (forward-sync then pulls the values back into fcr_core.truck). At SF-off (~2027-01-05) the flows die
// and the values go stale, so the logic must run in-app. This module reproduces the EXACT flow semantics,
// extracted live 2026-12-30 from the active flows (NOT invented — the fields are flow-stamped, calculated=false):
//
//   FCR_Collision_Backorder_Parts_Created (on child CREATE) sets the parent UNCONDITIONALLY:
//     Awaiting_Parts_Date__c          = TODAY ($Flow.CurrentDate)
//     Backorder_Text_for_Email_Alert__c = "***Parts on Backorder***"  (constant literal)
//     Parts_ETA_Date__c               = child Estimated_Arrival_Date__c  (may be null → parent set null)
//
//   FCR_Collision_Backorder_Parts_Edited (on child UPDATE) — runs only when one of these changed to non-null,
//   and sets ONLY the matching parent field (awaiting-date + alert text are NOT touched on edit):
//     Estimated_Arrival_Date__c changed & not-null → parent Parts_ETA_Date__c            = that value
//     All_Parts_Received_Date__c changed & not-null → parent Parts_on_Backorder_Received__c = that value
//
// ⚠ This is a per-event LAST-WRITE stamp, NOT an aggregate rollup: SF has no MIN/MAX/COUNT across the truck's
// several back-order-part children. Whichever child was just created/edited stamps the parent with ITS values.
// We replicate that faithfully (a 2nd child created with a blank ETA nulls the parent Parts_ETA_Date, exactly
// as SF does). A true aggregate would be a behavior change — out of scope for a faithful cutover port.
//
// DARK / SHADOW: the parent fields are reverse-sync targets (fcr-dispatch reverse-sync.ts), so the computed
// write must NOT fight SF while the sync is live. The writer applies this patch as a BARE UPDATE of the parent
// truck — it does NOT touch dispatch_dirty_cols / local_edit_at, so it never reverse-syncs; and while
// DISPATCH_PUSH_LIVE is on, SF's own flow re-stamps + forward-sync overwrites it (so ON is effect-equivalent to
// OFF until SF-off, when forward-sync stops and the app value persists). Gated OFF by default (PARTS_ROLLUP_LIVE).

/** The constant alert text the SF create flow writes verbatim into Backorder_Text_for_Email_Alert__c (24 chars;
 *  the column is varchar(60)). The in-app alert engine reads this field, so the string must match byte-for-byte. */
export const TRUCK_BACKORDER_ALERT_TEXT = "***Parts on Backorder***";

/** The four parent-truck columns this rollup can write. */
export type TruckParentRollupPatch = {
  awaiting_parts_date?: string;
  parts_eta_date?: string | null;
  parts_on_backorder_received?: string;
  backorder_text_for_email_alert?: string;
};

function asDateOrNull(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/**
 * Parent patch for a NEWLY CREATED child back-order-part row. Mirrors FCR_Collision_Backorder_Parts_Created:
 * all three fields are set unconditionally (Parts_ETA_Date tracks the child's ETA even when that is null).
 *
 * @param childEstimatedArrivalDate the new child's estimated_arrival_date (YYYY-MM-DD, or null/absent)
 * @param today  the business "today" (YYYY-MM-DD, America/Chicago) — passed in so the caller controls the clock
 */
export function computeTruckRollupOnCreate(
  childEstimatedArrivalDate: unknown,
  today: string,
): TruckParentRollupPatch {
  return {
    awaiting_parts_date: today,
    backorder_text_for_email_alert: TRUCK_BACKORDER_ALERT_TEXT,
    parts_eta_date: asDateOrNull(childEstimatedArrivalDate),
  };
}

/**
 * Parent patch for an EDITED child row. Mirrors FCR_Collision_Backorder_Parts_Edited: a field is rolled up only
 * when it was among the genuinely-changed columns AND its new value is non-null (the SF start filter is
 * `IsChanged AND IsNull=false`; clearing a value to null does NOT run the flow, so the parent keeps its prior
 * value). Returns an empty patch when neither relevant field moved → caller skips the parent write.
 *
 * @param changedFields  the names of the columns that actually changed on this edit (the writer's diff output)
 * @param childAfter     the merged post-edit child row (to read the new non-null values)
 */
export function computeTruckRollupOnEdit(
  changedFields: Iterable<string>,
  childAfter: Record<string, unknown>,
): TruckParentRollupPatch {
  const changed = changedFields instanceof Set ? changedFields : new Set(changedFields);
  const patch: TruckParentRollupPatch = {};

  if (changed.has("estimated_arrival_date")) {
    const eta = asDateOrNull(childAfter.estimated_arrival_date);
    if (eta !== null) patch.parts_eta_date = eta;
  }
  if (changed.has("all_parts_received_date")) {
    const recv = asDateOrNull(childAfter.all_parts_received_date);
    if (recv !== null) patch.parts_on_backorder_received = recv;
  }
  return patch;
}

/** True when the patch would write at least one column (lets the writer skip a no-op UPDATE). */
export function hasRollupWrite(patch: TruckParentRollupPatch): boolean {
  return Object.keys(patch).length > 0;
}
