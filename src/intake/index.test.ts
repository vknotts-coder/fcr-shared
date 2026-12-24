import { describe, it, expect } from "vitest";
import { createUnit, updateUnit, findDuplicates, customerHandledArrangement } from "./pipeline.js";
import { coerceField, parseEdits } from "./coerce.js";
import {
  applyTrailerStatusEngine,
  validateTrailer,
  trailerSpec,
  TRAILER_NUMERIC_COLS,
  TRAILER_DATE_COLS,
  TRAILER_BOOL_COLS,
} from "./specs/trailer.js";
import { applyTruckStatusEngine, classifyTruckTransition, validateTruck, truckSpec, TRUCK_NUMERIC_COLS, TRUCK_DATE_COLS } from "./specs/truck.js";
import { TRUCK_STATUS_ORDER } from "../catalog/status-order.js";
import type { Queryable } from "../rbac/index.js";

// A programmable fake Queryable: hand it a handler that returns rows (+ optional rowCount) per
// call, and it records every (text, params) so a test can assert the exact SQL/params issued.
function fakeDb(handler: (text: string, params: unknown[]) => { rows: unknown[]; rowCount?: number }): {
  db: Queryable;
  calls: { text: string; params: unknown[] }[];
} {
  const calls: { text: string; params: unknown[] }[] = [];
  const db: Queryable = {
    async query<T = unknown>(text: string, params: unknown[] = []) {
      calls.push({ text, params });
      const r = handler(text, params);
      return { rows: r.rows as T[], ...(r.rowCount != null ? { rowCount: r.rowCount } : {}) } as { rows: T[] };
    },
  };
  return { db, calls };
}

const TODAY = "2026-09-15";
const form = (obj: Record<string, string>): FormData => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(obj)) fd.set(k, v);
  return fd;
};

describe("trailer status engine (create seed)", () => {
  it("customer drop off → Received", () => {
    const r = applyTrailerStatusEngine({}, { pickup_driver: "CUSTOMER DROP OFF" }, { isNew: true, today: TODAY });
    expect(r.derived.status).toBe("Received");
    expect(r.derived.status_date).toBe(TODAY);
  });
  it("has a pickup address → Awaiting Pickup", () => {
    const r = applyTrailerStatusEngine({}, { pickup_city: "Sparta" }, { isNew: true, today: TODAY });
    expect(r.derived.status).toBe("Awaiting Pickup");
  });
  it("nothing → Awaiting Pickup Info, notify_date seeded", () => {
    const r = applyTrailerStatusEngine({}, {}, { isNew: true, today: TODAY });
    expect(r.derived.status).toBe("Awaiting Pickup Info");
    expect(r.derived.notify_date).toBe(TODAY);
    expect(r.emails).toContain("FCR_Trailers_Awaiting_Pickup");
  });
  it("date-driven advance wins on edit (arrival_date → Received)", () => {
    const r = applyTrailerStatusEngine({ status: "Awaiting Pickup" }, { arrival_date: TODAY }, { today: TODAY });
    expect(r.derived.status).toBe("Received");
    expect(r.derived.status_date).toBe(TODAY);
  });
  it("manual status → Parts Received stamps All Parts Received date (short-lead-time / no back-order parts)", () => {
    const r = applyTrailerStatusEngine({ status: "Approved" }, { status: "Parts Received" }, { today: TODAY });
    expect(r.derived.status).toBe("Parts Received");
    expect(r.derived.all_parts_received_date_stamped).toBe(TODAY);
  });
  it("Parts Received does not overwrite an existing All Parts Received date", () => {
    const r = applyTrailerStatusEngine(
      { status: "Approved", all_parts_received_date_stamped: "2026-02-02" },
      { status: "Parts Received" },
      { today: TODAY },
    );
    expect(r.derived.status).toBe("Parts Received");
    expect(r.derived.all_parts_received_date_stamped).toBeUndefined(); // existing date kept
  });
  it("keying the All Parts Received date does NOT auto-advance status (parts flow is off the ladder)", () => {
    const r = applyTrailerStatusEngine({ status: "Approved" }, { all_parts_received_date_stamped: TODAY }, { today: TODAY });
    expect(r.derived.status).toBeUndefined(); // all_parts_received_date_stamped is intentionally absent from DATE_TO_STATUS
  });
  it("rework pick renames the unit and sets REWORK", () => {
    const r = applyTrailerStatusEngine({ status: "Repair Complete", sf_name: "T-100" }, { status: "REWORK" }, { today: TODAY });
    expect(r.derived.status).toBe("REWORK");
    expect(r.derived.sf_name).toBe("T-100 - REWORK");
  });

  // Total Loss Date ↔ Total Loss status (epic fcr-trailers#120 S1) — reciprocal, mirrors SF Total_Loss_Date__c.
  it("setting the Total Loss Date totals the trailer from any active status (date → status)", () => {
    const r = applyTrailerStatusEngine({ status: "Repair in Progress" }, { total_loss_date: "2026-12-20" }, { today: TODAY });
    expect(r.derived.status).toBe("Total Loss");
    expect(r.derived.status_date).toBe("2026-12-20"); // status_date tracks the advancing date, not today
    expect(r.statusChanged).toBe(true);
  });
  it("picking Total Loss stamps the Total Loss Date if blank (status → date)", () => {
    const r = applyTrailerStatusEngine({ status: "Approved" }, { status: "Total Loss" }, { today: TODAY });
    expect(r.derived.status).toBe("Total Loss");
    expect(r.derived.total_loss_date).toBe(TODAY);
  });
  it("picking Total Loss does NOT overwrite an existing Total Loss Date", () => {
    const r = applyTrailerStatusEngine(
      { status: "Approved", total_loss_date: "2026-11-01" },
      { status: "Total Loss" },
      { today: TODAY },
    );
    expect(r.derived.status).toBe("Total Loss");
    expect(r.derived.total_loss_date).toBeUndefined(); // kept the existing date
  });
  // Regression (fcr-shared#96 review): Total Loss ranks BELOW REWORK/Hold/Do Not Repair, so the monotonic
  // forward-advance gate used to silently drop a Total Loss Date entered on those. DECISION_STATUSES now
  // bypasses the gate — a Total Loss Date totals the trailer from ANY status, including the high-ranked ones.
  for (const from of ["REWORK", "Hold", "Do Not Repair"]) {
    it(`Total Loss Date totals a trailer currently in ${from} (rank-gate bypass)`, () => {
      const r = applyTrailerStatusEngine({ status: from }, { total_loss_date: "2026-12-20" }, { today: TODAY });
      expect(r.derived.status).toBe("Total Loss");
      expect(r.derived.status_date).toBe("2026-12-20");
    });
  }

  // Scrap Date ↔ Scrap status (epic fcr-trailers#120 S2) — reciprocal, new terminal status, APP-OWNED date.
  it("setting the Scrap Date scraps the trailer from any status (date → status)", () => {
    const r = applyTrailerStatusEngine({ status: "Repair in Progress" }, { scrap_date: "2026-12-21" }, { today: TODAY });
    expect(r.derived.status).toBe("Scrap");
    expect(r.derived.status_date).toBe("2026-12-21");
  });
  it("picking Scrap stamps the Scrap Date if blank (status → date)", () => {
    const r = applyTrailerStatusEngine({ status: "Approved" }, { status: "Scrap" }, { today: TODAY });
    expect(r.derived.status).toBe("Scrap");
    expect(r.derived.scrap_date).toBe(TODAY);
  });
  it("Scrap is IRREVERSIBLE — validateTrailer refuses a status change off Scrap", () => {
    const errs = validateTrailer({ status: "Delivered" }, { before: { status: "Scrap" } });
    expect(errs.some((e) => e.field === "status" && /scrapped trailer is final/i.test(e.message))).toBe(true);
  });
  it("editing a non-status field on a scrapped trailer is allowed (only the status move is blocked)", () => {
    const errs = validateTrailer({ status: "Scrap", repair_notes: "x" }, { before: { status: "Scrap" } });
    expect(errs.some((e) => e.field === "status")).toBe(false);
  });
  it("engine does NOT un-scrap via a decision date — a Total Loss Date on a Scrap trailer leaves status unchanged", () => {
    // fcr-shared#96 r2: the decision-date bypass must never move status OFF the irreversible Scrap terminal.
    const r = applyTrailerStatusEngine(
      { status: "Scrap", scrap_date: "2026-12-01" },
      { total_loss_date: "2026-12-20" },
      { today: TODAY },
    );
    expect(r.derived.status).toBeUndefined(); // no status transition
    expect(r.statusChanged).toBe(false);
  });
});

