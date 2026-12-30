import { describe, it, expect } from "vitest";
import type { Queryable } from "../rbac/index.js";
import {
  TRUCK_BACKORDER_ALERT_TEXT,
  computeTruckRollupOnCreate,
  computeTruckRollupOnEdit,
} from "./rollup.js";
import { createTruckBackorderPart, updateTruckBackorderPart } from "./index.js";

const ACTOR = { username: "fred", name: "Fred Wright" };
const TRUCK_ID = "11111111-1111-4111-8111-111111111111";
const TRUCK_SF = "a0X000000TRUCK01";
const PART_ID = "22222222-2222-4222-8222-222222222222";
const TODAY = "2026-12-30";

function fd(obj: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(obj)) f.set(k, v);
  return f;
}

interface Call { text: string; params: unknown[]; }

// Fake Queryable that also answers the chicago-today SELECT and captures the parent-truck rollup UPDATE.
function fakeDb(opts: { before?: Record<string, unknown> | null } = {}) {
  const { before = null } = opts;
  const calls: Call[] = [];
  const db: Queryable = {
    async query<T>(text: string, params: unknown[] = []) {
      calls.push({ text, params });
      if (text.includes("AS today")) return { rows: [{ today: TODAY }] as T[] };
      if (text.includes("FROM fcr_core.truck WHERE id")) {
        return { rows: [{ id: TRUCK_ID, sf_id: TRUCK_SF, sf_name: "Truck 01" }] as T[] };
      }
      if (text.includes("FROM fcr_core.truck_backorder_part")) {
        return { rows: (before ? [{ id: PART_ID, __guard: "2026-11-17T00:00:00.000Z", unit_number: TRUCK_SF, ...before }] : []) as T[] };
      }
      return { rows: [{ "?column?": 1 }] as T[] }; // the gated write + the bare rollup UPDATE
    },
  };
  const truckUpdate = () => calls.find((c) => /UPDATE fcr_core\.truck SET/.test(c.text));
  return { db, calls, truckUpdate };
}

describe("computeTruckRollupOnCreate — mirrors FCR_Collision_Backorder_Parts_Created", () => {
  it("sets all three unconditionally; parts_eta tracks the child ETA", () => {
    expect(computeTruckRollupOnCreate("2026-12-15", TODAY)).toEqual({
      awaiting_parts_date: TODAY,
      backorder_text_for_email_alert: TRUCK_BACKORDER_ALERT_TEXT,
      parts_eta_date: "2026-12-15",
    });
  });
  it("a blank child ETA still sets parts_eta_date null (SF sets the field to the null value)", () => {
    expect(computeTruckRollupOnCreate(null, TODAY).parts_eta_date).toBeNull();
    expect(computeTruckRollupOnCreate(undefined, TODAY).parts_eta_date).toBeNull();
  });
  it("the alert text matches the SF literal byte-for-byte", () => {
    expect(TRUCK_BACKORDER_ALERT_TEXT).toBe("***Parts on Backorder***");
  });
});

describe("computeTruckRollupOnEdit — mirrors FCR_Collision_Backorder_Parts_Edited", () => {
  it("rolls up a changed+non-null ETA", () => {
    expect(computeTruckRollupOnEdit(["estimated_arrival_date"], { estimated_arrival_date: "2026-12-20" }))
      .toEqual({ parts_eta_date: "2026-12-20" });
  });
  it("rolls up a changed+non-null all-parts-received date", () => {
    expect(computeTruckRollupOnEdit(["all_parts_received_date"], { all_parts_received_date: "2026-12-22" }))
      .toEqual({ parts_on_backorder_received: "2026-12-22" });
  });
  it("rolls up both when both changed", () => {
    expect(computeTruckRollupOnEdit(
      ["estimated_arrival_date", "all_parts_received_date"],
      { estimated_arrival_date: "2026-12-20", all_parts_received_date: "2026-12-22" },
    )).toEqual({ parts_eta_date: "2026-12-20", parts_on_backorder_received: "2026-12-22" });
  });
  it("CLEARING a field to null does not roll up (SF start filter requires IsNull=false) — parent keeps its value", () => {
    expect(computeTruckRollupOnEdit(["estimated_arrival_date"], { estimated_arrival_date: null })).toEqual({});
  });
  it("a field not in the changed set is ignored even if present", () => {
    expect(computeTruckRollupOnEdit(["po_number"], { estimated_arrival_date: "2026-12-20", po_number: "P9" })).toEqual({});
  });
});

