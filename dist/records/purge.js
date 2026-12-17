// @fcr/core/records — the day-30 PURGE of soft-deleted records (units/contacts/customers) + the restore-list
// loader. Extracted from fcr-dispatch/src/lib/records/purge.ts (2026-12-02, #537 port). A delete soft-hides the
// row and opens a 30-day window (delete.ts / contact-delete.ts / customer-delete.ts); once
// `pending_delete_purge_at` passes, the purge performs the REAL Salesforce delete and finalizes the core row.
//
// ⚠ This purge logic is SHARED but RUN ONLY from fcr-dispatch's record-purge cron over the shared fcr_core —
// estimating + sales do NOT run a purge of their own (the irreversible SF-delete path stays centralized in
// dispatch). The functions live here so dispatch consumes the same copy as the soft-delete logic it pairs with.
//
// ⚠ Before every irreversible SF DELETE the purge RE-CHECKS SALESFORCE that the record is safe to delete — the
// Postgres state isn't proof the async reverse-sync (a reassignment, or a child-clear) actually landed:
//  • Units are NOT leaf (#539 r1, verified live): back-order-part objects reference the unit via master-detail
//    (cascadeDelete=true), so a DELETE cascade-removes them. `sfHasChildren` withholds a unit with a live SF
//    back-order part the Postgres block-if-history can't see (sync lag).
//  • Contacts: the reassignment's SF push is enqueued, not synchronously confirmed (#540 r3). Verified live
//    (2026-12-01) that the ONLY `restrictedDelete` referencer of a contact is `Truck.FCR_Collision_Contacts__c`
//    (Trailer + Invoicing_Contact are orphan-lookups; no custom `cascadeDelete` child) — so the cron's
//    truck/trailer re-check (`sfContactReferenced`) is the COMPLETE delete-blocking set.
//
// Gated by DISPATCH_PUSH_LIVE at the cron, like every live SF write: not live ⇒ REPORT-ONLY. One generic
// `purgeDue` loop drives all kinds (config per kind) so the control flow can't drift.
//
// Pure + injectable (sfDelete / CommitWithEvent / Queryable) so it runs under vitest with a FAKE SF client
// against a copy-on-write Neon branch — never a real org.
import { RECOVERY_WINDOW_DAYS } from "./delete.js";
/** The Salesforce object per unit kind (from sync-targets.json). */
export const SF_OBJECT = {
    truck: "FCR_Collision_Truck__c",
    trailer: "FCR_Collision_Trailer__c",
};
/** The back-order-part child object per unit kind — the one custom object that references a unit in SF
 *  (Unit_Number__c = the unit's sf_id, master-detail). The SF-side child-check queries this. */
export const CHILD_PARTS_OBJECT = {
    truck: "FCR_Collision_Parts_on_Backorder__c",
    trailer: "FCR_Collision_Trailer_Back_Order_Parts__c",
};
/** The SF object for a contact. */
export const SF_CONTACT_OBJECT = "FCR_Collision_Contacts__c";
/** The SF object for a customer. */
export const SF_CUSTOMER_OBJECT = "FCR_Collision_Accounts__c";
/** A unit whose Salesforce Name carries a deletion marker — a TRAILING `-Delete` or `(DELETE)` suffix
 *  (case-insensitive) — is one a human has explicitly flagged as a duplicate/junk record that SHOULD be deleted
 *  in Salesforce. #624: the day-30 purge only performs the irreversible SF delete of a still-live record when it
 *  is marked this way; every other still-live record is withheld + surfaced, never auto-deleted. The marker is
 *  anchored to the END of the Name so a mid-name occurrence (e.g. "pre-delete-bay") can't flip a live unit onto
 *  the delete path (finder #6). Matches the real FCR convention: "McLane 220524(DELETE)", "WM 191683 -Delete". */
export function isDupMarked(name) {
    if (!name)
        return false;
    return /(?:-\s*delete|\(\s*delete\s*\))\s*$/i.test(name);
}
/**
 * Purge every due record of one kind. Live: for each, re-check SF and WITHHOLD if still referenced; else
 * SF-delete (SF-first — a real SF error leaves it pending to retry) then finalize core. No sf_id ⇒ skip SF and
 * just finalize. Not live ⇒ report-only.
 */