describe("truck status engine (create seed)", () => {
  it("customer drop off mode → Customer Drop Off", () => {
    const r = applyTruckStatusEngine({}, { pickup_tow_drive: "Customer Drop Off" }, { isNew: true, today: TODAY });
    expect(r.derived.status).toBe("Customer Drop Off");
    expect(r.derived.status_date).toBe(TODAY);
  });
  it("pickup address → Awaiting Pickup; else Awaiting Pickup Info", () => {
    expect(applyTruckStatusEngine({}, { pickup_city: "Livingston" }, { isNew: true, today: TODAY }).derived.status).toBe("Awaiting Pickup");
    expect(applyTruckStatusEngine({}, {}, { isNew: true, today: TODAY }).derived.status).toBe("Awaiting Pickup Info");
  });
  it("an explicit status pick is not overridden by the seed", () => {
    const r = applyTruckStatusEngine({}, { status: "Awaiting Pickup", pickup_city: "" }, { isNew: true, today: TODAY });
    expect(r.derived.status).toBeUndefined(); // user's pick stands; engine doesn't seed over it
  });
});

describe("truck status engine (reciprocal edit — #667)", () => {
  const PAST = "2026-01-01";
  // DATE → STATUS: a first-time milestone date advances the status to its paired value + stamps status_date
  // = that date (not today), mirroring the trailer engine.
  it("setting repair_start_date (blank before) → Repair in Progress, status_date = that date", () => {
    const r = applyTruckStatusEngine({ status: "Approved" }, { repair_start_date: TODAY }, { today: TODAY, reciprocal: true });
    expect(r.derived.status).toBe("Repair in Progress");
    expect(r.derived.status_date).toBe(TODAY);
    expect(r.statusChanged).toBe(true);
  });
  it("the ADDED pair: setting estimate_completed → Awaiting Approval (omitted from the original #667 table)", () => {
    const r = applyTruckStatusEngine({ status: "Estimating" }, { estimate_completed: TODAY }, { today: TODAY, reciprocal: true });
    expect(r.derived.status).toBe("Awaiting Approval");
  });
  it("highest-ranked date wins when several milestones are set in one submit", () => {
    const r = applyTruckStatusEngine(
      { status: "Estimating" },
      { repair_start_date: TODAY, estimate_approved: TODAY },
      { today: TODAY, reciprocal: true },
    );
    expect(r.derived.status).toBe("Repair in Progress"); // outranks Approved
  });
  it("a date never pulls the status BACKWARD (arrival_date on a Complete truck is a no-op advance)", () => {
    const r = applyTruckStatusEngine({ status: "Complete" }, { arrival_date: TODAY }, { today: TODAY, reciprocal: true });
    expect(r.derived.status).toBeUndefined();
  });
  it("a date already set before (not a first-time entry) does not re-advance", () => {
    const r = applyTruckStatusEngine(
      { status: "Approved", repair_start_date: PAST },
      { repair_start_date: TODAY },
      { today: TODAY, reciprocal: true },
    );
    expect(r.derived.status).toBeUndefined();
  });

  // STATUS → DATE: a manual status change stamps its paired milestone date (if blank) + status_date today.
  it("manual status → Approved stamps estimate_approved (blank) + status_date today", () => {
    const r = applyTruckStatusEngine({ status: "Awaiting Approval" }, { status: "Approved" }, { today: TODAY, reciprocal: true });
    expect(r.derived.status).toBe("Approved");
    expect(r.derived.estimate_approved).toBe(TODAY);
    expect(r.derived.status_date).toBe(TODAY);
  });
  it("manual status → Approved does NOT clobber an already-set estimate_approved", () => {
    const r = applyTruckStatusEngine(
      { status: "Awaiting Approval", estimate_approved: PAST },
      { status: "Approved" },
      { today: TODAY, reciprocal: true },
    );
    expect(r.derived.estimate_approved).toBeUndefined(); // kept the existing date
    expect(r.derived.status).toBe("Approved");
  });

  // Real-change-only.
  it("a no-op re-save (status unchanged, date already present) derives nothing", () => {
    const r = applyTruckStatusEngine(
      { status: "Approved", estimate_approved: PAST },
      { status: "Approved" },
      { today: TODAY, reciprocal: true },
    );
    expect(r.derived).toEqual({});
    expect(r.statusChanged).toBe(false);
  });

  // TRANSITION CLASSIFICATION (the confirm-popup gate — engine never blocks).
  it("a backwards manual move is ALLOWED (status set) and classified 'backwards'", () => {
    const r = applyTruckStatusEngine({ status: "Complete" }, { status: "Estimating" }, { today: TODAY, reciprocal: true });
    expect(r.derived.status).toBe("Estimating"); // not blocked
    expect(r.transition).toBe("backwards");
  });
  it("forward-by-one is 'normal'; forward past stages is 'skip'", () => {
    // Estimating → Awaiting Approval is adjacent in TRUCK_STATUS_ORDER → normal.
    expect(applyTruckStatusEngine({ status: "Estimating" }, { status: "Awaiting Approval" }, { today: TODAY, reciprocal: true }).transition).toBe("normal");
    expect(applyTruckStatusEngine({ status: "Estimating" }, { status: "Complete" }, { today: TODAY, reciprocal: true }).transition).toBe("skip");
  });
  it("LEGACY-GAP RESOLVED (ladder, #94 review): Awaiting Approval → Approved is 'normal', not 'skip' — the legacy 'Photo Estimate - Awaiting Approval' is excluded from the classification ladder", () => {
    expect(applyTruckStatusEngine({ status: "Awaiting Approval" }, { status: "Approved" }, { today: TODAY, reciprocal: true }).transition).toBe("normal");
  });
  it("off-ramp moves don't prompt: into REWORK and out of Total Loss both classify 'none'", () => {
    expect(applyTruckStatusEngine({ status: "Repair in Progress" }, { status: "REWORK" }, { today: TODAY, reciprocal: true }).transition).toBe("none");
    expect(applyTruckStatusEngine({ status: "Total Loss" }, { status: "Estimating" }, { today: TODAY, reciprocal: true }).transition).toBe("none");
  });
  it("Fix B (#94 review) — a backwards manual move coinciding with a first-time milestone date is OWNED by the engine, not silently persisted: status + status_date stamped, classified 'backwards'", () => {
    // before Complete; user picks Estimating (backwards) AND enters a first-time awaiting_parts_date. The date
    // would advance to Awaiting Parts, but that is not forward of Complete, so the manual move wins — and the
    // engine must stamp + classify it (the write path persists edits.status regardless).
    const r = applyTruckStatusEngine(
      { status: "Complete" },
      { status: "Estimating", awaiting_parts_date: TODAY },
      { today: TODAY, reciprocal: true },
    );
    expect(r.derived.status).toBe("Estimating");
    expect(r.derived.status_date).toBe(TODAY);
    expect(r.statusChanged).toBe(true);
    expect(r.transition).toBe("backwards");
  });

  // DARK DEFAULT (Van 2026-12-23) — without opts.reciprocal the engine reproduces the pre-#667 behavior:
  // a manual status change stamps status_date ONLY; no date→status advance, no paired-date stamp. So a bare
  // repin is behavior-neutral for trucks until a per-app flag opts in.
  it("DARK (no reciprocal): manual status change stamps status_date only — no advance, no paired-date stamp", () => {
    const adv = applyTruckStatusEngine({ status: "Approved" }, { repair_start_date: TODAY }, { today: TODAY });
    expect(adv.derived.status).toBeUndefined(); // date does NOT advance status when dark
    const man = applyTruckStatusEngine({ status: "Awaiting Approval" }, { status: "Approved" }, { today: TODAY });
    expect(man.derived.status).toBeUndefined(); // engine doesn't own the status move when dark
    expect(man.derived.estimate_approved).toBeUndefined(); // no paired-date stamp when dark
    expect(man.derived.status_date).toBe(TODAY); // only status_date, exactly like the pre-#667 engine
    expect(man.transition).toBe("none");
  });
});

describe("truck engine rank source — drift guard (#94 review)", () => {
  // The engine borrows its progression rank from TRUCK_STATUS_ORDER, a list owned by an unrelated feature
  // (list-view display sort). Nothing structurally couples the two, so a future display reorder could silently
  // change the engine's forward-only advance / highest-wins / skip-vs-backwards verdicts. This guard pins the
  // monotonic pipeline progression the engine depends on: a reorder that breaks it fails CI, forcing a
  // conscious re-check rather than a silent behavior change.
  it("TRUCK_STATUS_ORDER preserves the pipeline progression the engine's rank logic relies on", () => {
    const progression = [
      "Awaiting Pickup Info", "Awaiting Pickup", "Pickup (Dispatch)", "Estimating",
      "Awaiting Approval", "Approved", "Awaiting Parts", "Repair in Progress", "Complete",
      "Awaiting Delivery", "Delivery (Dispatch)", "Delivered",
    ];
    const idx = progression.map((s) => TRUCK_STATUS_ORDER.indexOf(s));
    expect(idx.every((i) => i >= 0)).toBe(true); // every progression status is present
    for (let i = 1; i < idx.length; i++) {
      expect(idx[i]).toBeGreaterThan(idx[i - 1]); // strictly increasing = monotonic pipeline order
    }
  });
});

