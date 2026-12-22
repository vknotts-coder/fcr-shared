import { describe, it, expect } from "vitest";
import { formatDate, formatDateTime, formatDateWeekday } from "./index";

describe("formatDate", () => {
  it("formats a date-only value as MM/DD/YYYY with no day shift", () => {
    expect(formatDate("2026-12-21")).toBe("12/21/2026");
    expect(formatDate("2026-01-05")).toBe("01/05/2026");
  });
  it("formats an ISO datetime as its date in the shop zone", () => {
    // 2026-12-22T03:00:00Z = 9:00 PM Dec 21 America/Chicago
    expect(formatDate("2026-12-22T03:00:00.000Z")).toBe("12/21/2026");
  });
  it("treats a UTC-midnight Date (a hydrated `date` column) as date-only, no day shift", () => {
    // Neon hydrates a Postgres `date` as a Date at 00:00:00.000Z on a UTC server; shop-tz would roll it back.
    expect(formatDate(new Date("2026-12-22T00:00:00.000Z"))).toBe("12/22/2026");
  });
  it("formats a real-time Date in the shop zone", () => {
    expect(formatDate(new Date("2026-12-22T03:00:00.000Z"))).toBe("12/21/2026");
  });
  it("returns empty string for blank / unparseable", () => {
    expect(formatDate(null)).toBe("");
    expect(formatDate("")).toBe("");
    expect(formatDate("not-a-date")).toBe("");
  });
});

describe("formatDateTime", () => {
  it("formats a timestamp as MM/DD/YYYY, h:mm AM in the shop zone", () => {
    // 2026-12-22T15:56:19Z = 9:56 AM America/Chicago (CST)
    expect(formatDateTime("2026-12-22T15:56:19.000Z")).toBe("12/22/2026, 9:56 AM");
  });
  it("passes a date-only value through to formatDate (no time appended)", () => {
    expect(formatDateTime("2026-12-21")).toBe("12/21/2026");
  });
  it("routes a UTC-midnight Date (date column) to formatDate — no bogus time / day shift", () => {
    expect(formatDateTime(new Date("2026-12-22T00:00:00.000Z"))).toBe("12/22/2026");
  });
  it("returns empty string for blank / unparseable", () => {
    expect(formatDateTime(null)).toBe("");
    expect(formatDateTime("not-a-date")).toBe("");
  });
});

describe("formatDateWeekday", () => {
  it("keeps the weekday and makes the date MM/DD/YYYY (date-only, no day shift)", () => {
    expect(formatDateWeekday("2026-12-21")).toBe("Mon, 12/21/2026");
  });
  it("treats a UTC-midnight Date as date-only", () => {
    expect(formatDateWeekday(new Date("2026-12-21T00:00:00.000Z"))).toBe("Mon, 12/21/2026");
  });
  it("returns empty string for blank / unparseable", () => {
    expect(formatDateWeekday(null)).toBe("");
    expect(formatDateWeekday("nope")).toBe("");
  });
});
