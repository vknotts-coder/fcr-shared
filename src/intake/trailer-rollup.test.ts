import { describe, it, expect } from "vitest";
import { computeTrailerPartsRollup } from "./specs/trailer.js";

const TODAY = "2026-12-30";
// a child trailer_backorder_part row (only the fields the rollup reads matter)
const child = (o: Record<string, unknown>) => o;

describe("computeTrailerPartsRollup — parent effects of FCR_Collision_Trailer_Parts (W3)", () => {
  it("parts_eta_date_stamped = LATEST eta across ALL SIX slots (SF frmLatestPartsETA bug fixed — slot 6 included)", () => {
    const p = computeTrailerPartsRollup(
      { status: "Awaiting Parts" },
      child({ eta_part_1: "2026-11-01", eta_part_3: "2026-11-15", eta_part_6: "2026-12-20" }),
      { today: TODAY },
    );
    expect(p.parts_eta_date_stamped).toBe("2026-12-20"); // slot 6 is the latest — the SF bug would have missed it
  });

  it("no ETAs → parts_eta_date_stamped is NOT written (never wipes an operator's hand-typed Parts ETA)", () => {
    const p = computeTrailerPartsRollup({ status: "Awaiting Parts" }, child({ part_1: "X" }), { today: TODAY });
    expect("parts_eta_date_stamped" in p).toBe(false);
  });

  it("a Date-valued slot ETA (Neon-hydrated on the edit path) is counted in the max, not skipped", () => {
    const p = computeTrailerPartsRollup(
      { status: "Awaiting Parts" },
      // edit path: non-edited slot comes back from the DB as a LOCAL-midnight JS Date (pg date hydration);
      // the just-edited slot is a string. new Date(y, m, d) is local-midnight, matching pg.
      child({ eta_part_1: new Date(2026, 11, 5), eta_part_2: "2026-11-01" }),
      { today: TODAY },
    );
    expect(p.parts_eta_date_stamped).toBe("2026-12-05"); // the Date slot is the later one — must win, TZ-independent
  });

  it("LEGAL HOLD is frozen: an all-received parts edit never auto-releases the hold", () => {
    const p = computeTrailerPartsRollup(
      { status: "LEGAL HOLD", all_parts_received_date_stamped: null },
      child({ all_parts_received: true }),
      { today: TODAY },
    );
    expect("status" in p).toBe(false); // must NOT advance a legally-held trailer into the pipeline
    expect(p.parts_available).toBe("Yes"); // neutral informational field still set (SF sets it regardless)
    expect("all_parts_received_date_stamped" in p).toBe(false); // frozen hold gets NO "ready to schedule" signal
  });

  it("not all received → parts_available 'No', no status move", () => {
    const p = computeTrailerPartsRollup(
      { status: "Approved" },
      child({ eta_part_1: "2026-12-01", all_parts_received: false }),
      { today: TODAY },
    );
    expect(p.parts_available).toBe("No");
    expect("status" in p).toBe(false);
  });

  it("all received from a pre-Parts-Received status → forward move to Parts Received + date + available Yes", () => {
    const p = computeTrailerPartsRollup(
      { status: "Approved", all_parts_received_date_stamped: null },
      child({ eta_part_1: "2026-12-01", all_parts_received: true }),
      { today: TODAY },
    );
    expect(p.status).toBe("Parts Received");
    expect(p.status_date).toBe(TODAY);
    expect(p.all_parts_received_date_stamped).toBe(TODAY);
    expect(p.parts_available).toBe("Yes");
    expect(p.parts_eta_date_stamped).toBe("2026-12-01");
  });

  it("all received but already PAST Parts Received (Repair in Progress) → NO backwards status move; still records date + available Yes", () => {
    const p = computeTrailerPartsRollup(
      { status: "Repair in Progress", all_parts_received_date_stamped: null },
      child({ all_parts_received: true }),
      { today: TODAY },
    );
    expect("status" in p).toBe(false); // forward-only guard — never pulled back to Parts Received
    expect(p.parts_available).toBe("Yes");
    expect(p.all_parts_received_date_stamped).toBe(TODAY); // Scheduling-queue signal still recorded (was blank)
  });

  it("all received but already stamped past Parts Received → does not re-stamp the date", () => {
    const p = computeTrailerPartsRollup(
      { status: "Repair in Progress", all_parts_received_date_stamped: "2026-12-10" },
      child({ all_parts_received: true }),
      { today: TODAY },
    );
    expect("status" in p).toBe(false);
    expect("all_parts_received_date_stamped" in p).toBe(false); // already set — left alone
  });

  it("IRREVERSIBLE terminal (Scrap) is never un-scrapped by an all-received parts edit", () => {
    const p = computeTrailerPartsRollup(
      { status: "Scrap", all_parts_received_date_stamped: null },
      child({ all_parts_received: true }),
      { today: TODAY },
    );
    expect("status" in p).toBe(false); // Scrap is irreversible — the rollup must not move it
    expect(p.parts_available).toBe("Yes");
  });
});
