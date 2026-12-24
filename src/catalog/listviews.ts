// Salesforce-style List Views (#107 Slice 1 — lifted verbatim from fcr-dispatch's lib/reports/listviews).
//
// A "list view" is a saved, filtered, SORTABLE record table. This is the FCR mirror: each view runs a
// PREDEFINED report definition through the existing reports engine (registry → runner → parameterized SQL).
// Salesforce does NOT persist sort in ListView metadata, so the default sort here is ours; the surface lets
// the user re-sort by clicking a column header.
//
// STATUS is a user-selectable DROPDOWN, not one view per status: a status-selectable view shows "All active"
// by default (excludes the object's terminal statuses) and lets the user narrow to any single SF status via
// a `?status=` dropdown. So trucks are 3 views (All + per-shop Livingston/Sparta), trailers 1 (+ the WIP
// composite) — instead of ~45 per-status buttons.
//
// PURE module — types + data only, no server imports — safe in a client or server bundle. Field references
// are registry KEYS (validated by validateDefinition against the viewer's permission-filtered field set
// before any query runs); this catalog never touches SQL.

import type { ReportDefinition, ReportFilter, ReportSort } from "../reports/definition.js";
// Status dropdown options = the canonical pipeline-order arrays (single source of truth, also the sort rank).
import { TRAILER_STATUS_ORDER as TRAILER_STATUSES, TRUCK_STATUS_ORDER as TRUCK_STATUSES, DONOR_STATUS_LABEL_ORDER } from "./status-order.js";

// customer + contact are list-view objects over the SHARED fcr_core.customer / unit_contact tables (epic
// #645). They have no entries in LIST_VIEWS (apps build their customer/contact list definitions directly via
// their per-app view helpers — Cash/Inactive/alpha are app policy), so listViewsForObject("customer") is []
// by design; adding them to the union lets buildViewerListDef + the shared columns-action accept them without
// the `as unknown as ListView` cast each app used before.
export type ListViewObject = "truck" | "trailer" | "donor" | "backorder_part" | "customer" | "contact";
export type ListViewGroup = "overview" | "location";

/** A user-selectable status dropdown on a view: `options` are the individual statuses (the full SF
 *  picklist), `activeExcludes` are the terminal statuses hidden in the default "All active" mode. */
export type StatusSelect = { options: string[]; activeExcludes: string[] };

export type ListView = {
  slug: string; // URL segment, unique within an object
  object: ListViewObject;
  label: string;
  group: ListViewGroup;
  description?: string;
  columns: string[]; // registry field keys, in display order
  defaultSort: ReportSort; // must reference a column above (validator enforces sort ∈ columns)
  // A status-selectable view: a dropdown narrows to one status; default is "All active".
  statusSelect?: StatusSelect;
  // An extra always-applied filter (e.g. shop = Livingston), AND'd with the status filter.
  locationFilter?: ReportFilter;
  // A fully-static view (e.g. WIP) — used only when statusSelect is absent.
  filters?: ReportFilter[];
  filterLogic?: string | null;
};

// ── Filter helpers ───────────────────────────────────────────────────────────────────────────────
const eq = (field: string, value: string): ReportFilter => ({ field, op: "eq", value });
const neq = (field: string, value: string): ReportFilter => ({ field, op: "neq", value });
const gte = (field: string, value: string): ReportFilter => ({ field, op: "gte", value });
const isNull = (field: string): ReportFilter => ({ field, op: "isNull" });
const notNull = (field: string): ReportFilter => ({ field, op: "notNull" });
const sort = (field: string, dir: "asc" | "desc" = "asc"): ReportSort => ({ field, dir });

// "status ∈ {values}" expressed as OR'd eq()s — the engine has NO `in` operator (OPERATORS_BY_TYPE omits
// it, inert until a multi-select control lands), so the status-select active mode and these preset views
// all build set-membership from eq + OR. Returns the filters plus a "(1 OR 2 …)" logic fragment; `start`
// is the 1-based index of the first of these filters in the final filter array.
function statusOneOf(values: string[], start = 1): { filters: ReportFilter[]; logic: string } {
  return { filters: values.map((v) => eq("status", v)), logic: `(${values.map((_, i) => String(start + i)).join(" OR ")})` };
}

// "status ∉ {values}" as AND'd neq()s (no `in`/`not in` operator — the mirror of statusOneOf). `start` is the
// 1-based index of the first of these in the final filter array; returns the filters + "(a AND b …)" logic.
// A NULL status fails `status <> 'X'` (NULL), so a null-status row is EXCLUDED — intended for these action
// queues (a status-less trailer is a data anomaly, not a repair in flight).
function statusNoneOf(values: string[], start = 1): { filters: ReportFilter[]; logic: string } {
  return { filters: values.map((v) => neq("status", v)), logic: `(${values.map((_, i) => String(start + i)).join(" AND ")})` };
}

