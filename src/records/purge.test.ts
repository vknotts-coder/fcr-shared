import { describe, it, expect, vi } from "vitest";
import { purgeDueUnits, purgeDueContacts, listPendingDeletes, SF_OBJECT, SF_CONTACT_OBJECT, type SfDelete, type SfHasChildren, type SfContactReferenced } from "./purge.js";
import type { Queryable, CommitWithEvent } from "./delete.js";

function fakeClient(routes: [string, Record<string, unknown>[]][]): Queryable {
  return {
    query: (async (text: string) => {
      for (const [needle, rows] of routes) if (text.includes(needle)) return { rows };
      return { rows: [] };
    }) as Queryable["query"],
  };
}
const commit = () => vi.fn<CommitWithEvent>(async () => ({ correlationId: "c" }));
const DUE = "pending_delete_purge_at <= NOW()"; // the loadDueUnits query
const okSf = (): SfDelete => vi.fn(async () => {});
const noChildren = (): SfHasChildren => vi.fn(async () => false);
const hasChildren = (): SfHasChildren => vi.fn(async () => true);

const oneTruck = [{ kind: "truck", id: "u1", sf_id: "SF1", sf_name: "WM 1", pending_delete_by: "Van" }];

describe("purgeDueUnits — dry run (not live)", () => {
  it("reports what it WOULD purge and touches nothing (no SF calls at all)", async () => {
    const sf = okSf();
    const child = noChildren();
    const c = commit();
    const r = await purgeDueUnits(sf, child, c, fakeClient([[DUE, oneTruck]]), { live: false });
    expect(r).toMatchObject({ live: false, due: 1, purged: 0, failed: 0, withheld: 0, wouldPurge: [{ kind: "truck", id: "u1", label: "WM 1" }] });
    expect(sf).not.toHaveBeenCalled();
    expect(child).not.toHaveBeenCalled();
    expect(c).not.toHaveBeenCalled();
  });
});

describe("purgeDueUnits — live", () => {
  it("checks SF for children, then deletes + finalizes a clean unit", async () => {
    const sf = okSf();
    const child = noChildren();
    const c = commit();
    const r = await purgeDueUnits(sf, child, c, fakeClient([[DUE, oneTruck]]), { live: true });
    expect(r).toMatchObject({ live: true, due: 1, purged: 1, failed: 0, withheld: 0 });
    expect(child).toHaveBeenCalledWith("truck", "SF1");
    expect(sf).toHaveBeenCalledWith(SF_OBJECT.truck, "SF1");
    const [input, mutation] = c.mock.calls[0];
    expect(input).toMatchObject({ action: "record.purge", resourceType: "truck", resourceId: "u1" });
    expect(mutation.text).toContain("pending_delete_at = NULL");
    expect(mutation.text).not.toContain("deleted_at = NULL"); // stays hidden/gone
  });

  it("WITHHOLDS a unit that still has a live SF child — no SF delete, no finalize, re-opens the window", async () => {
    const sf = okSf();
    const child = hasChildren();
    const c = commit();
    const r = await purgeDueUnits(sf, child, c, fakeClient([[DUE, oneTruck]]), { live: true });
    expect(r).toMatchObject({ live: true, due: 1, purged: 0, failed: 0, withheld: 1, withheldItems: [{ kind: "truck", id: "u1", label: "WM 1" }] });
    expect(sf).not.toHaveBeenCalled(); // never SF-deleted
    // #542 r1: withhold RE-OPENS the recovery window (not a finalize) so the row stays restorable.
    expect(c).toHaveBeenCalledTimes(1);
    const [input, mutation] = c.mock.calls[0];
    expect(input).toMatchObject({ action: "record.purge.withheld", resourceType: "truck", resourceId: "u1" });
    expect(mutation.text).toContain("pending_delete_purge_at = NOW()");
    expect(mutation.text).not.toContain("pending_delete_at = NULL"); // NOT finalized
  });

  it("a unit with no sf_id skips BOTH the child-check and the SF call, and just finalizes", async () => {
    const sf = okSf();
    const child = noChildren();
    const c = commit();
    const r = await purgeDueUnits(sf, child, c, fakeClient([[DUE, [{ kind: "trailer", id: "t1", sf_id: null, sf_name: "TR 9", pending_delete_by: null }]]]), { live: true });
    expect(r).toMatchObject({ purged: 1, failed: 0, withheld: 0 });
    expect(child).not.toHaveBeenCalled();
    expect(sf).not.toHaveBeenCalled();
    expect(c).toHaveBeenCalledOnce();
  });

  it("an SF delete FAILURE leaves the unit un-finalized (stays pending, retried next run)", async () => {
    const sf: SfDelete = vi.fn(async () => { throw new Error("SF 500: SERVER_ERROR"); });
    const c = commit();
    const r = await purgeDueUnits(sf, noChildren(), c, fakeClient([[DUE, oneTruck]]), { live: true });
    expect(r).toMatchObject({ live: true, due: 1, purged: 0, failed: 1 });
    expect(r.errors[0]).toMatchObject({ kind: "truck", id: "u1" });
    expect(c).not.toHaveBeenCalled();
  });

  it("no due units ⇒ a clean no-op", async () => {
    const sf = okSf();
    const r = await purgeDueUnits(sf, noChildren(), commit(), fakeClient([]), { live: true });
    expect(r).toMatchObject({ due: 0, purged: 0, failed: 0, withheld: 0 });
    expect(sf).not.toHaveBeenCalled();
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
    expect(out).toEqual([{ kind: "contact", id: "c1", sfId: "003X", customerSfId: "001Y", unitNumber: "Jane", deletedBy: "Van", deletedAt: "2026-12-01T00:00:00Z", purgeAt: "2026-12-31T00:00:00Z" }]);
  });
});

describe("purgeDueContacts", () => {
  const DUEC = "FROM fcr_core.unit_contact"; // loadDueContacts is the only client.query in purgeDueContacts
  const dueContact = [{ id: "c1", sf_id: "003CONTACT0000001", sf_name: "Jane", pending_delete_by: "Van" }];
  const notReferenced = (): SfContactReferenced => vi.fn(async () => false);

  it("dry run reports what it WOULD purge, touches nothing", async () => {
    const sf = okSf(); const ref = notReferenced(); const c = commit();
    const r = await purgeDueContacts(sf, ref, c, fakeClient([[DUEC, dueContact]]), { live: false });
    expect(r).toMatchObject({ live: false, due: 1, purged: 0, withheld: 0 });
    expect(sf).not.toHaveBeenCalled(); expect(ref).not.toHaveBeenCalled(); expect(c).not.toHaveBeenCalled();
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
