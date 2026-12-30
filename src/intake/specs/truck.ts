// Truck intake spec — CREATE + a simple pickup seed-status, matching what fcr-sales' truck
// intake does today (which just defaults status to "Awaiting Pickup Info"). The full truck
// status↔date engine is a DEFERRED slice: unlike trailers, the truck SF flow is not specced in
// the repo (it lives in the SF audit; SF behavior is a Robert arrow). We do NOT invent it —
// this seeds the initial status from the pickup arrangement and stamps status_date on a manual
// status change, nothing more. Columns verified against fcr-dispatch db/fcr_core.schema.sql.

import { today } from "../../reports/dates.js";
import { TRUCK_STATUS_ORDER } from "../../catalog/status-order.js";
import { isBlank, makeChanged, US_STATES, VIN_MAX_LENGTH, YES_NO } from "../coerce.js";
import type { EngineResult, FormField, IntakeSpec, TransitionClass, ValidationError } from "../types.js";

const CUSTOMER_DROP_OFF_MODE = "Customer Drop Off";
const PICKUP_MODES = ["Tow", "Drive", "Customer Drop Off", "Other"];
const SHOPS = ["Livingston", "Sparta"];
const SALES_TEAMS = ["Team A", "Team B", "Team C"];
// Truck Make — the SF Truck_Make__c RESTRICTED picklist. Membership VERIFIED byte-for-byte against the live org
// describe 2026-11-11 (active values: Freightliner, International, Peterbilt, Kenworth, Volvo, Mack, Other — SF
// orders Peterbilt before Kenworth; order here is cosmetic since the guard is a set-membership check). A write
// outside this set dead-letters at SF's picklist, so the form offers only these and validateTruck refuses an
// off-list CHANGED value (scoped like estimator_name — a legacy free-text make on an unrelated edit is left be).
const TRUCK_MAKES = ["Freightliner", "International", "Kenworth", "Volvo", "Peterbilt", "Mack", "Other"];

// The ACTIVE estimating personnel (SF Estimator_Name__c initials, NOT names). Exported as the single source of
// truth for the estimating assignment board's columns + the estimator_name restricted-picklist validation; it
// reverse-syncs to SF's Estimator_Name__c (fcr-dispatch TRUCK_EDIT_COLS, shipped fcr-estimating#18 S2 / #351).
// BH removed 2026-11-17 (Jordan: "BH can be removed from all of the estimating personnel now") — this drops BH
// as an ASSIGNABLE option on the board and refuses a NEW estimator_name='BH' write. It does NOT touch existing
// BH-assigned trucks: restrictedPicklistError is scoped to the CHANGED value, so a legacy 'BH' row is tolerated
// on an unrelated edit and simply shows in the board's "Unassigned / other" column (reassigning those is a
// business/data call, separate from this change). SF's picklist still contains BH, so a BH value can also still
// arrive via forward sync — we only stop OFFERING it in-app.
export const ESTIMATOR_NAMES = ["JR", "JS", "AR"];

// The truck statuses relevant at intake. The downstream pipeline statuses are intentionally NOT
// enumerated here (they belong to the deferred truck-flow slice, keyed off the SF audit); the
// status is engine-seeded on create and free to be set by a later, specced edit path.
const TRUCK_INTAKE_STATUSES = ["Awaiting Pickup Info", "Awaiting Pickup", "Customer Drop Off"];