// Terminal statuses excluded by the default "All active" mode.
const TRUCK_TERMINAL = ["Delivered", "Total Loss", "Donor", "Sold - Total Loss", "No Repair"];
const TRAILER_TERMINAL = ["Delivered", "Total Loss", "Do Not Repair", "Scrap"];
// What the trailer "active" views hide by default = the terminal/closed statuses PLUS on-hold (Hold / LEGAL
// HOLD). A trailer on hold is paused, not actively being worked, so it isn't "active" — Van 2026-12-23, after
// the "Active Trailers" report fix. This matches UNITS_ALL_ACTIVE_EXCLUDE.trailer exactly (the /units "All
// Active" chip already hid Holds); the ops "trailers" view now agrees. TRAILER_TERMINAL stays Holds-free — a
// Hold is NOT closed (the Closed group/view must not swallow it; the Holds group owns it).
const TRAILER_ACTIVE_EXCLUDE = [...TRAILER_TERMINAL, "Hold", "LEGAL HOLD"];
// Terminal statuses that may still need a final invoice — the "To Invoice" inclusion set. Deliberately
// EXCLUDES Scrap: a scrapped trailer is a hard dead-end with no invoice coming, and Scrap is hidden from
// reports/views by design (epic fcr-trailers#120 S2). (Scrap stays in TRAILER_TERMINAL above so it's excluded
// from the active views; this is the inclusion counterpart that must not surface it.)
const TRAILER_TO_INVOICE = TRAILER_TERMINAL.filter((s) => s !== "Scrap");

// (TRUCK_STATUSES / TRAILER_STATUSES — the SF Status__c picklists in pipeline order — now live in
// status-order.ts and are imported above, so the dropdown options and the status sort rank share one array.)

const TRUCK_COLS = ["sf_name", "vin", "status", "shop", "pickup_tow_drive", "delivery_tow_drive", "notify_date", "arrival_date", "repair_goal", "customer_name", "contacts", "invoice_1"];
// Truck "Repair Pipeline" columns (parity with TRAILER_PIPELINE_COLS, adapted to the truck schema: truck has
// no `type`/`team`, so shop + team_leader stand in). Requires the computed day-count fields (truck.ts).
const TRUCK_PIPELINE_COLS = ["sf_name", "customer_name", "status", "days_in_status", "shop", "team_leader", "invoice_1", "days_past_due"];
// Truck "Waiting on Parts" columns — the parts-team orientation (fcr-parts). Leads with the open-part count,
// then the SF truck-level parts signals (info / ETA / awaiting-since) so Fred sees why a truck is held.
const TRUCK_PARTS_COLS = ["sf_name", "status", "open_backorder_parts", "shop", "parts_information", "parts_eta_date", "awaiting_parts_date", "customer_name"];
// Truck WIP columns (truck has no completetion_percentage/labor column; show shop + the repair-stage dates).
const TRUCK_WIP_COLS = ["sf_name", "vin", "notify_date", "status", "shop", "repair_start_date", "repair_completion_date", "invoice_date"];
// Truck pre-repair scheduling queue (mirrors the trailer scheduling preset, adapted to the truck picklist —
// truck has "Awaiting Repair Start", not trailer's "Parts Received").
const TRUCK_SCHEDULING_STATUSES = ["Approved", "Awaiting Parts", "Awaiting Repair Start"];
// The fcr-trailers "Repair Pipeline" columns (parity with the old bespoke TrailerTable): unit, customer,
// status, days-in-status, type, team, invoice #, days-past-due. Requires the computed day-count fields.
const TRAILER_PIPELINE_COLS = ["sf_name", "customer_name", "status", "days_in_status", "type", "team", "pickup_mode", "delivery_mode", "invoice_1", "days_past_due"];
// "Past Due" columns (Matt 2026-10-21: repair-overdue, not AR aging) — swap invoice #/days-past-due for the
// repair goal + days-past-goal so the row shows WHY it's overdue.
const TRAILER_PAST_DUE_COLS = ["sf_name", "customer_name", "status", "days_in_status", "type", "team", "repair_goal", "days_past_goal"];
// Statuses at/after "Repair Complete" — a trailer here is "past the repair process" (Matt 2026-10-21), so it's
// excluded from the pre-repair Scheduling queue and the repair-overdue Past Due view.
const TRAILER_POST_REPAIR = [
  "Repair Complete", "Awaiting Delivery Info", "Awaiting Delivery", "Awaiting Customer Pickup",
  "Delivery Dispatch", "Delivered", "Total Loss", "Do Not Repair", "REWORK", "Scrap",
];
// Built ONCE and reused by both views below (Scheduling + Past Due). Both place these status-excludes after
// exactly TWO fixed filters, so they start at 1-based filter index 3 — keep that invariant if you add a fixed
// filter to either view. (Avoids re-evaluating statusNoneOf twice per view for .filters and .logic.)
const TRAILER_POST_REPAIR_EXCL = statusNoneOf(TRAILER_POST_REPAIR, 3);