async function purgeDue(sfDelete, commit, client, opts, cfg) {
    const due = await cfg.loadDue(client);
    if (!opts.live) {
        // Report-only: run the SAME withhold decision a live pass would (read-only SF probes, no writes) so the
        // preview reflects #624 — a still-live unmarked unit shows under wouldWithhold, not wouldPurge (finder #1).
        const wouldPurge = [];
        const wouldWithhold = [];
        const errors = [];
        for (const item of due) {
            // Per-item containment, mirroring the live loop below: the #624 contract requires the SF probes to THROW on
            // any uncertainty, so without this try/catch one transient SF error on the first row would reject the whole
            // preview (and collapse the route's units+contacts+customers into one detail-less 500).
            try {
                const held = item.sfId ? await cfg.shouldWithhold(item) : false;
                (held ? wouldWithhold : wouldPurge).push({ kind: item.kind, id: item.id, label: item.label });
            }
            catch (e) {
                errors.push({ kind: item.kind, id: item.id, error: e instanceof Error ? e.message : String(e) });
            }
        }
        return { live: false, due: due.length, purged: 0, failed: errors.length, withheld: 0, errors, withheldItems: [], wouldPurge, wouldWithhold };
    }
    let purged = 0;
    let failed = 0;
    const errors = [];
    const withheldItems = [];
    for (const item of due) {
        try {
            if (item.sfId && (await cfg.shouldWithhold(item))) {
                // Don't leave a withheld row indefinitely past-due: that would make it un-restorable (restore* +
                // listPendingDeletes both gate on purge_at > NOW()) AND invisible on /records/deleted, yet still hidden
                // from every `deleted_at IS NULL` surface — a permanent availability-loss with no in-app recovery
                // (#542 r1). Re-open the 30-day window so it stays recoverable and the next run retries after the window.
                await cfg.reschedule(commit, item);
                withheldItems.push({ kind: item.kind, id: item.id, label: item.label });
                continue;
            }
            if (item.sfId)
                await sfDelete(cfg.sfObjectFor(item), item.sfId);
            await cfg.finalize(commit, item);
            purged++;
        }
        catch (e) {
            failed++;
            errors.push({ kind: item.kind, id: item.id, error: e instanceof Error ? e.message : String(e) });
        }
    }
    return { live: true, due: due.length, purged, failed, withheld: withheldItems.length, errors, withheldItems };
}
/** Finalize a purged row: clear the pending-delete window (keep `deleted_at` — stays gone) + audit, one atomic
 *  idempotent mutation (0-row no-op if already finalized). `table` differs by kind (truck/trailer / unit_contact). */
async function finalizeRow(commit, item, table, resourceType, sfObject) {
    await commit({ source: "app", resourceType, resourceId: item.id, action: "record.purge", actor: { label: item.deletedBy ?? "system" }, changes: [], metadata: { name: item.label, sfId: item.sfId, sfObject } }, {
        text: `UPDATE fcr_core.${table}
                SET pending_delete_at = NULL, pending_delete_by = NULL, pending_delete_purge_at = NULL, updated_at = NOW()
              WHERE id = $1 AND pending_delete_at IS NOT NULL`,
        params: [item.id],
    });
}
/** Re-open the recovery window for a WITHHELD row: push `pending_delete_purge_at` back to NOW()+window so the row
 *  stays restorable (restore* + listPendingDeletes both bound on purge_at > NOW()) and the purge retries after the
 *  new window — instead of rotting past-due and becoming un-restorable + invisible (#542 r1). Guarded on
 *  `pending_delete_at IS NOT NULL` + past-due so it only ever touches a genuinely-withheld row and is idempotent. */
