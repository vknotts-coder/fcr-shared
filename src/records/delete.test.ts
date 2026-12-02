import { describe, it, expect, vi, afterEach } from "vitest";
import { softDeleteUnit, restoreUnit, unitDeleteBlockers, isUnitKind, RECOVERY_WINDOW_DAYS, type Queryable, type CommitWithEvent } from "./delete.js";
import { canDeleteRecords, recordDeleteUsers } from "./flags.js";

// A fake Queryable that routes by a substring of the SQL to a canned rows result (first match wins) and records
// every query text so a test can assert what was asked.
function fakeClient(routes: [string, Record<string, unknown>[]][]): Queryable & { texts: string[] } {
  const texts: string[] = [];
  return {
    texts,
    query: (async (text: string) => {
      texts.push(text);
      for (const [needle, rows] of routes) if (text.includes(needle)) return { rows };
      return { rows: [] };
    }) as Queryable["query"],
  };
}

const okCommit = () => vi.fn<CommitWithEvent>(async () => ({ correlationId: "c" }));
const PRE = "sf_name FROM fcr_core.truck WHERE id = $1 AND deleted_at IS NULL";
const POST = "pending_delete_at::text";

describe("isUnitKind", () => {
  it("accepts only truck/trailer", () => {
    expect(isUnitKind("truck")).toBe(true);
    expect(isUnitKind("trailer")).toBe(true);
    expect(isUnitKind("customer")).toBe(false);
    expect(isUnitKind("")).toBe(false);
  });
});

describe("unitDeleteBlockers", () => {
  it("returns the non-zero history surfaces (coerced to numbers)", async () => {
    const client = fakeClient([["WITH b AS", [{ label: "dispatch runs", n: "3" }, { label: "photos", n: "2" }]]]);
    expect(await unitDeleteBlockers(client, "truck", "u1")).toEqual([
      { label: "dispatch runs", count: 3 },
      { label: "photos", count: 2 },
    ]);
  });

  it("empty ⇒ a clean unit", async () => {
    expect(await unitDeleteBlockers(fakeClient([]), "trailer", "u1")).toEqual([]);
  });

  // Pins the #538 round-1 fix: the enumeration MUST cover swap slots and the unit_sf_id-keyed surfaces, or a
  // used unit is judged clean and later hard-deleted from Salesforce. A dropped surface fails here.
  it("ENUMERATES every referencing surface (swap slots + unit_sf_id history), not just unit_id", async () => {
    const client = fakeClient([]);
    await unitDeleteBlockers(client, "truck", "u1");
    const sql = client.texts[0];
    expect(sql).toContain("swap_deliver_unit_id = $1");
    expect(sql).toContain("swap_pickup_unit_id = $1");
    expect(sql).toContain("fcr_core.unit_charge WHERE unit_sf_id =");
    expect(sql).toContain("fcr_core.driver_hook WHERE unit_sf_id =");
    expect(sql).toContain("fcr_core.driver_photo WHERE unit_sf_id =");
    expect(sql).toContain("fcr_core.driver_extra_miles WHERE unit_sf_id =");
    expect(sql).toContain("fcr_core.driver_receipt WHERE for_unit_sf_id =");
    expect(sql).toContain("fcr_core.friction_feedback WHERE unit_sf_id =");
    // backorder parts key on sf_id (SF lookup stores the record Id, not the Name) — pin the RHS, not just LHS
    expect(sql).toContain("fcr_core.truck_backorder_part WHERE unit_number = (SELECT sf_id");
  });
});