// ── WIP (work in progress) ─────────────────────────────────────────────────────────────────────────
// WIP = open work NOT yet invoiced. A unit is WIP when it has no invoice date AND its status is neither a
// dead-end (total loss family / do-not-repair / on hold) NOR a pre-arrival pickup stage (not yet in the shop).
// A DELIVERED-but-not-invoiced unit STAYS — the repair is done but billing is still pending, so it's still
// work in flight from the shop's standpoint. The old definition gated on `repair_start_date IS NOT NULL` and
// only excluded "Total Loss", which wrongly swept in every delivered/completed-but-uninvoiced unit and dropped
// pre-repair rows that belong (Awaiting Approval / Estimating). Van 2026-12-21 (fcr-sales): confirmed the exact
// exclusion set below against the live Status__c distribution. A null status is excluded (neq vs NULL = false).
// Pre-arrival (not yet in the shop), common to both objects; each adds its OWN dispatch-pickup label — the truck
// picklist uses "Pickup (Dispatch)", the trailer picklist uses "Dispatch (Pickup)" (verified in status-order.ts).
const PRE_ARRIVAL_EXCLUDE = ["Awaiting Pickup Info", "Awaiting Pickup", "Customer Drop Off"];
export const TRUCK_WIP_EXCLUDE = [
  "Total Loss", "Sold - Total Loss", "Awaiting TL Confirmation", "Donor", // total-loss family (no invoice coming)
  "Hold", "LEGAL HOLD",                                                   // on hold
  "No Repair",                                                            // no work will be done
  ...PRE_ARRIVAL_EXCLUDE, "Pickup (Dispatch)",                            // pre-arrival (truck's dispatch-pickup label)
];
export const TRAILER_WIP_EXCLUDE = [
  "Total Loss", "Do Not Repair", "Scrap",                                 // dead-end (trailer picklist; Scrap #120 S2)
  "Hold", "LEGAL HOLD",                                                   // on hold
  ...PRE_ARRIVAL_EXCLUDE, "Dispatch (Pickup)",                            // pre-arrival (trailer's dispatch-pickup label)
];
// Excludes start at 1-based filter index 2 (after the single fixed `invoice_date IS NULL` leaf). Built once.
const TRUCK_WIP_EXCL = statusNoneOf(TRUCK_WIP_EXCLUDE, 2);
const TRAILER_WIP_EXCL = statusNoneOf(TRAILER_WIP_EXCLUDE, 2);

// ── The catalog ───────────────────────────────────────────────────────────────────────────────────

