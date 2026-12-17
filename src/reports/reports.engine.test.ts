// Package-level coverage for the app-agnostic engine (#99 Slice B): runner + registry-core exercised
// over a FIXTURE catalog (not any app's truck/trailer), proving the injected-catalog seam + the field
// floor + the SQL injection floor without depending on a consuming app. The real truck/trailer catalog
// is covered by fcr-dispatch's own suite once it consumes this package (Slice C).

import { describe, it, expect } from "vitest";
import type { Principal } from "../contracts/index.js";
import {
  getObjectDef,
  toClientObject,
  validateReport,
  buildTabularQuery,
  buildWhere,
  sortSummaryRows,
  runReport,
  REPORT_ROW_CAP,
  EXPORT_ROW_CAP,
  type RegistryObject,
  type RegistryField,
  type TabularResult,
} from "./index.js";
import { summaryKey } from "./definition.js";
import type { Queryable } from "../rbac/index.js";

const widget: RegistryObject = {
  key: "widget",
  label: "Widget",
  table: "app.widget",
  baseWhere: "deleted_at IS NULL AND is_test = false",
  capability: () => true,
  fields: [
    { key: "name", label: "Name", type: "string", section: "identity", path: "name", filterable: true, groupable: true, summable: false },
    { key: "status", label: "Status", type: "enum", section: "identity", path: "status", filterable: true, groupable: true, summable: false, enumValues: ["open", "closed"] },
    { key: "cost", label: "Cost", type: "money", section: "financials", path: "cost", filterable: true, groupable: false, summable: true, sensitive: true },
  ],
};
const catalog: RegistryObject[] = [widget];

// Admin holds the coarse wildcard grants (admin + view) — covers every field (sensitive included).
const admin: Principal = {
  username: "admin",
  accountId: "00000000-0000-0000-0000-0000000000ad",
  grants: [
    { roleId: "", resourceType: "*", action: "admin", section: null, field: null, scope: "all", effect: "allow", departmentId: null, shopId: null },
    { roleId: "", resourceType: "*", action: "view", section: null, field: null, scope: "all", effect: "allow", departmentId: null, shopId: null },
  ],
};
const nobody: Principal = { username: "nobody", accountId: null, grants: [] };

// A catalog with a COMPUTED (expr) field — the #107 Slice A capability.
const gadget: RegistryObject = {
  key: "gadget",
  label: "Gadget",
  table: "app.gadget",
  baseWhere: "deleted_at IS NULL",
  capability: () => true,
  fields: [
    { key: "name", label: "Name", type: "string", section: "identity", path: "name", filterable: true, groupable: true, summable: false },
    // computed: registry-authored BARE SQL (the engine parenthesizes it), no `path`. Qualified with the object alias.
    { key: "age_days", label: "Age (days)", type: "number", section: "identity", expr: "now()::date - gadget.created_at", filterable: true, groupable: false, summable: false },
    // computed DATE field: still gets the calendar-date + TZ normalization a plain date column would.
    { key: "due", label: "Due", type: "date", section: "identity", expr: "gadget.created_at + interval '30 days'", filterable: true, groupable: true, summable: false, dateTz: true },
  ],
};
const gcatalog: RegistryObject[] = [gadget];