describe("classifyTruckTransition (pure)", () => {
  it("no change / missing / unknown status → none", () => {
    expect(classifyTruckTransition(null, "Approved")).toBe("none");
    expect(classifyTruckTransition("Approved", "Approved")).toBe("none");
    expect(classifyTruckTransition("Approved", "Some Legacy Status")).toBe("none");
  });
  it("earlier rank = backwards, +1 = normal, >+1 = skip", () => {
    expect(classifyTruckTransition("Approved", "Estimating")).toBe("backwards");
    expect(classifyTruckTransition("Estimating", "Awaiting Approval")).toBe("normal");
    expect(classifyTruckTransition("Awaiting Pickup Info", "Estimating")).toBe("skip");
  });
});

describe("updateUnit truck — Fix A (#94 review): before-image fetches non-form-field milestone date cols", () => {
  const ID = "77777777-7777-7777-7777-777777777777";
  const beforeRow = { id: ID, __guard: "2026-09-16T00:00:00.000Z", status: "Approved", repair_start_date: new Date("2026-02-01") };
  it("the before-image SELECT includes milestone date columns that are NOT truck form fields", async () => {
    const { db, calls } = fakeDb((text) => (text.includes("__guard") ? { rows: [beforeRow] } : { rows: [], rowCount: 1 }));
    await updateUnit(truckSpec, ID, form({ status: "Repair in Progress" }), { username: "vknotts", name: "Van" }, db);
    const sel = calls.find((c) => c.text.includes("__guard"));
    expect(sel).toBeTruthy();
    expect(sel!.text).toContain("repair_start_date");
    expect(sel!.text).toContain("awaiting_parts_date");
  });
  it("a status change into a stage whose milestone date is already stored does NOT re-stamp it (no clobber/data-loss)", async () => {
    const { db, calls } = fakeDb((text) => (text.includes("__guard") ? { rows: [beforeRow] } : { rows: [], rowCount: 1 }));
    // Approved→Repair in Progress skips Awaiting Parts, so with the engine on it's a #667 skip — authorize it
    // (confirmOutOfOrder) so this test exercises the no-clobber WRITE path, not the confirm gate (its own block below).
    const res = await updateUnit(truckSpec, ID, form({ status: "Repair in Progress" }), { username: "vknotts", name: "Van" }, db, { reciprocal: true, confirmOutOfOrder: true });
    expect(res.ok).toBe(true);
    const upd = calls.find((c) => c.text.includes("UPDATE fcr_core.truck"));
    expect(upd).toBeTruthy();
    expect(upd!.text).not.toContain("repair_start_date ="); // the stored SF date is preserved, not overwritten with today
    expect(upd!.text).toContain("status =");
  });
});

describe("updateUnit truck — #667 confirm-popup gate (server half)", () => {
  const ID = "88888888-8888-8888-8888-888888888888";
  // before status drives the classification: Complete→Estimating is backwards; Estimating→Complete is skip;
  // Estimating→Awaiting Approval is normal (all per classifyTruckTransition's pure tests above).
  const beforeAt = (status: string) => ({ id: ID, __guard: "2026-09-16T00:00:00.000Z", status });
  const run = (beforeStatus: string, to: string, opts: { reciprocal?: boolean; confirmOutOfOrder?: boolean }) => {
    const { db, calls } = fakeDb((text) => (text.includes("__guard") ? { rows: [beforeAt(beforeStatus)] } : { rows: [], rowCount: 1 }));
    return updateUnit(truckSpec, ID, form({ status: to }), { username: "vknotts", name: "Van" }, db, opts).then((res) => ({ res, calls }));
  };
  const wrote = (calls: { text: string }[]) => calls.some((c) => c.text.includes("UPDATE fcr_core.truck"));

  it("a BACKWARDS move with reciprocal on and no confirm flag BOUNCES (needsConfirm) and writes NOTHING", async () => {
    const { res, calls } = await run("Complete", "Estimating", { reciprocal: true });
    expect(res).toMatchObject({ ok: false, needsConfirm: { transition: "backwards", from: "Complete", to: "Estimating" } });
    expect(wrote(calls)).toBe(false); // the whole point: no silent out-of-order write
  });

  it("a SKIP move with reciprocal on and no confirm flag BOUNCES and writes nothing", async () => {
    const { res, calls } = await run("Estimating", "Complete", { reciprocal: true });
    expect(res).toMatchObject({ ok: false, needsConfirm: { transition: "skip", from: "Estimating", to: "Complete" } });
    expect(wrote(calls)).toBe(false);
  });

  it("the SAME backwards move WITH confirmOutOfOrder proceeds — writes the status", async () => {
    const { res, calls } = await run("Complete", "Estimating", { reciprocal: true, confirmOutOfOrder: true });
    expect(res.ok).toBe(true);
    expect(wrote(calls)).toBe(true);
  });

  it("a NORMAL forward-by-one move does NOT bounce even without the flag — writes with no prompt", async () => {
    const { res, calls } = await run("Estimating", "Awaiting Approval", { reciprocal: true });
    expect(res.ok).toBe(true);
    expect(wrote(calls)).toBe(true);
  });

  it("DARK (reciprocal OFF): a backwards move does NOT bounce — the gate is inert on an un-flipped app (pre-#667 behavior)", async () => {
    // Without opts.reciprocal the engine classifies every move "none", so the gate can never fire. This is the
    // safety contract: a bare repin to this @fcr/core version changes no truck behavior until an app flips its flag.
    const { res, calls } = await run("Complete", "Estimating", {});
    expect(res.ok).toBe(true);
    expect(wrote(calls)).toBe(true);
  });
});

