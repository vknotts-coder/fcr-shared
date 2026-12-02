import type { Queryable, UnitKind, CommitWithEvent } from "./delete.js";
export type ContactRow = {
    id: string;
    sfId: string | null;
    name: string | null;
    role: string | null;
    phone: string | null;
    email: string | null;
    status: string | null;
};
/** The customer's SYNCED contacts (sf_id present ⇒ deletable), each with its status. Backs both the delete list
 *  (every row here) AND the replacement picker (which the UI narrows to status='Active', because the reassign
 *  validator — saveRecordEdit → searchContacts — only accepts an Active contact; offering a non-Active one would
 *  bounce with an opaque error, #540 r2). `status` + the sf_id filter keep picker and validator from drifting. */
export declare function listCustomerContacts(client: Queryable, customerSfId: string): Promise<ContactRow[]>;
export type ContactRef = {
    kind: UnitKind;
    id: string;
    unitNumber: string | null;
    customerSfId: string | null;
};
/** Units that reference this contact (by the contact's sf_id): trucks via fcr_collision_contacts, trailers via
 *  fcr_collision_contact. Carries each unit's customer FK so the caller can spot a cross-customer reference (a
 *  unit on a DIFFERENT customer can't be reassigned to this customer's contacts — saveRecordEdit would reject). */
export declare function findContactReferences(client: Queryable, contactSfId: string): Promise<ContactRef[]>;
/** Reassign one unit's contact FK to a new contact sf_id, reverse-syncing to SF. Real impl wraps saveRecordEdit;
 *  tests pass a fake. Returns an error string (not a throw) so a per-unit failure is collected, not fatal. */
export type ReassignUnitContact = (kind: UnitKind, unitId: string, newContactSfId: string) => Promise<{
    ok: boolean;
    error?: string;
}>;
export type ContactDeleteResult = {
    ok: true;
    purgeAt: string;
    reassigned: number;
} | {
    ok: false;
    reason: "needs_reassign";
    references: ContactRef[];
} | {
    ok: false;
    reason: "cross_customer";
    units: ContactRef[];
} | {
    ok: false;
    reason: "reassign_failed";
    errors: string[];
    reassigned: ContactRef[];
} | {
    ok: false;
    reason: "not_found";
};
/**
 * Reassign every referencing unit to `replacementSfId`, then soft-hide the contact + open the 30-day window.
 *  - references exist but no replacement given → `needs_reassign` (the UI then shows the picker).
 *  - any reassignment fails (incl. SF push) → `reassign_failed`, and the contact is NOT deleted (so we never
 *    leave a unit pointing at a deleted contact).
 *  - replacement == the contact being deleted → rejected.
 * The soft-hide is one audited mutation; the SF delete waits for the day-30 purge (Slice 2 PR 2).
 */
export declare function softDeleteContact(commit: CommitWithEvent, client: Queryable, reassign: ReassignUnitContact, args: {
    contactId: string;
    contactSfId: string;
    contactCustomerSfId: string | null;
    replacementSfId: string | null;
    actorLabel: string;
}): Promise<ContactDeleteResult>;
/** Restore a contact deleted within its recovery window (inline Undo). Does NOT un-reassign the units — the
 *  reassignment stands; this only un-hides the contact record. Bounded on purge_at > NOW() so a contact already
 *  being purged can't be resurrected (mirrors restoreUnit). */
export declare function restoreContact(commit: CommitWithEvent, client: Queryable, args: {
    contactId: string;
    contactSfId: string;
    actorLabel: string;
}): Promise<{
    ok: boolean;
}>;
//# sourceMappingURL=contact-delete.d.ts.map