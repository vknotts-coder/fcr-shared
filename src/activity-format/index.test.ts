import { describe, it, expect } from "vitest";
import { histValue, formatCentral, fieldLabel, groupByCorrelation } from "./index";

describe("histValue", () => {
  it("formats a date-only value as MM/DD/YYYY with no timezone shift", () => {
    expect(histValue("2026-12-21")).toBe("12/21/2026");
    expect(histValue("2026-01-01")).toBe("01/01/2026");
  });
  it("formats an ISO datetime as MM/DD/YYYY, h:mm AM in the shop's zone", () => {
    // 2026-12-22T15:56:19Z = 9:56 AM America/Chicago (CST)
    expect(histValue("2026-12-22T15:56:19.000Z")).toBe("12/22/2026, 9:56 AM");
  });
  it("passes a non-date string through", () => {
    expect(histValue("Pickup (Dispatch)")).toBe("Pickup (Dispatch)");
  });
  it("renders blank as an em dash and stringifies non-strings", () => {
    expect(histValue(null)).toBe("—");
    expect(histValue("")).toBe("—");
    expect(histValue(322)).toBe("322");
  });
});

describe("formatCentral", () => {
  it("formats an instant as MM/DD/YYYY, h:mm AM in the shop's zone", () => {
    expect(formatCentral("2026-12-22T15:56:19.000Z")).toBe("12/22/2026, 9:56 AM");
  });
  it("renders an unparseable value as an em dash", () => {
    expect(formatCentral("not-a-date")).toBe("—");
  });
});

describe("fieldLabel", () => {
  it("humanizes a snake_case column", () => {
    expect(fieldLabel("driver_dispatched_date")).toBe("driver dispatched date");
  });
});

describe("groupByCorrelation", () => {
  type FieldRow = { correlation_id: string; field: string; actor: string };
  type Entry = { correlation_id: string; actor: string; fields: string[] };
  const init = (r: FieldRow): Entry => ({ correlation_id: r.correlation_id, actor: r.actor, fields: [] });
  const addRow = (e: Entry, r: FieldRow) => void e.fields.push(r.field);

  it("collapses rows into one entry per correlation_id, first-row-wins header", () => {
    const rows: FieldRow[] = [
      { correlation_id: "a", field: "status", actor: "Fred Wright" },
      { correlation_id: "a", field: "status_date", actor: "IGNORED" },
      { correlation_id: "b", field: "vin", actor: "Andrew Reagon" },
    ];
    const out = groupByCorrelation(rows, init, addRow);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ correlation_id: "a", actor: "Fred Wright", fields: ["status", "status_date"] });
    expect(out[1]).toEqual({ correlation_id: "b", actor: "Andrew Reagon", fields: ["vin"] });
  });

  it("preserves input order of first appearance", () => {
    const rows: FieldRow[] = [
      { correlation_id: "z", field: "a", actor: "u" },
      { correlation_id: "y", field: "b", actor: "u" },
      { correlation_id: "z", field: "c", actor: "u" },
    ];
    expect(groupByCorrelation(rows, init, addRow).map((e) => e.correlation_id)).toEqual(["z", "y"]);
  });

  it("returns an empty array for no rows", () => {
    expect(groupByCorrelation([], init, addRow)).toEqual([]);
  });
});