describe("VIN length validation (varchar 17 — no 500)", () => {
  it("trailer: an 18-char full_vin is rejected; 17 passes", () => {
    const over = validateTrailer({ full_vin: "VANPICKERVERIFYVIN" /* 18 */ }, { isNew: false });
    expect(over.some((e) => e.field === "full_vin")).toBe(true);
    // negative control: exactly 17 chars is accepted (no VIN error)
    const ok = validateTrailer({ full_vin: "1GR1A0625ME306619" /* 17 */ }, { isNew: false });
    expect(ok.some((e) => e.field === "full_vin")).toBe(false);
  });
  it("truck: an 18-char vin is rejected; 17 passes", () => {
    const over = validateTruck({ vin: "VANPICKERVERIFYVIN" /* 18 */ }, { isNew: false });
    expect(over.some((e) => e.field === "vin")).toBe(true);
    const ok = validateTruck({ vin: "1HGCM82633A00PICK" /* 17 */ }, { isNew: false });
    expect(ok.some((e) => e.field === "vin")).toBe(false);
  });
  it("truck: estimator_name must be an SF picklist initial; blank allowed, bad value rejected", () => {
    // blank clears — no error
    expect(validateTruck({ estimator_name: "" }, { isNew: false }).some((e) => e.field === "estimator_name")).toBe(false);
    // a valid SF initial passes
    expect(validateTruck({ estimator_name: "JR" }, { isNew: false }).some((e) => e.field === "estimator_name")).toBe(false);
    // a full name (the retired runTransition wrote these) is REFUSED so it can't dead-letter at SF
    expect(validateTruck({ estimator_name: "Jordan" }, { isNew: false }).some((e) => e.field === "estimator_name")).toBe(true);
  });
  it("truck: a legacy out-of-domain estimator_name does NOT freeze edits to unrelated fields (scoped to changed)", () => {
    // updateUnit validates the MERGED before-image. A legacy row holds estimator_name="Jordan"; the user edits
    // only `shop`. estimator_name is UNCHANGED → the guard must not fire and block the unrelated edit.
    const before = { estimator_name: "Jordan", status: "Estimating" };
    const merged = { ...before, shop: "Sparta" }; // estimator_name carried through unchanged
    expect(validateTruck(merged, { isNew: false, before }).some((e) => e.field === "estimator_name")).toBe(false);
    // But actually CHANGING estimator_name to a bad value is still refused...
    expect(validateTruck({ estimator_name: "Bob" }, { isNew: false, before }).some((e) => e.field === "estimator_name")).toBe(true);
    // ...and changing it to a valid initial passes.
    expect(validateTruck({ estimator_name: "JR" }, { isNew: false, before }).some((e) => e.field === "estimator_name")).toBe(false);
  });
  it("truck: truck_make must be an SF Make picklist value when changed; off-list CHANGED value refused", () => {
    // blank clears — no error
    expect(validateTruck({ truck_make: "" }, { isNew: false }).some((e) => e.field === "truck_make")).toBe(false);
    // a valid SF make passes
    expect(validateTruck({ truck_make: "Freightliner" }, { isNew: false }).some((e) => e.field === "truck_make")).toBe(false);
    // an off-list make is REFUSED so it can't dead-letter at SF's Truck_Make__c picklist
    expect(validateTruck({ truck_make: "Hino" }, { isNew: false }).some((e) => e.field === "truck_make")).toBe(true);
    // NOTE: this only proves validateTruck is PERMISSIVE on an unchanged legacy value — NOT that the value
    // survives a form submission (that's the coerce round-trip test below). A legacy free-text make on an
    // UNRELATED edit is not BLOCKED (scoped to changed):
    const before = { truck_make: "freightliner", status: "Estimating" };
    expect(validateTruck({ ...before, shop: "Sparta" }, { isNew: false, before }).some((e) => e.field === "truck_make")).toBe(false);
    // but CHANGING make to an off-list value is still refused
    expect(validateTruck({ truck_make: "Hino" }, { isNew: false, before }).some((e) => e.field === "truck_make")).toBe(true);
  });
  it("truck: tires must be Yes/No when changed; off-list CHANGED value refused", () => {
    expect(validateTruck({ tires: "" }, { isNew: false }).some((e) => e.field === "tires")).toBe(false);
    expect(validateTruck({ tires: "Yes" }, { isNew: false }).some((e) => e.field === "tires")).toBe(false);
    expect(validateTruck({ tires: "maybe" }, { isNew: false }).some((e) => e.field === "tires")).toBe(true);
    const before = { tires: "weird-legacy", status: "Estimating" };
    expect(validateTruck({ ...before, shop: "Sparta" }, { isNew: false, before }).some((e) => e.field === "tires")).toBe(false);
  });
  it("truck: license_tag must be Yes/No when changed; off-list CHANGED value refused", () => {
    expect(validateTruck({ license_tag: "" }, { isNew: false }).some((e) => e.field === "license_tag")).toBe(false);
    expect(validateTruck({ license_tag: "Yes" }, { isNew: false }).some((e) => e.field === "license_tag")).toBe(false);
    expect(validateTruck({ license_tag: "maybe" }, { isNew: false }).some((e) => e.field === "license_tag")).toBe(true);
    const before = { license_tag: "weird-legacy", status: "Estimating" };
    expect(validateTruck({ ...before, shop: "Sparta" }, { isNew: false, before }).some((e) => e.field === "license_tag")).toBe(false);
  });
  it("truck: restricted-select CONTRACT — preserving a legacy make is the form's job, not validateTruck's", () => {
    // The real submission path is parseEdits(FormData) → merge over the before-row. This pins what each shape of
    // a submitted `truck_make` does, so the data-safety responsibility is explicit (review round 1, the MEDIUM):
    const p = (fd: FormData) => parseEdits(fd, truckSpec.formFields, truckSpec.numericCols, truckSpec.dateCols, truckSpec.boolCols);
    const before = { truck_make: "freightliner" }; // legacy off-list value

    // (a) field ABSENT from the form (e.g. a locked/disabled input isn't submitted) → not in edits → merge keeps it.
    const absent = p(form({ shop: "Sparta" }));
    expect("truck_make" in absent).toBe(false);
    expect({ ...before, ...absent }.truck_make).toBe("freightliner"); // preserved

    // (b) field RE-SUBMITTED with the stored value (what a form that renders the current value as an option does)
    //     → merge keeps it, and validateTruck doesn't block it (unchanged).
    const resubmit = p(form({ truck_make: "freightliner", shop: "Sparta" }));
    expect({ ...before, ...resubmit }.truck_make).toBe("freightliner"); // preserved
    expect(validateTruck({ ...before, ...resubmit }, { isNew: false, before }).some((e) => e.field === "truck_make")).toBe(false);

    // (c) field submitted BLANK (what a <select> with no matching option does if the form DOESN'T inject the
    //     stored value) → coerces to "" → merge WIPES the legacy make. This is the data-loss path; the consuming
    //     form prevents it by keeping the current value selectable, NOT validateTruck (blank is a legitimate clear).
    const blank = p(form({ truck_make: "", shop: "Sparta" }));
    expect({ ...before, ...blank }.truck_make).toBeNull(); // WIPED (blank text → null) — why the form guard is load-bearing
  });
  it("truck: the new Estimate-Information fields are editable form fields (Make select + Tires select + Revised Estimate Date)", () => {
    const byCol = new Map(truckSpec.formFields.map((f) => [f.column, f]));
    expect(byCol.get("truck_make")?.input).toBe("select");
    expect(byCol.get("truck_make")?.options).toEqual(["", "Freightliner", "International", "Kenworth", "Volvo", "Peterbilt", "Mack", "Other"]);
    expect(byCol.get("tires")).toMatchObject({ section: "estimate", input: "select", options: ["", "Yes", "No"] });
    expect(byCol.get("license_tag")).toMatchObject({ section: "estimate", input: "select", options: ["", "Yes", "No"] });
    expect(byCol.get("revised_esimate_date")).toMatchObject({ section: "estimate", input: "date" });
    expect(TRUCK_DATE_COLS.has("revised_esimate_date")).toBe(true);
    // actual_delivery_date (#133) — same pair invariant: an input:"date" field MUST be in TRUCK_DATE_COLS so
    // coerceField normalizes it to YYYY-MM-DD-or-null (else a non-ISO value writes verbatim and breaks the
    // Core→SF reverse-sync this field exists for).
    expect(byCol.get("actual_delivery_date")).toMatchObject({ section: "information", input: "date" });
    expect(TRUCK_DATE_COLS.has("actual_delivery_date")).toBe(true);
  });

  it("every input:\"date\" truck form field is a TRUCK_DATE_COLS member (coercion pair invariant)", () => {
    for (const f of truckSpec.formFields) {
      if (f.input === "date") {
        expect(TRUCK_DATE_COLS.has(f.column), `${f.column} is input:"date" but missing from TRUCK_DATE_COLS`).toBe(true);
      }
    }
  });
  it("truck: Awaiting-Pickup-needs-address still fires when the coupling is newly violated", () => {
    const addrErr = (state: Record<string, unknown>, opts: { isNew?: boolean; before?: Record<string, unknown> }) =>
      validateTruck(state, opts).some((e) => e.field === "pickup_street_address");
    // CREATE: status set to Awaiting Pickup with no address and not a drop-off → refused
    expect(addrErr({ status: "Awaiting Pickup" }, { isNew: true })).toBe(true);
    // EDIT changing status INTO Awaiting Pickup with no stored address → refused (status changed)
    expect(addrErr({ status: "Awaiting Pickup" }, { isNew: false, before: { status: "Awaiting Pickup Info" } })).toBe(true);
    // EDIT clearing the address while status stays Awaiting Pickup → refused (address changed)
    expect(addrErr(
      { status: "Awaiting Pickup", pickup_city: "" },
      { isNew: false, before: { status: "Awaiting Pickup", pickup_city: "Livingston" } },
    )).toBe(true);
    // a drop-off exempts it even with no address
    expect(addrErr({ status: "Awaiting Pickup", pickup_tow_drive: "Customer Drop Off" }, { isNew: true })).toBe(false);
  });
  it("truck: a legacy Awaiting-Pickup row with no address does NOT freeze an invoice/rework-only edit (scoped to changed)", () => {
    // updateUnit validates the MERGED before-image. A legacy truck sits at "Awaiting Pickup" with no stored
    // pickup address; the user edits only invoice_4. The coupling fields are UNCHANGED → the rule must not fire.
    const before = { status: "Awaiting Pickup", invoice_4: "" };
    const merged = { ...before, invoice_4: "INV-900" }; // status + address carried through unchanged
    expect(validateTruck(merged, { isNew: false, before }).some((e) => e.field === "pickup_street_address")).toBe(false);
    // a rework-only edit on the same legacy row is likewise not frozen
    const merged2 = { ...before, rework: false };
    expect(validateTruck(merged2, { isNew: false, before }).some((e) => e.field === "pickup_street_address")).toBe(false);
  });
  it("trailer: status-coupling rules still fire when the coupling is newly violated", () => {
    const err = (field: string, state: Record<string, unknown>, opts: { isNew?: boolean; before?: Record<string, unknown> }) =>
      validateTrailer(state, opts).some((e) => e.field === field);
    // CREATE into Awaiting Pickup, no address, not a drop-off → refused
    expect(err("pickup_address", { status: "Awaiting Pickup" }, { isNew: true })).toBe(true);
    // EDIT changing status INTO Awaiting Pickup with no stored address → refused (status changed)
    expect(err("pickup_address", { status: "Awaiting Pickup" }, { isNew: false, before: { status: "Received" } })).toBe(true);
    // EDIT clearing the address while status stays Awaiting Pickup → refused (address changed)
    expect(err("pickup_address", { status: "Awaiting Pickup", pickup_city: "" }, { isNew: false, before: { status: "Awaiting Pickup", pickup_city: "Livingston" } })).toBe(true);
    // a customer drop-off exempts it
    expect(err("pickup_address", { status: "Awaiting Pickup", pickup_driver: "CUSTOMER DROP OFF" }, { isNew: true })).toBe(false);
    // Repair Complete with no repair_start_date, on create → refused
    expect(err("repair_start_date", { status: "Repair Complete" }, { isNew: true })).toBe(true);
  });
  it("trailer: a legacy row with a coupling gap does NOT freeze an unrelated edit (scoped to changed)", () => {
    // A legacy trailer sits at "Awaiting Pickup" with no stored pickup address; the user edits only the VIN.
    // The pickup-coupling fields are UNCHANGED → the Awaiting-Pickup rule must not fire.
    const awp = { status: "Awaiting Pickup" };
    expect(validateTrailer({ ...awp, full_vin: "1GR1A0625ME306619" }, { isNew: false, before: awp }).some((e) => e.field === "pickup_address")).toBe(false);
    // A legacy trailer at "Repair Complete" with no repair_start_date; editing only pickup_city must not be
    // frozen by the repair-start rule (status + repair_start_date unchanged).
    const rc = { status: "Repair Complete" };
    expect(validateTrailer({ ...rc, pickup_city: "Sparta" }, { isNew: false, before: rc }).some((e) => e.field === "repair_start_date")).toBe(false);
  });
  it("createUnit blocks an over-length VIN before the INSERT (no 500)", async () => {
    const { db, calls } = fakeDb((text) => {
      if (text.startsWith("SELECT 1")) return { rows: [{ "?column?": 1 }] };
      return { rows: [], rowCount: 1 };
    });
    const res = await createUnit(
      trailerSpec,
      form({ sf_name: "N", fcr_collision_account: "a", fcr_collision_contact: "c", full_vin: "VANPICKERVERIFYVIN" }),
      { username: "vknotts", name: "Van" },
      db,
      { confirmDuplicate: true },
    );
    expect(res.ok).toBe(false);
    if (!res.ok && "errors" in res) expect(res.errors.map((e) => e.field)).toContain("full_vin");
    expect(calls.some((c) => c.text.includes("INSERT INTO"))).toBe(false);
  });
});

