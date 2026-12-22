import { describe, it, expect } from "vitest";
import { truckObject } from "./truck.js";
import { trailerObject } from "./trailer.js";
import {
  UNITS_HOME_VIEWS, unitsHomeViews, unitsHomeView, listViewDefinition, resolveStatus,
  UNITS_ALL_ACTIVE_SLUG, UNITS_ALL_SLUG, type UnitsHomeObject,
} from "./listviews.js";
import { TRUCK_STATUS_ORDER, TRAILER_STATUS_ORDER } from "./status-order.js";
import { toClientObject } from "../reports/registry-core.js";
import { validateDefinition } from "../reports/definition.js";
import type { Principal } from "../contracts/index.js";

// Faithfulness pins for the Units-home canned views hoisted from fcr-sales units-home.ts (#138/#139/#141).
// These lock the behaviour-preserving contract of a LIVE surface: the exact filters each preset builds, the
// null-inclusive "All Active", the group set-membership (OR'd eq — the engine has NO `in` on a string
// field, the #138 break), and — the real gate — that every view VALIDATES for a viewer.

const allow = (_p: Principal) => true;
const admin: Principal = {
  username: "admin",
  accountId: "00000000-0000-0000-0000-0000000000ad",
  grants: [
    { roleId: "", resourceType: "*", action: "admin", section: null, field: null, scope: "all", effect: "allow", departmentId: null, shopId: null },
    { roleId: "", resourceType: "*", action: "view", section: null, field: null, scope: "all", effect: "allow", departmentId: null, shopId: null },
  ],
};

const OBJECTS: UnitsHomeObject[] = ["truck", "trailer"];
const PICKLIST: Record<UnitsHomeObject, string[]> = { truck: TRUCK_STATUS_ORDER, trailer: TRAILER_STATUS_ORDER };
const GROUP_SLUGS = ["units_pickup", "units_estimating", "units_parts_repair", "units_ready_delivery", "units_holds", "units_closed", "units_rework"];
// Statuses deliberately reachable ONLY via the units_active dropdown (in no group chip). Truck FCR OWNED
// is the sole one; keep this explicit so adding a status forces a conscious classification (below).
const UNGROUPED: Record<UnitsHomeObject, string[]> = { truck: ["FCR OWNED"], trailer: [] };

describe("Units-home canned views — shape + ordering", () => {
  it("offers All Active · the six groups · All, in chip order, per object", () => {
    for (const object of OBJECTS) {
      const views = unitsHomeViews(object);
      expect(views.map((v) => v.slug)).toEqual([UNITS_ALL_ACTIVE_SLUG, ...GROUP_SLUGS, UNITS_ALL_SLUG]);
      expect(views.every((v) => v.object === object)).toBe(true);
    }
  });

  it("uses `units_`-prefixed slugs, unique within each object (no collision with the existing `all`)", () => {
    for (const object of OBJECTS) {
      const slugs = unitsHomeViews(object).map((v) => v.slug);
      expect(slugs.every((s) => s.startsWith("units_"))).toBe(true);
      expect(new Set(slugs).size).toBe(slugs.length);
      expect(slugs).not.toContain("all"); // the existing terminal-excluding truck `all` view is a DIFFERENT thing
    }
  });

  it("unitsHomeView resolves by object+slug and is undefined for an unknown slug", () => {
    expect(unitsHomeView("truck", UNITS_ALL_ACTIVE_SLUG)?.label).toBe("All Active");
    expect(unitsHomeView("trailer", "units_closed")?.label).toBe("Closed");
    expect(unitsHomeView("truck", "nope")).toBeUndefined();
  });
});