describe("create write-path — rollup gate", () => {
  it("default (rollup off) writes NO parent truck update and reads no clock", async () => {
    const { db, calls, truckUpdate } = fakeDb();
    const r = await createTruckBackorderPart(db, TRUCK_ID, fd({ part_1: "ALT-1", estimated_arrival_date: "2026-12-15" }), ACTOR);
    expect(r.ok).toBe(true);
    expect(truckUpdate()).toBeUndefined();
    expect(calls.some((c) => c.text.includes("AS today"))).toBe(false);
  });
  it("rollup on stamps awaiting/alert/ETA on the PARENT, with NO reverse-sync bookkeeping", async () => {
    const { db, truckUpdate } = fakeDb();
    const r = await createTruckBackorderPart(db, TRUCK_ID, fd({ part_1: "ALT-1", estimated_arrival_date: "2026-12-15" }), ACTOR, { rollup: true });
    expect(r.ok).toBe(true);
    const upd = truckUpdate()!;
    expect(upd).toBeDefined();
    expect(upd.text).toContain("awaiting_parts_date");
    expect(upd.text).toContain("backorder_text_for_email_alert");
    expect(upd.text).toContain("parts_eta_date");
    // field-disjoint from reverse-sync: the shadow write must NOT dirty-mark or stamp local_edit_at
    expect(upd.text).not.toContain("dispatch_dirty_cols");
    expect(upd.text).not.toContain("local_edit_at");
    // values: today, the SF literal, the child ETA, then the parent truck id in the WHERE
    expect(upd.params).toEqual([TODAY, TRUCK_BACKORDER_ALERT_TEXT, "2026-12-15", TRUCK_ID]);
  });
});

describe("edit write-path — rollup gate", () => {
  const before = { part_1: "ALT-1", po_number: "P1", estimated_arrival_date: "2026-11-01", all_parts_received_date: null };
  it("rollup on + ETA changed stamps only parts_eta_date on the parent", async () => {
    const { db, truckUpdate } = fakeDb({ before });
    const r = await updateTruckBackorderPart(db, PART_ID, TRUCK_ID, fd({ estimated_arrival_date: "2026-12-20" }), ACTOR, { rollup: true });
    expect(r.ok).toBe(true);
    const upd = truckUpdate()!;
    expect(upd.text).toContain("parts_eta_date");
    expect(upd.text).not.toContain("awaiting_parts_date");
    expect(upd.params).toEqual(["2026-12-20", TRUCK_ID]);
  });
  it("rollup on but only a non-rollup field changed writes NO parent update", async () => {
    const { db, truckUpdate } = fakeDb({ before });
    const r = await updateTruckBackorderPart(db, PART_ID, TRUCK_ID, fd({ po_number: "P-NEW" }), ACTOR, { rollup: true });
    expect(r.ok).toBe(true);
    expect(truckUpdate()).toBeUndefined();
  });
  it("rollup off never touches the parent", async () => {
    const { db, truckUpdate } = fakeDb({ before });
    const r = await updateTruckBackorderPart(db, PART_ID, TRUCK_ID, fd({ estimated_arrival_date: "2026-12-20" }), ACTOR);
    expect(r.ok).toBe(true);
    expect(truckUpdate()).toBeUndefined();
  });
});
