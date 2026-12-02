import type { Queryable, DeleteBlocker, CommitWithEvent } from "./delete.js";
/**
 * Count what BLOCKS deleting a customer. One entry per referencing surface that has rows (empty ⇒ a clean
 * customer, safe to delete). Built from `blockerSources`, so it enumerates exactly what the UPDATE guard does.
 */
export declare function customerDeleteBlockers(client: Queryable, customerSfId: string): Promise<DeleteBlocker[]>;
export type CustomerDeleteResult = {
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
/**
 * Soft-delete a customer: refuse if anything is under it (block-if-anything), else set `deleted_at` + the 30-day
 * pending-delete window in ONE audited mutation. The clean condition is ALSO re-checked ATOMICALLY in the
 * UPDATE's WHERE (`NOT (EXISTS … OR …)` from the same `blockerSources`), so a row created between the count and
 * the write can't slip a non-clean customer through; the effect is confirmed by read-back (the events commit
 * returns no row count). Keyed on `sf_id`; the uuid is resolved from the pre-read for the audit resourceId.
 */
export declare function softDeleteCustomer(commit: CommitWithEvent, client: Queryable, args: {
    customerSfId: string;
    actorLabel: string;
}): Promise<CustomerDeleteResult>;
/**
 * Restore a customer deleted within its recovery window. Guarded on `pending_delete_at IS NOT NULL` so it can
 * ONLY un-hide an APP-initiated pending delete — never a reconcile soft-delete (a row SF already deleted). Also
 * bounded on `purge_at > NOW()` so a customer already being purged can't be resurrected (mirrors restoreUnit).
 */
export declare function restoreCustomer(commit: CommitWithEvent, client: Queryable, args: {
    customerSfId: string;
    actorLabel: string;
}): Promise<{
    ok: boolean;
}>;
//# sourceMappingURL=customer-delete.d.ts.map