const TRUCK_VIEWS: ListView[] = [
  {
    slug: "all",
    object: "truck",
    label: "All Trucks",
    group: "overview",
    description: "Every active truck. Pick a status to narrow (any status, including delivered / total loss).",
    columns: TRUCK_COLS,
    defaultSort: sort("notify_date", "desc"),
    statusSelect: { options: TRUCK_STATUSES, activeExcludes: TRUCK_TERMINAL },
  },
  {
    slug: "livingston",
    object: "truck",
    label: "Livingston",
    group: "location",
    description: "Livingston-shop trucks. Pick a status to narrow.",
    columns: TRUCK_COLS,
    defaultSort: sort("notify_date", "desc"),
    statusSelect: { options: TRUCK_STATUSES, activeExcludes: TRUCK_TERMINAL },
    locationFilter: eq("shop", "Livingston"),
  },
  {
    slug: "sparta",
    object: "truck",
    label: "Sparta",
    group: "location",
    description: "Sparta-shop trucks. Pick a status to narrow.",
    columns: TRUCK_COLS,
    defaultSort: sort("notify_date", "desc"),
    statusSelect: { options: TRUCK_STATUSES, activeExcludes: TRUCK_TERMINAL },
    locationFilter: eq("shop", "Sparta"),
  },
  // ── Repair-pipeline views (parity with the trailer pipeline; added for the fcr-estimating /trucks surface,
  // fcr-shared#28). Use TRUCK_PIPELINE_COLS + the computed day-counts. Additive to the catalog — the three
  // views above are untouched. Isolation from existing consumers (e.g. dispatch's /list) comes from the
  // immutable-SHA tarball pin, NOT from additivity: a consumer that repins @fcr/core to >=0.24.0 inherits
  // these four truck views too (same way dispatch already renders the trailer pipeline views).
  {
    slug: "scheduling",
    object: "truck",
    label: "Scheduling",
    group: "overview",
    description: "Approved, awaiting parts, or awaiting repair start — the pre-repair scheduling queue.",
    columns: TRUCK_PIPELINE_COLS,
    defaultSort: sort("days_in_status", "desc"),
    filters: statusOneOf(TRUCK_SCHEDULING_STATUSES).filters,
    filterLogic: statusOneOf(TRUCK_SCHEDULING_STATUSES).logic,
  },
  {
    slug: "wip",
    object: "truck",
    label: "WIP",
    group: "overview",
    description: "Open trucks not yet invoiced — excludes total loss, on-hold, no-repair and pre-arrival (pickup) units. Delivered-but-not-invoiced stays.",
    columns: TRUCK_WIP_COLS,
    defaultSort: sort("status", "asc"),
    filters: [isNull("invoice_date"), ...TRUCK_WIP_EXCL.filters],
    filterLogic: `1 AND ${TRUCK_WIP_EXCL.logic}`,
  },
  {
    slug: "to_invoice",
    object: "truck",
    label: "To Invoice",
    group: "overview",
    description: "Closed trucks not yet invoiced (terminal status, invoice # blank).",
    columns: TRUCK_PIPELINE_COLS,
    // status ∈ terminal  AND  invoice_1 IS NULL. The isNull follows the OR'd status eq()s.
    defaultSort: sort("days_in_status", "desc"),
    filters: [...statusOneOf(TRUCK_TERMINAL).filters, isNull("invoice_1")],
    filterLogic: `${statusOneOf(TRUCK_TERMINAL).logic} AND ${TRUCK_TERMINAL.length + 1}`,
  },
  {
    slug: "past_due",
    object: "truck",
    label: "Past Due",
    group: "overview",
    description: "Invoiced-and-unpaid trucks 30+ days past the invoice date.",
    columns: TRUCK_PIPELINE_COLS,
    defaultSort: sort("days_past_due", "desc"),
    filters: [gte("days_past_due", "30")],
    filterLogic: null,
  },
  // ── Parts-team view (fcr-parts). Trucks with at least one OPEN back-order part, via the computed
  // `open_backorder_parts` count field (truck.ts). Additive — the views above are untouched; isolation from
  // existing consumers rides the immutable-SHA tarball pin. fcr-parts defaults its /trucks to this view.
  {
    slug: "waiting_parts",
    object: "truck",
    label: "Waiting on Parts",
    group: "overview",
    description: "Trucks with at least one open back-order part (not yet fully received).",
    columns: TRUCK_PARTS_COLS,
    defaultSort: sort("open_backorder_parts", "desc"),
    filters: [gte("open_backorder_parts", "1")],
    filterLogic: null,
  },
  {
    slug: "stuck_on_parts",
    object: "truck",
    label: "Stuck on Parts (20+ days)",
    group: "overview",
    // Trucks with a back-order part open 20+ days — the long-waiters. Unlike trailers (which track "awaiting
    // parts" as a STATUS + status_date), trucks have child back-order rows with their own created_at, so this
    // counts open parts aged 20+ days via the stuck_backorder_parts computed field (same age rule as the parts
    // "Aging / stuck parts" report). Slug matches the trailer view's, but slugs are unique PER object.
    description: "Trucks with a back-order part open 20 or more days.",
    // Lead with the stuck count (the sort field must be a selected column) alongside the open count.
    columns: ["sf_name", "status", "stuck_backorder_parts", "open_backorder_parts", "shop", "parts_eta_date", "awaiting_parts_date", "customer_name"],
    defaultSort: sort("stuck_backorder_parts", "desc"),
    filters: [gte("stuck_backorder_parts", "1")],
    filterLogic: null,
  },
];