async function rescheduleRow(commit, item, table, resourceType) {
    await commit({ source: "app", resourceType, resourceId: item.id, action: "record.purge.withheld", actor: { label: item.deletedBy ?? "system" }, changes: [], metadata: { name: item.label, recoveryWindowDays: RECOVERY_WINDOW_DAYS } }, {
        text: `UPDATE fcr_core.${table}
                SET pending_delete_purge_at = NOW() + ($2 || ' days')::interval, updated_at = NOW()
              WHERE id = $1 AND pending_delete_at IS NOT NULL AND pending_delete_purge_at <= NOW()`,
        params: [item.id, String(RECOVERY_WINDOW_DAYS)],
    });
}
/**
 * Purge UNITS (truck/trailer). #624 safety net — the irreversible SF delete fires ONLY when the record is
 * already gone in SF or EXPLICITLY dup-marked; every other still-live record is WITHHELD + surfaced, never
 * auto-deleted. A one-click in-app delete of a "clean" (no app-history) but genuinely-active SF unit must not
 * silently erase it from Salesforce 30 days later (the McLane 220524 / RUAN R41388 incident, 2026-12). Withhold
 * when the SF record is still live AND (it is unmarked OR — for a marked one — it still has a live SF back-order
 * part whose master-detail would cascade on delete). A record gone in SF (sfUnitLiveName → null) takes the
 * finalize path (sfDelete is idempotent on an absent id).
 */
export async function purgeDueUnits(sfDelete, sfHasChildren, sfUnitLiveName, commit, client, opts) {
    return purgeDue(sfDelete, commit, client, opts, {
        loadDue: async (c) => {
            const { rows } = await c.query(`SELECT 'truck'::text AS kind, id, sf_id, sf_name, pending_delete_by
           FROM fcr_core.truck   WHERE pending_delete_at IS NOT NULL AND pending_delete_purge_at <= NOW()
         UNION ALL
         SELECT 'trailer'::text, id, sf_id, sf_name, pending_delete_by
           FROM fcr_core.trailer WHERE pending_delete_at IS NOT NULL AND pending_delete_purge_at <= NOW()`);
            return rows.map((r) => ({ kind: r.kind, id: r.id, sfId: r.sf_id, label: r.sf_name, deletedBy: r.pending_delete_by }));
        },
        sfObjectFor: (i) => SF_OBJECT[i.kind],
        shouldWithhold: async (i) => {
            if (!i.sfId)
                return false; // no SF record to protect or delete → finalize core only
            const kind = i.kind;
            const liveName = await sfUnitLiveName(kind, i.sfId);
            if (liveName === null)
                return false; // already gone in SF → let the (idempotent) delete + finalize run
            // Still LIVE in SF. #624: never auto-delete a live, unmarked record — withhold + surface it.
            if (!isDupMarked(liveName))
                return true;
            // A dup-marked live record IS meant to be deleted; still withhold if a master-detail child would cascade.
            return sfHasChildren(kind, i.sfId);
        },
        finalize: (commit, i) => finalizeRow(commit, i, i.kind, i.kind, SF_OBJECT[i.kind]),
        reschedule: (commit, i) => rescheduleRow(commit, i, i.kind, i.kind),
    });
}
/** Purge CONTACTS: before the DELETE, re-check SF that no unit still references the contact (the reassignment's
 *  push is async) and withhold if so — truck/trailer is the complete restrictedDelete set (verified, see header). */
export async function purgeDueContacts(sfDelete, sfContactReferenced, commit, client, opts) {
    return purgeDue(sfDelete, commit, client, opts, {
        loadDue: async (c) => {
            const { rows } = await c.query(`SELECT id, sf_id, sf_name, pending_delete_by FROM fcr_core.unit_contact
          WHERE pending_delete_at IS NOT NULL AND pending_delete_purge_at <= NOW()`);
            return rows.map((r) => ({ kind: "contact", id: r.id, sfId: r.sf_id, label: r.sf_name, deletedBy: r.pending_delete_by }));
        },
        sfObjectFor: () => SF_CONTACT_OBJECT,
        shouldWithhold: (i) => (i.sfId ? sfContactReferenced(i.sfId) : Promise.resolve(false)),
        finalize: (commit, i) => finalizeRow(commit, i, "unit_contact", "unit_contact", SF_CONTACT_OBJECT),
        reschedule: (commit, i) => rescheduleRow(commit, i, "unit_contact", "unit_contact"),
    });
}
/** Purge CUSTOMERS: before the account DELETE, re-check SF that no truck/trailer/contact still references the
 *  customer (the app blocks children at delete time, but the forward sync can create one in the 30-day window)
 *  and withhold if so — the account DELETE would otherwise restrict (truck), orphan (trailer), or irreversibly
 *  cascade-delete (contact). Truck/Trailer/Contact is the complete FCR child set (verified, see header). */
