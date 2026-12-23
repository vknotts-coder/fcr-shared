// Truck reportable-object catalog (#107 Slice 1 — lifted verbatim from fcr-dispatch's registry.ts TRUCK).
// The SCHEMA half of the object def (table/join/baseWhere/fields) — the fcr_core coupling — lives here so
// every app shares ONE source of truth instead of copy-pasting it. The app-SPECIFIC half is injected:
//   • `capability` — the object gate (v1 admin-only). REQUIRED, never defaulted: the permission model is
//     Module 1 (unscoped), so the consuming app supplies its gate and Module 1 rewires policy without a
//     package bump. Pass `isAdmin` from @fcr/core/reports for the v1 behavior.
//   • `link` / `linkEnabled` — the detail-page route + its flag, which are app routing, not schema.
//
// Column paths verified against fcr-dispatch db/fcr_core.schema.sql (2026-09-03). Money/mileage columns are
// stored as SF-synced text on some rows; the runner casts numeric/money aggregates (SUM/AVG) explicitly.

import type { Principal } from "../contracts/index.js";
import type { RegistryField, RegistryObject } from "../reports/registry-core.js";
import { str, dateF, dateTzF, numF, money, bool, computed, tzToday, sfDuration } from "./fields.js";
import { statusField, TRUCK_STATUS_ORDER } from "./status-order.js";