const TRAILER_VIEWS: ListView[] = [
  {
    slug: "trailers",
    object: "trailer",
    label: "Trailers",
    group: "overview",
    // The Repair Pipeline overview. Columns are the pipeline set (days-in-status / type / invoice # /
    // days-past-due) rather than the earlier VIN/arrival/est-hours set — parity with the fcr-trailers list
    // this replaces. Only affects a consumer on reports ≥ v0.7.0 (the computed columns); older pins are
    // unaffected until they repin.
    description: "Every active trailer (excludes delivered / total loss / do-not-repair / scrap / holds). Pick a status to narrow to any one.",
    columns: TRAILER_PIPELINE_COLS,
    defaultSort: sort("days_in_status", "desc"),
    statusSelect: { options: TRAILER_STATUSES, activeExcludes: TRAILER_ACTIVE_EXCLUDE },
  },
  {
    slug: "scheduling",
    object: "trailer",
    label: "Scheduling",
    group: "overview",
    // Matt 2026-10-21: estimate approved AND all parts received, not yet past repair — the ready-to-schedule
    // queue (approved + parts in hand, repair not yet done). Replaces the old status-only {Approved / Awaiting
    // Parts / Parts Received} preset.
    description: "Estimate approved and all parts received, not yet past repair — the ready-to-schedule queue.",
    columns: TRAILER_PIPELINE_COLS,
    defaultSort: sort("days_in_status", "desc"),
    filters: [notNull("estimate_approved_date"), notNull("all_parts_received_date_stamped"), ...TRAILER_POST_REPAIR_EXCL.filters],
    filterLogic: `1 AND 2 AND ${TRAILER_POST_REPAIR_EXCL.logic}`,
  },
  {
    slug: "stuck_on_parts",
    object: "trailer",
    label: "Stuck on Parts (20+ days)",
    group: "overview",
    // Matt 2026-10-21: trailers that have been awaiting parts for 20+ days. Trailers track "awaiting parts" as
    // a STATUS (there is no Awaiting-Parts DATE column on the trailer object — that's truck-only), so "20+ days
    // out" = in the "Awaiting Parts" status for 20+ days (days_in_status, measured from status_date).
    description: "Trailers awaiting parts for 20 or more days (in “Awaiting Parts” status ≥ 20 days).",
    columns: TRAILER_PIPELINE_COLS,
    defaultSort: sort("days_in_status", "desc"),
    filters: [eq("status", "Awaiting Parts"), gte("days_in_status", "20")],
    filterLogic: "1 AND 2",
  },
  {
    slug: "wip",
    object: "trailer",
    label: "WIP",
    group: "overview",
    description: "Open trailers not yet invoiced — excludes total loss, on-hold, do-not-repair and pre-arrival (pickup) units. Delivered-but-not-invoiced stays.",
    columns: ["sf_name", "full_vin", "notify_date", "status", "labor_amount", "completetion_percentage", "team", "repair_start_date", "repair_completion_date", "invoice_date"],
    defaultSort: sort("status", "asc"),
    filters: [isNull("invoice_date"), ...TRAILER_WIP_EXCL.filters],
    filterLogic: `1 AND ${TRAILER_WIP_EXCL.logic}`,
  },
  {
    slug: "to_invoice",
    object: "trailer",
    label: "To Invoice",
    group: "overview",
    description: "Closed trailers not yet invoiced (delivered / total loss / do not repair, invoice # blank).",
    columns: TRAILER_PIPELINE_COLS,
    // status ∈ terminal  AND  invoice_1 IS NULL. The isNull follows the OR'd status eq()s.
    defaultSort: sort("days_in_status", "desc"),
    filters: [...statusOneOf(TRAILER_TO_INVOICE).filters, isNull("invoice_1")],
    filterLogic: `${statusOneOf(TRAILER_TO_INVOICE).logic} AND ${TRAILER_TO_INVOICE.length + 1}`,
  },
  {
    slug: "past_due",
    object: "trailer",
    label: "Past Due",
    group: "overview",
    // Matt 2026-10-21: REDEFINED from invoice aging to repair-overdue — repairs not complete AND past the
    // repair goal (the estimated completion date). days_past_goal = tzToday - repair_goal (NULL when no goal),
    // so gte 0 == repair_goal on/before today; repair_completion_date IS NULL == repairs not done; and status
    // not past repair. (AR invoice aging now lives in the Invoicing canned reports / "15 Days Past Due".)
    description: "Repairs not complete and past the estimated completion date (repair goal).",
    columns: TRAILER_PAST_DUE_COLS,
    defaultSort: sort("days_past_goal", "desc"),
    filters: [gte("days_past_goal", "0"), isNull("repair_completion_date"), ...TRAILER_POST_REPAIR_EXCL.filters],
    filterLogic: `1 AND 2 AND ${TRAILER_POST_REPAIR_EXCL.logic}`,
  },
];

// ── Donor (salvage) views — fcr-estimating#41 Slice 6. Donor status is a label-rendering computed field
// (donorStatusField), so the statusSelect options are the LABELS (DONOR_STATUS_LABEL_ORDER) and the terminal
// exclude is the "scrapped/sold" label. `archived` (depleted) is orthogonal to status and is NOT excluded in
// baseWhere — depleted donors must stay in the money roll-ups — so the Fleet view surfaces it as a column
// rather than hiding it. ───────────────────────────────────────────────────────────────────────────────
const DONOR_COLS = ["unit", "year", "make", "model", "status", "location", "source", "acquired_at", "archived"];
const DONOR_MONEY_COLS = ["unit", "make", "status", "archived", "purchase_cost", "recovery_total", "ledger_credits", "ledger_costs", "net_balance", "ledger_saved"];
// Terminal stage hidden by the default "All active" mode (label-space — the field renders as its label).
const DONOR_TERMINAL = ["Scrapped/Sold Whole"];

const DONOR_VIEWS: ListView[] = [
  {
    slug: "fleet",
    object: "donor",
    label: "Salvage Fleet",
    group: "overview",
    description: "Every salvage donor truck. Pick a stage to narrow (any stage, including scrapped/sold).",
    columns: DONOR_COLS,
    defaultSort: sort("unit", "asc"),
    statusSelect: { options: DONOR_STATUS_LABEL_ORDER, activeExcludes: DONOR_TERMINAL },
  },
  {
    slug: "money",
    object: "donor",
    label: "Money",
    group: "overview",
    // No status filter — the money roll-up spans every donor (depleted included). Worst balance first.
    description: "Per-donor money roll-up — what each cost vs. what its parts have earned back.",
    columns: DONOR_MONEY_COLS,
    defaultSort: sort("net_balance", "asc"),
  },
];