describe("dedupe guard", () => {
  it("finds a VIN match across both unit tables", async () => {
    const { db, calls } = fakeDb((text) => {
      if (text.includes("fcr_core.truck") && text.includes("vin")) return { rows: [{ id: "11111111-1111-1111-1111-111111111111", sf_name: "TRK-9" }] };
      return { rows: [] };
    });
    const hits = await findDuplicates(trailerSpec, { full_vin: "1hgcm82633a", sf_name: "NEW" }, db);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ unitType: "truck", matchedOn: "vin", sfName: "TRK-9" });
    // VIN is matched upper-cased against both tables.
    expect(calls.some((c) => c.params[0] === "1HGCM82633A")).toBe(true);
  });
  it("no VIN and no name → no hits, no queries", async () => {
    const { db, calls } = fakeDb(() => ({ rows: [] }));
    const hits = await findDuplicates(truckSpec, {}, db);
    expect(hits).toEqual([]);
    expect(calls).toHaveLength(0);
  });
  it("#628: flags a SOFT-DELETED match deleted:true and queries live-first (ORDER BY deleted), not deleted_at IS NULL", async () => {
    const { db, calls } = fakeDb((text) => {
      if (text.includes("fcr_core.trailer") && text.includes("full_vin"))
        return {
          rows: [
            { id: "11111111-1111-1111-1111-111111111111", sf_name: "LIVE", deleted: false },
            { id: "22222222-2222-2222-2222-222222222222", sf_name: "DEL", deleted: true },
          ],
        };
      return { rows: [] };
    });
    const hits = await findDuplicates(trailerSpec, { full_vin: "1hgcm82633a", sf_name: "NEW" }, db);
    expect(hits.find((h) => h.sfName === "LIVE")).toMatchObject({ matchedOn: "vin", deleted: false });
    expect(hits.find((h) => h.sfName === "DEL")).toMatchObject({ matchedOn: "vin", deleted: true });
    const vinCall = calls.find((c) => c.text.includes("fcr_core.trailer") && c.text.includes("full_vin"));
    expect(vinCall?.text).toContain("ORDER BY deleted"); // live-first so the LIMIT never drops a live hit
    expect(vinCall?.text).not.toContain("deleted_at IS NULL"); // deleted matches are now INCLUDED, flagged
  });
});

describe("createUnit", () => {
  it("short-circuits on a duplicate VIN (no INSERT)", async () => {
    const { db, calls } = fakeDb((text) => {
      if (text.startsWith("SELECT 1")) return { rows: [{ "?column?": 1 }] }; // reference check passes
      if (text.includes("full_vin")) return { rows: [{ id: "22222222-2222-2222-2222-222222222222", sf_name: "DUP" }] };
      return { rows: [] };
    });
    const res = await createUnit(
      trailerSpec,
      form({ sf_name: "NEW-1", fcr_collision_account: "a", fcr_collision_contact: "c", full_vin: "ABC123" }),
      { username: "vknotts", name: "Van" },
      db,
    );
    expect(res.ok).toBe(false);
    if (!res.ok && "duplicates" in res) expect(res.duplicates[0].sfName).toBe("DUP");
    expect(calls.some((c) => c.text.includes("INSERT INTO fcr_core.trailer"))).toBe(false);
  });

  it("confirmDuplicate bypasses dedupe and INSERTs, engine-derived status included", async () => {
    const { db, calls } = fakeDb((text) => {
      if (text.startsWith("SELECT 1")) return { rows: [{ "?column?": 1 }] };
      return { rows: [], rowCount: 1 };
    });
    const res = await createUnit(
      trailerSpec,
      form({ sf_name: "NEW-2", fcr_collision_account: "a", fcr_collision_contact: "c", pickup_city: "Sparta" }),
      { username: "vknotts", name: "Van" },
      db,
      { confirmDuplicate: true },
    );
    expect(res.ok).toBe(true);
    const insert = calls.find((c) => c.text.includes("INSERT INTO fcr_core.trailer"));
    expect(insert).toBeDefined();
    // The engine seeded "Awaiting Pickup" (pickup address present) — the INSERT carries it.
    expect(insert!.params).toContain("Awaiting Pickup");
    expect(insert!.text).toContain("created_at, updated_at");
  });

  it("reference existence check filters soft-deleted rows (deleted_at IS NULL) and blocks on not-found", async () => {
    const { db, calls } = fakeDb((text) => {
      // Reference SELECT returns no rows (row is soft-deleted / absent) → reference not found.
      if (text.startsWith("SELECT 1")) return { rows: [] };
      return { rows: [], rowCount: 1 };
    });
    const res = await createUnit(
      trailerSpec,
      form({ sf_name: "NEW-3", fcr_collision_account: "gone", fcr_collision_contact: "c" }),
      { username: "vknotts", name: "Van" },
      db,
    );
    expect(res.ok).toBe(false);
    if (!res.ok && "errors" in res) {
      expect(res.errors.map((e) => e.field)).toContain("fcr_collision_account");
    }
    // The fix: the reference query must exclude soft-deleted rows.
    const refCall = calls.find((c) => c.text.startsWith("SELECT 1"));
    expect(refCall?.text).toContain("deleted_at IS NULL");
    expect(calls.some((c) => c.text.includes("INSERT INTO"))).toBe(false);
  });

  it("blocks a create missing the required account/contact (no INSERT)", async () => {
    const { db, calls } = fakeDb(() => ({ rows: [], rowCount: 1 }));
    const res = await createUnit(truckSpec, form({ sf_name: "T-1" }), { username: "vknotts", name: "Van" }, db);
    expect(res.ok).toBe(false);
    if (!res.ok && "errors" in res) {
      expect(res.errors.map((e) => e.field)).toContain("fcr_collision_customer");
    }
    expect(calls.some((c) => c.text.includes("INSERT INTO"))).toBe(false);
  });
});

