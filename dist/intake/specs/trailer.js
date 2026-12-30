// Trailer intake spec — lifted from fcr-trailers' lib/trailer/{constants,form-fields,
// status-engine,validation}.ts. The status engine is a faithful reproduction of the active SF
// flow FCR_Collision_Trailers (spec §6.1); the validators reproduce its VRs (spec §5). Pure +
// synchronous. Only the app coupling (TRAILER_STATUS_ORDER, centralToday, SectionKey) is
// internalized so the module carries no fcr-trailers import.
import { today } from "../../reports/dates.js";
import { isBlank, makeChanged, US_STATES, VIN_MAX_LENGTH, YES_NO } from "../coerce.js";
// The two special pickup/delivery "driver" values the SF validation rules key on.
const CUSTOMER_DROP_OFF = "CUSTOMER DROP OFF";
const CUSTOMER_PICKUP = "CUSTOMER PICKUP";
// Canonical status order (sort/classification source) — the form's status options reuse it.
const TRAILER_STATUS_ORDER = [
    "Awaiting Pickup Info", "Awaiting Pickup", "Customer Drop Off", "Dispatch (Pickup)",
    "Received", "Estimating", "Awaiting Approval", "Approved", "Awaiting Parts", "LEGAL HOLD",
    "Parts Received", "Repair in Progress", "Repair Complete", "Awaiting Delivery Info",
    "Awaiting Delivery", "Awaiting Customer Pickup", "Delivery Dispatch", "Delivered",
    "Total Loss", "REWORK", "Hold", "Do Not Repair", "Scrap",
];
const TYPES = ["Dry Van", "Reefer", "Flat Bed", "Tanker", "Box Truck", "Other"];
const REPAIR_TEAMS = ["DS", "JL", "JV", "MJ", "TR", "AE"];
const SALES_TEAMS = ["Team A", "Team B", "Team C"];
export const TRAILER_NUMERIC_COLS = new Set([
    "incoming_mileage", "outgoing_mileage", "estimated_hours", "actual_hours",
    "completetion_percentage", "labor_amount", "total_repair_cost",
]);
export const TRAILER_DATE_COLS = new Set([
    "notify_date", "anticipated_arrival_date", "pickup_eta", "pickup_dispatch_date", "arrival_date",
    "estimate_start_date", "estimate_completed_date", "estimate_sent_date", "estimate_approved_date",
    "estimate_finalized", "parts_eta_date_stamped", "all_parts_received_date_stamped",
    "repair_start_date", "repair_goal", "repair_completion_date",
    "delivery_eta", "delivery_dispatch_date", "delivery_date", "invoice_date", "invoice_paid_date",
    "status_date", "rework_date", "rework_start_date", "rework_end_date",
    "total_loss_date", "scrap_date",
]);
// Boolean columns edited via a Yes/No select (the DB column is a real boolean, not text). Only
// `rework` today; coerced to true/false/null so the value binds correctly to the boolean column.
export const TRAILER_BOOL_COLS = new Set(["rework"]);
export const TRAILER_FORM_FIELDS = [
    // Information
    { column: "sf_name", label: "Unit #", section: "information", input: "text" },
    { column: "fcr_collision_account", label: "Account (SF id)", section: "information", input: "text" },
    { column: "fcr_collision_contact", label: "Contact (SF id)", section: "information", input: "text" },
    { column: "status", label: "Status", section: "information", input: "select", options: ["", ...TRAILER_STATUS_ORDER] },
    { column: "type", label: "Type", section: "information", input: "select", options: ["", ...TYPES] },
    { column: "full_vin", label: "VIN", section: "information", input: "text" },
    { column: "team", label: "Repair Team", section: "information", input: "select", options: ["", ...REPAIR_TEAMS] },
    { column: "sales_team", label: "Sales Team", section: "information", input: "select", options: ["", ...SALES_TEAMS] },
    { column: "hours_of_operation", label: "Hours of Operation", section: "information", input: "text" },
    { column: "status_notes", label: "Status Notes", section: "information", input: "textarea" },
    // Total Loss Date — reciprocal with the Total Loss status (see the status engine). Setting it totals the
    // trailer; picking Total Loss stamps it. A real `date` column (fcr_core.trailer.total_loss_date → SF
    // Total_Loss_Date__c), so it must be a TRAILER_DATE_COLS member (coercion-pair invariant, asserted below).
    // ⚠ MIGRATION DEPENDENCY: column added by fcr-dispatch migration 202612231400_trailer_total_loss_date
    // (additive, nullable) — apply to prod BEFORE repinning a consumer to this @fcr/core version, or the first
    // write 500s on a missing column.
    { column: "total_loss_date", label: "Total Loss Date", section: "information", input: "date" },
    // Scrap Date — reciprocal with the Scrap status (epic #120 S2). Setting it scraps the trailer; picking
    // Scrap stamps it. APP-OWNED (no SF field) — a real `date` column in TRAILER_DATE_COLS. Scrap is terminal
    // and irreversible (validateTrailer blocks any move off Scrap once set).
    // ⚠ MIGRATION DEPENDENCY: column added by fcr-dispatch migration 202612231401_trailer_scrap_date (additive,
    // nullable, APP-OWNED) — apply to prod BEFORE repinning a consumer to this version.
    { column: "scrap_date", label: "Scrap Date", section: "information", input: "date" },
    // epic fcr-sales#86 S2 — the sales record page APPENDS a cross-app "note to dispatch" here. dispatch_notes is
    // an fcr_core.trailer column (added by migration 202610152000) already mapped Core→SF in the dispatch
    // reverse-sync (DISPATCH_COLS.trailer → Dispatch_Notes__c). Made a writable form field so the ONE shared
    // updateUnit write path can set + dirty it. (The trailer "note to estimating" uses status_notes above.)
    { column: "dispatch_notes", label: "Dispatch Notes", section: "information", input: "textarea" },
    // Incoming Transportation
    { column: "notify_date", label: "Notify Date", section: "incoming_transport", input: "date" },
    { column: "anticipated_arrival_date", label: "Anticipated Arrival", section: "incoming_transport", input: "date" },
    { column: "pickup_eta", label: "Pickup ETA", section: "incoming_transport", input: "date" },
    { column: "pickup_dispatch_date", label: "Pickup Dispatch", section: "incoming_transport", input: "date" },
    { column: "arrival_date", label: "Arrival Date", section: "incoming_transport", input: "date" },
    { column: "incoming_mileage", label: "Incoming Mileage", section: "incoming_transport", input: "number" },
    { column: "pickup_location_name", label: "Pickup Location", section: "incoming_transport", input: "text" },
    { column: "pickup_address", label: "Pickup Address", section: "incoming_transport", input: "text" },
    { column: "pickup_city", label: "Pickup City", section: "incoming_transport", input: "text" },
    { column: "pickup_state", label: "Pickup State", section: "incoming_transport", input: "select", options: ["", ...US_STATES] },
    { column: "pickup_zip_code", label: "Pickup ZIP", section: "incoming_transport", input: "text" },
    { column: "pickup_driver", label: "Pickup Driver", section: "incoming_transport", input: "select", options: ["", CUSTOMER_DROP_OFF] },
    { column: "swap_info_pickup", label: "Swap Info (Pickup)", section: "incoming_transport", input: "textarea" },
    { column: "pickup_notes", label: "Pickup Notes", section: "incoming_transport", input: "textarea" },
    // Estimate
    { column: "estimate_start_date", label: "Estimate Start", section: "estimate", input: "date" },
    { column: "estimate_completed_date", label: "Estimate Completed", section: "estimate", input: "date" },
    { column: "estimate_sent_date", label: "Estimate Sent", section: "estimate", input: "date" },
    { column: "estimate_approved_date", label: "Estimate Approved", section: "estimate", input: "date" },
    { column: "estimate_finalized", label: "Estimate Finalized", section: "estimate", input: "date" },
    { column: "estimated_hours", label: "Estimated Hours", section: "estimate", input: "number" },
    // Parts
    { column: "parts_available", label: "Parts Available", section: "parts", input: "select", options: ["", ...YES_NO] },
    { column: "parts_eta_date_stamped", label: "Parts ETA", section: "parts", input: "date" },
    { column: "all_parts_received_date_stamped", label: "All Parts Received", section: "parts", input: "date" },
    { column: "parts_notes", label: "Parts Notes", section: "parts", input: "textarea" },
    // Repair
    { column: "repair_start_date", label: "Repair Start", section: "repair", input: "date" },
    { column: "repair_goal", label: "Repair Goal", section: "repair", input: "date" },
    { column: "repair_completion_date", label: "Repair Completion", section: "repair", input: "date" },
    { column: "completetion_percentage", label: "Completion %", section: "repair", input: "number" },
    { column: "actual_hours", label: "Actual Hours", section: "repair", input: "number" },
    { column: "labor_amount", label: "Labor Amount", section: "repair", input: "number" },
    { column: "total_repair_cost", label: "Total Repair Cost", section: "repair", input: "number" },
    { column: "repair_notes", label: "Repair Notes", section: "repair", input: "textarea" },
    // Outgoing Transportation
    { column: "delivery_eta", label: "Delivery ETA", section: "outgoing_transport", input: "date" },
    { column: "delivery_dispatch_date", label: "Delivery Dispatch", section: "outgoing_transport", input: "date" },
    { column: "delivery_date", label: "Delivery Date", section: "outgoing_transport", input: "date" },
    { column: "delivery_address", label: "Delivery Address", section: "outgoing_transport", input: "text" },
    { column: "delivery_city", label: "Delivery City", section: "outgoing_transport", input: "text" },
    { column: "delivery_state", label: "Delivery State", section: "outgoing_transport", input: "select", options: ["", ...US_STATES] },
    { column: "delivery_zip_code", label: "Delivery ZIP", section: "outgoing_transport", input: "text" },
    { column: "delivery_driver", label: "Delivery Driver", section: "outgoing_transport", input: "select", options: ["", CUSTOMER_PICKUP] },
    { column: "outgoing_mileage", label: "Outgoing Mileage", section: "outgoing_transport", input: "number" },
    { column: "swap_info_delivery", label: "Swap Info (Delivery)", section: "outgoing_transport", input: "textarea" },
    // Delivery notes — free-text delivery/pickup event narrative the sales + ops teams record on a trailer
    // (Billy/collision request, 2026-12-30). NEW app-owned fcr_core.trailer column (trucks already had
    // delivery_notes); deliberately NOT in the dispatch trailer reverse-sync set, so it stays app-only and never
    // tries to write a non-existent SF field — the right side of the SF cutover. Writable here so the one shared
    // updateUnit path can set it across every app's edit form.
    { column: "delivery_notes", label: "Delivery Notes", section: "outgoing_transport", input: "textarea" },
    // Invoice
    { column: "invoice_1", label: "Invoice #", section: "invoice", input: "text" },
    { column: "invoice_2", label: "Invoice #2", section: "invoice", input: "text" },
    { column: "invoicing_contact", label: "Invoicing Contact", section: "invoice", input: "text" },
    { column: "invoice_date", label: "Invoice Date", section: "invoice", input: "date" },
    { column: "invoice_paid_date", label: "Invoice Paid", section: "invoice", input: "date" },
    { column: "po", label: "PO", section: "invoice", input: "text" },
    { column: "invoice_notes", label: "Invoice Notes", section: "invoice", input: "textarea" },
    // Rework
    { column: "rework", label: "Rework", section: "rework", input: "select", options: ["", ...YES_NO] },
    { column: "rework_date", label: "Rework Date", section: "rework", input: "date" },
    { column: "rework_start_date", label: "Rework Start", section: "rework", input: "date" },
    { column: "rework_end_date", label: "Rework End", section: "rework", input: "date" },
    { column: "rework_notes", label: "Rework Notes", section: "rework", input: "textarea" },
];
// ── Status engine (SF flow FCR_Collision_Trailers) ────────────────────────────────
const DATE_TO_STATUS = [
    { field: "pickup_dispatch_date", status: "Dispatch (Pickup)" },
    { field: "arrival_date", status: "Received" },
    { field: "estimate_start_date", status: "Estimating" },
    { field: "estimate_completed_date", status: "Awaiting Approval" },
    { field: "estimate_approved_date", status: "Approved" },
    { field: "repair_start_date", status: "Repair in Progress" },
    { field: "repair_completion_date", status: "Repair Complete" },
    { field: "delivery_dispatch_date", status: "Delivery Dispatch" },
    { field: "delivery_date", status: "Delivered" },
    // Total Loss is a DECISION, not a ladder stage — stamping the Total Loss Date totals the trailer from ANY
    // status. Total Loss does NOT outrank the whole pipeline (REWORK/Hold/Do Not Repair rank above it), so it
    // relies on the DECISION_STATUSES gate-bypass below, not on rank. Reciprocal with STATUS_TO_DATE (picking the
    // status stamps the date). Mirrors SF Total_Loss_Date__c. Backing column added by fcr-dispatch migration
    // 202612231400_trailer_total_loss_date (additive; apply to prod BEFORE repinning a consumer to this version).
    { field: "total_loss_date", status: "Total Loss" },
    // Scrap (epic #120 S2) — a NEW terminal decision that scraps from any status (also via DECISION_STATUSES).
    // Reciprocal with STATUS_TO_DATE. Scrap is IRREVERSIBLE (validateTrailer blocks moving off it). Backing
    // column added by fcr-dispatch migration 202612231401_trailer_scrap_date (additive, APP-OWNED, no SF field).
    { field: "scrap_date", status: "Scrap" },
];
// Terminal DECISION statuses: reachable from any status via their reciprocal date (they bypass the monotonic
// rank gate in the engine). Total Loss ranks below REWORK/Hold/Do Not Repair, so without this a Total Loss Date
// entered on one of those would be silently dropped by the forward-only gate (fcr-shared#96 review, 2026-12-23).
const DECISION_STATUSES = new Set(["Total Loss", "Scrap"]);
// IRREVERSIBLE terminal(s): once here, no engine transition (even a decision-date bypass) may move the status
// away. Scrap only, today (epic #120 S2 — "scrap can't be added back"). Total Loss is NOT irreversible (a unit
// can be reclassified off Total Loss). validateTrailer enforces the same rule on the explicit status-edit path.
const IRREVERSIBLE_STATUSES = new Set(["Scrap"]);
const STATUS_TO_DATE = {
    "Dispatch (Pickup)": "pickup_dispatch_date",
    Received: "arrival_date",
    Estimating: "estimate_start_date",
    "Awaiting Approval": "estimate_completed_date",
    Approved: "estimate_approved_date",
    // Stamp All Parts Received when the status is set to "Parts Received" (if the date is still blank). In
    // Salesforce this date is stamped by a back-order-parts rollup, so a trailer whose parts were short
    // lead-time — ordered outside the app, no Back Order Parts record — never got the date and so never
    // surfaced on the Scheduling queue (which requires it). Stamping on the status change itself makes the
    // date reflect ALL parts received, back-ordered or not. Deliberately NOT added to DATE_TO_STATUS: a
    // manually-keyed parts date must not auto-advance status (the parts flow is independent of the status
    // ladder, same as parts_eta — both are absent from DATE_TO_STATUS by design).
    "Parts Received": "all_parts_received_date_stamped",
    "Repair in Progress": "repair_start_date",
    "Repair Complete": "repair_completion_date",
    "Delivery Dispatch": "delivery_dispatch_date",
    Delivered: "delivery_date",
    // Picking Total Loss stamps the Total Loss Date if still blank (reciprocal with DATE_TO_STATUS above).
    "Total Loss": "total_loss_date",
    // Picking Scrap stamps the Scrap Date if still blank (reciprocal). Terminal + irreversible (validateTrailer).
    Scrap: "scrap_date",
};
const STATUS_EMAIL = {
    "Awaiting Pickup": "FCR_Trailers_Awaiting_Pickup",
    "Dispatch (Pickup)": "FCR_Trailer_Pickup_Driver_Dispatched",
    Received: "FCR_Trailers_Received",
    "Awaiting Approval": "FCR_Trailers_Estimate_Complete",
    Approved: "FCR_Trailers_Estimate_Approved",
    "Repair Complete": "FCR_Trailers_Repair_Complete",
    "Awaiting Delivery": "FCR_Trailers_Awaiting_Delivery",
    "Awaiting Customer Pickup": "FCR_Trailers_Awaiting_Delivery",
    "Delivery Dispatch": "FCR_Trailer_Delivery_Driver_Dispatched",
};
// frmDeliveryAddressEntered (SF formula): the delivery ADDRESS is fully entered. Not a milestone date, so
// DATE_TO_STATUS can't catch it — the gap that left a trailer stuck on "Repair Complete" after delivery info
// was entered (Kristen, 2026-12). SF decAwaiting_Delivery / Repair_Complete_and_Delivery_Entered →
// Update_Inventory_19 sets Status = frmPickupOrDelivery.
const DELIVERY_ADDR_FIELDS = ["delivery_address", "delivery_city", "delivery_state", "delivery_zip_code"];
const addrAllPresent = (src) => DELIVERY_ADDR_FIELDS.every((f) => !isBlank(src(f)));
// frmPickupOrDelivery: a customer-pickup trailer awaits the customer, everything else awaits our delivery.
const pickupOrDelivery = (driver) => driver === CUSTOMER_PICKUP ? "Awaiting Customer Pickup" : "Awaiting Delivery";
function rank(s) {
    const i = typeof s === "string" ? TRAILER_STATUS_ORDER.indexOf(s) : -1;
    return i === -1 ? -1 : i;
}
export function applyTrailerStatusEngine(before, edits, opts = {}) {
    const todayStr = opts.today ?? today();
    const eff = (field) => (field in edits ? edits[field] : before[field]);
    const derived = {};
    const emails = [];
    const fromStatus = before.status ?? null;
    const setStatus = (status, statusDate) => {
        derived.status = status;
        derived.status_date = statusDate;
        const alert = STATUS_EMAIL[status];
        if (alert)
            emails.push(alert);
    };
    if (opts.isNew) {
        const driver = eff("pickup_driver");
        const hasPickupAddr = ["pickup_address", "pickup_city", "pickup_state", "pickup_zip_code"].some((f) => !isBlank(eff(f)));
        let initial;
        if (driver === CUSTOMER_DROP_OFF)
            initial = "Received";
        else if (hasPickupAddr)
            initial = "Awaiting Pickup";
        else
            initial = "Awaiting Pickup Info";
        if (isBlank(eff("notify_date")))
            derived.notify_date = todayStr;
        setStatus(initial, todayStr);
        if (!emails.includes("FCR_Trailers_Awaiting_Pickup"))
            emails.push("FCR_Trailers_Awaiting_Pickup");
        applyCompletionAndRework(derived, edits, eff, before, todayStr, true);
        return { derived, statusChanged: true, fromStatus, toStatus: initial, emails };
    }
    let advanced = null;
    for (const { field, status } of DATE_TO_STATUS) {
        if (!isBlank(edits[field]) && isBlank(before[field])) {
            if (!advanced || rank(status) > rank(advanced.status)) {
                advanced = { status, date: String(edits[field]) };
            }
        }
    }
    const manual = "status" in edits && !isBlank(edits.status) && edits.status !== fromStatus ? edits.status : null;
    if (advanced && (!manual || rank(advanced.status) >= rank(manual))) {
        // Terminal DECISION dates (Total Loss, Scrap) are not ladder stages — they can be reached from ANY status,
        // including the high-ranked terminals REWORK/Hold/Do Not Repair that outrank Total Loss. So they BYPASS the
        // monotonic forward-advance gate (which only lets a date push status UP the pipeline) and set the status on
        // any real change. Non-decision dates keep the forward-only gate.
        // ⚠ IRREVERSIBLE guard (fcr-shared#96 r2 review): the engine must NEVER move a trailer OUT of an irreversible
        // terminal (Scrap). Without this, entering a Total Loss Date on a scrapped trailer — an allowed non-status
        // edit — would flip it to Total Loss, un-scrapping it (validateTrailer only catches the EXPLICIT status-edit
        // path, not this date-driven engine transition). So Scrap can be entered from anywhere but never left.
        const advance = IRREVERSIBLE_STATUSES.has(String(fromStatus))
            ? false
            : DECISION_STATUSES.has(advanced.status)
                ? advanced.status !== fromStatus
                : rank(advanced.status) > rank(fromStatus);
        if (advance)
            setStatus(advanced.status, advanced.date);
    }
    else if (manual) {
        setStatus(manual, todayStr);
        const dateField = STATUS_TO_DATE[manual];
        if (dateField && isBlank(eff(dateField)))
            derived[dateField] = todayStr;
    }
    const effStatus = derived.status ?? fromStatus;
    if (effStatus === "Approved" && eff("parts_available") === "No") {
        setStatus("Awaiting Parts", derived.status_date ?? todayStr);
    }
    // Delivery info (ADDRESS) entered → Awaiting Delivery / Awaiting Customer Pickup (SF frmPickupOrDelivery).
    // Fires on the TRANSITION — the address became complete THIS submit (not already complete before) — gated
    // to the post-repair statuses SF requires, so a trailer rests at Repair Complete with a prefilled address
    // until the info is actually entered. Kristen's bug: delivery info set but status stayed on Repair Complete,
    // because the address is not a date and so was never caught by the DATE_TO_STATUS advance above.
    if ((effStatus === "Repair Complete" || effStatus === "Awaiting Delivery Info") &&
        addrAllPresent(eff) &&
        !addrAllPresent((f) => before[f])) {
        const dest = pickupOrDelivery(eff("delivery_driver"));
        if (rank(dest) > rank(effStatus)) {
            // Drop the superseded status's stage email if this same submit's date-advance queued it (e.g.
            // repair_completion_date + the address entered together → Repair Complete email), so we don't send a
            // phantom alert for a status we immediately moved past.
            const superseded = STATUS_EMAIL[effStatus];
            if (superseded) {
                const i = emails.indexOf(superseded);
                if (i >= 0)
                    emails.splice(i, 1);
            }
            // If this submit also brought the trailer through Repair Complete (repair_completion_date + address
            // entered together), stamp completion 100% here — applyCompletionAndRework won't, since effStatus is now
            // Awaiting Delivery, not Repair Complete.
            if (effStatus === "Repair Complete")
                derived.completetion_percentage = 100;
            setStatus(dest, todayStr);
        }
    }
    // Invoice entered → stamp Invoice Date if blank (SF stamps it; no status change). SF keys off
    // BOTH Invoice_1 and Invoice_2, so a first-time entry of either stamps the date.
    const invoiceEntered = (!isBlank(edits.invoice_1) && isBlank(before.invoice_1)) ||
        (!isBlank(edits.invoice_2) && isBlank(before.invoice_2));
    if (invoiceEntered && isBlank(eff("invoice_date")))
        derived.invoice_date = todayStr;
    if (!isBlank(edits.estimate_finalized) && isBlank(before.estimate_finalized)) {
        emails.push("FCR_Trailers_Estimate_Finalized");
    }
    applyCompletionAndRework(derived, edits, eff, before, todayStr, false);
    const toStatus = derived.status ?? fromStatus;
    return { derived, statusChanged: !!derived.status, fromStatus, toStatus: toStatus ?? null, emails };
}
// ── W3 trailer parts child→parent ROLLUP (SF-decommission cutover) ─────────────────────────────
// Ports FCR_Collision_Trailer_Parts' PARENT effects (extracted live 2026-12-30) so they keep running after
// SF-off. UNLIKE the truck rollup (per-event last-write across one record), the trailer parent fields are
// TRAILER-WIDE scalars but trailer_backorder_part is ONE-TO-MANY with the trailer — so this aggregates across
// ALL of the trailer's non-deleted parts records (each with six flat slots). The caller passes the full set.
// (SF's own flow was per-record last-write — it clobbered a sibling's value on a multi-record trailer; Van
// 2026-12-30 chose the correct trailer-wide aggregate over faithfully reproducing that SF bug, same call as
// fixing the frmLatestPartsETA slot bug.) Parent-only this slice: the child per-part received-date auto-stamp +
// all_parts_received auto-set are OUT of scope (those stay user-entered). Parent effects:
//   • parts_eta_date_stamped = the LATEST eta across EVERY slot of EVERY record (SF's frmLatestPartsETA — ported
//     with its bug FIXED per Van: SF MAXed eta_part_5 twice and omitted eta_part_6; we MAX all six. Null when none).
//   • parts_available = 'No' while any parts outstanding, 'Yes' once ALL records are all-received.
//   • ALL records all-received → move the parent to 'Parts Received' + stamp all_parts_received_date_stamped =
//     today (the Scheduling-queue signal) + parts_available = 'Yes'.
// The status move is computed through applyTrailerStatusEngine (so it inherits the ladder's stamping) but GATED
// forward-only + never out of an irreversible terminal (Scrap) — a parts edit must never pull a trailer that is
// already in repair/delivered BACK to Parts Received, nor un-scrap one. Returns a parent patch; the caller
// (fcr-trailers parts writer) applies it as a bare, non-dirty-marking UPDATE behind PARTS_ROLLUP_LIVE — a shadow
// write that never reverse-syncs, exactly like the truck rollup. Pure + synchronous (no DB).
// Statuses a parts rollup must NEVER auto-advance a trailer OUT of. The rollup is a no-user-action shadow
// write, so it must not silently release a hold. Hold / Do Not Repair rank ABOVE Parts Received (the rank
// gate already blocks them), but LEGAL HOLD ranks BELOW it — so name all three explicitly. A human can still
// move a held trailer by an explicit status edit; the rollup just won't do it for them.
const ROLLUP_HOLD_STATUSES = new Set(["LEGAL HOLD", "Hold", "Do Not Repair"]);
// A slot ETA may arrive as a coerced "YYYY-MM-DD" string (form edit-state) OR as a JS Date — a `date` column
// read back from the DB is Neon-hydrated to a Date ([[fcr-neon-date-hydration]]), which happens for every
// NOT-just-edited slot on the edit path (childAfter = { ...before, ...edits }). Normalize both to YYYY-MM-DD
// so the lexical max sees every slot; anything else → null.
function etaToYmd(v) {
    if (v instanceof Date) {
        if (Number.isNaN(v.getTime()))
            return null;
        // pg hydrates a bare `date` column to LOCAL-midnight, so the LOCAL Y/M/D is the true calendar date.
        // toISOString() would read it in UTC and go off-by-one east of UTC ([[fcr-neon-date-hydration]]).
        const y = v.getFullYear();
        const m = String(v.getMonth() + 1).padStart(2, "0");
        const d = String(v.getDate()).padStart(2, "0");
        return `${y}-${m}-${d}`;
    }
    if (typeof v === "string" && v.length > 0)
        return v.slice(0, 10);
    return null;
}
export function computeTrailerPartsRollup(before, childRecords, opts = {}) {
    const todayStr = opts.today ?? today();
    const patch = {};
    // Defensive normalization so the aggregate's correctness does not silently depend on every caller: accept a
    // bare record (degrade to single-record rather than throw a TypeError on a non-iterable), and ALWAYS drop any
    // soft-deleted row here too — the length>0 + every(all_received) guard below is load-bearing, so a stale
    // deleted record leaking in must never pin parts_available='No' or block the status move.
    const recs = (Array.isArray(childRecords) ? childRecords : childRecords ? [childRecords] : []).filter((r) => r != null && !r.deleted_at);
    // LATEST ETA across EVERY slot of EVERY non-deleted parts record. YYYY-MM-DD sorts lexically ==
    // chronologically, so a string max is correct.
    let latestEta = null;
    for (const rec of recs) {
        for (let n = 1; n <= 6; n++) {
            const v = etaToYmd(rec[`eta_part_${n}`]);
            if (v !== null && (latestEta === null || v > latestEta))
                latestEta = v;
        }
    }
    // Only STAMP when there is a computed latest ETA. parts_eta_date_stamped is a user-editable trailer field
    // (not a read-only SF formula), so a recompute with no slot ETAs must NOT wipe an operator's hand-typed value.
    if (latestEta !== null)
        patch.parts_eta_date_stamped = latestEta;
    // "All parts received" is trailer-wide: TRUE only when there is at least one record AND every record is
    // flagged all_parts_received. With no records left (e.g. the last was deleted), nothing is outstanding to
    // mark received — parts_available falls to 'No' and no status move fires.
    const allReceived = recs.length > 0 && recs.every((r) => r.all_parts_received === true);
    patch.parts_available = allReceived ? "Yes" : "No";
    if (allReceived) {
        const from = before.status;
        const target = "Parts Received";
        const canAdvance = !IRREVERSIBLE_STATUSES.has(String(from)) && !ROLLUP_HOLD_STATUSES.has(String(from)) && rank(target) > rank(from);
        if (canAdvance) {
            // Let the status engine compute the move so we inherit STATUS_TO_DATE stamping (status, status_date,
            // all_parts_received_date_stamped) exactly as a manual move to Parts Received would.
            const eng = applyTrailerStatusEngine(before, { status: target }, { today: todayStr });
            for (const k of ["status", "status_date", "all_parts_received_date_stamped"]) {
                if (k in eng.derived)
                    patch[k] = eng.derived[k];
            }
        }
        else if (!ROLLUP_HOLD_STATUSES.has(String(from)) && isBlank(before.all_parts_received_date_stamped)) {
            // Already at/past Parts Received (or an irreversible terminal): don't touch status, but still record the
            // all-parts-received date if it was never stamped — the Scheduling queue keys off it. NOT for a frozen
            // hold: a held trailer must stay fully inert — no status move AND no "ready to schedule" date signal.
            patch.all_parts_received_date_stamped = todayStr;
        }
    }
    return patch;
}
function applyCompletionAndRework(derived, edits, eff, before, today, isNew) {
    // Rework coupling — bidirectional + auto-date (SCOPE §924, Van 2026-09-16). The rework checkbox
    // and the REWORK status always agree, and turning rework on is TERMINAL: it overrides the
    // completion/delivery-routing derivations below, so status and the rework flag can never disagree
    // (the review found the old ordering let "Awaiting Customer Pickup" clobber status back while
    // rework stayed true). "Turning rework on" = the checkbox edited false→true (EDIT only — a
    // brand-new unit can't be in rework) OR the status picked → REWORK.
    const checkboxTurnedOn = !isNew && edits.rework === true && before.rework !== true;
    const statusPickedRework = edits.status === "REWORK" && before.status !== "REWORK";
    if (checkboxTurnedOn || statusPickedRework) {
        derived.rework = true;
        if (isBlank(eff("rework_date")))
            derived.rework_date = today;
        // Advance status + stamp status_date ONLY on a real transition — re-ticking rework on a unit
        // already in REWORK must not re-stamp status_date or report a phantom status change.
        if (before.status !== "REWORK") {
            derived.status = "REWORK";
            derived.status_date = today;
            const name = eff("sf_name") ?? "";
            if (name && !/ - REWORK$/i.test(name))
                derived.sf_name = `${name} - REWORK`;
        }
        return; // terminal — skip completion / delivery-routing so status can't be clobbered off REWORK
    }
    const effStatus = derived.status ?? before.status;
    if (effStatus === "Repair Complete")
        derived.completetion_percentage = 100;
    if (effStatus === "Awaiting Delivery" && eff("delivery_driver") === CUSTOMER_PICKUP) {
        derived.status = pickupOrDelivery(eff("delivery_driver"));
    }
}
// ── Validation (SF VRs §5) ────────────────────────────────────────────────────────
export function validateTrailer(state, opts = {}) {
    const errors = [];
    const status = state.status;
    // Scope each merged-before-image status-coupling rule to the fields the edit CHANGED (see makeChanged) —
    // the same class of bug fixed for trucks in validateTruck (#41).
    const changed = makeChanged(state, opts.before);
    // VIN fits the fcr_core.trailer.full_vin column (varchar 17) — reject over-length as a friendly
    // error rather than letting the INSERT overflow and 500.
    if (typeof state.full_vin === "string" && state.full_vin.trim().length > VIN_MAX_LENGTH) {
        errors.push({ field: "full_vin", message: `VIN must be ${VIN_MAX_LENGTH} characters or fewer.` });
    }
    if (changed(["status", "pickup_driver", "pickup_address", "pickup_city", "pickup_state", "pickup_zip_code"]) &&
        status === "Awaiting Pickup" &&
        state.pickup_driver !== CUSTOMER_DROP_OFF &&
        ["pickup_address", "pickup_city", "pickup_state", "pickup_zip_code"].every((f) => isBlank(state[f]))) {
        errors.push({ field: "pickup_address", message: "Status can not be Awaiting Pickup unless there is a pickup address or this is a customer drop off." });
    }
    if (changed(["status", "delivery_address", "delivery_city", "delivery_state", "delivery_zip_code"]) &&
        status === "Awaiting Delivery" &&
        ["delivery_address", "delivery_city", "delivery_state", "delivery_zip_code"].every((f) => isBlank(state[f]))) {
        errors.push({ field: "delivery_address", message: "Status can not be Awaiting Delivery unless there is a delivery address." });
    }
    if (changed(["status", "repair_start_date"]) && status === "Repair Complete" && isBlank(state.repair_start_date)) {
        errors.push({ field: "repair_start_date", message: "Status can not be Repair Complete if there was never a Repair Start Date entered." });
    }
    if (changed(["status", "delivery_driver"]) && status === "Awaiting Customer Pickup" && state.delivery_driver !== CUSTOMER_PICKUP) {
        errors.push({ field: "delivery_driver", message: "Status can not be Awaiting Customer Pickup unless Delivery Driver is set to CUSTOMER PICKUP." });
    }
    // Rework coupling (§924, Van 2026-09-16) — the rework flag and the REWORK status must agree.
    // Turn-ON is handled by the status engine; these guard the two ways a disagreement could still be
    // persisted (both enforced server-side on the real write path, so a crafted POST can't bypass the UI):
    //  - EDIT turn-off: can't clear rework while the unit is in REWORK (change the status first). `=== false`
    //    (not blank) so a legacy/SF-synced null doesn't trip it — only an explicit clear.
    //  - CREATE: a new unit can't be born in rework with a non-REWORK status (the create form hides the
    //    rework fields, but a non-UI submit would otherwise merge rework=true straight through).
    if (changed(["status", "rework"]) && status === "REWORK" && state.rework === false) {
        errors.push({ field: "rework", message: "Rework can not be cleared while the status is REWORK — change the status first." });
    }
    if (opts.isNew && state.rework === true && status !== "REWORK") {
        errors.push({ field: "rework", message: "A new trailer can't be marked Rework unless its status is REWORK." });
    }
    // Scrap is TERMINAL + IRREVERSIBLE (epic #120 S2, Van 2026-12-23: "scrap units don't need to be able to be
    // added back"). Once a trailer is Scrap, its status can't move to anything else. Enforced server-side on the
    // real write path so a crafted POST (or the status dropdown) can't bypass it. Editing OTHER fields on a
    // scrapped trailer is still allowed — only a status change OFF Scrap is refused.
    if (changed(["status"]) && opts.before?.status === "Scrap" && status !== "Scrap") {
        errors.push({ field: "status", message: "A scrapped trailer is final — its status can't be changed." });
    }
    if (opts.isNew) {
        if (isBlank(state.fcr_collision_account)) {
            errors.push({ field: "fcr_collision_account", message: "FCR Collision Account is a required field. Please select the Account." });
        }
        if (isBlank(state.fcr_collision_contact)) {
            errors.push({ field: "fcr_collision_contact", message: "FCR Collision Contact is a required field. Please select the Contact." });
        }
    }
    return errors;
}
export const trailerSpec = {
    unitType: "trailer",
    table: "trailer",
    formFields: TRAILER_FORM_FIELDS,
    numericCols: TRAILER_NUMERIC_COLS,
    dateCols: TRAILER_DATE_COLS,
    boolCols: TRAILER_BOOL_COLS,
    references: [
        { column: "fcr_collision_account", table: "customer", label: "FCR Collision Account" },
        { column: "fcr_collision_contact", table: "unit_contact", label: "FCR Collision Contact" },
    ],
    vinColumn: "full_vin",
    nameColumn: "sf_name",
    customerRefColumn: "fcr_collision_account",
    contactRefColumn: "fcr_collision_contact",
    engine: applyTrailerStatusEngine,
    validate: validateTrailer,
};
