import type { Queryable, UnitKind, CommitWithEvent } from "./delete.js";
/** The Salesforce object per unit kind (from sync-targets.json). */
export declare const SF_OBJECT: Record<UnitKind, string>;
/** The back-order-part child object per unit kind — the one custom object that references a unit in SF
 *  (Unit_Number__c = the unit's sf_id, master-detail). The SF-side child-check queries this. */
export declare const CHILD_PARTS_OBJECT: Record<UnitKind, string>;
/** The SF object for a contact. */
export declare const SF_CONTACT_OBJECT = "FCR_Collision_Contacts__c";
/** The SF object for a customer. */
export declare const SF_CUSTOMER_OBJECT = "FCR_Collision_Accounts__c";
/** Deletes one SF record; MUST be idempotent (already-deleted/absent = success) so a retry never throws. */
export type SfDelete = (sfObject: string, sfId: string) => Promise<void>;
/** True when the unit still has a LIVE Salesforce back-order part (queried in SF directly). */
export type SfHasChildren = (kind: UnitKind, sfId: string) => Promise<boolean>;
/** The unit's Salesforce Name if the record is STILL LIVE in SF, or `null` when it is gone (deleted / absent).
 *  Used by the #624 purge safety net: a still-live record is never auto-deleted unless it is explicitly
 *  dup-marked — see `isDupMarked` + `purgeDueUnits`. */
export type SfUnitLiveName = (kind: UnitKind, sfId: string) => Promise<string | null>;
/** A unit whose Salesforce Name carries a deletion marker — `-Delete` or `(DELETE)` (case-insensitive) — is one
 *  a human has explicitly flagged as a duplicate/junk record that SHOULD be deleted in Salesforce. #624: the
 *  day-30 purge only performs the irreversible SF delete of a still-live record when it is marked this way;
 *  every other still-live record is withheld + surfaced, never auto-deleted. Matches the real FCR convention
 *  (e.g. "McLane 220524(DELETE)", "WM 191683 -Delete"). */
export declare function isDupMarked(name: string | null | undefined): boolean;
/** True when a unit in SALESFORCE still references this contact (so the reassignment hasn't landed). */
export type SfContactReferenced = (contactSfId: string) => Promise<boolean>;
/** True when ANY FCR child (truck / trailer / contact) in SALESFORCE still references this customer — so the
 *  account DELETE would be restricted (truck), orphan a trailer, or cascade-delete a contact. The app blocks a
 *  customer with children at delete time, but the forward sync can create a child during the 30-day window, so
 *  the purge re-checks SF and withholds. Truck/Trailer/Contact is the COMPLETE FCR child set (verified via the
 *  FCR_Collision_Accounts__c childRelationships describe, 2026-12-01). */
export type SfCustomerHasChildren = (customerSfId: string) => Promise<boolean>;
export type DeletableKind = UnitKind | "contact" | "customer";
export type PurgeSummary = {
    live: boolean;
    due: number;
    purged: number;
    failed: number;
    /** Due rows NOT purged because still referenced in SF (unit back-order part / contact's units); left pending. */
    withheld: number;
    errors: {
        kind: DeletableKind;
        id: string;
        error: string;
    }[];
    withheldItems: {
        kind: DeletableKind;
        id: string;
        label: string | null;
    }[];
    /** When not live: what it WOULD purge (report-only). */
    wouldPurge?: {
        kind: DeletableKind;
        id: string;
        label: string | null;
    }[];
};
/**
 * Purge UNITS (truck/trailer). #624 safety net — the irreversible SF delete fires ONLY when the record is
 * already gone in SF or EXPLICITLY dup-marked; every other still-live record is WITHHELD + surfaced, never
 * auto-deleted. A one-click in-app delete of a "clean" (no app-history) but genuinely-active SF unit must not
 * silently erase it from Salesforce 30 days later (the McLane 220524 / RUAN R41388 incident, 2026-12). Withhold
 * when the SF record is still live AND (it is unmarked OR — for a marked one — it still has a live SF back-order
 * part whose master-detail would cascade on delete). A record gone in SF (sfUnitLiveName → null) takes the
 * finalize path (sfDelete is idempotent on an absent id).
 */
export declare function purgeDueUnits(sfDelete: SfDelete, sfHasChildren: SfHasChildren, sfUnitLiveName: SfUnitLiveName, commit: CommitWithEvent, client: Queryable, opts: {
    live: boolean;
}): Promise<PurgeSummary>;
/** Purge CONTACTS: before the DELETE, re-check SF that no unit still references the contact (the reassignment's
 *  push is async) and withhold if so — truck/trailer is the complete restrictedDelete set (verified, see header). */
export declare function purgeDueContacts(sfDelete: SfDelete, sfContactReferenced: SfContactReferenced, commit: CommitWithEvent, client: Queryable, opts: {
    live: boolean;
}): Promise<PurgeSummary>;
/** Purge CUSTOMERS: before the account DELETE, re-check SF that no truck/trailer/contact still references the
 *  customer (the app blocks children at delete time, but the forward sync can create one in the 30-day window)
 *  and withhold if so — the account DELETE would otherwise restrict (truck), orphan (trailer), or irreversibly
 *  cascade-delete (contact). Truck/Trailer/Contact is the complete FCR child set (verified, see header). */
export declare function purgeDueCustomers(sfDelete: SfDelete, sfCustomerHasChildren: SfCustomerHasChildren, commit: CommitWithEvent, client: Queryable, opts: {
    live: boolean;
}): Promise<PurgeSummary>;
export type PendingDeleteRow = {
    kind: DeletableKind;
    id: string;
    /** For a contact restore: its sf_id + customer (the restore action needs both); null for units. */
    sfId: string | null;
    customerSfId: string | null;
    unitNumber: string | null;
    deletedBy: string | null;
    deletedAt: string;
    purgeAt: string | null;
};
/** Units AND contacts currently soft-deleted and still inside their recovery window (pending, not yet purged) —
 *  for the Deleted-Records restore list. Dates cast ::text to dodge the Neon date-hydration trap. */
export declare function listPendingDeletes(client: Queryable): Promise<PendingDeleteRow[]>;
//# sourceMappingURL=purge.d.ts.map