describe("Units-home — All Active (null-inclusive) + the individual-status dropdown", () => {
  for (const object of OBJECTS) {
    it(`${object}: default mode = (status ∉ excludes) OR status IS NULL — a not-yet-statused unit is KEPT`, () => {
      const active = unitsHomeView(object, UNITS_ALL_ACTIVE_SLUG)!;
      const def = listViewDefinition(active, active.defaultSort, null);
      const excl = active.statusSelect!.activeExcludes;
      // every exclude as an AND'd neq, then a trailing isNull(status) OR'd in — null stays visible (#138).
      expect(def.filters).toEqual([
        ...excl.map((value) => ({ field: "status", op: "neq", value })),
        { field: "status", op: "isNull" },
      ]);
      // One parenthesized group: the AND'd neq-excludes OR the null index. The OR sits INSIDE the parens,
      // relying on AND binding tighter than OR (the same shape the live `all` view's statusFilters emits).
      const nullIdx = excl.length + 1;
      const neqIdx = excl.map((_, i) => String(i + 1)).join(" AND ");
      expect(def.filterLogic).toBe(`(${neqIdx} OR ${nullIdx})`);
      expect(def.filterLogic).toContain("OR"); // the OR-null is what keeps null-status units
    });

    it(`${object}: picking a status narrows to status = X (single eq, no logic)`, () => {
      const active = unitsHomeView(object, UNITS_ALL_ACTIVE_SLUG)!;
      const picked = PICKLIST[object][4]; // an arbitrary real picklist value
      const def = listViewDefinition(active, active.defaultSort, picked);
      expect(def.filters).toEqual([{ field: "status", op: "eq", value: picked }]);
      expect(def.filterLogic).toBeNull();
    });

    it(`${object}: the dropdown offers the FULL status picklist; resolveStatus guards a crafted value`, () => {
      const active = unitsHomeView(object, UNITS_ALL_ACTIVE_SLUG)!;
      expect(active.statusSelect!.options).toEqual(PICKLIST[object]);
      expect(resolveStatus(active, PICKLIST[object][0])).toBe(PICKLIST[object][0]);
      expect(resolveStatus(active, "not-a-status")).toBeNull();
    });
  }
});

describe("Units-home — group presets build set-membership as OR'd eq (no `in` on a string field)", () => {
  for (const object of OBJECTS) {
    for (const slug of GROUP_SLUGS) {
      it(`${object}/${slug}: OR'd eq()s over its exact members, all real picklist values`, () => {
        const view = unitsHomeView(object, slug)!;
        const def = listViewDefinition(view, view.defaultSort);
        expect(def.filters.length).toBeGreaterThan(0);
        expect(def.filters.every((f) => f.field === "status" && f.op === "eq")).toBe(true);
        const members = def.filters.map((f) => (f as { value: string }).value);
        // every member is a canonical Status__c picklist string (no typo'd status silently matches nothing)
        expect(members.every((m) => PICKLIST[object].includes(m))).toBe(true);
        // logic is a pure OR group over the member indices — never `in`, never AND
        expect(def.filterLogic).toBe(`(${members.map((_, i) => String(i + 1)).join(" OR ")})`);
        expect(def.filterLogic).not.toContain("AND");
      });
    }
  }
});

describe("Units-home — All = no status filter at all", () => {
  for (const object of OBJECTS) {
    it(`${object}: emits zero filters (every status, incl. closed / holds / null)`, () => {
      const all = unitsHomeView(object, UNITS_ALL_SLUG)!;
      const def = listViewDefinition(all, all.defaultSort);
      expect(def.filters).toEqual([]);
      expect(def.filterLogic).toBeNull();
    });
  }
});