// ── SF-parity fields now editable (fcr-trailers epic #4, slice 3 Piece B) ──────────
// The 8 fields fcr_core gained in fcr-dispatch#88 (Piece A rendered them read-only) are now in
// the editable form set + coerced/synced like the rest of the trailer app.
describe("trailer SF-parity fields — editable (Piece B)", () => {
  const EIGHT = [
    "parts_notes", "invoice_2", "invoicing_contact", "invoice_notes",
    "rework", "rework_date", "rework_start_date", "rework_end_date",
  ];

  it("all 8 are in the editable form spec, in their SF page-layout sections", () => {
    const bySection = new Map(trailerSpec.formFields.map((f) => [f.column, f.section]));
    for (const c of EIGHT) expect(bySection.has(c)).toBe(true);
    expect(bySection.get("parts_notes")).toBe("parts");
    expect(bySection.get("invoice_2")).toBe("invoice");
    expect(bySection.get("invoicing_contact")).toBe("invoice");
    expect(bySection.get("invoice_notes")).toBe("invoice");
    for (const c of ["rework", "rework_date", "rework_start_date", "rework_end_date"]) {
      expect(bySection.get(c)).toBe("rework");
    }
  });

  it("rework is a real boolean: Yes→true, No→false, blank→null (not the string 'Yes')", () => {
    const c = (raw: string) => coerceField("rework", raw, TRAILER_NUMERIC_COLS, TRAILER_DATE_COLS, TRAILER_BOOL_COLS);
    expect(c("Yes")).toBe(true);
    expect(c("No")).toBe(false);
    expect(c("")).toBe(null);
    expect(c("true")).toBe(true);
    // Guard the whole point of boolCols: without it, "Yes" would bind as text into a boolean column.
    expect(coerceField("rework", "Yes", TRAILER_NUMERIC_COLS, TRAILER_DATE_COLS)).toBe("Yes");
  });

  it("parseEdits coerces the 8 per type (rework→bool, rework dates→date, notes→text)", () => {
    const edits = parseEdits(
      form({
        rework: "Yes",
        rework_date: "2026-09-10",
        rework_start_date: "2026-09-11",
        rework_end_date: "2026-09-12",
        invoice_2: "INV-2",
        invoicing_contact: "Jane Doe",
        invoice_notes: "swap billing",
        parts_notes: "waiting on axle",
      }),
      trailerSpec.formFields,
      trailerSpec.numericCols,
      trailerSpec.dateCols,
      trailerSpec.boolCols,
    );
    expect(edits.rework).toBe(true);
    expect(edits.rework_date).toBe("2026-09-10");
    expect(edits.rework_start_date).toBe("2026-09-11");
    expect(edits.invoice_2).toBe("INV-2");
    expect(edits.invoicing_contact).toBe("Jane Doe");
    expect(edits.parts_notes).toBe("waiting on axle");
  });

  it("engine stamps Invoice Date when Invoice #2 is first entered (SF keys off both invoices)", () => {
    // invoice_1 already set (so its clause can't be what fires); invoice_2 newly entered.
    const r = applyTrailerStatusEngine(
      { status: "Approved", invoice_1: "INV-1" },
      { invoice_2: "INV-2" },
      { today: TODAY },
    );
    expect(r.derived.invoice_date).toBe(TODAY);
  });

  it("engine does NOT re-stamp Invoice Date when one already exists", () => {
    const r = applyTrailerStatusEngine(
      { status: "Approved", invoice_date: "2026-01-01" },
      { invoice_2: "INV-2" },
      { today: TODAY },
    );
    expect(r.derived.invoice_date).toBeUndefined();
  });
});

// ── Rework coupling — bidirectional + auto-date (SCOPE §924, Van 2026-09-16) ────────
describe("trailer rework coupling — checkbox ↔ REWORK status", () => {
  it("ticking rework=Yes advances status→REWORK, sets rework + rework_date + status_date + name", () => {
    const r = applyTrailerStatusEngine(
      { status: "Repair in Progress", sf_name: "T-200", rework: false },
      { rework: true },
      { today: TODAY },
    );
    expect(r.derived.status).toBe("REWORK");
    expect(r.derived.rework).toBe(true);
    expect(r.derived.rework_date).toBe(TODAY);
    expect(r.derived.status_date).toBe(TODAY);
    expect(r.derived.sf_name).toBe("T-200 - REWORK");
  });

  it("picking status REWORK also sets the rework checkbox + rework_date (the other direction)", () => {
    const r = applyTrailerStatusEngine(
      { status: "Repair Complete", sf_name: "T-201" },
      { status: "REWORK" },
      { today: TODAY },
    );
    expect(r.derived.status).toBe("REWORK");
    expect(r.derived.rework).toBe(true);
    expect(r.derived.rework_date).toBe(TODAY);
  });

  it("does not overwrite an existing rework_date", () => {
    const r = applyTrailerStatusEngine(
      { status: "Repair in Progress", rework: false, rework_date: "2026-01-01" },
      { rework: true },
      { today: TODAY },
    );
    expect(r.derived.status).toBe("REWORK");
    expect(r.derived.rework_date).toBeUndefined(); // before already had one → not re-stamped
  });

  it("no churn when rework is already on", () => {
    const r = applyTrailerStatusEngine(
      { status: "REWORK", rework: true, sf_name: "T-202 - REWORK" },
      { rework: true },
      { today: TODAY },
    );
    expect(r.derived.status).toBeUndefined();
    expect(r.derived.rework).toBeUndefined();
    expect(r.derived.sf_name).toBeUndefined();
  });

  it("a non-REWORK status change does not force rework on", () => {
    const r = applyTrailerStatusEngine(
      { status: "Approved", rework: false },
      { status: "Repair in Progress" },
      { today: TODAY },
    );
    expect(r.derived.rework).toBeUndefined();
  });

  // Regression (review #18): rework turn-on is TERMINAL — the Awaiting-Customer-Pickup remap must
  // not clobber status back off REWORK while rework stays true.
  it("ticking rework wins over the Awaiting-Customer-Pickup remap (status stays REWORK)", () => {
    const r = applyTrailerStatusEngine(
      { status: "Awaiting Delivery", delivery_driver: "CUSTOMER PICKUP", rework: false, sf_name: "T-300" },
      { rework: true },
      { today: TODAY },
    );
    expect(r.derived.status).toBe("REWORK");
    expect(r.derived.rework).toBe(true);
  });

  // Regression (review #18): re-ticking rework on a unit already in REWORK must not re-stamp
  // status_date or report a phantom status change.
  it("no status_date churn when already in REWORK", () => {
    const r = applyTrailerStatusEngine(
      { status: "REWORK", rework: false },
      { rework: true },
      { today: TODAY },
    );
    expect(r.derived.rework).toBe(true); // the checkbox value is still applied
    expect(r.derived.status).toBeUndefined(); // no phantom status change
    expect(r.derived.status_date).toBeUndefined(); // not re-stamped
    expect(r.statusChanged).toBe(false);
  });

  // Regression (review #18): a brand-new unit can't be in rework — the checkbox trigger is edit-only.
  it("create-with-rework does NOT flip the intake status to REWORK", () => {
    const r = applyTrailerStatusEngine(
      {},
      { pickup_driver: "CUSTOMER DROP OFF", rework: true },
      { isNew: true, today: TODAY },
    );
    expect(r.derived.status).toBe("Received"); // the intake status, not REWORK
    expect(r.derived.rework).toBeUndefined(); // engine doesn't auto-force it on create
  });
});