/** The truck object's field table (schema-coupled; identical across apps). */
export const truckFields: RegistryField[] = [
  // Identity
  str("sf_name", "Unit #", "identity"),
  // Pipeline-order sort (sortExpr ranks by TRUCK_STATUS_ORDER) — a sort on "status" orders by stage, not A→Z.
  statusField("truck", TRUCK_STATUS_ORDER),
  str("shop", "Shop", "identity"),
  str("team_leader", "Team leader", "identity"),
  str("estimator_name", "Estimator", "identity"),
  str("sales_team", "Sales team", "identity"),
  // Status / lifecycle dates
  dateF("status_date", "Status date", "status"),
  dateF("notify_date", "Notified", "status"),
  dateTzF("created_at", "Created", "status"), // timestamptz — local-date in the runner

  dateF("arrival_date", "Arrived", "status"),
  dateF("repair_completion_date", "Repair complete", "status"),
  dateF("invoice_date", "Invoiced", "status"),
  dateF("invoice_paid_date", "Invoice paid", "status"),
  // Pickup leg
  str("pickup_driver", "Pickup driver", "pickup"),
  str("pickup_tow_drive", "Pickup mode", "pickup"),
  str("pickup_location_name", "Pickup location", "pickup"),
  str("pickup_city", "Pickup city", "pickup"),
  str("pickup_state", "Pickup state", "pickup"),
  numF("pickup_miles_one_way", "Pickup miles (1-way)", "pickup"),
  dateF("driver_dispatched_date", "Pickup dispatched", "pickup"),
  dateF("anticipated_pickup_date", "Anticipated pickup", "pickup"),
  // Delivery leg
  str("delivery_driver", "Delivery driver", "delivery"),
  str("delivery_location_name", "Delivery location", "delivery"),
  str("delivery_city", "Delivery city", "delivery"),
  str("delivery_state", "Delivery state", "delivery"),
  numF("delivery_miles_one_way", "Delivery miles (1-way)", "delivery"),
  dateF("delivery_eta", "Delivery ETA", "delivery"),
  // Financials (sensitive — gated per-field by can('view', <obj>, {section:'financials', field}))
  money("total_sales", "Total sales", "financials"),
  money("finalized_total_sales", "Finalized total sales", "financials"),
  // List-view parity fields (added for the Salesforce-style List Views surface; all verified against
  // db/fcr_core.schema.sql — vin varchar(17), invoice_1 varchar(30), the *_date columns are real `date`,
  // repair_notes/parts_information/delivery_tow_drive/fcr_collision_contacts are `text`). Non-sensitive:
  // invoice_1 is an invoice NUMBER (identifier), not a dollar amount, so it is not financials-gated.
  str("vin", "VIN", "identity"),
  str("invoice_1", "Invoice #", "status"),
  // invoice_2/3/4 are synced fcr_core columns (sync-targets Invoice_2/3/4__c); exposed here so the Final List
  // report can mirror SF's full "invoice 1-4 all blank AND Rework = false" filter. invoice_3/invoice_4 and the
  // `rework` boolean were added to fcr_core by migration 202611041837 (epic fcr-estimating#28 Slice B plumbing,
  // fcr-dispatch #391); before that only invoice_1/2 existed, so the Final List under-filtered.
  str("invoice_2", "Invoice #2", "status"),
  str("invoice_3", "Invoice #3", "status"),
  str("invoice_4", "Invoice #4", "status"),
  // Customer-provided purchase order (SF PO__c → po, varchar(35); forward- AND reverse-synced — po is in the
  // dispatch truck field-scoped reverse set). An identifier, not a dollar amount, so NOT financials-gated,
  // matching invoice_1. Surfaced as a list column so staff can see/filter which trucks have a PO.
  str("po", "PO #", "status"),
  // Rework checkbox (SF Rework__c → rework boolean). The Final List excludes reworked trucks (SF "Rework = false").
  bool("rework", "Rework", "status"),
  str("contacts", "Contacts", "customer", "fcr_collision_contacts"),
  dateF("estimate_completed", "Estimate completed", "status"),
  dateF("estimate_finalized", "Estimate finalized", "status"),
  dateF("estimate_approved", "Estimate approved", "status"),
  dateF("awaiting_parts_date", "Awaiting parts", "status"),
  str("parts_information", "Parts info", "status"),
  dateF("parts_eta_date", "Parts ETA", "status"),
  // Parts received — a truck-level, PARTS-APP-managed date for when this truck's ordered parts (a stock part on
  // order OR a backordered part) came in; the received counterpart to the truck's parts_eta_date (label "Parts
  // ETA" — the expected/on-order date). Lets fcr-parts express one truck-level Waiting-on-Parts signal
  // (parts_eta_date set AND parts_received_date NULL)
  // without the received date living only on child truck_backorder_part rows. PARTS-LOCAL, NEVER SF-synced
  // (absent from fcr-dispatch sync-targets.json, so the SF forward sync never writes it; added in migration
  // 202612211430_truck_parts_received_date.sql). A plain date field like parts_eta_date — filterable + showable.
  dateF("parts_received_date", "Parts received", "status"),
  // Open back-order parts — a correlated count of this truck's `truck_backorder_part` rows not yet fully
  // received (`all_parts_received_date IS NULL`) and not soft-deleted. This is the back-order-parts signal the
  // truck catalog otherwise lacks (the SF `parts_information`/`awaiting_parts_date` fields above are truck-level
  // text/dates, NOT the child back-order rows fcr-parts manages). It powers the fcr-parts "Waiting on Parts"
  // list view (`open_backorder_parts >= 1`) and preserves the open-parts badge the app's bespoke list showed.
  // BARE scalar subquery — the reports engine parenthesizes a computed `expr` once, so it composes correctly in
  // both SELECT (`(…) AS open_backorder_parts`) and WHERE (`(…) >= 1`). filterable (computed default). NOT
  // summable: it is a per-truck open count; a cross-truck SUM isn't a current need (computed default = false).
  // The `all_parts_received_date IS NULL AND deleted_at IS NULL` predicate matches the app's own "open" test.
  computed("number", "open_backorder_parts", "Open parts", "status",
    `SELECT count(*) FROM fcr_core.truck_backorder_part bop WHERE bop.unit_number = truck.sf_id AND bop.deleted_at IS NULL AND bop.all_parts_received_date IS NULL`),
  // Open back-order parts that have been open 20+ days — the "stuck" signal (a truck that's been waiting on a
  // part too long). Same correlated-count shape as open_backorder_parts, with the age predicate matching the
  // fcr-parts "Aging / stuck parts" report's days_open >= 20 definition exactly: created_at (timestamptz)
  // normalized to the Chicago calendar date before the day-diff, so an evening-created row isn't off by one.
  // Powers the "Stuck on Parts (20+ days)" truck list view (`stuck_backorder_parts >= 1`).
  computed("number", "stuck_backorder_parts", "Stuck parts (20+d)", "status",
    `SELECT count(*) FROM fcr_core.truck_backorder_part bop WHERE bop.unit_number = truck.sf_id AND bop.deleted_at IS NULL AND bop.all_parts_received_date IS NULL AND (timezone('America/Chicago', now())::date - (bop.created_at AT TIME ZONE 'America/Chicago')::date) >= 20`),
  dateF("repair_start_date", "Repair started", "status"),
  dateF("repair_goal", "Repair goal", "status"),
  str("repair_notes", "Repair notes", "status"),
  dateF("delivery_date", "Delivered on", "delivery"),
  str("delivery_tow_drive", "Delivery mode", "delivery"),
  str("delivery_street_address", "Delivery address", "delivery"),
  str("delivery_zip_code", "Delivery zip", "delivery"),
  // Added for the fcr-sales canned reports (fcr-sales #12 S3): tires/make identity, revised-estimate date,
  // and the customer-side progress-report sender (one-hop join, like customer_name). Column spellings match
  // fcr_core exactly — note the upstream misspelling `revised_esimate_date`. All non-sensitive/non-financial.
  str("tires", "Tires", "identity"),
  str("license_tag", "License Tag", "identity"),
  str("truck_make", "Make", "identity"),
  dateF("revised_esimate_date", "Revised estimate", "status"),
  // Computed day-counts (require reports ≥ v0.7.0; expr-authored, parity with trailer.ts). Central-tz
  // calendar day (tzToday) matching the record page's dayDiff, so counts don't drift a day in the evening
  // (UTC). filterable ⇒ the past_due list view filters on days_past_due. NOT summable (the computed default):
  // a now()-based count blends in-progress rows and drifts daily, so a SUM/AVG of it is meaningless.
  computed("number", "days_in_status", "Days in status", "status", `${tzToday} - truck.status_date`),
  // NULL unless invoiced-and-unpaid (invoice_date set, invoice_paid_date null) — mirrors the trailer field.
  computed("number", "days_past_due", "Days past due", "status", `CASE WHEN truck.invoice_date IS NOT NULL AND truck.invoice_paid_date IS NULL THEN ${tzToday} - truck.invoice_date END`),
  // Turn-time durations: IF(ISBLANK(end), TODAY() - start, end - start) via sfDuration — elapsed-so-far when
  // the end date is missing, else the completed span. OPEN-INCLUSIVE ⇒ DISPLAY-ONLY, left NOT summable (an
  // AVG/SUM would blend open rows + drift daily). NOTE: fcr_core.truck has NO estimate_start column (verified
  // against db/fcr_core.schema.sql 2026-10-19), so trailer's summable estimate_start→complete duration has no
  // truck analogue and is intentionally omitted.
  computed("number", "notification_to_arrival_duration", "Notification → arrival (days)", "turnaround", sfDuration("truck.arrival_date", "truck.notify_date")),
  computed("number", "approved_to_complete_duration", "Approved → complete (days)", "turnaround", sfDuration("truck.repair_completion_date", "truck.estimate_approved")),
  computed("number", "repair_in_progress_duration", "Repair in progress (days)", "turnaround", sfDuration("truck.repair_completion_date", "truck.repair_start_date")),
  computed("number", "repair_completion_to_delivery_duration", "Repair complete → delivery (days)", "turnaround", sfDuration("truck.delivery_date", "truck.repair_completion_date")),
  // Estimate-stage turn times for Jordan's reports. estimating_duration / awaiting_approval_duration mirror SF's
  // Estimating_Duration__c / Awaiting_Approval_Duration__c — OPEN-inclusive (elapsed-so-far when the end is
  // still blank, which is the norm for trucks sitting in those statuses), so DISPLAY-ONLY + NOT summable like
  // the durations above.
  computed("number", "estimating_duration", "Estimating (days)", "turnaround", sfDuration("truck.estimate_completed", "truck.arrival_date")),
  computed("number", "awaiting_approval_duration", "Awaiting approval (days)", "turnaround", sfDuration("truck.estimate_approved", "truck.estimate_completed")),
  // CLOSED arrival→estimate-complete span — NULL until the estimate is complete, so it never blends open rows
  // and is therefore SAFE to aggregate. The ONE summable duration: it feeds "Estimate Completed Duration" (SF
  // Arrival_to_Estimate_Complete_Duration__c), a report filtered to completed estimates that AVGs this span.
  computed("number", "arrival_to_estimate_complete_duration", "Arrival → estimate complete (days)", "turnaround", `CASE WHEN truck.estimate_completed IS NULL THEN NULL ELSE truck.estimate_completed - truck.arrival_date END`, { summable: true }),
  // SF returns NULL when there is no arrival date at all (not an elapsed count) — preserve that; open-inclusive
  // once arrival exists.
  computed("number", "pickup_to_delivery", "Pickup → delivery (days)", "turnaround", `CASE WHEN truck.arrival_date IS NULL THEN NULL ELSE COALESCE(truck.delivery_date, ${tzToday}) - truck.arrival_date END`),
  // Labor-hours totals for Jordan's sales reports, COMPUTED from the per-area hour columns already in fcr_core
  // (SF rolls these up in Total_Estimated_Hours__c / Finalized_Total_Hours__c). COALESCE each area to 0 so a
  // blank area doesn't null the whole total — matches SF's "treat blank as zero" arithmetic. summable ⇒ the
  // reports SUM them per shop; not sensitive (hours, not dollars) so no financials gate.
  //   total_estimated_hours now includes SF's Body_S component — `body_s_hours` (SF Body_S_Hours__c) was synced
  //   by migration 202611041837 (epic fcr-estimating#28 Slice B, fcr-dispatch #391), so this is an EXACT match
  //   to SF's Total_Estimated_Hours__c roll-up. total_billed_hours (SF Total_Billed_Hours__c, a stored
  //   non-formula field) is now synced too and exposed as its own column field below.
  computed("number", "total_estimated_hours", "Est. hours", "status",
    `COALESCE(truck.body_hours,0) + COALESCE(truck.body_s_hours,0) + COALESCE(truck.frame_hours,0) + COALESCE(truck.mechanical_hours,0) + COALESCE(truck.refinish_hours,0)`,
    { summable: true }),
  computed("number", "finalized_total_hours", "Finalized hours", "status",
    `COALESCE(truck.finalized_body_hours,0) + COALESCE(truck.finalized_frame_hours,0) + COALESCE(truck.finalized_mechanical_hours,0) + COALESCE(truck.finalized_refinish_hours,0)`,
    { summable: true }),
  // SF's stored Total_Billed_Hours__c (a non-formula field, not a component roll-up) — now synced to the
  // total_billed_hours column. Summable (numF default) so the Estimated Repair Total Sales report can SUM it
  // per shop; hours, not dollars, so NOT financials-gated.
  numF("total_billed_hours", "Total billed hours", "status"),
  // Account FK — the stable customer.sf_id link (truck's column is fcr_collision_customer). Filterable so an
  // account-scoped list (a search hit → /trucks?account=<sf_id>) can filter on it id-exact; not a friendly
  // display column, so section=customer. Keyed `fcr_collision_account` to match trailer.ts so the consuming
  // app's account-overlay filter wiring is uniform across both objects.
  str("fcr_collision_account", "Account (SF id)", "customer", "fcr_collision_customer"),
  // Customer (one-hop join)
  str("customer_name", "Customer", "customer", "customer.sf_name"),
  str("customer_city", "Customer city", "customer", "customer.billing_city"),
  str("customer_state", "Customer state", "customer", "customer.billing_state"),
  str("progress_report_sender", "Progress report sender", "customer", "customer.progress_report_sender"),
];

