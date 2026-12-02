// Shared test helpers for the records unit specs (#537). Excluded from the build (tsconfig `exclude`), so the
// vitest import here never ships in dist. Deduplicates the fakeClient router + commit factory that were copied
// verbatim across delete/customer-delete/contact-delete/purge .test.ts (#70 review, finding #4).
import { vi } from "vitest";
import type { Queryable, CommitWithEvent } from "./delete.js";

/** A fake Queryable that routes by a substring of the SQL to a canned rows result (first match wins) and records
 *  every query text in `.texts` so a test can assert what was asked (ignore `.texts` when you don't need it). */
export function fakeClient(routes: [string, Record<string, unknown>[]][]): Queryable & { texts: string[] } {
  const texts: string[] = [];
  return {
    texts,
    query: (async (text: string) => {
      texts.push(text);
      for (const [needle, rows] of routes) if (text.includes(needle)) return { rows };
      return { rows: [] };
    }) as Queryable["query"],
  };
}

/** A `CommitWithEvent` spy that resolves to a fixed correlationId; assert on its `.mock.calls`. */
export const makeCommit = () => vi.fn<CommitWithEvent>(async () => ({ correlationId: "c" }));