// Estimate-information edit surface (epic fcr-estimating#60 S2): the labor-hour components + line count +
// both sales-$ figures coerce as numbers; the estimate dates coerce as dates. All verified updateable:true,
// calculated:false against the live FCR_Collision_Truck__c (2026-11-10), and each reverse-syncs Core→SF via
// fcr-dispatch TRUCK_EDIT_COLS. The sales-$ columns (total_sales / finalized_total_sales) are editable by the
// estimating department (they own the number) — visibility is opened to all estimating staff in the app layer
// (fcr-estimating resolvePrincipal), NOT here. The computed rollups total_estimated_hours / finalized_total_hours
// are NOT columns and are NOT editable (SF formula fields) — the UI edits the components; SF recomputes.
export const TRUCK_NUMERIC_COLS = new Set<string>([
  "body_hours", "body_s_hours", "frame_hours", "mechanical_hours", "refinish_hours",
  "finalized_body_hours", "finalized_frame_hours", "finalized_mechanical_hours",
  "finalized_refinish_hours", "total_billed_hours", "total_lines_on_estimate",
  "total_sales", "finalized_total_sales",
]);
export const TRUCK_DATE_COLS = new Set<string>([
  "notify_date", "status_date",
  "estimate_sent_date", "estimate_completed", "estimate_approved", "estimate_finalized",
  "revised_esimate_date",
  "actual_delivery_date",
  // Milestone date columns the reciprocal status engine reads (DATE_TO_STATUS) and stamps (STATUS_TO_DATE),
  // ported from FCR_Collision_Status_Flow (#667). Added here so updateUnit coerces + diffs them as calendar
  // dates (date-aware diffChanges) and so a derived stamp reverse-syncs field-scoped. All verified to exist on
  // fcr_core.truck as `date` columns (db/fcr_core.schema.sql). estimate_completed/estimate_approved were
  // already present above (estimate edit surface).
  "arrival_date", "awaiting_parts_date", "repair_start_date", "repair_completion_date",
  "driver_dispatched_date", "delivery_driver_dispatched", "delivery_date",
]);
// `rework` is a real boolean column edited via a Yes/No <select>; coerced to true/false/null (blank) so the
// value binds to the boolean column (mirrors TRAILER_BOOL_COLS). Added with the billing section (epic #28 B).
export const TRUCK_BOOL_COLS = new Set(["rework"]);

// The pickup-address columns, in one place: the create-time status seed (applyTruckStatusEngine) and the
// Awaiting-Pickup validation both key off "is any pickup-address field present". Shared so a column add/rename
// can't let the two drift apart.
const PICKUP_ADDR_FIELDS = ["pickup_street_address", "pickup_city", "pickup_state", "pickup_zip_code"];