// ── Back-order parts (fcr-parts epic #18 S2) ─────────────────────────────────────────────────────────
// Views over the `backorder_part` object (truck_backorder_part). No SF status picklist on this object, so
// these are plain-filter views (like the donor Money view), not status-selectable. "Open" = not yet fully
// received (all_parts_received_date IS NULL). Default = Open Orders (the active parts queue). Columns lead
// with the truck name + the two part slots.
const BACKORDER_PART_COLS = [
  "truck_name", "part_1", "part_1_description", "part_2", "part_2_description",
  "po_number", "estimated_arrival_date", "parts_in_stock_yes_no", "all_parts_received_date", "created_at",
];

const BACKORDER_PART_VIEWS: ListView[] = [
  {
    slug: "open",
    object: "backorder_part",
    label: "Open Orders",
    group: "overview",
    description: "Parts not yet fully received — the active back-order queue. Oldest first.",
    columns: BACKORDER_PART_COLS,
    defaultSort: sort("created_at", "asc"),
    filters: [isNull("all_parts_received_date")],
    filterLogic: "1",
  },
  {
    slug: "awaiting_po",
    object: "backorder_part",
    label: "Awaiting PO",
    group: "overview",
    description: "Open parts with no PO number yet — need ordering.",
    columns: BACKORDER_PART_COLS,
    defaultSort: sort("created_at", "asc"),
    filters: [isNull("all_parts_received_date"), isNull("po_number")],
    filterLogic: "1 AND 2",
  },
  {
    slug: "on_order",
    object: "backorder_part",
    label: "On Order",
    group: "overview",
    description: "Open parts that have a PO number — ordered, awaiting arrival.",
    columns: BACKORDER_PART_COLS,
    defaultSort: sort("estimated_arrival_date", "asc"),
    filters: [isNull("all_parts_received_date"), notNull("po_number")],
    filterLogic: "1 AND 2",
  },
  {
    slug: "overdue",
    object: "backorder_part",
    label: "Overdue ETA",
    group: "overview",
    description: "Open parts whose estimated arrival date has passed. Most overdue first.",
    columns: BACKORDER_PART_COLS,
    defaultSort: sort("estimated_arrival_date", "asc"),
    // is_overdue is the computed boolean (open AND eta < today) — filter values can't hold "today".
    filters: [eq("is_overdue", "true")],
    filterLogic: "1",
  },
  {
    slug: "received",
    object: "backorder_part",
    label: "Received",
    group: "overview",
    description: "Parts marked fully received. Most recently received first.",
    columns: BACKORDER_PART_COLS,
    defaultSort: sort("all_parts_received_date", "desc"),
    filters: [notNull("all_parts_received_date")],
    filterLogic: "1",
  },
  {
    slug: "all",
    object: "backorder_part",
    label: "All Parts",
    group: "overview",
    description: "Every back-order part (open and received).",
    columns: BACKORDER_PART_COLS,
    defaultSort: sort("created_at", "desc"),
  },
];

export const LIST_VIEWS: ListView[] = [...TRUCK_VIEWS, ...TRAILER_VIEWS, ...DONOR_VIEWS, ...BACKORDER_PART_VIEWS];

// ── Sales "Units home" canned views (hoisted from fcr-sales units-home.ts, 2026-12-22; #138/#139/#141) ──
// The fcr-sales /units surface's filtering — a default "All Active" + seven status GROUP chips + an "All"
// (no-filter) view + an individual-status dropdown — lifted into the shared catalog so manager and any
// future revamped-units app can inherit the SAME filtering on their next repin. Behavior-preserving: these
// reproduce the exact filters that fcr-sales' in-app `unitsHomeDefinition` builds today.
//
// ⚠ These are a SEPARATE export, deliberately NOT folded into LIST_VIEWS — so a plain repin does NOT add
//   these eight chips to dispatch/estimating/manager's existing /trucks + /trailers nav. An app ADOPTS them
//   by explicitly consuming `unitsHomeViews(object)` (fcr-sales does so in Slice 2). This honors the rollout
//   decision (Van 2026-12-22: "leave the other apps to adopt on their next repin") as opt-in, and keeps the
//   existing `all`/location/pipeline views (and their consumers) untouched.
//
// ⚠ SLUGS are `units_`-prefixed. The bare `all` the plan sketched would COLLIDE with the existing truck
//   `all` view (a DIFFERENT thing — a terminal-excluding statusSelect that does NOT hide Holds); the prefix
//   also keeps the set unambiguously the sales-units group and symmetric across truck + trailer.
//
// The catalog model collapses "All Active" and the individual-status dropdown into ONE `statusSelect` view
// (`units_active`): default mode is `(status NOT IN excludes) OR status IS NULL` (null-inclusive — the #138
// fix: a just-entered, not-yet-statused unit is never hidden); picking a status narrows to `status = X`.

export type UnitsHomeObject = "truck" | "trailer";

export const UNITS_ALL_ACTIVE_SLUG = "units_active";
export const UNITS_ALL_SLUG = "units_all";

