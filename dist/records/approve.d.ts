import type { Queryable, UnitKind } from "./delete.js";
/** Minimal structural view of the submitted form — a FormData satisfies it — so this package needs no DOM lib. */
export type FormLike = {
    get(key: string): unknown;
    set(key: string, value: string): void;
};
/** The unit types this move applies to — the shared `@fcr/core/records` union (kept as a named alias so the
 *  public `@fcr/core/records` export name `ApproveUnitKind` is preserved for call sites). */
export type ApproveUnitKind = UnitKind;
/** The estimate-approved DATE column per unit type — the field whose new/changed value means "customer
 *  approved". Truck uses `estimate_approved`; trailer uses `estimate_approved_date` (both reverse-synced to SF).
 *  A typed-union key (never caller-controlled text) → the interpolation into SQL below is injection-safe. */
export declare const APPROVED_TRIGGER_BY_TYPE: Record<ApproveUnitKind, string>;
/** The status an approved estimate moves the unit INTO, and its only legal source. The spelling matches the
 *  estimating board lanes AND the SF Status restricted picklist (a reverse-synced mismatch dead-letters). */
export declare const APPROVED_STATUS = "Approved";
export declare const APPROVED_SOURCE_STATUS = "Awaiting Approval";
/**
 * Decide whether the estimate-approved auto-move fires. When it does, MUTATES `formData` (injects
 * status="Approved") and returns true; the caller then runs its one atomic updateUnit write and back-fills any
 * milestones for the persisted status. No-op (returns false, formData untouched) when the flag is off, no
 * approved date is submitted, the date is unchanged from storage, the unit is missing, or its stored status is
 * not "Awaiting Approval".
 */
export declare function decideApprovedMove(q: Queryable, opts: {
    type: ApproveUnitKind;
    id: string;
    formData: FormLike;
    live: boolean;
}): Promise<boolean>;
/** The revised-estimate DATE column per unit type whose new/changed value means "a revised estimate was issued".
 *  Truck only (`revised_esimate_date`, the historical column spelling); trailers have no revised-estimate date. */
export declare const REVISED_TRIGGER_BY_TYPE: Record<ApproveUnitKind, string | null>;
export declare const REVISED_RESET_SOURCE_STATUS = "Awaiting Approval";
/**
 * Decide whether the revised-estimate reset fires. When it does, MUTATES `formData` — injects
 * status="Awaiting Approval" AND clears the approved-date column (so it reverse-syncs `Estimate_Approved__c:
 * null`) — and returns true; the caller runs its one atomic updateUnit write and back-fills the Awaiting-Approval
 * milestones for the persisted status. No-op (returns false, formData untouched) when the flag is off, the type
 * has no revised date (trailer), no revised date is submitted, it is unchanged from storage, the unit is missing,
 * or its stored status is not "Approved".
 */
export declare function decideRevisedReset(q: Queryable, opts: {
    type: ApproveUnitKind;
    id: string;
    formData: FormLike;
    live: boolean;
}): Promise<boolean>;
//# sourceMappingURL=approve.d.ts.map