export const TRUCK_FORM_FIELDS: FormField[] = [
  // Information
  { column: "sf_name", label: "Unit #", section: "information", input: "text" },
  { column: "fcr_collision_customer", label: "Account (SF id)", section: "information", input: "text" },
  { column: "fcr_collision_contacts", label: "Contact (SF id)", section: "information", input: "text" },
  { column: "status", label: "Status", section: "information", input: "select", options: ["", ...TRUCK_INTAKE_STATUSES] },
  { column: "vin", label: "VIN", section: "information", input: "text" },
  { column: "truck_make", label: "Make", section: "information", input: "select", options: ["", ...TRUCK_MAKES] },
  { column: "shop", label: "Shop", section: "information", input: "select", options: ["", ...SHOPS] },
  { column: "sales_team", label: "Sales Team", section: "information", input: "select", options: ["", ...SALES_TEAMS] },
  { column: "estimator_name", label: "Estimator", section: "information", input: "select", options: ["", ...ESTIMATOR_NAMES] },
  // Actual Delivery Date (Actual_Delivery_Date__c) — the date a unit was actually delivered / picked up by the
  // customer. Normally stamped by the dispatch driver-run completion write-back, but a CUSTOMER-PICKUP unit
  // never gets a driver run, so it must be settable in-app (fcr-estimating #133, Jordan 2026-12-02). Making it a
  // form field lets updateUnit write it and record it in dispatch_dirty_cols for a field-scoped Core→SF
  // reverse-sync. The field is already a DISPATCH_COLS.truck member in fcr-dispatch's reverse-sync, so once a
  // dirty col, it pushes Core→SF with no dispatch change; the integration user's FLS on Actual_Delivery_Date__c
  // is proven by the existing dispatch drivers/mark-delivered.ts flow that writes that same SF field today (NOT
  // the schedule write-back, which by design excludes it). Apps that don't want it on their generic edit grid
  // exclude it locally (as fcr-estimating does, surfacing it only via the dedicated Mark Delivered control).
  { column: "actual_delivery_date", label: "Actual Delivery Date", section: "information", input: "date" },
  // Incoming Transportation
  { column: "notify_date", label: "Notify Date", section: "incoming_transport", input: "date" },
  { column: "pickup_location_name", label: "Pickup Location", section: "incoming_transport", input: "text" },
  { column: "pickup_street_address", label: "Pickup Address", section: "incoming_transport", input: "text" },
  { column: "pickup_city", label: "Pickup City", section: "incoming_transport", input: "text" },
  { column: "pickup_state", label: "Pickup State", section: "incoming_transport", input: "select", options: ["", ...US_STATES] },
  { column: "pickup_zip_code", label: "Pickup ZIP", section: "incoming_transport", input: "text" },
  { column: "pickup_tow_drive", label: "Pickup Mode", section: "incoming_transport", input: "select", options: ["", ...PICKUP_MODES] },
  { column: "pickup_notes", label: "Pickup Notes", section: "incoming_transport", input: "textarea" },
  // Outgoing Transportation — the DELIVERY location (#537). Sales enters these on the record page; saving a
  // delivery address auto-moves a "Complete" truck to "Awaiting Delivery" (fcr-sales decideAwaitingDeliveryMove)
  // so dispatch can schedule it. These columns already reverse-sync Core→SF (dispatch TRUCK_EDIT_COLS). The
  // dispatch intake (+ New Unit) form excludes this section — delivery isn't known at pickup time.
  { column: "delivery_location_name", label: "Delivery Location", section: "outgoing_transport", input: "text" },
  { column: "delivery_street_address", label: "Delivery Address", section: "outgoing_transport", input: "text" },
  { column: "delivery_city", label: "Delivery City", section: "outgoing_transport", input: "text" },
  { column: "delivery_state", label: "Delivery State", section: "outgoing_transport", input: "select", options: ["", ...US_STATES] },
  { column: "delivery_zip_code", label: "Delivery ZIP", section: "outgoing_transport", input: "text" },
  { column: "delivery_tow_drive", label: "Delivery Mode", section: "outgoing_transport", input: "select", options: ["", ...PICKUP_MODES] },
  { column: "delivery_notes", label: "Delivery Notes", section: "outgoing_transport", input: "textarea" },
  // Invoice / Rework — SF-parity invoice numbers + the rework flag + rework notes, in the SF page-layout
  // sections. These reverse-sync Core→SF field-scoped via fcr-dispatch TRUCK_EDIT_COLS (invoice_1-4 + rework
  // added in #391; rework_notes added in the manager S2.1 slice → Rework_Notes__c); updateUnit records
  // whichever of them actually changed into dispatch_dirty_cols, so the push sends only the edited field.
  // invoice_* are free-text numbers; rework is a Yes/No boolean (coerced via TRUCK_BOOL_COLS); rework_notes is
  // free text. epic fcr-estimating#28 Slice B.
  { column: "invoice_1", label: "Invoice #1", section: "invoice", input: "text" },
  { column: "invoice_2", label: "Invoice #2", section: "invoice", input: "text" },
  { column: "invoice_3", label: "Invoice #3", section: "invoice", input: "text" },
  { column: "invoice_4", label: "Invoice #4", section: "invoice", input: "text" },
  // Customer-provided PO (SF PO__c → po, varchar(35)). A WRITABLE form field so updateUnit applies it + records
  // it in dispatch_dirty_cols; po is already in the dispatch truck field-scoped reverse set, so an app edit
  // reverse-syncs to SF PO__c. Distinct from the accounting-owned invoice numbers (Billy/sales request, PO is
  // customer-captured). Lives in the shared spec; each app's edit UI decides whether to render it.
  { column: "po", label: "PO #", section: "invoice", input: "text" },
  // epic fcr-sales#86 S2 — cross-app notes the sales record page APPENDS to. invoice_notes (→ manager) and
  // dispatch_notes (→ dispatch) are already fcr_core.truck columns mapped Core→SF in the dispatch reverse-sync
  // (invoice_notes in TRUCK_EDIT_COLS → Invoice_Notes__c; dispatch_notes in DISPATCH_COLS → Dispatch_Notes__c).
  // They were NOT writable form fields, so updateUnit silently dropped them; adding them here lets the ONE shared
  // write path set + dirty them (sales appends via updateUnit like the approval note). Sections are deliberately
  // OUTSIDE estimating's {estimate,finalized} edit gate (estimate-cols.ts), so no other app's form changes.
  { column: "invoice_notes", label: "Invoice Notes", section: "invoice", input: "textarea" },
  { column: "dispatch_notes", label: "Dispatch Notes", section: "information", input: "textarea" },
  // Status notes — free-text status narrative, for truck/trailer parity (trailers already had status_notes;
  // Billy/collision request, 2026-12-30). NEW app-owned fcr_core.truck column; deliberately NOT in the dispatch
  // truck reverse-sync set, so it stays app-only (no SF counterpart) — the right side of the SF cutover. Writable
  // here so the one shared updateUnit path can set it across every app's edit form.
  { column: "status_notes", label: "Status Notes", section: "information", input: "textarea" },
  { column: "rework", label: "Rework?", section: "rework", input: "select", options: ["", ...YES_NO] },
  { column: "rework_notes", label: "Rework Notes", section: "rework", input: "textarea" },

  // Estimate Information (epic fcr-estimating#60 S2) — the estimating department's day-to-day edit surface.
  // Dates + per-area labor hours + line count + estimate notes + Total Sales. total_sales is editable by the
  // estimating staff who own the figure (money visibility is opened app-side, not gated here). The computed
  // rollup total_estimated_hours is NOT here — it is a SF formula (sum of the components), recomputed by SF.
  { column: "estimate_sent_date", label: "Estimate Sent", section: "estimate", input: "date" },
  { column: "estimate_completed", label: "Estimate Completed", section: "estimate", input: "date" },
  { column: "estimate_approved", label: "Estimate Approved", section: "estimate", input: "date" },
  { column: "estimate_finalized", label: "Estimate Finalized", section: "estimate", input: "date" },
  { column: "body_hours", label: "Body Hours", section: "estimate", input: "number" },
  { column: "body_s_hours", label: "Body-S Hours", section: "estimate", input: "number" },
  { column: "frame_hours", label: "Frame Hours", section: "estimate", input: "number" },
  { column: "mechanical_hours", label: "Mechanical Hours", section: "estimate", input: "number" },
  { column: "refinish_hours", label: "Refinish Hours", section: "estimate", input: "number" },
  { column: "total_lines_on_estimate", label: "Lines on Estimate", section: "estimate", input: "number" },
  { column: "estimate_notes", label: "Estimate Notes", section: "estimate", input: "textarea" },
  { column: "revised_esimate_date", label: "Revised Estimate Date", section: "estimate", input: "date" },
  { column: "revised_estimate_notes", label: "Revised Estimate Notes", section: "estimate", input: "textarea" },
  // Tires + License Tag — SF Tires__c / License_Tag__c Yes/No picklists (Jordan, 2026-11-11 batch; License Tag
  // the deferred follow-on, est #74). fcr_core.license_tag already exists and License_Tag__c → license_tag is
  // already mapped in the dispatch sync-targets (forward-syncs today); this slice surfaces + edits it and adds the
  // reverse-sync edit push. License_Tag__c verified vs the live org 2026-11-12: restricted picklist ["Yes","No"],
  // updateable, calculated=false — identical to Tires__c, so no dead-letter risk.
  { column: "tires", label: "Tires", section: "estimate", input: "select", options: ["", ...YES_NO] },
  { column: "license_tag", label: "License Tag", section: "estimate", input: "select", options: ["", ...YES_NO] },
  { column: "total_sales", label: "Total Sales", section: "estimate", input: "number" },

  // Finalized Estimate Information (epic fcr-estimating#60 S2) — finalized per-area hours + billed hours +
  // Finalized Total Sales. finalized_total_hours (rollup) is omitted for the same reason as total_estimated_hours.
  { column: "finalized_body_hours", label: "Finalized Body Hours", section: "finalized", input: "number" },
  { column: "finalized_frame_hours", label: "Finalized Frame Hours", section: "finalized", input: "number" },
  { column: "finalized_mechanical_hours", label: "Finalized Mechanical Hours", section: "finalized", input: "number" },
  { column: "finalized_refinish_hours", label: "Finalized Refinish Hours", section: "finalized", input: "number" },
  { column: "total_billed_hours", label: "Total Billed Hours", section: "finalized", input: "number" },
  { column: "finalized_total_sales", label: "Finalized Total Sales", section: "finalized", input: "number" },
];

