import type { Queryable, TxRunner } from "../rbac/index.js";
import type { Actor, ContactInput, CreateUnitsResult, CustomerInput, DuplicateHit, IntakeSpec, SaveResult } from "./types.js";
/**
 * The dedupe guard. Given the about-to-be-written columns, looks for existing units that likely
 * duplicate this one: a VIN match across BOTH unit tables, and a same-table unit-number (sf_name)
 * match. Returns the hits so the caller can surface "possible duplicate → open it / create anyway";
 * it never blocks on its own. VIN can't be a DB unique constraint (often blank at "Awaiting Pickup
 * Info", split across two tables), so this app-level check at the single create chokepoint is how
 * the fleet stays dedupe'd.
 *
 * #628 — SOFT-DELETED matches are included too, flagged `deleted: true`, so intake warns before a
 * user re-creates a unit whose entry still exists (deleted in-app but not yet purged from Salesforce —
 * the McLane 220524 phantom). Live matches are listed first (ORDER BY the deleted flag), so the
 * LIMIT never drops a live hit in favor of a deleted one.
 */
export declare function findDuplicates(spec: IntakeSpec, cols: Record<string, unknown>, db: Queryable): Promise<DuplicateHit[]>;
export declare function createUnit(spec: IntakeSpec, formData: FormData, actor: Actor, db: Queryable, opts?: {
    confirmDuplicate?: boolean;
}): Promise<SaveResult>;
export declare function createUnits(spec: IntakeSpec, customer: CustomerInput, contact: ContactInput, units: FormData[], actor: Actor, db: Queryable, opts?: {
    confirmDuplicate?: boolean;
    tx?: TxRunner;
}): Promise<CreateUnitsResult>;
/**
 * Edit an existing unit. Reads the before-image, runs the engine + validation over the
 * effective state, and writes the row + audit event atomically with an optimistic-concurrency
 * guard (the before-image's updated_at), so a concurrent edit can't be silently lost.
 */
/** When a unit's active-leg STATUS says the customer is handling the move — "Customer Drop Off" on the
 *  pickup leg, "Awaiting Customer Pickup" on the delivery leg — the unit should also carry the matching
 *  leg ARRANGEMENT, because the arrangement column is a DISPATCH_COLS (forward-overwrite-guarded) column
 *  that survives in fcr_core even if the status push to Salesforce later dead-letters, whereas a bare
 *  status edit can be pulled back by the SF→core forward sync. Co-stamping it is what keeps the unit off
 *  dispatch's board DURABLY (fcr-dispatch `isCustomerHandled` reads these arrangement columns). Returns the
 *  column + value to co-stamp, or null for any non-customer-handled status / non-unit table. Trucks carry
 *  the arrangement on the `*_tow_drive` mode columns; trailers have no tow_drive columns, so they use the
 *  `*_driver` arrangement slot (which `isCustomerHandled` also reads). */
export type CustomerHandledStamp = {
    col: string;
    value: string;
};
export declare function customerHandledArrangement(table: string, status: string | null | undefined): CustomerHandledStamp | null;
export declare function updateUnit(spec: IntakeSpec, id: string, formData: FormData, actor: Actor, db: Queryable): Promise<SaveResult>;
//# sourceMappingURL=pipeline.d.ts.map