export async function purgeDueCustomers(sfDelete, sfCustomerHasChildren, commit, client, opts) {
    return purgeDue(sfDelete, commit, client, opts, {
        loadDue: async (c) => {
            const { rows } = await c.query(`SELECT id, sf_id, sf_name, pending_delete_by FROM fcr_core.customer
          WHERE pending_delete_at IS NOT NULL AND pending_delete_purge_at <= NOW()`);
            return rows.map((r) => ({ kind: "customer", id: r.id, sfId: r.sf_id, label: r.sf_name, deletedBy: r.pending_delete_by }));
        },
        sfObjectFor: () => SF_CUSTOMER_OBJECT,
        shouldWithhold: (i) => (i.sfId ? sfCustomerHasChildren(i.sfId) : Promise.resolve(false)),
        finalize: (commit, i) => finalizeRow(commit, i, "customer", "customer", SF_CUSTOMER_OBJECT),
        reschedule: (commit, i) => rescheduleRow(commit, i, "customer", "customer"),
    });
}
/** Units AND contacts currently soft-deleted and still inside their recovery window (pending, not yet purged) —
 *  for the Deleted-Records restore list. Dates cast ::text to dodge the Neon date-hydration trap. */
export async function listPendingDeletes(client) {
    const { rows } = await client.query(
    // Bound on purge_at > NOW(): a past-due row is being purged (or withheld) and is NO LONGER restorable, so it
    // must not appear here (#539 r1 — it would otherwise list with a past "removed on" date and race the purge).
    // restoreUnit/restoreContact carry the SAME bound.
    // Units carry their real sf_id (not NULL): the restore action doesn't need it, but #627 uses it to check
    // whether a pending-delete unit is still live in Salesforce (surfacing a likely-mistaken delete). cust stays
    // NULL for units (only a contact has a customer link).
    `SELECT 'truck'::text AS kind, id, sf_id, NULL::text AS cust, sf_name, pending_delete_by,
            pending_delete_at::text AS deleted_at, pending_delete_purge_at::text AS purge_at
       FROM fcr_core.truck   WHERE pending_delete_at IS NOT NULL AND pending_delete_purge_at > NOW()
     UNION ALL
     SELECT 'trailer'::text, id, sf_id, NULL, sf_name, pending_delete_by,
            pending_delete_at::text, pending_delete_purge_at::text
       FROM fcr_core.trailer WHERE pending_delete_at IS NOT NULL AND pending_delete_purge_at > NOW()
     UNION ALL
     SELECT 'contact'::text, id, sf_id, fcr_collision_account, sf_name, pending_delete_by,
            pending_delete_at::text, pending_delete_purge_at::text
       FROM fcr_core.unit_contact WHERE pending_delete_at IS NOT NULL AND pending_delete_purge_at > NOW()
     UNION ALL
     SELECT 'customer'::text, id, sf_id, NULL, sf_name, pending_delete_by,
            pending_delete_at::text, pending_delete_purge_at::text
       FROM fcr_core.customer WHERE pending_delete_at IS NOT NULL AND pending_delete_purge_at > NOW()
     ORDER BY deleted_at DESC`);
    return rows.map((r) => ({
        kind: r.kind,
        id: r.id,
        sfId: r.sf_id,
        customerSfId: r.cust,
        unitNumber: r.sf_name,
        deletedBy: r.pending_delete_by,
        deletedAt: r.deleted_at,
        purgeAt: r.purge_at,
    }));
}