// ── Status↔date reciprocal engine (#667) ──────────────────────────────────────────
// Ported from FCR_Collision_Status_Flow's decStatus_Decision. The status+date pairings are copied verbatim
// from Salesforce's own (now-deactivated) status+date validation rules, cross-checked against the alert
// config's dateSet/statusReached pairs (src/lib/alerts/config/truck.ts in fcr-dispatch). ⚠ This set adds
// `Awaiting Approval ↔ estimate_completed` which the original #667 scope table omitted — it IS a real pair
// (SF VR `Awaiting_Approval_Status_Complete_Date` + alert `FCR_Collision_Estimate_Completed`). Pairs trucks
// have that trailers don't key off different column names (truck `estimate_completed`/`estimate_approved`,
// `driver_dispatched_date`/`delivery_driver_dispatched`), so this is a distinct table, not a shared one.
//
// ⚠ ACTIVATION — OFF BY DEFAULT. Both directions are gated behind `opts.reciprocal` (see the DARK BY DEFAULT
// note in applyTruckStatusEngine below): with it off, a bare repin is behavior-neutral — a manual status
// change stamps status_date only. When a consuming app turns it ON (its per-app *_LIVE flag, after a CoW
// drive), the two directions have different REACH:
//   • STATUS→DATE (set a status → stamp its paired milestone date) covers all 9 pairs, because `status` is a
//     form field so a status change reaches the engine and the paired date is written via `derived`.
//   • DATE→STATUS (set a milestone date → advance the status) only fires for a date that reaches the engine's
//     `edits`, i.e. a TRUCK_FORM_FIELDS member — today ONLY estimate_completed + estimate_approved. The other
//     7 columns are in TRUCK_DATE_COLS (so updateUnit coerces/diffs + field-scoped reverse-syncs them) but are
//     NOT yet editable form fields, so `parseEdits` never delivers them and their advance stays DORMANT until
//     the per-app repin slice adds them to the truck edit surface (with the #667 confirm UI). The 9-pair table
//     is the full, intentional spec for that slice.
const TRUCK_DATE_TO_STATUS: { field: string; status: string }[] = [
  { field: "arrival_date", status: "Estimating" },
  { field: "estimate_completed", status: "Awaiting Approval" },
  { field: "estimate_approved", status: "Approved" },
  { field: "awaiting_parts_date", status: "Awaiting Parts" },
  { field: "repair_start_date", status: "Repair in Progress" },
  { field: "repair_completion_date", status: "Complete" },
  { field: "driver_dispatched_date", status: "Pickup (Dispatch)" },
  { field: "delivery_driver_dispatched", status: "Delivery (Dispatch)" },
  { field: "delivery_date", status: "Delivered" },
];
const TRUCK_STATUS_TO_DATE: Record<string, string> = {
  Estimating: "arrival_date",
  "Awaiting Approval": "estimate_completed",
  Approved: "estimate_approved",
  "Awaiting Parts": "awaiting_parts_date",
  "Repair in Progress": "repair_start_date",
  Complete: "repair_completion_date",
  "Pickup (Dispatch)": "driver_dispatched_date",
  "Delivery (Dispatch)": "delivery_driver_dispatched",
  Delivered: "delivery_date",
};

