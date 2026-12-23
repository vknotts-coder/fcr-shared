import { describe, it, expect } from "vitest";
import {
  decideApprovedMove,
  decideRevisedReset,
  APPROVED_TRIGGER_BY_TYPE,
  APPROVED_STATUS,
  REVISED_TRIGGER_BY_TYPE,
  REVISED_RESET_SOURCE_STATUS,
  type FormLike,
  type Queryable,
} from "./approve.js";

// A FormData-shaped stub backed by a Map (the real FormData satisfies FormLike structurally).
function form(entries: Record<string, string>): FormLike & { map: Map<string, string> } {
  const map = new Map(Object.entries(entries));
  return {
    map,
    get: (k) => (map.has(k) ? map.get(k)! : null),
    set: (k, v) => void map.set(k, v),
  };
}

// A Queryable that returns one before-row (or none) and records the SQL it was asked to run.
function stubDb(before: { trig: string | null; status: string | null } | null): Queryable & { lastSql: string; lastParams: unknown[] } {
  const db: Queryable & { lastSql: string; lastParams: unknown[] } = {
    lastSql: "",
    lastParams: [],
    async query<T>(text: string, params?: unknown[]) {
      db.lastSql = text;
      db.lastParams = params ?? [];
      return { rows: (before ? [before] : []) as T[] };
    },
  };
  return db;
}

describe("decideApprovedMove", () => {
  it("fires from Awaiting Approval when a new approved date is entered (truck)", async () => {
    const db = stubDb({ trig: null, status: "Awaiting Approval" });
    const fd = form({ estimate_approved: "2026-12-09" });
    const moved = await decideApprovedMove(db, { type: "truck", id: "u1", formData: fd, live: true });
    expect(moved).toBe(true);
    expect(fd.map.get("status")).toBe(APPROVED_STATUS);
    expect(db.lastSql).toContain("fcr_core.truck");
    expect(db.lastSql).toContain(APPROVED_TRIGGER_BY_TYPE.truck);
    expect(db.lastParams).toEqual(["u1"]);
  });

  it("uses the trailer approved-date column + trailer table for trailers", async () => {
    const db = stubDb({ trig: null, status: "Awaiting Approval" });
    const fd = form({ estimate_approved_date: "2026-12-09" });
    const moved = await decideApprovedMove(db, { type: "trailer", id: "u2", formData: fd, live: true });
    expect(moved).toBe(true);
    expect(fd.map.get("status")).toBe(APPROVED_STATUS);
    expect(db.lastSql).toContain("fcr_core.trailer");
    expect(db.lastSql).toContain(APPROVED_TRIGGER_BY_TYPE.trailer);
  });

  it("no-op when the gate is off (never queries, never injects status)", async () => {
    const db = stubDb({ trig: null, status: "Awaiting Approval" });
    const fd = form({ estimate_approved: "2026-12-09" });
    const moved = await decideApprovedMove(db, { type: "truck", id: "u1", formData: fd, live: false });
    expect(moved).toBe(false);
    expect(fd.map.has("status")).toBe(false);
    expect(db.lastSql).toBe(""); // short-circuits before any DB read
  });

  it("no-op when no approved date is submitted", async () => {
    const db = stubDb({ trig: null, status: "Awaiting Approval" });
    const fd = form({ estimate_approved: "  " });
    const moved = await decideApprovedMove(db, { type: "truck", id: "u1", formData: fd, live: true });
    expect(moved).toBe(false);
    expect(fd.map.has("status")).toBe(false);
  });

  it("no-op (CHANGED-only) when the submitted date equals the stored date", async () => {
    const db = stubDb({ trig: "2026-12-09", status: "Awaiting Approval" });
    const fd = form({ estimate_approved: "2026-12-09" });
    const moved = await decideApprovedMove(db, { type: "truck", id: "u1", formData: fd, live: true });
    expect(moved).toBe(false);
    expect(fd.map.has("status")).toBe(false);
  });

  it("no-op when the stored status is not Awaiting Approval (illegal source)", async () => {
    const db = stubDb({ trig: null, status: "Estimating" });
    const fd = form({ estimate_approved: "2026-12-09" });
    const moved = await decideApprovedMove(db, { type: "truck", id: "u1", formData: fd, live: true });
    expect(moved).toBe(false);
    expect(fd.map.has("status")).toBe(false);
  });

  it("no-op when the unit row is missing", async () => {
    const db = stubDb(null);
    const fd = form({ estimate_approved: "2026-12-09" });
    const moved = await decideApprovedMove(db, { type: "truck", id: "nope", formData: fd, live: true });
    expect(moved).toBe(false);
    expect(fd.map.has("status")).toBe(false);
  });
});

