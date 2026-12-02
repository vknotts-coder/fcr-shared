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
/** Purge UNITS (truck/trailer): withhold on a live SF back-order part (master-detail → DELETE would cascade). */
export declare function purgeDueUnits(sfDelete: SfDelete, sfHasChildren: SfHasChildren, commit: CommitWithEvent, client: Queryable, opts: {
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