describe("Units-home — invariants between the presets", () => {
  for (const object of OBJECTS) {
    it(`${object}: All Active's excludes == Closed ∪ Holds group members (can't drift)`, () => {
      const active = unitsHomeView(object, UNITS_ALL_ACTIVE_SLUG)!;
      const membersOf = (slug: string) =>
        listViewDefinition(unitsHomeView(object, slug)!, unitsHomeView(object, slug)!.defaultSort)
          .filters.map((f) => (f as { value: string }).value);
      const closedHolds = new Set([...membersOf("units_closed"), ...membersOf("units_holds")]);
      expect(new Set(active.statusSelect!.activeExcludes)).toEqual(closedHolds);
    });

    it(`${object}: REWORK has its own chip; truck FCR OWNED is the only ungrouped status; both shown by Active`, () => {
      const membersOfGroup = (slug: string) =>
        listViewDefinition(unitsHomeView(object, slug)!, unitsHomeView(object, slug)!.defaultSort)
          .filters.map((f) => (f as { value: string }).value);
      const allGroupMembers = new Set(GROUP_SLUGS.flatMap(membersOfGroup));
      const active = unitsHomeView(object, UNITS_ALL_ACTIVE_SLUG)!;

      // REWORK is now its OWN chip (units_rework), not dropdown-only, on both objects.
      expect(membersOfGroup("units_rework")).toEqual(["REWORK"]);
      expect(allGroupMembers.has("REWORK")).toBe(true);
      expect(active.statusSelect!.activeExcludes).not.toContain("REWORK"); // still active (shown by default)

      // truck FCR OWNED is the single remaining ungrouped status — reachable only via the dropdown.
      const ungrouped = object === "truck" ? ["FCR OWNED"] : [];
      for (const s of ungrouped) {
        expect(PICKLIST[object]).toContain(s); // a real status
        expect(allGroupMembers.has(s)).toBe(false); // in no group chip
        expect(active.statusSelect!.activeExcludes).not.toContain(s); // and shown by default (active)
      }
    });
  }
});

// Completeness drift-guard (Studio review #90 advisory, 2026-12-22): nothing otherwise forces a NEWLY-added
// Status__c value into a classification, so it would fall into no chip AND — not being in the All-Active
// excludes — silently leak into the default All Active view (as "Customer Drop Off" nearly did when it was
// added to the truck picklist 2026-11-24). This fails the moment status-order.ts gains a value not placed in
// a group or the UNGROUPED allowlist, forcing a conscious decision.
describe("Units-home — every picklist status is classified (no silent leak into All Active)", () => {
  for (const object of OBJECTS) {
    it(`${object}: (all group members) ∪ (ungrouped allowlist) == the full Status__c picklist, exactly`, () => {
      const grouped = GROUP_SLUGS.flatMap((slug) =>
        listViewDefinition(unitsHomeView(object, slug)!, unitsHomeView(object, slug)!.defaultSort)
          .filters.map((f) => (f as { value: string }).value));
      const classified = new Set([...grouped, ...UNGROUPED[object]]);
      const picklist = new Set(PICKLIST[object]);
      // every picklist status is classified (a new one, un-placed, fails here)…
      expect([...picklist].filter((s) => !classified.has(s))).toEqual([]);
      // …and nothing classified is off-picklist (a typo'd or removed status fails here).
      expect([...classified].filter((s) => !picklist.has(s))).toEqual([]);
    });
  }
});

// The contract that actually matters (the #138 regression shipped past shape tests): every Units-home view,
// in every mode, must produce a definition validateDefinition ACCEPTS for a viewer — legal operators,
// offered fields, sort ∈ columns. This is what catches an illegal `in`/off-catalog field a deep-equal misses.
describe("Units-home — every view validates for a viewer (the real gate)", () => {
  const objFor = (o: string) => (o === "truck" ? truckObject({ capability: allow }) : trailerObject({ capability: allow }));
  it("validateDefinition accepts every view × (default + a picked status)", () => {
    for (const view of UNITS_HOME_VIEWS) {
      const client = toClientObject(objFor(view.object), admin);
      const modes = view.statusSelect ? [null, view.statusSelect.options[0] ?? null] : [null];
      for (const status of modes) {
        const def = listViewDefinition(view, view.defaultSort, status);
        const res = validateDefinition(def, client);
        expect(res.ok, `${view.object}/${view.slug} (status=${status ?? "active"}): ${res.ok ? "" : res.errors.join("; ")}`).toBe(true);
      }
    }
  });
});