describe("decideRevisedReset", () => {
  it("fires from Approved when a changed revised date is entered: injects Awaiting Approval + clears the approved date (truck)", async () => {
    const db = stubDb({ trig: "2026-12-01", status: APPROVED_STATUS });
    const fd = form({ revised_esimate_date: "2026-12-23" });
    const reset = await decideRevisedReset(db, { type: "truck", id: "u1", formData: fd, live: true });
    expect(reset).toBe(true);
    expect(fd.map.get("status")).toBe(REVISED_RESET_SOURCE_STATUS); // "Awaiting Approval"
    expect(fd.map.get(APPROVED_TRIGGER_BY_TYPE.truck)).toBe(""); // approved date cleared → reverse-syncs null
    expect(db.lastSql).toContain("fcr_core.truck");
    expect(db.lastSql).toContain(REVISED_TRIGGER_BY_TYPE.truck!);
    expect(db.lastParams).toEqual(["u1"]);
  });

  it("no-op on a trailer (no revised-estimate date concept) — never queries", async () => {
    const db = stubDb({ trig: "2026-12-01", status: APPROVED_STATUS });
    const fd = form({ revised_esimate_date: "2026-12-23" });
    const reset = await decideRevisedReset(db, { type: "trailer", id: "t1", formData: fd, live: true });
    expect(reset).toBe(false);
    expect(fd.map.has("status")).toBe(false);
    expect(db.lastSql).toBe(""); // short-circuits on the null trailer trigger before any DB read
  });

  it("no-op when the gate is off (never queries, never injects)", async () => {
    const db = stubDb({ trig: "2026-12-01", status: APPROVED_STATUS });
    const fd = form({ revised_esimate_date: "2026-12-23" });
    const reset = await decideRevisedReset(db, { type: "truck", id: "u1", formData: fd, live: false });
    expect(reset).toBe(false);
    expect(fd.map.has("status")).toBe(false);
    expect(db.lastSql).toBe("");
  });

  it("no-op when no revised date is submitted", async () => {
    const db = stubDb({ trig: "2026-12-01", status: APPROVED_STATUS });
    const fd = form({ revised_esimate_date: "  " });
    const reset = await decideRevisedReset(db, { type: "truck", id: "u1", formData: fd, live: true });
    expect(reset).toBe(false);
    expect(fd.map.has("status")).toBe(false);
  });

  it("no-op (CHANGED-only) when the submitted revised date equals the stored date", async () => {
    const db = stubDb({ trig: "2026-12-23", status: APPROVED_STATUS });
    const fd = form({ revised_esimate_date: "2026-12-23" });
    const reset = await decideRevisedReset(db, { type: "truck", id: "u1", formData: fd, live: true });
    expect(reset).toBe(false);
    expect(fd.map.has("status")).toBe(false);
  });

  it("no-op when the stored status is not Approved (only undoes an approval)", async () => {
    const db = stubDb({ trig: "2026-12-01", status: "Awaiting Approval" });
    const fd = form({ revised_esimate_date: "2026-12-23" });
    const reset = await decideRevisedReset(db, { type: "truck", id: "u1", formData: fd, live: true });
    expect(reset).toBe(false);
    expect(fd.map.has("status")).toBe(false);
  });

  it("no-op when the unit row is missing", async () => {
    const db = stubDb(null);
    const fd = form({ revised_esimate_date: "2026-12-23" });
    const reset = await decideRevisedReset(db, { type: "truck", id: "nope", formData: fd, live: true });
    expect(reset).toBe(false);
    expect(fd.map.has("status")).toBe(false);
  });
});