describe("computed (expr) fields (#107 Slice A)", () => {
  const EXPR = "(now()::date - gadget.created_at)"; // the engine wraps the bare expr once
  const build = (def: object) => {
    const v = validateReport(def, admin, gcatalog);
    expect(v.ok).toBe(true);
    if (!v.ok) throw new Error(v.errors.join("; "));
    const fieldsByKey = new Map(v.obj.fields.map((f) => [f.key, f] as [string, RegistryField]));
    return buildTabularQuery(v.obj, v.def, fieldsByKey, admin);
  };

  it("emits the expr verbatim (parenthesized) in SELECT, aliased by key", () => {
    const q = build({ object: "gadget", columns: ["name", "age_days"], filters: [], summaries: [] });
    expect(q.sql).toContain(`${EXPR} AS "age_days"`);
  });

  it("filters a computed field with the VALUE bound as a param (injection floor holds)", () => {
    const q = build({
      object: "gadget",
      columns: ["age_days"],
      filters: [{ field: "age_days", op: "gte", value: "30" }],
      summaries: [],
    });
    expect(q.sql).toContain(`${EXPR} >= $1`); // expr on the identifier side
    expect(q.params).toEqual([30]); // the user value is bound + coerced, never in the SQL text
    expect(q.sql).not.toContain("30");
  });

  it("sorts by a computed field (ORDER BY the expr)", () => {
    const q = build({ object: "gadget", columns: ["age_days"], filters: [], sort: { field: "age_days", dir: "desc" }, summaries: [] });
    expect(q.sql).toContain(`ORDER BY ${EXPR} DESC`);
  });

  it("a computed DATE field gets the same ::date + timezone normalization as a plain date column", () => {
    const q = build({ object: "gadget", columns: ["due"], filters: [], summaries: [] });
    // dateExpr wraps the (expr) with AT TIME ZONE (dateTz) + ::date, so it buckets in the report's tz.
    expect(q.sql).toContain("gadget.created_at + interval '30 days'");
    expect(q.sql).toContain("AT TIME ZONE 'America/Chicago'");
    expect(q.sql).toMatch(/\)::date AS "due"/);
  });

  it("defence-in-depth: a field with neither path nor expr throws (registry bug), not silent bad SQL", () => {
    // The discriminated union makes this a COMPILE error too — cast through to exercise the runtime guard.
    const oops = { key: "oops", label: "Oops", type: "string", section: "identity", filterable: true, groupable: false, summable: false } as unknown as RegistryField;
    const broken: RegistryObject = { ...gadget, fields: [oops] };
    const fieldsByKey = new Map(broken.fields.map((f) => [f.key, f] as [string, RegistryField]));
    expect(() => buildTabularQuery(broken, { object: "gadget", columns: ["oops"], filters: [], summaries: [], filterLogic: null, groupBy: null, sort: null } as never, fieldsByKey, admin)).toThrow(/neither path nor expr/);
  });
});

