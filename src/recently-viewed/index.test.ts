import { describe, it, expect, vi, afterEach } from "vitest";
import type { Queryable } from "../rbac/index.js";
import { recordView, fetchRecentlyViewed, RECENT_KEEP } from "./index.js";

type Call = { text: string; params: unknown[] };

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
const ID = "22222222-2222-4222-8222-222222222222";

afterEach(() => vi.restoreAllMocks());

describe("@fcr/core/recently-viewed", () => {
  it("recordView upserts viewed_at; does NOT prune when the dice say no", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.9); // ≥ 0.2 → skip prune
    const { db, calls } = fakeDb();
    await recordView(db, OWNER, "truck", ID);
    expect(calls.length).toBe(1);
    expect(calls[0].text).toContain("INSERT INTO fcr_core.recently_viewed");
    expect(calls[0].text).toContain("DO UPDATE SET viewed_at = now()");
    expect(calls[0].params).toEqual([OWNER, "truck", ID]);
  });

  it("recordView prunes to the newest RECENT_KEEP when the dice say so", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.0); // < 0.2 → prune
    const { db, calls } = fakeDb();
    await recordView(db, OWNER, "trailer", ID);
    expect(calls.length).toBe(2);
    expect(calls[1].text).toContain("DELETE FROM fcr_core.recently_viewed");
    expect(calls[1].text).toContain("ORDER BY viewed_at DESC LIMIT $2");
    expect(calls[1].params).toEqual([OWNER, RECENT_KEEP]);
  });

  it("fetchRecentlyViewed unions truck+trailer, limits, and normalizes type", async () => {
    const { db, calls } = fakeDb([
      { type: "truck", id: ID, name: "USF 1" },
      { type: "weird", id: "x", name: "Y" },
    ]);
    const out = await fetchRecentlyViewed(db, OWNER, 6);
    expect(calls[0].text).toContain("JOIN fcr_core.truck t");
    expect(calls[0].text).toContain("UNION ALL");
    expect(calls[0].text).toContain("JOIN fcr_core.trailer t");
    expect(calls[0].params).toEqual([OWNER, 6]);
    expect(out).toEqual([
      { id: ID, type: "truck", name: "USF 1" },
      { id: "x", type: "truck", name: "Y" }, // unknown type → "truck"
    ]);
  });

  it("fetchRecentlyViewed degrades to empty on a query error", async () => {
    const db: Queryable = { query: (async () => { throw new Error("boom"); }) as Queryable["query"] };
    await expect(fetchRecentlyViewed(db, OWNER)).resolves.toEqual([]);
  });
});
