import { describe, it, expect } from "vitest";
import { computeTrailerPartsRollup } from "./specs/trailer.js";

const TODAY = "2026-12-30";
// trailer_backorder_part rows (only the fields the rollup reads matter); the rollup takes the FULL set.
const recs = (...rows: Record<string, unknown>[]) => rows;

describe("computeTrailerPartsRollup — trailer-wide aggregate of FCR_Collision_Trailer_Parts (W3)", () => {
  it("parts_eta_date_stamped = LATEST eta across ALL SIX slots (SF frmLatestPartsETA bug fixed — slot 6 included)", () => {
    const p = computeTrailerPartsRollup(
      { status: "Awaiting Parts" },
      recs({ eta_part_1: "2026-11-01", eta_part_3: "2026-11-15", eta_part_6: "2026-12-20" }),
      { today: TODAY },
    );
    expect(p.parts_eta_date_stamped).toBe("2026-12-20"); // slot 6 is the latest — the SF bug would have missed it
  });

  it("AGGREGATES the ETA across MULTIPLE records — a later sibling's ETA is not clobbered", () => {
    const p = computeTrailerPartsRollup(
      { status: "Awaiting Parts" },
      recs(
        { eta_part_1: "2026-11-01" },                    // record A (earlier)
        { eta_part_1: "2026-12-20", eta_part_2: "2026-12-05" }, // record B (later)
      ),
      { today: TODAY },
    );
    expect(p.parts_eta_date_stamped).toBe("2026-12-20"); // max across BOTH records, not just one
  });

  it("no ETAs anywhere → parts_eta_date_stamped is NOT written (never wipes an operator's hand-typed Parts ETA)", () => {
    const p = computeTrailerPartsRollup({ status: "Awaiting Parts" }, recs({ part_1: "X" }), { today: TODAY });
    expect("parts_eta_date_stamped" in p).toBe(false);
  });

  it("a Date-valued slot ETA (Neon-hydrated) is counted in the max, not skipped", () => {
    const p = computeTrailerPartsRollup(
      { status: "Awaiting Parts" },
      recs({ eta_part_1: new Date(2026, 11, 5), eta_part_2: "2026-11-01" }), // local-midnight Date, matching pg
      { today: TODAY },
    );
    expect(p.parts_eta_date_stamped).toBe("2026-12-05");
  });

  it("not all records received → parts_available 'No', no status move", () => {
    const p = computeTrailerPartsRollup(
      { status: "Approved" },
      recs({ all_parts_received: true }, { all_parts_received: false }), // one still outstanding
      { today: TODAY },
    );
    expect(p.parts_available).toBe("No");
    expect("status" in p).toBe(false);
  });

  it("EVERY record received (from a pre-Parts-Received status) → forward move + date + available Yes", () => {
    const p = computeTrailerPartsRollup(
      { status: "Approved", all_parts_received_date_stamped: null },
      recs({ eta_part_1: "2026-12-01", all_parts_received: true }, { all_parts_received: true }),
      { today: TODAY },
    );
    expect(p.status).toBe("Parts Received");
    expect(p.status_date).toBe(TODAY);
    expect(p.all_parts_received_date_stamped).toBe(TODAY);
    expect(p.parts_available).toBe("Yes");
    expect(p.parts_eta_date_stamped).toBe("2026-12-01");
  });

  it("all received but already PAST Parts Received (Repair in Progress) → NO backwards move; records date + available Yes", () => {
    const p = computeTrailerPartsRollup(
      { status: "Repair in Progress", all_parts_received_date_stamped: null },
      recs({ all_parts_received: true }),
      { today: TODAY },
    );
    expect("status" in p).toBe(false);
    expect(p.parts_available).toBe("Yes");
    expect(p.all_parts_received_date_stamped).toBe(TODAY);
  });

  it("LEGAL HOLD is frozen: an all-received recompute never auto-releases the hold or stamps the schedule date", () => {
    const p = computeTrailerPartsRollup(
      { status: "LEGAL HOLD", all_parts_received_date_stamped: null },
      recs({ all_parts_received: true }),
      { today: TODAY },
    );
    expect("status" in p).toBe(false);
    expect(p.parts_available).toBe("Yes");
    expect("all_parts_received_date_stamped" in p).toBe(false);
  });

  it("IRREVERSIBLE terminal (Scrap) is never un-scrapped", () => {
    const p = computeTrailerPartsRollup(
      { status: "Scrap", all_parts_received_date_stamped: null },
      recs({ all_parts_received: true }),
      { today: TODAY },
    );
    expect("status" in p).toBe(false);
    expect(p.parts_available).toBe("Yes");
  });

  it("a soft-deleted row is ignored even if it leaks into the set (never pins parts_available='No')", () => {
    const p = computeTrailerPartsRollup(
      { status: "Approved", all_parts_received_date_stamped: null },
      recs(
        { all_parts_received: true },                              // live, received
        { all_parts_received: false, deleted_at: "2026-12-01" },   // soft-deleted — must be ignored
      ),
      { today: TODAY },
    );
    expect(p.parts_available).toBe("Yes"); // the deleted record does not block all-received
    expect(p.status).toBe("Parts Received");
  });

  it("degrades (does not throw) if a stale caller passes a single record instead of an array", () => {
    // @ts-expect-error — exercising the defensive non-array normalization
    const p = computeTrailerPartsRollup({ status: "Awaiting Parts" }, { eta_part_1: "2026-12-01" }, { today: TODAY });
    expect(p.parts_eta_date_stamped).toBe("2026-12-01"); // treated as a one-record set, not a TypeError
  });

  it("NO records left (last part deleted) → parts_available 'No', no status move, ETA left untouched", () => {
    const p = computeTrailerPartsRollup({ status: "Parts Received", all_parts_received_date_stamped: "2026-12-10" }, recs(), { today: TODAY });
    expect(p.parts_available).toBe("No"); // nothing outstanding or received — not 'Yes'
    expect("status" in p).toBe(false);
    expect("parts_eta_date_stamped" in p).toBe(false); // don't null a possibly-manual value
  });
});
