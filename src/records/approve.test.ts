import { describe, it, expect } from "vitest";
import {
  decideApprovedMove,
  APPROVED_TRIGGER_BY_TYPE,
  APPROVED_STATUS,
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