describe("sortExpr — ORDER BY override (status pipeline-order sort, #1)", () => {
  // A field with a sortExpr: SELECT/WHERE use the column; ORDER BY uses the override (a domain rank).
  const ranked: RegistryObject = {
    key: "ranked",
    label: "Ranked",
    table: "app.ranked",
    baseWhere: "deleted_at IS NULL",
    capability: () => true,
    fields: [
      { key: "name", label: "Name", type: "string", section: "identity", path: "name", filterable: true, groupable: true, summable: false },
      {
        key: "status", label: "Status", type: "string", section: "identity", path: "status",
        filterable: true, groupable: true, summable: false,
        sortExpr: `CASE "ranked"."status" WHEN 'open' THEN 0 WHEN 'closed' THEN 1 ELSE 2 END`,
      },
    ],
  };
  const rcat: RegistryObject[] = [ranked];
  const build = (def: object) => {
    const v = validateReport(def, admin, rcat);
    expect(v.ok).toBe(true);
    if (!v.ok) throw new Error(v.errors.join("; "));
    const fieldsByKey = new Map(v.obj.fields.map((f) => [f.key, f] as [string, RegistryField]));
    return buildTabularQuery(v.obj, v.def, fieldsByKey, admin);
  };

  it("ORDER BY uses the sortExpr (domain rank), not the bare column", () => {
    const q = build({ object: "ranked", columns: ["name", "status"], filters: [], sort: { field: "status", dir: "asc" }, summaries: [] });
    expect(q.sql).toContain(`ORDER BY CASE "ranked"."status" WHEN 'open' THEN 0 WHEN 'closed' THEN 1 ELSE 2 END ASC`);
    // the bare-column ORDER BY (the old alphabetical behavior) is gone
    expect(q.sql).not.toMatch(/ORDER BY "ranked"\."status" (ASC|DESC)/);
  });

  it("SELECT and WHERE still use the column, never the sortExpr", () => {
    const q = build({ object: "ranked", columns: ["status"], filters: [{ field: "status", op: "eq", value: "open" }], sort: { field: "status", dir: "asc" }, summaries: [] });
    expect(q.sql).toContain(`"ranked"."status" AS "status"`); // SELECT = column
    expect(q.sql).toContain(`"ranked"."status" = $1`); // WHERE = column
    expect(q.params).toEqual(["open"]);
  });

  it("a field WITHOUT a sortExpr still orders by its column (unchanged)", () => {
    const q = build({ object: "ranked", columns: ["name", "status"], filters: [], sort: { field: "name", dir: "asc" }, summaries: [] });
    expect(q.sql).toContain(`ORDER BY "ranked"."name" ASC`);
  });

  it("multi-sort: ORDER BY emits every key in priority order, comma-joined", () => {
    const q = build({
      object: "ranked", columns: ["name", "status"], filters: [], summaries: [],
      sorts: [{ field: "name", dir: "asc" }, { field: "status", dir: "asc" }],
    });
    // name (plain column) first, then status (its sortExpr / domain rank) second — the "group by customer,
    // then order by status pipeline" shape.
    expect(q.sql).toContain(
      `ORDER BY "ranked"."name" ASC, CASE "ranked"."status" WHEN 'open' THEN 0 WHEN 'closed' THEN 1 ELSE 2 END ASC`,
    );
  });

  it("multi-sort: each key carries its own direction", () => {
    const q = build({
      object: "ranked", columns: ["name", "status"], filters: [], summaries: [],
      sorts: [{ field: "status", dir: "desc" }, { field: "name", dir: "asc" }],
    });
    expect(q.sql).toContain(
      `ORDER BY CASE "ranked"."status" WHEN 'open' THEN 0 WHEN 'closed' THEN 1 ELSE 2 END DESC, "ranked"."name" ASC`,
    );
  });

  it("multi-sort supersedes the single `sort` when both are present", () => {
    const q = build({
      object: "ranked", columns: ["name", "status"], filters: [], summaries: [],
      sort: { field: "name", dir: "desc" },
      sorts: [{ field: "status", dir: "asc" }],
    });
    expect(q.sql).toContain(`ORDER BY CASE "ranked"."status"`);
    expect(q.sql).not.toMatch(/ORDER BY "ranked"\."name"/);
  });

  it("rejects a multi-sort key that is not a selected column (FLS floor, per key)", () => {
    const v = validateReport(
      { object: "ranked", columns: ["name"], filters: [], summaries: [], sorts: [{ field: "name", dir: "asc" }, { field: "status", dir: "asc" }] },
      admin, rcat,
    );
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.errors.join("; ")).toContain("sort field must be a selected column: status");
  });

  it("dedupes multi-sort keys by field (keep first), so a repeated field is one ORDER BY term", () => {
    const q = build({
      object: "ranked", columns: ["name", "status"], filters: [], summaries: [],
      sorts: [{ field: "name", dir: "asc" }, { field: "name", dir: "desc" }],
    });
    expect(q.sql).toContain(`ORDER BY "ranked"."name" ASC`);
    expect(q.sql).not.toMatch(/ORDER BY "ranked"\."name" ASC, "ranked"\."name"/);
  });

  it("a non-empty `sorts` supersedes `sort` in validation too (a stale single sort can't reject the def)", () => {
    // `sort` names a column that is NOT selected; normally that rejects — but `sorts` supersedes it.
    const v = validateReport(
      { object: "ranked", columns: ["status"], filters: [], summaries: [], sort: { field: "name", dir: "asc" }, sorts: [{ field: "status", dir: "asc" }] },
      admin, rcat,
    );
    expect(v.ok).toBe(true);
  });

  it("rejects multi-sort in summary mode (tabular-only feature)", () => {
    const v = validateReport(
      { object: "ranked", columns: ["name", "status"], filters: [], summaries: [{ field: "name", agg: "count" }], groupBy: { field: "status" }, sorts: [{ field: "status", dir: "asc" }] },
      admin, rcat,
    );
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.errors.join("; ")).toContain("only supported in tabular");
  });
});

describe("registry-core over an injected catalog", () => {
  it("getObjectDef resolves a known key and undefined for an unknown one", () => {
    expect(getObjectDef(catalog, "widget")?.key).toBe("widget");
    expect(getObjectDef(catalog, "nope")).toBeUndefined();
  });

  it("toClientObject drops a sensitive field for a principal without the grant, keeps it for admin", () => {
    expect(toClientObject(widget, admin).fields.map((f) => f.key)).toContain("cost");
    const forNobody = toClientObject(widget, nobody).fields.map((f) => f.key);
    expect(forNobody).toContain("name"); // non-sensitive always offered
    expect(forNobody).not.toContain("cost"); // sensitive dropped (can() default-deny)
  });
});