// ── Field-scoped reverse-sync: updateUnit records changed cols into dispatch_dirty_cols (§2.0) ──
describe("updateUnit — dispatch_dirty_cols (field-scoped reverse-sync)", () => {
  it("unions the changed business columns into dispatch_dirty_cols on the UPDATE", async () => {
    const ID = "11111111-1111-1111-1111-111111111111";
    const { db, calls } = fakeDb((text) => {
      if (text.includes("__guard")) {
        // before-image SELECT
        return { rows: [{ id: ID, __guard: "2026-09-16T00:00:00.000Z", status: "Received", sf_name: "T-1", status_notes: "old" }] };
      }
      return { rows: [], rowCount: 1 }; // the UPDATE
    });
    const res = await updateUnit(trailerSpec, ID, form({ status_notes: "new note" }), { username: "vknotts", name: "Van" }, db);
    expect(res.ok).toBe(true);

    const upd = calls.find((c) => c.text.includes("UPDATE fcr_core.trailer"));
    expect(upd).toBeTruthy();
    expect(upd!.text).toContain("dispatch_dirty_cols = ARRAY(SELECT DISTINCT unnest");
    // the changed column is bound as a text[] param
    const arrayParam = upd!.params.find((p) => Array.isArray(p)) as string[] | undefined;
    expect(arrayParam).toContain("status_notes");
  });

  it("trailer: setting status to 'Customer Drop Off' co-stamps the pickup arrangement (durable board marker)", async () => {
    const ID = "55555555-5555-5555-5555-555555555555";
    const { db, calls } = fakeDb((text) => {
      if (text.includes("__guard")) {
        return { rows: [{ id: ID, __guard: "2026-09-16T00:00:00.000Z", status: "Awaiting Pickup", sf_name: "T-9" }] };
      }
      return { rows: [], rowCount: 1 };
    });
    const res = await updateUnit(trailerSpec, ID, form({ status: "Customer Drop Off" }), { username: "vknotts", name: "Van" }, db);
    expect(res.ok).toBe(true);
    const upd = calls.find((c) => c.text.includes("UPDATE fcr_core.trailer"));
    expect(upd).toBeTruthy();
    expect(upd!.text).toContain("pickup_driver ="); // the durable arrangement is co-written
    expect(upd!.params).toContain("CUSTOMER DROP OFF"); // the UPPERCASE domain-exact arrangement value
    const arrayParam = upd!.params.find((p) => Array.isArray(p)) as string[] | undefined;
    expect(arrayParam).toContain("pickup_driver"); // and dirty-stamped so it pushes + is forward-guarded
    expect(arrayParam).toContain("status");
  });

  it("trailer: setting status to 'Awaiting Customer Pickup' co-stamps delivery_driver=CUSTOMER PICKUP (satisfies the validator)", async () => {
    const ID = "66666666-6666-6666-6666-666666666666";
    const { db, calls } = fakeDb((text) => {
      if (text.includes("__guard")) {
        return { rows: [{ id: ID, __guard: "2026-09-16T00:00:00.000Z", status: "Awaiting Delivery", sf_name: "T-6" }] };
      }
      return { rows: [], rowCount: 1 };
    });
    const res = await updateUnit(trailerSpec, ID, form({ status: "Awaiting Customer Pickup" }), { username: "vknotts", name: "Van" }, db);
    expect(res.ok).toBe(true); // co-stamp sets delivery_driver before validate, so the delivery-driver rule passes
    const upd = calls.find((c) => c.text.includes("UPDATE fcr_core.trailer"));
    expect(upd!.text).toContain("delivery_driver =");
    expect(upd!.params).toContain("CUSTOMER PICKUP");
  });

  it("truck: setting status to 'Customer Drop Off' co-stamps pickup_tow_drive (truck delivery has no customer co-stamp)", async () => {
    const ID = "88888888-8888-8888-8888-888888888888";
    const { db, calls } = fakeDb((text) => {
      if (text.startsWith("SELECT 1")) return { rows: [{ "?column?": 1 }] };
      if (text.includes("__guard")) {
        return { rows: [{ id: ID, __guard: "2026-09-16T00:00:00.000Z", status: "Awaiting Pickup Info", sf_name: "TRK-9", fcr_collision_customer: "a1Bxx" }] };
      }
      return { rows: [], rowCount: 1 };
    });
    const res = await updateUnit(truckSpec, ID, form({ status: "Customer Drop Off" }), { username: "vknotts", name: "Van" }, db);
    expect(res.ok).toBe(true);
    const upd = calls.find((c) => c.text.includes("UPDATE fcr_core.truck"));
    expect(upd!.text).toContain("pickup_tow_drive =");
    expect(upd!.params).toContain("Customer Drop Off");
  });

  it("does NOT co-stamp the arrangement when the edit explicitly sets it, nor when status is unchanged", async () => {
    const ID = "77777777-7777-7777-7777-777777777777";
    // status already Customer Drop Off, editing an unrelated field → status unchanged → no re-stamp
    const { db, calls } = fakeDb((text) => {
      if (text.includes("__guard")) {
        return { rows: [{ id: ID, __guard: "2026-09-16T00:00:00.000Z", status: "Customer Drop Off", sf_name: "T-8", status_notes: "old", pickup_driver: "Customer Drop Off" }] };
      }
      return { rows: [], rowCount: 1 };
    });
    const res = await updateUnit(trailerSpec, ID, form({ status_notes: "new" }), { username: "vknotts", name: "Van" }, db);
    expect(res.ok).toBe(true);
    const upd = calls.find((c) => c.text.includes("UPDATE fcr_core.trailer"));
    expect(upd!.text).not.toContain("pickup_driver ="); // not re-stamped on an unrelated edit
  });

  it("a no-op edit writes nothing (no UPDATE, no dirty-col stamp)", async () => {
    const ID = "22222222-2222-2222-2222-222222222222";
    const { db, calls } = fakeDb(() => ({
      rows: [{ id: ID, __guard: "2026-09-16T00:00:00.000Z", status: "Received", sf_name: "T-1", status_notes: "same" }],
    }));
    const res = await updateUnit(trailerSpec, ID, form({ status_notes: "same" }), { username: "vknotts", name: "Van" }, db);
    expect(res.ok).toBe(true);
    expect(calls.some((c) => c.text.includes("UPDATE fcr_core.trailer"))).toBe(false);
  });

  // End-to-end proof the estimator-freeze fix holds THROUGH updateUnit (round-1 HIGH): pipeline.ts threads the
  // before-image into validate, and validateTruck scopes the estimator check to a CHANGED value.
  it("truck: editing an unrelated field on a legacy out-of-domain estimator row is NOT frozen", async () => {
    const ID = "33333333-3333-3333-3333-333333333333";
    const { db } = fakeDb((text) => {
      if (text.startsWith("SELECT 1")) return { rows: [{ "?column?": 1 }] }; // ref existence
      if (text.includes("__guard")) {
        // legacy before-image: estimator_name holds a full name the old runTransition wrote
        return { rows: [{ id: ID, __guard: "2026-09-16T00:00:00.000Z", status: "Estimating", sf_name: "TRK-1", estimator_name: "Jordan" }] };
      }
      return { rows: [], rowCount: 1 }; // the UPDATE
    });
    // Edit ONLY shop — estimator_name unchanged → the guard must not fire.
    const res = await updateUnit(truckSpec, ID, form({ shop: "Sparta" }), { username: "vknotts", name: "Van" }, db);
    expect(res.ok).toBe(true);
  });

  it("truck: CHANGING estimator_name to an out-of-domain value IS refused through updateUnit", async () => {
    const ID = "44444444-4444-4444-4444-444444444444";
    const { db } = fakeDb((text) => {
      if (text.startsWith("SELECT 1")) return { rows: [{ "?column?": 1 }] };
      if (text.includes("__guard")) {
        return { rows: [{ id: ID, __guard: "2026-09-16T00:00:00.000Z", status: "Estimating", sf_name: "TRK-2", estimator_name: "JR" }] };
      }
      return { rows: [], rowCount: 1 };
    });
    const res = await updateUnit(truckSpec, ID, form({ estimator_name: "Bob" }), { username: "vknotts", name: "Van" }, db);
    expect(res.ok).toBe(false);
    if (!res.ok && "errors" in res) expect(res.errors.some((e) => e.field === "estimator_name")).toBe(true);
  });
});

// ── Rework validation guards — enforce the invariant server-side (§924, review #39) ────────
describe("trailer rework validation guards", () => {
  it("EDIT turn-off: blocks clearing rework while status is REWORK", () => {
    expect(validateTrailer({ status: "REWORK", rework: false }, { isNew: false }).some((e) => e.field === "rework")).toBe(true);
  });
  it("allows rework=false when status is not REWORK", () => {
    expect(validateTrailer({ status: "Approved", rework: false }, {}).some((e) => e.field === "rework")).toBe(false);
  });
  it("does not trip on a legacy null rework while REWORK (only an explicit clear)", () => {
    expect(validateTrailer({ status: "REWORK", rework: null }, {}).some((e) => e.field === "rework")).toBe(false);
  });
  it("CREATE: blocks rework=true with a non-REWORK status (the crafted-POST hole)", () => {
    expect(
      validateTrailer({ status: "Received", rework: true, fcr_collision_account: "a", fcr_collision_contact: "c" }, { isNew: true }).some(
        (e) => e.field === "rework",
      ),
    ).toBe(true);
  });
  it("CREATE: allows rework=true when status IS REWORK", () => {
    expect(
      validateTrailer({ status: "REWORK", rework: true, fcr_collision_account: "a", fcr_collision_contact: "c" }, { isNew: true }).some(
        (e) => e.field === "rework",
      ),
    ).toBe(false);
  });
});

