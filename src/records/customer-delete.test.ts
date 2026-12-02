import { describe, it, expect } from "vitest";
import { softDeleteCustomer, restoreCustomer, customerDeleteBlockers } from "./customer-delete.js";
import type { Queryable } from "./delete.js";
import { fakeClient, makeCommit as commit } from "./test-support.js";

const BLOCKERS = "WITH b AS";
const PRE = "SELECT id, sf_name FROM fcr_core.customer WHERE sf_id = $1 AND deleted_at IS NULL";
const POST = "pending_delete_at::text";
const SF = "001CUSTOMER00001";
const args = { customerSfId: SF, actorLabel: "Van" };

describe("customerDeleteBlockers", () => {
  it("returns only surfaces with rows, enumerating all four customer-referencing tables", async () => {
    const c = commit();
    // capture the generated UNION to assert exhaustiveness
    let captured = "";
    const client: Queryable = {
      query: (async (text: string) => {
        if (text.includes(BLOCKERS)) { captured = text; return { rows: [{ label: "trucks", n: "2" }, { label: "contacts", n: "1" }] }; }
        return { rows: [] };
      }) as Queryable["query"],
    };
    const b = await customerDeleteBlockers(client, SF);
    expect(b).toEqual([{ label: "trucks", count: 2 }, { label: "contacts", count: 1 }]);
    for (const t of ["fcr_core.truck", "fcr_core.trailer", "fcr_core.unit_contact", "fcr_core.photo_estimate"]) expect(captured).toContain(t);
    // #51 CRITICAL: children match the sf_id OR the customer's UUID (resolved via subquery), not sf_id alone —
    // else a UUID-linked child (intake-created, sf_id not yet stamped) is invisible and the delete orphans it.
    expect(captured).toContain("SELECT id::text FROM fcr_core.customer WHERE sf_id =");
    // set-membership (IN), not a scalar `= (SELECT …)` — sf_id isn't unique, so a scalar subquery could throw
    // "more than one row" and abort the whole delete (#73 review). IN tolerates 0/1/many.
    expect(captured).toContain("fcr_collision_customer = $1 OR fcr_collision_customer IN (SELECT id::text");
    void c;
  });
});

describe("softDeleteCustomer", () => {
  it("blocks when anything is under the customer (no write)", async () => {
    const c = commit();
    const r = await softDeleteCustomer(c, fakeClient([[BLOCKERS, [{ label: "trailers", n: "3" }]]]), args);
    expect(r).toEqual({ ok: false, reason: "blocked", blockers: [{ label: "trailers", count: 3 }] });
    expect(c).not.toHaveBeenCalled();
  });

  it("clean customer ⇒ soft-hides with the atomic no-child guard + read-back", async () => {
    const c = commit();
    const r = await softDeleteCustomer(
      c,
      fakeClient([[BLOCKERS, []], [PRE, [{ id: "cust-uuid", sf_name: "Acme" }]], [POST, [{ pending_delete_at: "2026-12-31T00:00:00Z" }]]]),
      args,
    );
    expect(r).toMatchObject({ ok: true });
    const [evt, mutation] = c.mock.calls[0];
    expect(evt.resourceType).toBe("customer");
    expect(evt.resourceId).toBe("cust-uuid");
    expect(mutation.text).toContain("UPDATE fcr_core.customer");
    // the guard enumerates every blocker source
    expect(mutation.text).toContain("EXISTS (SELECT 1 FROM fcr_core.truck");
    expect(mutation.text).toContain("EXISTS (SELECT 1 FROM fcr_core.trailer");
    expect(mutation.text).toContain("EXISTS (SELECT 1 FROM fcr_core.unit_contact");
    expect(mutation.text).toContain("EXISTS (SELECT 1 FROM fcr_core.photo_estimate");
  });

  it("read-back null (a child raced on, or concurrently deleted) ⇒ not a false success", async () => {
    let blkCall = 0;
    const client: Queryable = {
      query: (async (text: string) => {
        if (text.includes(BLOCKERS)) return { rows: ++blkCall === 1 ? [] : [{ label: "trucks", n: "1" }] }; // clean, then dirty on recheck
        if (text.includes(PRE)) return { rows: [{ id: "cust-uuid", sf_name: "Acme" }] };
        if (text.includes(POST)) return { rows: [{ pending_delete_at: null }] }; // guarded UPDATE matched 0 rows
        return { rows: [] };
      }) as Queryable["query"],
    };
    const r = await softDeleteCustomer(commit(), client, args);
    expect(r).toMatchObject({ ok: false, reason: "blocked", blockers: [{ label: "trucks", count: 1 }] });
  });

  it("customer missing/already deleted ⇒ not_found", async () => {
    const r = await softDeleteCustomer(commit(), fakeClient([[BLOCKERS, []], [PRE, []]]), args);
    expect(r).toEqual({ ok: false, reason: "not_found" });
  });
});

describe("restoreCustomer", () => {
  it("restores a pending, not-yet-purged customer", async () => {
    const c = commit();
    const r = await restoreCustomer(c, fakeClient([["pending_delete_at IS NOT NULL AND pending_delete_purge_at > NOW()", [{ id: "cust-uuid", sf_name: "Acme" }]]]), args);
    expect(r).toEqual({ ok: true });
    const [, mutation] = c.mock.calls[0];
    expect(mutation.text).toContain("deleted_at = NULL");
    expect(mutation.text).toContain("pending_delete_purge_at > NOW()");
  });
  it("won't restore a past-due (being purged) customer", async () => {
    const c = commit();
    const r = await restoreCustomer(c, fakeClient([]), args);
    expect(r).toEqual({ ok: false });
    expect(c).not.toHaveBeenCalled();
  });
});