describe("validateReport — gate before any SQL, over the injected catalog", () => {
  it("accepts a valid def", () => {
    expect(validateReport({ object: "widget", columns: ["name", "status"], filters: [], summaries: [] }, admin, catalog).ok).toBe(true);
  });
  it("rejects an unknown object", () => {
    expect(validateReport({ object: "nope", columns: ["name"], filters: [], summaries: [] }, admin, catalog).ok).toBe(false);
  });
  it("rejects an unknown / non-offered column KEY before building SQL", () => {
    expect(validateReport({ object: "widget", columns: ["name", "status); DROP TABLE widget; --"], filters: [], summaries: [] }, admin, catalog).ok).toBe(false);
  });
});

describe("the injection floor — identifiers from the registry, values bound as params", () => {
  it("filter values are bound $N params; the SQL text carries no user literal", () => {
    const v = validateReport(
      { object: "widget", columns: ["name", "status"], filters: [{ field: "status", op: "eq", value: "open" }], summaries: [] },
      admin,
      catalog,
    );
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    const fieldsByKey = new Map(v.obj.fields.map((f) => [f.key, f] as [string, RegistryField]));
    const q = buildTabularQuery(v.obj, v.def, fieldsByKey, admin);
    expect(q.sql).toContain(`"widget"."status" = $1`);
    expect(q.params).toEqual(["open"]);
    expect(q.sql).not.toContain("open"); // the literal never enters the SQL text
    expect(q.sql).toContain("deleted_at IS NULL AND is_test = false"); // baseWhere always applied
  });
});

