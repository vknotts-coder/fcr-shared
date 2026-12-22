import { describe, it, expect } from "vitest";
import { histValue, formatCentral, fieldLabel } from "./index";

describe("histValue", () => {
  it("formats a date-only value with no timezone shift (UTC echo of Y-M-D)", () => {
    expect(histValue("2026-12-21")).toBe("Dec 21, 2026");
    expect(histValue("2026-01-01")).toBe("Jan 1, 2026");
  });
  it("formats an ISO datetime in the shop's zone", () => {
    // 2026-12-22T15:56:19Z = 9:56 AM America/Chicago (CST)
    expect(histValue("2026-12-22T15:56:19.000Z")).toBe("Dec 22, 2026, 9:56 AM");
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
  it("formats an instant in the shop's zone", () => {
    expect(formatCentral("2026-12-22T15:56:19.000Z")).toBe("Dec 22, 2026, 9:56 AM");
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
