import type { EventInput } from "../contracts/index.js";
import type { Mutation } from "../events/index.js";
/** The bound event-log commit (one audited mutation+event): the app supplies it (commitWithEvent partially
 *  applied over its pool()), so this module never imports an app's db/events wiring. Mirrors the signature in
 *  fcr-dispatch's dispatch-edit.ts. */
export type CommitWithEvent = (input: EventInput, mutation: Mutation) => Promise<{
    correlationId: string;
}>;
export type UnitKind = "truck" | "trailer";
export declare function isUnitKind(x: string): x is UnitKind;
export type Queryable = {
    query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{
        rows: T[];
    }>;
};
export type DeleteBlocker = {
    label: string;
    count: number;
};
/** One referencing surface: a labelled table + WHERE that matches its references to the record being deleted.
 *  Placeholders (`$1`…) are parameterised in by the caller so the SAME source list serves the count query and
 *  the UPDATE guard. Shared by the unit (`delete.ts`) and customer (`customer-delete.ts`) blocker builders. */
export type BlockerSource = {
    label: string;
    from: string;
    where: string;
};
/** Count the referencing history that BLOCKS a delete: one `DeleteBlocker` per source that has rows (empty ⇒
 *  clean, safe to delete), ordered by count. The single builder behind every blocker-count surface so a change
 *  to the shape lands in one place. `params` bind the sources' placeholders. */
export declare function countBlockers(client: Queryable, sources: BlockerSource[], params: unknown[]): Promise<DeleteBlocker[]>;
/** The OR-joined `EXISTS (…)` clause that re-checks the same sources atomically inside a soft-delete UPDATE's
 *  WHERE (used as `AND NOT (<guard>)`), so a reference created between the count and the write can't slip
 *  through. Built from the SAME `BlockerSource[]` as `countBlockers`, so count and guard can never drift. */
export declare function blockerGuard(sources: BlockerSource[]): string;
/**
 * Count the history that BLOCKS deleting a unit. One entry per referencing surface that has rows (empty ⇒ a
 * clean unit, safe to delete). Built from `blockerSources`, so it enumerates exactly what the UPDATE guard does.
 */
export declare function unitDeleteBlockers(client: Queryable, kind: UnitKind, unitId: string): Promise<DeleteBlocker[]>;
export type DeleteResult = {
    ok: true;
    purgeAt: string;
} | {
    ok: false;
    reason: "blocked";
    blockers: DeleteBlocker[];
} | {
    ok: false;
    reason: "not_found";
};
/** Days a deleted unit stays recoverable before the purge job performs the real SF delete (decision ④). */
export declare const RECOVERY_WINDOW_DAYS = 30;
/**
 * Soft-delete a unit: refuse if it has history (block-if-history), else set `deleted_at` + the 30-day
 * pending-delete window in ONE audited mutation through the events chokepoint. The no-history condition is ALSO
 * re-checked ATOMICALLY in the UPDATE's WHERE (a `NOT (EXISTS … OR …)` built from the same `blockerSources`), so
 * a referencing row created between the count and the write cannot slip a used unit through; the effect is then
 * confirmed by read-back (the events commit returns only a correlationId, not a row count), returning
 * `not_found`/`blocked` when the guarded UPDATE matched nothing. `commit` + `client` are injected (pool() in app).
 */
export declare function softDeleteUnit(commit: CommitWithEvent, client: Queryable, args: {
    kind: UnitKind;
    unitId: string;
    actorLabel: string;
}): Promise<DeleteResult>;
/**
 * Restore a unit deleted within its recovery window. Guarded on `pending_delete_at IS NOT NULL` so it can ONLY
 * un-hide an APP-initiated pending delete — never a reconcile soft-delete (a row SF already deleted), which must
 * stay hidden. Clears the hide + the whole pending-delete window. Audited.
 */
export declare function restoreUnit(commit: CommitWithEvent, client: Queryable, args: {
    kind: UnitKind;
    unitId: string;
    actorLabel: string;
}): Promise<{
    ok: boolean;
}>;
//# sourceMappingURL=delete.d.ts.map