/** Rank for the ADVANCE / resolution logic: index in TRUCK_STATUS_ORDER (the full SF picklist, incl. the
 *  legacy value + the off-ramps); -1 for unknown. Used to pick the highest-ranked first-time milestone date
 *  and to gate a date-driven advance to forward-only. (Classification uses `ladderRank` below, not this.) */
function rank(s: unknown): number {
  return typeof s === "string" ? TRUCK_STATUS_ORDER.indexOf(s) : -1;
}

// Classification ladder (#667 review) — the LINEAR forward pipeline only, distinct from `rank`.
// TRUCK_STATUS_ORDER is a DISPLAY/sort list: it wedges the legacy "Photo Estimate - Awaiting Approval"
// between Awaiting Approval and Approved (so the routine Awaiting Approval → Approved move would misread as
// "skip"), and tails a run of terminal off-ramps. Stripping both yields a ladder where adjacency = real
// workflow progression. A status NOT on the ladder (an off-ramp like Hold/REWORK/Total Loss, or the legacy
// value) is unranked, so a move into or out of it classifies as "none" (no confirm prompt) — deliberate
// off-ramps aren't "out of order". The friction threshold can still be tuned here when the confirm-popup UI
// slice lands + Amanda sees it live, without touching the write path.
const TRUCK_OFF_RAMP = new Set<string>([
  "Photo Estimate - Awaiting Approval", // legacy — on old records, absent from the active picklist
  "Hold", "Awaiting TL Confirmation", "LEGAL HOLD", "Total Loss", "Donor",
  "Sold - Total Loss", "No Repair", "REWORK", "FCR OWNED",
]);
const TRUCK_PIPELINE_LADDER: string[] = TRUCK_STATUS_ORDER.filter((s) => !TRUCK_OFF_RAMP.has(s));
function ladderRank(s: unknown): number {
  return typeof s === "string" ? TRUCK_PIPELINE_LADDER.indexOf(s) : -1;
}

