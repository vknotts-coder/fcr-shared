import { describe, it, expect, vi } from "vitest";
import { purgeDueUnits, purgeDueContacts, listPendingDeletes, isDupMarked, SF_OBJECT, SF_CONTACT_OBJECT, type SfDelete, type SfHasChildren, type SfUnitLiveName, type SfContactReferenced } from "./purge.js";
import type { Queryable } from "./delete.js";
import { fakeClient, makeCommit as commit } from "./test-support.js";

const DUE = "pending_delete_purge_at <= NOW()"; // the loadDueUnits query
const okSf = (): SfDelete => vi.fn(async () => {});
const noChildren = (): SfHasChildren => vi.fn(async () => false);
const hasChildren = (): SfHasChildren => vi.fn(async () => true);
// #624: SF liveness/name probe. A still-live UNMARKED record is withheld; a dup-marked one may be deleted;
// `null` means the SF record is already gone (→ finalize via the idempotent delete).
const liveUnmarked = (): SfUnitLiveName => vi.fn(async () => "WM 1");
const liveMarked = (): SfUnitLiveName => vi.fn(async () => "WM 1 -Delete");
const goneInSf = (): SfUnitLiveName => vi.fn(async () => null);

const oneTruck = [{ kind: "truck", id: "u1", sf_id: "SF1", sf_name: "WM 1", pending_delete_by: "Van" }];

describe("purgeDueUnits — dry run (not live)", () => {
  it("#624: the report-only preview reflects the withhold — a live unmarked unit shows under wouldWithhold, not wouldPurge; never writes", async () => {
    const sf = okSf();
    const child = noChildren();
    const live = liveUnmarked();
    const c = commit();
    const r = await purgeDueUnits(sf, child, live, c, fakeClient([[DUE, oneTruck]]), { live: false });
    expect(r).toMatchObject({ live: false, due: 1, purged: 0, failed: 0, withheld: 0, wouldPurge: [], wouldWithhold: [{ kind: "truck", id: "u1", label: "WM 1" }] });
    expect(live).toHaveBeenCalledWith("truck", "SF1"); // dry-run runs the SAME read-only withhold decision
    expect(child).not.toHaveBeenCalled(); // unmarked short-circuits before the child-check
    expect(sf).not.toHaveBeenCalled(); // but NEVER the irreversible delete
    expect(c).not.toHaveBeenCalled(); // and never a write
  });

  it("#624: a GONE-in-SF unit previews under wouldPurge (it would finalize)", async () => {
    const sf = okSf();
    const c = commit();
    const r = await purgeDueUnits(sf, noChildren(), goneInSf(), c, fakeClient([[DUE, oneTruck]]), { live: false });
    expect(r).toMatchObject({ live: false, due: 1, wouldPurge: [{ kind: "truck", id: "u1", label: "WM 1" }], wouldWithhold: [] });
    expect(sf).not.toHaveBeenCalled();
    expect(c).not.toHaveBeenCalled();
  });

  it("dry-run CONTAINS a probe error per-item (a throwing SF probe can't abort the whole preview) — re-review regression guard", async () => {
    // #624 contract requires sfUnitLiveName to THROW on uncertainty; the dry-run loop must contain that per item
    // exactly as the live loop does, or one transient SF error wipes the whole report. NEGATIVE CONTROL: without
    // the try/catch this call REJECTS instead of returning.
    const throwingLive: SfUnitLiveName = vi.fn(async () => { throw new Error("SF 503: SERVER_UNAVAILABLE"); });
    const r = await purgeDueUnits(okSf(), noChildren(), throwingLive, commit(), fakeClient([[DUE, oneTruck]]), { live: false });
    expect(r).toMatchObject({ live: false, due: 1, failed: 1, wouldPurge: [], wouldWithhold: [] });
    expect(r.errors[0]).toMatchObject({ kind: "truck", id: "u1" });
  });
});