describe("softDeleteUnit", () => {
  it("REFUSES a unit with history and never writes (block-if-history)", async () => {
    const commit = okCommit();
    const client = fakeClient([["WITH b AS", [{ label: "dispatch runs", n: "5" }]]]);
    const r = await softDeleteUnit(commit, client, { kind: "truck", unitId: "u1", actorLabel: "Van" });
    expect(r).toEqual({ ok: false, reason: "blocked", blockers: [{ label: "dispatch runs", count: 5 }] });
    expect(commit).not.toHaveBeenCalled();
  });

  it("returns not_found when the unit is missing/already deleted — no write", async () => {
    const commit = okCommit();
    const client = fakeClient([["WITH b AS", []], [PRE, []]]);
    const r = await softDeleteUnit(commit, client, { kind: "truck", unitId: "u1", actorLabel: "Van" });
    expect(r).toEqual({ ok: false, reason: "not_found" });
    expect(commit).not.toHaveBeenCalled();
  });

  it("soft-hides a clean unit via an audited, history-guarded UPDATE and opens the 30-day window", async () => {
    const commit = okCommit();
    const client = fakeClient([
      ["WITH b AS", []],
      [PRE, [{ sf_name: "WM 1" }]],
      [POST, [{ pending_delete_at: "2026-12-31T00:00:00Z" }]], // read-back confirms the UPDATE landed
    ]);
    const r = await softDeleteUnit(commit, client, { kind: "truck", unitId: "u1", actorLabel: "Van" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(new Date(r.purgeAt).getTime()).toBeGreaterThan(Date.now());
    expect(commit).toHaveBeenCalledOnce();
    const [input, mutation] = commit.mock.calls[0];
    expect(input).toMatchObject({ action: "record.delete", resourceType: "truck", resourceId: "u1", actor: { label: "Van" } });
    expect(input.metadata).toMatchObject({ unitNumber: "WM 1", recoveryWindowDays: RECOVERY_WINDOW_DAYS });
    expect(mutation.text).toContain("UPDATE fcr_core.truck");
    expect(mutation.text).toContain("pending_delete_purge_at = NOW() + ($3 || ' days')::interval");
    // the no-history guard is ATOMIC in the write, over the same surfaces
    expect(mutation.text).toContain("AND NOT (");
    expect(mutation.text).toContain("EXISTS (SELECT 1 FROM fcr_core.schedule_run");
    expect(mutation.text).toContain("swap_deliver_unit_id = $1");
    expect(mutation.params).toEqual(["u1", "Van", String(RECOVERY_WINDOW_DAYS), "truck"]);
  });

  it("returns blocked when the atomic guard matched 0 rows due to a raced-in blocker (read-back null)", async () => {
    const commit = okCommit();
    let blockersCall = 0;
    // blockers: clean on the first check, dirty on the post-write re-check (a row appeared in the window)
    const client: Queryable = {
      query: (async (text: string) => {
        if (text.includes("WITH b AS")) return { rows: ++blockersCall === 1 ? [] : [{ label: "charges", n: "1" }] };
        if (text.includes(PRE)) return { rows: [{ sf_name: "WM 1" }] };
        if (text.includes(POST)) return { rows: [{ pending_delete_at: null }] }; // UPDATE matched nothing
        return { rows: [] };
      }) as Queryable["query"],
    };
    const r = await softDeleteUnit(commit, client, { kind: "truck", unitId: "u1", actorLabel: "Van" });
    expect(r).toEqual({ ok: false, reason: "blocked", blockers: [{ label: "charges", count: 1 }] });
  });
});

describe("restoreUnit", () => {
  it("restores ONLY an app-pending-deleted unit (guarded on pending_delete_at), clearing the window", async () => {
    const commit = okCommit();
    const client = fakeClient([["SELECT sf_name FROM fcr_core.truck WHERE id = $1 AND pending_delete_at IS NOT NULL", [{ sf_name: "WM 1" }]]]);
    const r = await restoreUnit(commit, client, { kind: "truck", unitId: "u1", actorLabel: "Van" });
    expect(r).toEqual({ ok: true });
    const [input, mutation] = commit.mock.calls[0];
    expect(input).toMatchObject({ action: "record.restore", resourceType: "truck" });
    expect(mutation.text).toContain("deleted_at = NULL");
    expect(mutation.text).toContain("WHERE id = $1 AND pending_delete_at IS NOT NULL");
    // #539 r1: a past-due unit (being purged) must NOT be restorable — the guard carries the purge-window bound
    expect(mutation.text).toContain("pending_delete_purge_at > NOW()");
  });

  it("does NOT restore a reconcile soft-delete (no pending_delete_at) — never resurrects an SF-deleted row", async () => {
    const commit = okCommit();
    const r = await restoreUnit(commit, fakeClient([]), { kind: "truck", unitId: "u1", actorLabel: "Van" });
    expect(r).toEqual({ ok: false });
    expect(commit).not.toHaveBeenCalled();
  });
});

describe("canDeleteRecords (gate)", () => {
  const prev = process.env.RECORD_DELETE_USERS;
  afterEach(() => { process.env.RECORD_DELETE_USERS = prev; });

  it("fail-closed when unset — nobody can delete", () => {
    delete process.env.RECORD_DELETE_USERS;
    expect(canDeleteRecords("amanda")).toBe(false);
    expect(canDeleteRecords(null)).toBe(false);
  });

  it("admits only the allowlisted logins, case/space-insensitive", () => {
    process.env.RECORD_DELETE_USERS = "amanda, jordan ,melissa";
    expect(recordDeleteUsers()).toEqual(["amanda", "jordan", "melissa"]);
    expect(canDeleteRecords("JORDAN")).toBe(true);
    expect(canDeleteRecords(" melissa ")).toBe(true);
    expect(canDeleteRecords("someoneelse")).toBe(false);
  });
});