/** Classify a status move for the #667 confirm-popup gate (the engine never BLOCKS — the client confirms a
 *  backwards|skip move and the server re-checks an "I confirm" flag). Ranks against TRUCK_PIPELINE_LADDER
 *  (the linear pipeline; legacy + off-ramps excluded), so adjacency is real progression: "normal" = forward
 *  by one ladder step; "skip" = forward past intermediate stages; "backwards" = to an earlier stage; "none"
 *  = no change, or either status is off-ladder (off-ramp/legacy — unclassifiable, so no prompt). */
export function classifyTruckTransition(from: string | null | undefined, to: string | null | undefined): TransitionClass {
  if (!from || !to || from === to) return "none";
  const rf = ladderRank(from);
  const rt = ladderRank(to);
  if (rf === -1 || rt === -1) return "none";
  if (rt < rf) return "backwards";
  if (rt > rf + 1) return "skip";
  return "normal";
}

/** Truck status engine. CREATE: seed status from the pickup arrangement (Customer Drop Off mode → "Customer
 *  Drop Off"; a pickup address → "Awaiting Pickup"; else "Awaiting Pickup Info"), set notify_date +
 *  status_date to today if blank. UPDATE (#667): RECIPROCAL — a first-time milestone date advances the status
 *  to its paired value (highest-ranked such date wins, forward only), and a manual status change stamps its
 *  paired milestone date (if blank) + status_date. Real-change-only: a no-op re-save derives nothing. The
 *  net move is classified (transition) for the confirm gate. No emails (truck alerts run via the #229
 *  reconcile-scan engine, not this write path). */