export type TruckObjectOptions = {
  /** Object gate — may this principal report on trucks at all. Required (see file header). */
  capability: (p: Principal) => boolean;
  /** Detail-page hyperlink for tabular rows (app routing). */
  link?: { path: string; href: (id: string) => string };
  /** Optional per-run gate for `link` (e.g. a cutover flag). Absent ⇒ link always active. */
  linkEnabled?: () => boolean;
  /** Row-level owner column; null ⇒ shared data (v1 default). */
  ownerField?: string | null;
  /** Row-scope widening predicate (forward hook for per-owner objects). */
  seesAllCapability?: (p: Principal) => boolean;
};

/** Build the truck RegistryObject, injecting the app's gate + routing. */
export function truckObject(opts: TruckObjectOptions): RegistryObject {
  return {
    key: "truck",
    label: "Trucks",
    description: "Collision truck units. Everything on the dispatch board, reportable. Read-only.",
    table: "fcr_core.truck",
    // customer.sf_id is UNIQUE (customer_sf_id_key) → many-to-one, no row multiplication. The soft-delete/
    // test exclusion rides the ON clause so a deleted/test customer can't leak into or mis-bucket a report.
    join: { alias: "customer", sql: "LEFT JOIN fcr_core.customer customer ON truck.fcr_collision_customer = customer.sf_id AND customer.deleted_at IS NULL AND customer.is_test = false" },
    baseWhere: "truck.deleted_at IS NULL AND truck.is_test = false",
    capability: opts.capability,
    ownerField: opts.ownerField ?? null, // shared data — v1 admins are all-scope
    seesAllCapability: opts.seesAllCapability,
    link: opts.link,
    linkEnabled: opts.linkEnabled,
    fields: truckFields,
  };
}