// "All Active" EXCLUDES = closed-out (Delivered / Total Loss family / Donor / No[Do Not] Repair) ∪ Holds
// (Hold / LEGAL HOLD / Awaiting TL Confirmation). A sales-specific active set — a SUPERSET of the
// TRUCK_TERMINAL / TRAILER_TERMINAL that the `all` view uses (which does NOT hide Holds), hence its own
// view. A test pins this equals the Closed ∪ Holds group members, so the two can never drift.
const UNITS_ALL_ACTIVE_EXCLUDE: Record<UnitsHomeObject, string[]> = {
  truck: ["Delivered", "Total Loss", "Sold - Total Loss", "Donor", "No Repair", "Hold", "LEGAL HOLD", "Awaiting TL Confirmation"],
  trailer: ["Delivered", "Total Loss", "Do Not Repair", "Scrap", "Hold", "LEGAL HOLD"],
};

// Status GROUP presets — the EXACT Status__c picklist strings per object (validated against
// TRUCK_STATUS_ORDER / TRAILER_STATUS_ORDER by a test). Each becomes a `statusOneOf(members)` view.
// REWORK has its OWN chip (`units_rework`, truck + trailer; Van 2026-12-22). The only status still in NO
// group is truck **FCR OWNED** — reachable via the units_active status dropdown. With Rework added, every
// trailer status and every truck status except FCR OWNED now belongs to exactly one group chip.
type UnitsGroupDef = { slug: string; label: string; members: Record<UnitsHomeObject, string[]> };
const UNITS_GROUPS: UnitsGroupDef[] = [
  { slug: "units_pickup", label: "Pickup", members: {
    truck: ["Awaiting Pickup Info", "Awaiting Pickup", "Customer Drop Off", "Pickup (Dispatch)"],
    trailer: ["Awaiting Pickup Info", "Awaiting Pickup", "Customer Drop Off", "Dispatch (Pickup)"] } },
  { slug: "units_estimating", label: "Estimating", members: {
    truck: ["Estimating", "Awaiting Approval", "Photo Estimate - Awaiting Approval", "Approved"],
    trailer: ["Received", "Estimating", "Awaiting Approval", "Approved"] } },
  { slug: "units_parts_repair", label: "Parts & Repair", members: {
    truck: ["Awaiting Parts", "Awaiting Repair Start", "Repair in Progress"],
    trailer: ["Awaiting Parts", "Parts Received", "Repair in Progress"] } },
  { slug: "units_ready_delivery", label: "Ready & Delivery", members: {
    truck: ["Complete", "Awaiting Delivery", "Awaiting Customer Pickup", "Delivery (Dispatch)"],
    trailer: ["Repair Complete", "Awaiting Delivery Info", "Awaiting Delivery", "Awaiting Customer Pickup", "Delivery Dispatch"] } },
  { slug: "units_holds", label: "Holds", members: {
    truck: ["Hold", "LEGAL HOLD", "Awaiting TL Confirmation"],
    trailer: ["Hold", "LEGAL HOLD"] } },
  { slug: "units_closed", label: "Closed", members: {
    truck: ["Delivered", "Total Loss", "Sold - Total Loss", "Donor", "No Repair"],
    trailer: ["Delivered", "Total Loss", "Do Not Repair", "Scrap"] } },
  // Rework — a unit that came back for more work after delivery. Its own chip (Van 2026-12-22), not buried
  // in the status dropdown. Single-member on both objects today; kept a group so it rides the same chip row.
  { slug: "units_rework", label: "Rework", members: {
    truck: ["REWORK"],
    trailer: ["REWORK"] } },
];

// Default COLUMNS + sort per object = the object's current /units base view (truck → the `all` view's
// TRUCK_COLS/notify_date desc; trailer → the `trailers` view's TRAILER_PIPELINE_COLS/days_in_status desc),
// so an adopting app renders these like /units does today. Rows do NOT depend on columns/sort — the filters
// alone decide membership; per-user ColumnControl still overrides columns at runtime.
const UNITS_HOME_DISPLAY: Record<UnitsHomeObject, { columns: string[]; defaultSort: ReportSort; options: string[] }> = {
  truck: { columns: TRUCK_COLS, defaultSort: sort("notify_date", "desc"), options: TRUCK_STATUSES },
  trailer: { columns: TRAILER_PIPELINE_COLS, defaultSort: sort("days_in_status", "desc"), options: TRAILER_STATUSES },
};