describe("purgeDueUnits — live (#624 safety net)", () => {
  it("WITHHOLDS a still-live UNMARKED unit — never auto-deletes it; re-opens the window, no child-check needed", async () => {
    const sf = okSf();
    const child = noChildren();
    const live = liveUnmarked();
    const c = commit();
    const r = await purgeDueUnits(sf, child, live, c, fakeClient([[DUE, oneTruck]]), { live: true });
    expect(r).toMatchObject({ live: true, due: 1, purged: 0, failed: 0, withheld: 1, withheldItems: [{ kind: "truck", id: "u1", label: "WM 1" }] });
    expect(live).toHaveBeenCalledWith("truck", "SF1");
    expect(sf).not.toHaveBeenCalled(); // the irreversible SF delete never fires for a live unmarked record
    expect(child).not.toHaveBeenCalled(); // unmarked ⇒ withhold without even checking children
    const [input, mutation] = c.mock.calls[0];
    expect(input).toMatchObject({ action: "record.purge.withheld", resourceType: "truck", resourceId: "u1" });
    expect(mutation.text).toContain("pending_delete_purge_at = NOW()");
    expect(mutation.text).not.toContain("pending_delete_at = NULL"); // NOT finalized
  });

  it("DELETES + finalizes a still-live DUP-MARKED unit with no SF child", async () => {
    const sf = okSf();
    const child = noChildren();
    const c = commit();
    const r = await purgeDueUnits(sf, child, liveMarked(), c, fakeClient([[DUE, oneTruck]]), { live: true });
    expect(r).toMatchObject({ live: true, due: 1, purged: 1, failed: 0, withheld: 0 });
    expect(child).toHaveBeenCalledWith("truck", "SF1"); // marked ⇒ still guard the master-detail cascade
    expect(sf).toHaveBeenCalledWith(SF_OBJECT.truck, "SF1");
    const [input, mutation] = c.mock.calls[0];
    expect(input).toMatchObject({ action: "record.purge", resourceType: "truck", resourceId: "u1" });
    expect(mutation.text).toContain("pending_delete_at = NULL");
    expect(mutation.text).not.toContain("deleted_at = NULL"); // stays hidden/gone
  });

  it("WITHHOLDS a DUP-MARKED unit that still has a live SF child (master-detail cascade) — no SF delete", async () => {
    const sf = okSf();
    const c = commit();
    const r = await purgeDueUnits(sf, hasChildren(), liveMarked(), c, fakeClient([[DUE, oneTruck]]), { live: true });
    expect(r).toMatchObject({ live: true, due: 1, purged: 0, failed: 0, withheld: 1, withheldItems: [{ kind: "truck", id: "u1", label: "WM 1" }] });
    expect(sf).not.toHaveBeenCalled();
    const [input, mutation] = c.mock.calls[0];
    expect(input).toMatchObject({ action: "record.purge.withheld", resourceType: "truck", resourceId: "u1" });
    expect(mutation.text).toContain("pending_delete_purge_at = NOW()");
  });

  it("a unit GONE in SF (liveName → null) takes the idempotent delete + finalize path", async () => {
    const sf = okSf();
    const child = noChildren();
    const c = commit();
    const r = await purgeDueUnits(sf, child, goneInSf(), c, fakeClient([[DUE, oneTruck]]), { live: true });
    expect(r).toMatchObject({ live: true, due: 1, purged: 1, failed: 0, withheld: 0 });
    expect(child).not.toHaveBeenCalled(); // gone ⇒ no cascade concern
    expect(sf).toHaveBeenCalledWith(SF_OBJECT.truck, "SF1"); // idempotent (404 = success)
    const [input] = c.mock.calls[0];
    expect(input).toMatchObject({ action: "record.purge", resourceType: "truck", resourceId: "u1" });
  });

  it("a unit with no sf_id skips the SF probe + delete, and just finalizes", async () => {
    const sf = okSf();
    const child = noChildren();
    const live = liveUnmarked();
    const c = commit();
    const r = await purgeDueUnits(sf, child, live, c, fakeClient([[DUE, [{ kind: "trailer", id: "t1", sf_id: null, sf_name: "TR 9", pending_delete_by: null }]]]), { live: true });
    expect(r).toMatchObject({ purged: 1, failed: 0, withheld: 0 });
    expect(child).not.toHaveBeenCalled();
    expect(live).not.toHaveBeenCalled();
    expect(sf).not.toHaveBeenCalled();
    expect(c).toHaveBeenCalledOnce();
  });

  it("an SF delete FAILURE on a marked unit leaves it un-finalized (stays pending, retried next run)", async () => {
    const sf: SfDelete = vi.fn(async () => { throw new Error("SF 500: SERVER_ERROR"); });
    const c = commit();
    const r = await purgeDueUnits(sf, noChildren(), liveMarked(), c, fakeClient([[DUE, oneTruck]]), { live: true });
    expect(r).toMatchObject({ live: true, due: 1, purged: 0, failed: 1 });
    expect(r.errors[0]).toMatchObject({ kind: "truck", id: "u1" });
    expect(c).not.toHaveBeenCalled();
  });

  it("no due units ⇒ a clean no-op", async () => {
    const sf = okSf();
    const r = await purgeDueUnits(sf, noChildren(), liveUnmarked(), commit(), fakeClient([]), { live: true });
    expect(r).toMatchObject({ due: 0, purged: 0, failed: 0, withheld: 0 });
    expect(sf).not.toHaveBeenCalled();
  });
});