describe("filterLogic — no orphan bind params when a filter is omitted (#103 defect 1)", () => {
  // The bind count Postgres requires is the HIGHEST $N in the SQL; supplying MORE values than that (an
  // orphan, from a filter the logic string doesn't reference) makes Postgres reject the bind and the run
  // fail generically. So the invariant is: params.length === max($N) in the emitted SQL.
  const maxPlaceholder = (sql: string) => Math.max(0, ...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
  const build = (def: object) => {
    const v = validateReport(def, admin, catalog);
    expect(v.ok).toBe(true);
    if (!v.ok) throw new Error(v.errors.join("; "));
    const fieldsByKey = new Map(v.obj.fields.map((f) => [f.key, f] as [string, RegistryField]));
    return buildTabularQuery(v.obj, v.def, fieldsByKey, admin);
  };

  it("omitting the TRAILING filter (3 filters, logic '1 AND 2') binds only the referenced params", () => {
    const q = build({
      object: "widget",
      columns: ["name"],
      filters: [
        { field: "name", op: "eq", value: "a" },
        { field: "status", op: "eq", value: "open" },
        { field: "cost", op: "eq", value: "5" }, // NOT referenced by the logic → must push no param
      ],
      filterLogic: "1 AND 2",
      summaries: [],
    });
    expect(q.params.length).toBe(maxPlaceholder(q.sql)); // no orphan
    expect(q.params).toEqual(["a", "open"]);
    expect(q.params).not.toContain(5); // the omitted filter's value is not bound
  });

  it("logic '1' with 2 filters binds only the first (regression on the minimal repro)", () => {
    const q = build({
      object: "widget",
      columns: ["name"],
      filters: [
        { field: "name", op: "eq", value: "a" },
        { field: "status", op: "eq", value: "open" },
      ],
      filterLogic: "1",
      summaries: [],
    });
    expect(q.params.length).toBe(maxPlaceholder(q.sql));
    expect(q.params).toEqual(["a"]);
  });

  it("a filter referenced twice ('1 AND 1') is built once — one param, one $N", () => {
    const q = build({
      object: "widget",
      columns: ["name"],
      filters: [{ field: "status", op: "eq", value: "open" }],
      filterLogic: "1 AND 1",
      summaries: [],
    });
    expect(q.params).toEqual(["open"]);
    expect(q.params.length).toBe(maxPlaceholder(q.sql));
  });

  it("no explicit logic (all filters AND'd) still binds every filter with matching placeholders", () => {
    const q = build({
      object: "widget",
      columns: ["name"],
      filters: [
        { field: "name", op: "eq", value: "a" },
        { field: "status", op: "eq", value: "open" },
      ],
      summaries: [],
    });
    expect(q.params).toEqual(["a", "open"]);
    expect(q.params.length).toBe(maxPlaceholder(q.sql));
  });
});

describe("row cap seam — on-screen default vs the higher CSV export cap", () => {
  const validTabular = (rowCap?: number) => {
    const v = validateReport({ object: "widget", columns: ["name", "status"], filters: [], summaries: [] }, admin, catalog);
    if (!v.ok) throw new Error(v.errors.join("; "));
    const fieldsByKey = new Map(v.obj.fields.map((f) => [f.key, f] as [string, RegistryField]));
    return buildTabularQuery(v.obj, v.def, fieldsByKey, admin, rowCap);
  };

  it("buildTabularQuery defaults to the on-screen cap (LIMIT REPORT_ROW_CAP + 1 probe)", () => {
    expect(validTabular().sql).toContain(`LIMIT ${REPORT_ROW_CAP + 1}`);
  });

  it("buildTabularQuery honors an explicit export cap (LIMIT EXPORT_ROW_CAP + 1)", () => {
    expect(EXPORT_ROW_CAP).toBeGreaterThan(REPORT_ROW_CAP); // the export cap is the higher of the two
    expect(validTabular(EXPORT_ROW_CAP).sql).toContain(`LIMIT ${EXPORT_ROW_CAP + 1}`);
  });

  // A stub db returning N rows regardless of the SQL — so we can prove the runner's truncation decision
  // is driven by the passed rowCap, not a hardcoded constant.
  const dbReturning = (rowCount: number): Queryable => ({
    query: async <T = unknown>() =>
      ({ rows: Array.from({ length: rowCount }, (_, i) => ({ name: `w${i}`, status: "open" })) as T[] }),
  });
  const def = { object: "widget", columns: ["name", "status"], filters: [], summaries: [] };

  it("runReport truncates a >default-cap result at the default cap (on-screen behavior unchanged)", async () => {
    const out = await runReport(def, admin, dbReturning(REPORT_ROW_CAP + 1), catalog);
    expect(out.ok).toBe(true);
    if (!out.ok || out.result.mode !== "tabular") throw new Error("expected tabular");
    expect(out.result.truncated).toBe(true);
    expect(out.result.rows.length).toBe(REPORT_ROW_CAP);
  });

  it("runReport with the export cap does NOT truncate that same result — the export gets every row", async () => {
    const out = await runReport(def, admin, dbReturning(REPORT_ROW_CAP + 1), catalog, { rowCap: EXPORT_ROW_CAP });
    expect(out.ok).toBe(true);
    if (!out.ok || out.result.mode !== "tabular") throw new Error("expected tabular");
    expect(out.result.truncated).toBe(false);
    expect(out.result.rows.length).toBe(REPORT_ROW_CAP + 1);
  });

  it("the export cap is still a backstop: a result beyond it truncates + flags (the NOTE still fires)", async () => {
    const out = await runReport(def, admin, dbReturning(EXPORT_ROW_CAP + 1), catalog, { rowCap: EXPORT_ROW_CAP });
    expect(out.ok).toBe(true);
    if (!out.ok || out.result.mode !== "tabular") throw new Error("expected tabular");
    expect(out.result.truncated).toBe(true);
    expect(out.result.rows.length).toBe(EXPORT_ROW_CAP);
  });
});

describe("sortSummaryRows — grouped/summary pipeline order (sortOrder, #1)", () => {
  const PIPELINE = ["Awaiting Approval", "Approved", "Awaiting Parts", "Parts Received", "Repair in Progress"];
  // DB returns grouped rows unordered; here deliberately scrambled + an unlisted group.
  const rows = [
    { groupValue: "Repair in Progress", values: {} },
    { groupValue: "Approved", values: {} },
    { groupValue: "ZZ Legacy", values: {} }, // unlisted → ranks last
    { groupValue: "Awaiting Approval", values: {} },
    { groupValue: "Awaiting Parts", values: {} },
  ] as Parameters<typeof sortSummaryRows>[0];

  it("orders groups by pipeline order (asc) when sorted by the group field", () => {
    const got = sortSummaryRows(rows, [], { field: "status", dir: "asc" }, "status", PIPELINE).map((r) => r.groupValue);
    expect(got).toEqual(["Awaiting Approval", "Approved", "Awaiting Parts", "Repair in Progress", "ZZ Legacy"]);
  });

  it("respects desc (reverse pipeline order, unlisted still grouped by rank)", () => {
    const got = sortSummaryRows(rows, [], { field: "status", dir: "desc" }, "status", PIPELINE).map((r) => r.groupValue);
    expect(got).toEqual(["ZZ Legacy", "Repair in Progress", "Awaiting Parts", "Approved", "Awaiting Approval"]);
  });

  it("DEFAULTS an un-sorted grouped-by-status report to pipeline order (not A→Z)", () => {
    const got = sortSummaryRows(rows, [], null, "status", PIPELINE).map((r) => r.groupValue);
    expect(got).toEqual(["Awaiting Approval", "Approved", "Awaiting Parts", "Repair in Progress", "ZZ Legacy"]);
  });

  it("without a sortOrder, falls back to alphabetical (unchanged legacy behavior)", () => {
    const got = sortSummaryRows(rows, [], { field: "status", dir: "asc" }, "status").map((r) => r.groupValue);
    expect(got).toEqual(["Approved", "Awaiting Approval", "Awaiting Parts", "Repair in Progress", "ZZ Legacy"]);
  });
});

describe("grandTotals — tabular footer (detail rows kept + an exact DB-side total)", () => {
  const def = {
    object: "widget",
    columns: ["name", "cost"],
    filters: [],
    summaries: [],
    grandTotals: [{ field: "cost", agg: "sum" as const }],
  };
  const detailRows = [{ name: "a", cost: "10" }, { name: "b", cost: "15" }];
  // The tabular (detail) query carries LIMIT; the grand-total query is a bare aggregate (no LIMIT). Branch on
  // that so the fake returns the detail rows for one and the single total row for the other.
  const totalKey = summaryKey({ field: "cost", agg: "sum" });
  const db: Queryable = {
    query: async <T = unknown>(sql: string) =>
      (/\bLIMIT\b/i.test(sql)
        ? { rows: detailRows as T[] }
        : { rows: [{ [totalKey]: "25" }] as T[] }),
  };

  it("returns the detail rows AND a totals footer (does not collapse to aggregate mode)", async () => {
    const out = await runReport(def, admin, db, catalog);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.result.mode).toBe("tabular");
    const r = out.result as TabularResult;
    expect(r.rows.length).toBe(2); // detail rows preserved
    expect(r.rowCount).toBe(2);
    expect(r.totals).toEqual([{ field: "cost", agg: "sum", label: "Sum of Cost", value: 25 }]);
  });

  it("no grandTotals ⇒ no totals and a SINGLE query (unchanged tabular path)", async () => {
    let calls = 0;
    const db1: Queryable = {
      query: async <T = unknown>() => {
        calls++;
        return { rows: detailRows as T[] };
      },
    };
    const out = await runReport({ ...def, grandTotals: [] }, admin, db1, catalog);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect((out.result as TabularResult).totals).toBeUndefined();
    expect(calls).toBe(1); // only the detail query ran
  });

  it("drops the whole footer field for a viewer without the financials grant (sensitive derive)", () => {
    // `cost` is sensitive; a nobody principal's client object must not even offer it, so a grandTotal over it
    // is unrunnable for them — the app's runCanned degrades by pruning it (covered in the app suite). Here we
    // just assert the field floor hides it, which is what that pruning keys off.
    const client = toClientObject(widget, nobody);
    expect(client.fields.some((f) => f.key === "cost")).toBe(false);
  });
});

