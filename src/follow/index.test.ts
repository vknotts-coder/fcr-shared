import { describe, it, expect } from "vitest";
import type { Queryable } from "../rbac/index.js";
import { isFollowing, followedIdsAmong, allFollowedIds, followRecord, unfollowRecord } from "./index.js";

type Call = { text: string; params: unknown[] };

function fakeDb(rows: unknown[] = [], rowCount?: number): { db: Queryable; calls: Call[] } {
  const calls: Call[] = [];
  const db: Queryable = {
    query: (async (text: string, params: unknown[] = []) => {
      calls.push({ text, params });
      return rowCount === undefined ? { rows } : { rows, rowCount };
    }) as Queryable["query"],
  };
  return { db, calls };
}

const OWNER = "11111111-1111-5111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";

describe("@fcr/core/follow", () => {
  it("isFollowing returns true via rowCount, and falls back to rows.length for a bare Queryable", async () => {
    const withCount = fakeDb([{}], 1);
    expect(await isFollowing(withCount.db, OWNER, "truck", ID)).toBe(true);
    expect(withCount.calls[0].text).toContain("SELECT 1 FROM fcr_core.record_follow");
    expect(withCount.calls[0].params).toEqual([OWNER, "truck", ID]);

    const noCount = fakeDb([{ "?column?": 1 }]); // no rowCount → use rows.length
    expect(await isFollowing(noCount.db, OWNER, "truck", ID)).toBe(true);
    const empty = fakeDb([]);
    expect(await isFollowing(empty.db, OWNER, "truck", ID)).toBe(false);
  });

  it("followedIdsAmong short-circuits on empty ids (no query) and returns a text Set otherwise", async () => {
    const empty = fakeDb();
    expect((await followedIdsAmong(empty.db, OWNER, "truck", [])).size).toBe(0);
    expect(empty.calls.length).toBe(0);

    const { db, calls } = fakeDb([{ record_id: ID }]);
    const set = await followedIdsAmong(db, OWNER, "truck", [ID, "other"]);
    expect(calls[0].text).toContain("record_id = ANY($3::uuid[])");
    expect(calls[0].params).toEqual([OWNER, "truck", [ID, "other"]]);
    expect(set.has(ID)).toBe(true);
  });

  it("allFollowedIds returns text uuids for the type", async () => {
    const { db, calls } = fakeDb([{ record_id: ID }]);
    expect(await allFollowedIds(db, OWNER, "customer")).toEqual([ID]);
    expect(calls[0].text).toContain("WHERE owner_account_id = $1 AND record_type = $2");
    expect(calls[0].params).toEqual([OWNER, "customer"]);
  });

  it("followRecord upserts DO NOTHING; unfollowRecord deletes", async () => {
    const f = fakeDb();
    await followRecord(f.db, OWNER, "truck", ID);
    expect(f.calls[0].text).toContain("INSERT INTO fcr_core.record_follow");
    expect(f.calls[0].text).toContain("ON CONFLICT (owner_account_id, record_type, record_id) DO NOTHING");
    expect(f.calls[0].params).toEqual([OWNER, "truck", ID]);

    const u = fakeDb();
    await unfollowRecord(u.db, OWNER, "truck", ID);
    expect(u.calls[0].text).toContain("DELETE FROM fcr_core.record_follow");
    expect(u.calls[0].params).toEqual([OWNER, "truck", ID]);
  });
});
