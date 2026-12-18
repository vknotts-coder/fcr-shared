import { describe, it, expect } from "vitest";
import type { Queryable } from "../rbac/index.js";
import { listFavorites, addFavorite, removeFavorite } from "./index.js";

type Call = { text: string; params: unknown[] };

/** A fake Queryable that records every call and returns a canned result. */
function fakeDb(rows: unknown[] = []): { db: Queryable; calls: Call[] } {
  const calls: Call[] = [];
  const db: Queryable = {
    query: (async (text: string, params: unknown[] = []) => {
      calls.push({ text, params });
      return { rows };
    }) as Queryable["query"],
  };
  return { db, calls };
}

const OWNER = "11111111-1111-5111-8111-111111111111";

describe("@fcr/core/favorites", () => {
  it("listFavorites reads the owner's rows, newest-first, and normalizes kind", async () => {
    const { db, calls } = fakeDb([
      { kind: "listview", ref: "/list/truck/all", label: "All trucks", href: "/list/truck/all" },
      { kind: "weird", ref: "truck:abc", label: "USF 1", href: "/units/truck/abc" },
    ]);
    const out = await listFavorites(db, OWNER);
    expect(calls[0].text).toContain("FROM fcr_core.favorite WHERE owner_account_id = $1");
    expect(calls[0].text).toContain("ORDER BY created_at DESC");
    expect(calls[0].params).toEqual([OWNER]);
    expect(out).toEqual([
      { kind: "listview", ref: "/list/truck/all", label: "All trucks", href: "/list/truck/all" },
      { kind: "record", ref: "truck:abc", label: "USF 1", href: "/units/truck/abc" }, // unknown kind → "record"
    ]);
  });

  it("listFavorites degrades to empty on a query error (never throws into the rail)", async () => {
    const db: Queryable = { query: (async () => { throw new Error("boom"); }) as Queryable["query"] };
    await expect(listFavorites(db, OWNER)).resolves.toEqual([]);
  });

  it("addFavorite upserts on (owner_account_id, ref)", async () => {
    const { db, calls } = fakeDb();
    await addFavorite(db, OWNER, "record", "truck:abc", "USF 1", "/units/truck/abc");
    expect(calls[0].text).toContain("INSERT INTO fcr_core.favorite");
    expect(calls[0].text).toContain("ON CONFLICT (owner_account_id, ref) DO UPDATE");
    expect(calls[0].params).toEqual([OWNER, "record", "truck:abc", "USF 1", "/units/truck/abc"]);
  });

  it("removeFavorite deletes by owner + ref", async () => {
    const { db, calls } = fakeDb();
    await removeFavorite(db, OWNER, "truck:abc");
    expect(calls[0].text).toContain("DELETE FROM fcr_core.favorite WHERE owner_account_id = $1 AND ref = $2");
    expect(calls[0].params).toEqual([OWNER, "truck:abc"]);
  });
});