describe("date cell coercion — neon hydrates a date column to a JS Date", () => {
  const dbRow = (row: Record<string, unknown>): Queryable => ({
    query: async <T = unknown>() => ({ rows: [row] as T[] }),
  });
  const def = { object: "gadget", columns: ["name", "due"], filters: [], summaries: [] };

  it("a JS Date date-cell normalizes to the UTC calendar day (not the locale String(Date) the grid mangled)", async () => {
    // Negative control: without the Date branch in coerceCell, this cell is String(new Date(…)) =
    // "Thu Mar 09 2026 …" (sliced to "Thu Mar 09" downstream) — the fleet-wide grid-date bug this fixes.
    // coerceCell is UTC-anchored (toISOString().slice(0,10)) — correct because a date column's instant is
    // UTC-midnight on the fleet's UTC runtime (Vercel). Assert with BOTH the realistic UTC-midnight shape
    // AND a non-midnight UTC instant on the same day, so the case isn't the vacuous "midnight is day 9 in
    // every TZ" — the evening instant pins that we read the UTC day and don't roll it (a switch to local
    // getters would diverge off-UTC). See the coerceCell doc for the TZ assumption.
    const midnight = await runReport(def, admin, dbRow({ name: "g1", due: new Date("2026-03-09T00:00:00Z") }), gcatalog);
    expect(midnight.ok).toBe(true);
    if (!midnight.ok) return;
    expect((midnight.result as TabularResult).rows[0].due).toBe("2026-03-09");

    const evening = await runReport(def, admin, dbRow({ name: "g1", due: new Date("2026-03-09T20:30:00Z") }), gcatalog);
    expect(evening.ok).toBe(true);
    if (!evening.ok) return;
    expect((evening.result as TabularResult).rows[0].due).toBe("2026-03-09");
  });

  it("a string date-cell keeps its 10-char ISO head (pass-through unchanged)", async () => {
    const out = await runReport(def, admin, dbRow({ name: "g1", due: "2026-03-09T00:00:00.000Z" }), gcatalog);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect((out.result as TabularResult).rows[0].due).toBe("2026-03-09");
  });

  it("a null date-cell stays null", async () => {
    const out = await runReport(def, admin, dbRow({ name: "g1", due: null }), gcatalog);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect((out.result as TabularResult).rows[0].due).toBeNull();
  });
});