function unitsHomeViewsFor(object: UnitsHomeObject): ListView[] {
  const d = UNITS_HOME_DISPLAY[object];
  const active: ListView = {
    slug: UNITS_ALL_ACTIVE_SLUG, object, label: "All Active", group: "overview",
    description: "Every active unit — excludes closed-out and on-hold statuses, but keeps not-yet-statused units. Pick a status to narrow to any single status.",
    columns: d.columns, defaultSort: d.defaultSort,
    statusSelect: { options: d.options, activeExcludes: UNITS_ALL_ACTIVE_EXCLUDE[object] },
  };
  const groups: ListView[] = UNITS_GROUPS.map((g) => {
    const one = statusOneOf(g.members[object]);
    return {
      slug: g.slug, object, label: g.label, group: "overview" as const,
      description: `${g.label}: ${g.members[object].join(", ")}.`,
      columns: d.columns, defaultSort: d.defaultSort,
      filters: one.filters, filterLogic: one.logic,
    };
  });
  const all: ListView = {
    slug: UNITS_ALL_SLUG, object, label: "All", group: "overview",
    description: "Every unit, any status (including delivered / total loss / on hold / not-yet-statused).",
    columns: d.columns, defaultSort: d.defaultSort,
    // no statusSelect, no filters ⇒ listViewDefinition yields no status filter at all.
  };
  // Chip display order: All Active · the seven groups · All.
  return [active, ...groups, all];
}

/** The Units-home canned views, truck then trailer. A SEPARATE set from LIST_VIEWS (see note above). */
export const UNITS_HOME_VIEWS: ListView[] = [...unitsHomeViewsFor("truck"), ...unitsHomeViewsFor("trailer")];

/** The Units-home preset views for a unit object, in chip order (All Active · seven groups · All). fcr-sales
 *  /units consumes these as its preset chips, and the `units_active` view's `statusSelect` as the
 *  individual-status dropdown. Pass each to `listViewDefinition` to get a runnable ReportDefinition. */
export function unitsHomeViews(object: UnitsHomeObject): ListView[] {
  return UNITS_HOME_VIEWS.filter((v) => v.object === object);
}

/** Resolve a Units-home view by object + slug (a `units_*` slug). Undefined when unknown. */
export function unitsHomeView(object: UnitsHomeObject, slug: string): ListView | undefined {
  return UNITS_HOME_VIEWS.find((v) => v.object === object && v.slug === slug);
}

// ── Lookups ────────────────────────────────────────────────────────────────────────────────────────

export function getListView(object: string, slug: string): ListView | undefined {
  return LIST_VIEWS.find((v) => v.object === object && v.slug === slug);
}

export function listViewsForObject(object: ListViewObject): ListView[] {
  return LIST_VIEWS.filter((v) => v.object === object);
}

/** A ?status= value validated against the view's dropdown options. Returns the status when it's a real
 *  option, else null (⇒ the default "All active" mode). Guards a crafted param the same way resolveSort
 *  guards sort, and the runner's validator rejects an unknown value anyway. */
export function resolveStatus(view: ListView, raw?: string): string | null {
  if (!view.statusSelect || !raw) return null;
  return view.statusSelect.options.includes(raw) ? raw : null;
}

/**
 * Build the status-mode filters for a status-selectable view: the location filter (if any) AND either the
 * chosen status (`status = X`) or, by default, "active" — `(status NOT IN terminals) OR status IS NULL`
 * (the OR-null keeps SF-faithful parity, since Postgres `status <> 'X'` is NULL for a null status).
 */
function statusFilters(view: ListView, selectedStatus: string | null): { filters: ReportFilter[]; filterLogic: string | null } {
  const sel = view.statusSelect!;
  const filters: ReportFilter[] = [];
  const andParts: string[] = [];
  if (view.locationFilter) {
    filters.push(view.locationFilter);
    andParts.push(String(filters.length));
  }
  if (selectedStatus) {
    filters.push(eq("status", selectedStatus));
    andParts.push(String(filters.length));
  } else {
    const start = filters.length;
    sel.activeExcludes.forEach((s) => filters.push(neq("status", s)));
    filters.push(isNull("status"));
    const neqIdx = sel.activeExcludes.map((_, i) => String(start + 1 + i));
    const nullIdx = filters.length;
    andParts.push(`(${neqIdx.join(" AND ")} OR ${nullIdx})`);
  }
  // A single bare index needs no explicit logic (default AND handles it); an OR group or 2+ parts do.
  const first = andParts[0];
  const filterLogic = andParts.length === 1 && first !== undefined && /^\d+$/.test(first) ? null : andParts.join(" AND ");
  return { filters, filterLogic };
}

/** Build a runnable ReportDefinition for a view: static filters for a plain view (WIP), or the status-mode
 *  filters (location + selected/active status) for a status-selectable one. */
export function listViewDefinition(view: ListView, activeSort: ReportSort, selectedStatus: string | null = null): ReportDefinition {
  const { filters, filterLogic } = view.statusSelect
    ? statusFilters(view, selectedStatus)
    : { filters: view.filters ?? [], filterLogic: view.filterLogic ?? null };
  return { object: view.object, columns: view.columns, filters, filterLogic, summaries: [], sort: activeSort };
}

/** Resolve the effective sort from URL params, falling back to the view default. Guards the field to a
 *  column in the view and the direction to asc|desc. */
export function resolveSort(view: ListView, sortField?: string, dir?: string): ReportSort {
  const validField = sortField && view.columns.includes(sortField);
  const validDir = dir === "asc" || dir === "desc";
  if (validField) return { field: sortField, dir: validDir ? dir : "asc" };
  return view.defaultSort;
}
