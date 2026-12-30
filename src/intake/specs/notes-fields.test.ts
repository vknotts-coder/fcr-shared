// epic fcr-sales#86 S2 — the cross-app note columns the sales record page appends to must be WRITABLE form
// fields, or updateUnit (which whitelists writes by spec.formFields) silently drops them and the note never
// reaches the other app / Salesforce (the "updateUnit ignores a non-spec column" trap). Lock the contract so a
// future dist rebuild or spec edit can't quietly drop one.
import { describe, it, expect } from "vitest";
import { truckSpec } from "./truck.js";
import { trailerSpec } from "./trailer.js";

const cols = (spec: { formFields: { column: string }[] }) => new Set(spec.formFields.map((f) => f.column));

describe("#86 S2 cross-app note columns are writable form fields", () => {
  it("truck: estimating(estimate_notes) + dispatch(dispatch_notes) + manager(invoice_notes)", () => {
    const c = cols(truckSpec);
    for (const col of ["estimate_notes", "dispatch_notes", "invoice_notes"]) expect(c.has(col)).toBe(true);
  });

  it("trailer: estimating(status_notes) + dispatch(dispatch_notes) + manager(invoice_notes)", () => {
    const c = cols(trailerSpec);
    for (const col of ["status_notes", "dispatch_notes", "invoice_notes"]) expect(c.has(col)).toBe(true);
  });

  it("status_notes + delivery_notes are writable on BOTH specs (truck/trailer notes parity, 2026-12-30)", () => {
    // New app-owned columns added for fleet-wide editable Status/Delivery notes (Billy/collision request):
    // truck gained status_notes, trailer gained delivery_notes. Both must be writable form fields so the shared
    // updateUnit path persists them; a dist rebuild / spec edit must not quietly drop either.
    for (const spec of [truckSpec, trailerSpec]) {
      const c = cols(spec);
      expect(c.has("status_notes")).toBe(true);
      expect(c.has("delivery_notes")).toBe(true);
    }
  });

  it("the new note fields stay OUT of estimating's {estimate,finalized} edit gate (no fleet UI change)", () => {
    const gated = new Set(["estimate", "finalized"]);
    const sectionOf = (spec: { formFields: { column: string; section: string }[] }, col: string) =>
      spec.formFields.find((f) => f.column === col)?.section;
    expect(gated.has(sectionOf(truckSpec, "dispatch_notes")!)).toBe(false);
    expect(gated.has(sectionOf(truckSpec, "invoice_notes")!)).toBe(false);
    expect(gated.has(sectionOf(trailerSpec, "dispatch_notes")!)).toBe(false);
  });
});
