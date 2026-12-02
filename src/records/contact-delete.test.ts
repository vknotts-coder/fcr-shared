import { describe, it, expect, vi } from "vitest";
import { softDeleteContact, restoreContact, findContactReferences, listCustomerContacts, type ReassignUnitContact } from "./contact-delete.js";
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
const okReassign = (): ReassignUnitContact => vi.fn(async () => ({ ok: true }));
const REFS = "fcr_collision_contacts = $1"; // findContactReferences query
const PRE = "SELECT sf_name FROM fcr_core.unit_contact WHERE sf_id = $1 AND deleted_at IS NULL";
const POST = "pending_delete_at::text";
const CUST = "001CUSTOMER00001";
// truck ref on the SAME customer as the contact
const sameCustRef = [{ kind: "truck", id: "u1", sf_name: "WM 1", cust: CUST }];
const args = { contactId: "11111111-1111-1111-1111-111111111111", contactSfId: "003AAA0000000001", contactCustomerSfId: CUST, replacementSfId: null as string | null, actorLabel: "Van" };

describe("findContactReferences / listCustomerContacts", () => {
  it("maps referencing units incl. their customer", async () => {
    expect(await findContactReferences(fakeClient([[REFS, sameCustRef]]), "003X")).toEqual([{ kind: "truck", id: "u1", unitNumber: "WM 1", customerSfId: CUST }]);
  });
  it("maps a customer's contacts", async () => {
    const rows = [{ id: "c1", sf_id: "003X", sf_name: "Jane", contact_role: "AP", email_address: "j@x.com", phone: "555", status: "Active" }];
    expect(await listCustomerContacts(fakeClient([["fcr_collision_account = $1", rows]]), "001Y")).toEqual([
      { id: "c1", sfId: "003X", name: "Jane", role: "AP", phone: "555", email: "j@x.com", status: "Active" },
    ]);
  });
});

describe("softDeleteContact", () => {
  it("same-customer references + no replacement ⇒ needs_reassign (no write)", async () => {
    const c = commit();
    const r = await softDeleteContact(c, fakeClient([[REFS, sameCustRef]]), okReassign(), { ...args, replacementSfId: null });
    expect(r).toMatchObject({ ok: false, reason: "needs_reassign" });
    expect(c).not.toHaveBeenCalled();
  });

  it("a reference on ANOTHER customer ⇒ cross_customer (can't reassign here)", async () => {
    const r = await softDeleteContact(commit(), fakeClient([[REFS, [{ kind: "truck", id: "u9", sf_name: "WM 9", cust: "001OTHER00000001" }]]]), okReassign(), { ...args, replacementSfId: "003AAA0000000002" });
    expect(r).toMatchObject({ ok: false, reason: "cross_customer", units: [{ kind: "truck", id: "u9", unitNumber: "WM 9" }] });
  });

  it("replacement == the contact being deleted ⇒ rejected", async () => {
    const r = await softDeleteContact(commit(), fakeClient([[REFS, sameCustRef]]), okReassign(), { ...args, replacementSfId: args.contactSfId });
    expect(r).toMatchObject({ ok: false, reason: "reassign_failed", reassigned: [] });
  });

  it("a reassignment FAILURE leaves the contact un-deleted and reports which units DID move", async () => {
    const c = commit();
    const twoRefs = [sameCustRef[0], { kind: "trailer", id: "u2", sf_name: "TR 2", cust: CUST }];
    // u1 ok, u2 fails
    const reassign: ReassignUnitContact = vi.fn(async (_k, id) => (id === "u1" ? { ok: true } : { ok: false, error: "SF rejected" }));
    const r = await softDeleteContact(c, fakeClient([[REFS, twoRefs]]), reassign, { ...args, replacementSfId: "003AAA0000000002" });
    expect(r).toMatchObject({ ok: false, reason: "reassign_failed" });
    if (!r.ok && r.reason === "reassign_failed") {
      expect(r.reassigned.map((u) => u.id)).toEqual(["u1"]); // partial state surfaced
      expect(r.errors[0]).toContain("trailer TR 2");
    }
    expect(c).not.toHaveBeenCalled();
  });

  it("reassigns every referencing unit, THEN soft-hides the contact (atomic guard + read-back)", async () => {
    const c = commit();
    const reassign = okReassign();
    const r = await softDeleteContact(c, fakeClient([[REFS, sameCustRef], [PRE, [{ sf_name: "Jane" }]], [POST, [{ pending_delete_at: "2026-12-31T00:00:00Z" }]]]), reassign, { ...args, replacementSfId: "003AAA0000000002" });
    expect(r).toMatchObject({ ok: true, reassigned: 1 });
    expect(reassign).toHaveBeenCalledWith("truck", "u1", "003AAA0000000002");
    const [, mutation] = c.mock.calls[0];
    expect(mutation.text).toContain("UPDATE fcr_core.unit_contact");
    expect(mutation.text).toContain("AND NOT EXISTS (SELECT 1 FROM fcr_core.truck");
    expect(mutation.text).toContain("AND NOT EXISTS (SELECT 1 FROM fcr_core.trailer");
  });

  it("no references ⇒ deletes directly (reassign never called)", async () => {
    const c = commit();
    const reassign = okReassign();
    const r = await softDeleteContact(c, fakeClient([[REFS, []], [PRE, [{ sf_name: "Jane" }]], [POST, [{ pending_delete_at: "2026-12-31T00:00:00Z" }]]]), reassign, { ...args, replacementSfId: null });
    expect(r).toMatchObject({ ok: true, reassigned: 0 });
    expect(reassign).not.toHaveBeenCalled();
  });

  it("read-back null (a unit raced back onto it) ⇒ needs_reassign, not a false success", async () => {
    let refsCall = 0;
    const client: Queryable = {
      query: (async (text: string) => {
        if (text.includes(REFS)) return { rows: ++refsCall === 1 ? [] : sameCustRef }; // clean first, dirty on recheck
        if (text.includes(PRE)) return { rows: [{ sf_name: "Jane" }] };
        if (text.includes(POST)) return { rows: [{ pending_delete_at: null }] }; // guarded UPDATE matched 0 rows
        return { rows: [] };
      }) as Queryable["query"],
    };
    const r = await softDeleteContact(commit(), client, okReassign(), { ...args, replacementSfId: null });
    expect(r).toMatchObject({ ok: false, reason: "needs_reassign" });
  });

  it("contact missing/already deleted ⇒ not_found", async () => {
    const r = await softDeleteContact(commit(), fakeClient([[REFS, []], [PRE, []]]), okReassign(), { ...args, replacementSfId: null });
    expect(r).toEqual({ ok: false, reason: "not_found" });
  });
});

describe("restoreContact", () => {
  it("restores a pending, not-yet-purged contact", async () => {
    const c = commit();
    const r = await restoreContact(c, fakeClient([["pending_delete_at IS NOT NULL AND pending_delete_purge_at > NOW()", [{ sf_name: "Jane" }]]]), { contactId: args.contactId, contactSfId: args.contactSfId, actorLabel: "Van" });
    expect(r).toEqual({ ok: true });
    const [, mutation] = c.mock.calls[0];
    expect(mutation.text).toContain("deleted_at = NULL");
    expect(mutation.text).toContain("pending_delete_purge_at > NOW()");
  });
  it("won't restore a past-due (being purged) contact", async () => {
    const c = commit();
    const r = await restoreContact(c, fakeClient([]), { contactId: args.contactId, contactSfId: args.contactSfId, actorLabel: "Van" });
    expect(r).toEqual({ ok: false });
    expect(c).not.toHaveBeenCalled();
  });
});