export function applyTruckStatusEngine(
  before: Record<string, unknown>,
  edits: Record<string, unknown>,
  opts: { isNew?: boolean; today?: string; reciprocal?: boolean } = {},
): EngineResult {
  const todayStr = opts.today ?? today();
  const eff = (field: string): unknown => (field in edits ? edits[field] : before[field]);
  const derived: Record<string, unknown> = {};
  const fromStatus = (before.status as string | null) ?? null;

  const setStatus = (status: string, statusDate: string) => {
    derived.status = status;
    derived.status_date = statusDate;
  };

  if (opts.isNew) {
    const mode = eff("pickup_tow_drive");
    const hasPickupAddr = PICKUP_ADDR_FIELDS.some((f) => !isBlank(eff(f)));
    let initial: string;
    if (mode === CUSTOMER_DROP_OFF_MODE) initial = "Customer Drop Off";
    else if (hasPickupAddr) initial = "Awaiting Pickup";
    else initial = "Awaiting Pickup Info";
    // Only seed the status when the user didn't pick one explicitly.
    if (isBlank(eff("status"))) derived.status = initial;
    if (isBlank(eff("notify_date"))) derived.notify_date = todayStr;
    derived.status_date = todayStr;
    return {
      derived,
      statusChanged: true,
      fromStatus,
      toStatus: (derived.status as string) ?? (eff("status") as string) ?? initial,
      emails: [],
      transition: "none",
    };
  }

  // The manual status change (to a different, non-blank value) — detected ONCE here and reused by BOTH the
  // dark and the reciprocal paths below, so the two branches can never disagree on what counts as a manual move.
  const manual =
    "status" in edits && !isBlank(edits.status) && edits.status !== fromStatus ? (edits.status as string) : null;

  // ⚠ DARK BY DEFAULT (Van 2026-12-23: "I don't want any of this to go live yet"). The #667 reciprocity is
  // OFF unless the consuming app opts in via opts.reciprocal — threaded from a per-app *_LIVE flag through
  // updateUnit. Off reproduces the PRE-#667 edit behavior EXACTLY: a manual status change stamps status_date
  // only, with NO date↔status reciprocity and NO paired-date stamping. So a bare repin to this @fcr/core
  // version is behavior-neutral for trucks; each app flips its flag only after its own CoW runtime drive.
  if (!opts.reciprocal) {
    if (manual) derived.status_date = todayStr;
    return {
      derived,
      statusChanged: !!manual,
      fromStatus,
      toStatus: manual ?? fromStatus,
      emails: [],
      transition: "none",
    };
  }

  // Date → status: a milestone date set for the FIRST time (blank → value) advances the status to its paired
  // value. The highest-ranked such date wins (several milestones in one submit), and only FORWARD (a date can
  // never pull the status to an earlier stage). Mirrors applyTrailerStatusEngine.
  let advanced: { status: string; date: string } | null = null;
  for (const { field, status } of TRUCK_DATE_TO_STATUS) {
    if (!isBlank(edits[field]) && isBlank(before[field])) {
      if (!advanced || rank(status) > rank(advanced.status)) advanced = { status, date: String(edits[field]) };
    }
  }
  // A first-time milestone date advances the status ONLY when it moves FORWARD and out-ranks (or ties) any
  // manual pick. Otherwise fall through to the manual branch — the write path merges `edits.status` either
  // way, so a backwards/lateral manual move happens regardless; the engine must OWN it (stamp status_date +
  // the paired date, and let the transition classify it), not leave `derived` empty so the move persists
  // silently with a "none" classification + stale status_date (#667 / PR #94 review).
  const dateAdvances =
    !!advanced && (!manual || rank(advanced.status) >= rank(manual)) && rank(advanced.status) > rank(fromStatus);
  if (dateAdvances && advanced) {
    setStatus(advanced.status, advanced.date);
  } else if (manual) {
    setStatus(manual, todayStr);
    const dateField = TRUCK_STATUS_TO_DATE[manual];
    if (dateField && isBlank(eff(dateField))) derived[dateField] = todayStr;
  }

  // Report against the EFFECTIVE final status that will actually persist: derived.status wins the write
  // path's `{ ...edits, ...derived }` merge; else the raw manual edit; else unchanged. Classifying off
  // `derived.status` alone let a manual move the date-branch declined read as "none" and slip the confirm gate.
  const finalStatus = (derived.status as string | undefined) ?? manual ?? fromStatus;
  return {
    derived,
    statusChanged: finalStatus !== fromStatus,
    fromStatus,
    toStatus: finalStatus ?? null,
    emails: [],
    transition: classifyTruckTransition(fromStatus, finalStatus),
  };
}

// A changed-scoped restricted-picklist guard, shared by the estimator_name / truck_make / tires rules so the
// scoping can't drift between copies (and the next restricted field — License Tag — is one row, not a 4th copy).
// Returns an error only when the edit CHANGED `field` to a non-blank value outside `allowed`; blank is a clear.
function restrictedPicklistError(
  state: Record<string, unknown>,
  changed: (cols: string[]) => boolean,
  field: string,
  label: string,
  allowed: string[],
): ValidationError | null {
  const v = state[field];
  if (changed([field]) && typeof v === "string" && !isBlank(v) && !allowed.includes(v)) {
    return { field, message: `${label} must be one of: ${allowed.join(", ")}.` };
  }
  return null;
}