describe("buildWhere — restrict scope (id restriction for a Following-style list)", () => {
  const fieldsByKey = new Map(widget.fields.map((f) => [f.key, f] as [string, RegistryField]));
  const def = { object: "widget", columns: ["name"], filters: [], summaries: [], filterLogic: null, groupBy: null, sort: null } as never;

  it("adds a parameterized `<base>.<col> = ANY($n)` clause AND'd with the base scope", () => {
    const ids = ["11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222"];
    const w = buildWhere(widget, def, fieldsByKey, admin, { column: "id", ids });
    expect(w.sql).toContain(`"widget"."id" = ANY($1)`);
    expect(w.sql).toContain("(deleted_at IS NULL AND is_test = false)"); // baseWhere still applied
    expect(w.params).toEqual([ids]); // the id set is ONE bound array param, never in the SQL text
    expect(w.sql).not.toContain("11111111");
  });

  it("emits an always-FALSE predicate for an EMPTY id set (follows nothing ⇒ zero rows, never everything)", () => {
    const w = buildWhere(widget, def, fieldsByKey, admin, { column: "id", ids: [] });
    expect(w.sql).toContain("FALSE");
    expect(w.sql).not.toContain("= ANY");
    expect(w.params).toEqual([]); // no id param bound; the predicate is a literal FALSE
  });

  it("rejects a non-identifier restrict column (injection floor — ident guard)", () => {
    expect(() => buildWhere(widget, def, fieldsByKey, admin, { column: "id; drop table x", ids: ["x"] })).toThrow(/unsafe identifier/);
  });

  it("keeps the id restriction AND'd ahead of a user filter's bound param ($n ordering holds)", () => {
    const ids = ["aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"];
    const fdef = { object: "widget", columns: ["name"], filters: [{ field: "name", op: "eq", value: "Acme" }], summaries: [], filterLogic: null, groupBy: null, sort: null } as never;
    const w = buildWhere(widget, fdef, fieldsByKey, admin, { column: "id", ids });
    expect(w.sql).toContain(`"widget"."id" = ANY($1)`); // restrict param pushed first
    expect(w.sql).toContain(`"widget"."name" = $2`); // user filter param follows
    expect(w.params).toEqual([ids, "Acme"]);
  });
});