describe("isDupMarked", () => {
  it("flags only a TRAILING -Delete / (DELETE) marker, case-insensitive; leaves ordinary + mid-name occurrences alone", () => {
    for (const n of ["WM 191683 -Delete", "McLane 220524(DELETE)", "RUAN -delete", "x (delete)", "y -Delete  "]) expect(isDupMarked(n)).toBe(true);
    // #6: a mid-name "-delete" must NOT flip a live unit onto the irreversible delete path.
    for (const n of ["McLane 220524", "RUAN R41388", "WM 191683", "pre-delete-bay", "delete-me truck", "", null, undefined]) expect(isDupMarked(n)).toBe(false);
  });
});

describe("listPendingDeletes", () => {
  it("maps pending rows (dates ::text), carries contact sf_id/customer, bounded to future purge dates, includes contacts", async () => {
    const rows = [{ kind: "contact", id: "c1", sf_id: "003X", cust: "001Y", sf_name: "Jane", pending_delete_by: "Van", deleted_at: "2026-12-01T00:00:00Z", purge_at: "2026-12-31T00:00:00Z" }];
    let captured = "";
    const client: Queryable = { query: (async (t: string) => { captured = t; return { rows }; }) as Queryable["query"] };
    const out = await listPendingDeletes(client);
    expect(captured).toContain("pending_delete_purge_at > NOW()");
    expect(captured).toContain("FROM fcr_core.unit_contact"); // contacts now listed too
    // #627: units carry their REAL sf_id (not NULL) so the Deleted-Records list can check SF liveness.
    expect(captured).toMatch(/'truck'::text AS kind, id, sf_id,/);
    expect(captured).toMatch(/'trailer'::text, id, sf_id,/);
    expect(captured).not.toContain("NULL::text AS sf_id");
    expect(out).toEqual([{ kind: "contact", id: "c1", sfId: "003X", customerSfId: "001Y", unitNumber: "Jane", deletedBy: "Van", deletedAt: "2026-12-01T00:00:00Z", purgeAt: "2026-12-31T00:00:00Z" }]);
  });
});

describe("purgeDueContacts", () => {
  const DUEC = "FROM fcr_core.unit_contact"; // loadDueContacts is the only client.query in purgeDueContacts
  const dueContact = [{ id: "c1", sf_id: "003CONTACT0000001", sf_name: "Jane", pending_delete_by: "Van" }];
  const notReferenced = (): SfContactReferenced => vi.fn(async () => false);

  it("dry run reports what it WOULD purge (consulting the SAME withhold check), never writes", async () => {
    const sf = okSf(); const ref = notReferenced(); const c = commit();
    const r = await purgeDueContacts(sf, ref, c, fakeClient([[DUEC, dueContact]]), { live: false });
    expect(r).toMatchObject({ live: false, due: 1, purged: 0, withheld: 0, wouldPurge: [{ kind: "contact", id: "c1", label: "Jane" }], wouldWithhold: [] });
    expect(ref).toHaveBeenCalled(); // #624: dry-run now runs the read-only withhold decision too
    expect(sf).not.toHaveBeenCalled(); expect(c).not.toHaveBeenCalled(); // but never deletes or writes
  });

  it("re-checks SF, then deletes the contact + finalizes", async () => {
    const sf = okSf(); const c = commit();
    const r = await purgeDueContacts(sf, notReferenced(), c, fakeClient([[DUEC, dueContact]]), { live: true });
    expect(r).toMatchObject({ purged: 1, failed: 0, withheld: 0 });
    expect(sf).toHaveBeenCalledWith(SF_CONTACT_OBJECT, "003CONTACT0000001");
    const [input] = c.mock.calls[0];
    expect(input).toMatchObject({ action: "record.purge", resourceType: "unit_contact", resourceId: "c1" });
  });

  it("WITHHOLDS a contact a unit still references in SF (async reassignment not yet landed) — no delete", async () => {
    const sf = okSf(); const c = commit();
    const stillReferenced: SfContactReferenced = vi.fn(async () => true);
    const r = await purgeDueContacts(sf, stillReferenced, c, fakeClient([[DUEC, dueContact]]), { live: true });
    expect(r).toMatchObject({ purged: 0, failed: 0, withheld: 1, withheldItems: [{ kind: "contact", id: "c1", label: "Jane" }] });
    expect(sf).not.toHaveBeenCalled(); // never SF-deleted
    // #542 r1: withhold re-opens the window (not a finalize) so the contact stays restorable.
    expect(c).toHaveBeenCalledTimes(1);
    const [input, mutation] = c.mock.calls[0];
    expect(input).toMatchObject({ action: "record.purge.withheld", resourceType: "unit_contact", resourceId: "c1" });
    expect(mutation.text).toContain("pending_delete_purge_at = NOW()");
  });
});