export function validateTruck(
  state: Record<string, unknown>,
  opts: { isNew?: boolean; before?: Record<string, unknown> } = {},
): ValidationError[] {
  const errors: ValidationError[] = [];
  const status = state.status;

  // Scope each merged-before-image rule to the fields the edit CHANGED (see makeChanged). Used by the
  // estimator_name and Awaiting-Pickup rules below.
  const changed = makeChanged(state, opts.before);

  // VIN fits the fcr_core.truck.vin column (varchar 17) — reject over-length as a friendly error
  // rather than letting the INSERT overflow and 500.
  if (typeof state.vin === "string" && state.vin.trim().length > VIN_MAX_LENGTH) {
    errors.push({ field: "vin", message: `VIN must be ${VIN_MAX_LENGTH} characters or fewer.` });
  }

  // estimator_name / truck_make / tires / license_tag each target an SF RESTRICTED picklist (Estimator_Name__c,
  // Truck_Make__c, and Tires__c / License_Tag__c which are Yes/No picklists — all verified against the live org
  // 2026-11-11/12), so an off-domain write dead-letters at SF. estimator_name + truck_make are already in
  // fcr-dispatch's field-scoped edit-push set (TRUCK_EDIT_COLS.truck); tires + license_tag join it in the paired
  // dispatch change (their reverse-sync is why
  // the restriction matters, even though an edit only pushes once that map lands — the create path pushes now).
  // restrictedPicklistError refuses a value outside the set — but ONLY when the edit CHANGED it (updateUnit
  // validates the MERGED before-image, and
  // legacy rows hold out-of-domain values the old SF allowed — full names like "Jordan", free-text makes — with
  // no DB backstop since these are plain text columns; validating unconditionally would freeze edits to
  // unrelated fields on such a row). On create (no before) every value is "changed".
  //
  // ⚠ This only stops the validation from BLOCKING an edit — it does NOT by itself PRESERVE a legacy value. A
  // restricted <select> whose stored value isn't an option renders blank, and an unrelated save then submits ""
  // → the column is nulled (blank is a legitimate clear, indistinguishable here from a real clear). Preserving a
  // legacy value is the CONSUMING FORM's job: it must render the current value as a selectable option so it is
  // re-submitted unchanged (fcr-estimating's TruckForm does this). See the coerce round-trip test for the contract.
  for (const e of [
    restrictedPicklistError(state, changed, "estimator_name", "Estimator", ESTIMATOR_NAMES),
    restrictedPicklistError(state, changed, "truck_make", "Make", TRUCK_MAKES),
    restrictedPicklistError(state, changed, "tires", "Tires", YES_NO),
    restrictedPicklistError(state, changed, "license_tag", "License Tag", YES_NO),
  ]) {
    if (e) errors.push(e);
  }

  // Awaiting-Pickup requires a pickup address (or a customer drop-off). ⚠ Scope this to an edit that actually
  // TOUCHES the coupling — status, pickup mode, or an address field — mirroring the estimator_name rule above.
  // updateUnit validates the MERGED before-image, and legacy "Awaiting Pickup" rows can carry no stored address,
  // so without this guard an edit to an unrelated field (e.g. an invoice number or the rework flag) on such a row
  // is frozen with no way to satisfy it. On create (no before) every field is "changed".
  if (
    changed(["status", "pickup_tow_drive", ...PICKUP_ADDR_FIELDS]) &&
    status === "Awaiting Pickup" &&
    state.pickup_tow_drive !== CUSTOMER_DROP_OFF_MODE &&
    PICKUP_ADDR_FIELDS.every((f) => isBlank(state[f]))
  ) {
    errors.push({ field: "pickup_street_address", message: "Status can not be Awaiting Pickup unless there is a pickup address or this is a customer drop off." });
  }
  if (opts.isNew) {
    if (isBlank(state.fcr_collision_customer)) {
      errors.push({ field: "fcr_collision_customer", message: "FCR Collision Account is a required field. Please select the Account." });
    }
    if (isBlank(state.fcr_collision_contacts)) {
      errors.push({ field: "fcr_collision_contacts", message: "FCR Collision Contact is a required field. Please select the Contact." });
    }
  }
  return errors;
}

export const truckSpec: IntakeSpec = {
  unitType: "truck",
  table: "truck",
  formFields: TRUCK_FORM_FIELDS,
  numericCols: TRUCK_NUMERIC_COLS,
  dateCols: TRUCK_DATE_COLS,
  boolCols: TRUCK_BOOL_COLS,
  references: [
    { column: "fcr_collision_customer", table: "customer", label: "FCR Collision Account" },
    { column: "fcr_collision_contacts", table: "unit_contact", label: "FCR Collision Contact" },
  ],
  vinColumn: "vin",
  nameColumn: "sf_name",
  customerRefColumn: "fcr_collision_customer",
  contactRefColumn: "fcr_collision_contacts",
  engine: applyTruckStatusEngine,
  validate: validateTruck,
};