// Truck Estimate-Information edit surface (epic fcr-estimating#60 S2): the 19 editable fields are in the
// truck spec, in the SF page-layout sections, and coerce per type. Pins the set so a regression that drops
// a field (silently making it uneditable / unable to reverse-sync) fails here.
describe("truckSpec — Estimate Information edit fields (#60 S2)", () => {
  const ESTIMATE = [
    "estimate_sent_date", "estimate_completed", "estimate_approved", "estimate_finalized",
    "body_hours", "body_s_hours", "frame_hours", "mechanical_hours", "refinish_hours",
    "total_lines_on_estimate", "estimate_notes", "revised_estimate_notes", "total_sales",
  ];
  const FINALIZED = [
    "finalized_body_hours", "finalized_frame_hours", "finalized_mechanical_hours",
    "finalized_refinish_hours", "total_billed_hours", "finalized_total_sales",
  ];

  it("all 19 are in the form spec, in the estimate / finalized sections", () => {
    const bySection = new Map(truckSpec.formFields.map((f) => [f.column, f.section]));
    for (const c of ESTIMATE) expect(bySection.get(c), `${c} missing/mis-sectioned`).toBe("estimate");
    for (const c of FINALIZED) expect(bySection.get(c), `${c} missing/mis-sectioned`).toBe("finalized");
  });

  it("sales-$ are editable number fields (the estimating dept owns the figure)", () => {
    const byCol = new Map(truckSpec.formFields.map((f) => [f.column, f]));
    expect(byCol.get("total_sales")?.input).toBe("number");
    expect(byCol.get("finalized_total_sales")?.input).toBe("number");
  });

  it("parseEdits coerces each per type: dates→date, hours/lines/sales→number, notes→text", () => {
    const edits = parseEdits(
      form({
        estimate_completed: "2026-11-10",
        body_s_hours: "12.5",
        total_lines_on_estimate: "42",
        total_sales: "15000",
        finalized_total_sales: "15250.5",
        estimate_notes: "two panels",
      }),
      truckSpec.formFields, truckSpec.numericCols, truckSpec.dateCols, truckSpec.boolCols,
    );
    expect(edits.estimate_completed).toBe("2026-11-10");
    expect(edits.body_s_hours).toBe(12.5);
    expect(edits.total_lines_on_estimate).toBe(42);
    expect(edits.total_sales).toBe(15000);
    expect(edits.finalized_total_sales).toBe(15250.5);
    expect(edits.estimate_notes).toBe("two panels");
  });

  it("the computed rollups are NOT editable columns (SF formulas)", () => {
    const cols = new Set(truckSpec.formFields.map((f) => f.column));
    expect(cols.has("total_estimated_hours")).toBe(false);
    expect(cols.has("finalized_total_hours")).toBe(false);
    // and they are not mis-classified as numeric/date edit cols either
    expect(TRUCK_NUMERIC_COLS.has("total_estimated_hours")).toBe(false);
    expect(TRUCK_DATE_COLS.has("total_estimated_hours")).toBe(false);
  });
});

// #60 S2 review fix — a non-numeric money/hours entry must coerce to null, NOT 0. Negative control: the
// pre-fix code did `Number(strip("N/A"))` = Number("") = 0, silently writing $0 and reverse-syncing it to
// SF; these assertions FAIL against that old behavior (0 !== null) and pass only with the empty→null guard.
describe("coerceField — non-numeric numeric input → null, not 0 (#60 S2 money-coercion fix)", () => {
  const num = (raw: string) => coerceField("total_sales", raw, TRUCK_NUMERIC_COLS, TRUCK_DATE_COLS);
  it("all-non-numeric strings → null (would be 0 before the fix)", () => {
    expect(num("N/A")).toBe(null);
    expect(num("TBD")).toBe(null);
    expect(num("pending")).toBe(null);
  });
  it("blank → null; real numbers still coerce", () => {
    expect(num("")).toBe(null);
    expect(num("15000")).toBe(15000);
    expect(num("$15,250.50")).toBe(15250.5);
    expect(num("-3")).toBe(-3);
  });
});

describe("customerHandledArrangement — status → durable leg arrangement", () => {
  it("maps customer-handled statuses to the DOMAIN-EXACT column + value per unit type", () => {
    // trailer: UPPERCASE arrangement constants (match the <select> options + the delivery validator)
    expect(customerHandledArrangement("trailer", "Customer Drop Off")).toEqual({ col: "pickup_driver", value: "CUSTOMER DROP OFF" });
    expect(customerHandledArrangement("trailer", "Awaiting Customer Pickup")).toEqual({ col: "delivery_driver", value: "CUSTOMER PICKUP" });
    // truck pickup: the "Customer Drop Off" PICKUP_MODES value; truck delivery has no customer option → null
    expect(customerHandledArrangement("truck", "Customer Drop Off")).toEqual({ col: "pickup_tow_drive", value: "Customer Drop Off" });
    expect(customerHandledArrangement("truck", "Awaiting Customer Pickup")).toBeNull();
  });
  it("is case/space tolerant on the status text", () => {
    expect(customerHandledArrangement("trailer", "  customer drop off ")).toEqual({ col: "pickup_driver", value: "CUSTOMER DROP OFF" });
  });
  it("returns null for non-customer-handled statuses, null status, and non-unit tables", () => {
    expect(customerHandledArrangement("trailer", "Awaiting Pickup")).toBeNull();
    expect(customerHandledArrangement("truck", "Delivered")).toBeNull();
    expect(customerHandledArrangement("trailer", null)).toBeNull();
    expect(customerHandledArrangement("trailer", undefined)).toBeNull();
    expect(customerHandledArrangement("donor", "Customer Drop Off")).toBeNull();
  });
});

describe("trailer status engine — delivery info → Awaiting Delivery (Kristen, #657)", () => {
  const TODAY_D = "2026-09-15";
  const addr = {
    delivery_address: "100 Dock St", delivery_city: "Livingston", delivery_state: "TN", delivery_zip_code: "38570",
  };
  it("delivery info entered on a Repair Complete trailer → Awaiting Delivery", () => {
    const r = applyTrailerStatusEngine({ status: "Repair Complete" }, { ...addr }, { today: TODAY_D });
    expect(r.derived.status).toBe("Awaiting Delivery");
    expect(r.derived.status_date).toBe(TODAY_D);
    expect(r.emails).toContain("FCR_Trailers_Awaiting_Delivery");
  });
  it("delivery info + CUSTOMER PICKUP driver → Awaiting Customer Pickup", () => {
    const r = applyTrailerStatusEngine(
      { status: "Repair Complete" },
      { ...addr, delivery_driver: "CUSTOMER PICKUP" },
      { today: TODAY_D },
    );
    expect(r.derived.status).toBe("Awaiting Customer Pickup");
  });
  it("incomplete delivery address → no move (negative control)", () => {
    const r = applyTrailerStatusEngine(
      { status: "Repair Complete" },
      { delivery_address: "100 Dock St", delivery_city: "Livingston", delivery_state: "TN" },
      { today: TODAY_D },
    );
    expect(r.derived.status).toBeUndefined();
  });
  it("pre-repair status → no move even with a full address (SF precondition)", () => {
    const r = applyTrailerStatusEngine({ status: "Estimating" }, { ...addr }, { today: TODAY_D });
    expect(r.derived.status).toBeUndefined();
  });
  it("address ALREADY complete → no re-fire on an unrelated edit (newly-entered guard)", () => {
    const r = applyTrailerStatusEngine(
      { status: "Repair Complete", ...addr },
      { delivery_notes: "call ahead" },
      { today: TODAY_D },
    );
    expect(r.derived.status).toBeUndefined();
  });
  it("same-submit repair-complete + address drops the superseded Repair-Complete email", () => {
    const r = applyTrailerStatusEngine(
      { status: "Approved" },
      { repair_completion_date: "2026-09-14", ...addr },
      { today: TODAY_D },
    );
    expect(r.derived.status).toBe("Awaiting Delivery");
    expect(r.emails).toContain("FCR_Trailers_Awaiting_Delivery");
    expect(r.emails).not.toContain("FCR_Trailers_Repair_Complete");
  });
  it("same-submit repair-complete + address still stamps completion 100%", () => {
    const r = applyTrailerStatusEngine(
      { status: "Approved" },
      { repair_completion_date: "2026-09-14", ...addr },
      { today: TODAY_D },
    );
    expect(r.derived.status).toBe("Awaiting Delivery");
    expect(r.derived.completetion_percentage).toBe(100);
  });
});
