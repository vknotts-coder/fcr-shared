// @fcr/core/records — in-app CONTACT delete (reassign-then-delete). #537 Slice 2.
// Extracted from fcr-dispatch/src/lib/records/contact-delete.ts (2026-12-02, #537 port).
//
// Policy (Van, decision ②): a contact MUST be deletable; when a truck/trailer references it, those units are
// REASSIGNED to a replacement contact first, then the contact is soft-hidden with the same 30-day window as a
// unit (Slice 1). SF facts (verified): `truck→contact` is restrictedDelete=true (the SF delete is blocked while
// a truck references it), so the reassignment MUST land in SF before the day-30 purge — which it does, because
// the reassignment reverse-syncs within minutes while the purge is 30 days out.
//
// Reassignment REUSES the record editor's proven path (saveRecordEdit sets the unit's contact FK + field-scoped
// reverse-syncs it to SF), injected here as `ReassignUnitContact` so this stays pure + testable. 88% of contacts
// are referenced by a unit, so reassignment is the normal path, not an edge case.
import { RECOVERY_WINDOW_DAYS } from "./delete.js";
/** The customer's SYNCED contacts (sf_id present ⇒ deletable), each with its status. Backs both the delete list
 *  (every row here) AND the replacement picker (which the UI narrows to status='Active', because the reassign
 *  validator — saveRecordEdit → searchContacts — only accepts an Active contact; offering a non-Active one would
 *  bounce with an opaque error, #540 r2). `status` + the sf_id filter keep picker and validator from drifting. */
export async function listCustomerContacts(client, customerSfId) {
    const { rows } = await client.query(`SELECT id, sf_id, sf_name, contact_role, email_address, phone, status
       FROM fcr_core.unit_contact
      WHERE fcr_collision_account = $1 AND deleted_at IS NULL AND is_test = false AND sf_id IS NOT NULL
      ORDER BY sf_name NULLS LAST`, [customerSfId]);
    return rows.map((r) => ({ id: r.id, sfId: r.sf_id, name: r.sf_name, role: r.contact_role, phone: r.phone, email: r.email_address, status: r.status }));
}
/** Units that reference this contact (by the contact's sf_id): trucks via fcr_collision_contacts, trailers via
 *  fcr_collision_contact. Carries each unit's customer FK so the caller can spot a cross-customer reference (a
 *  unit on a DIFFERENT customer can't be reassigned to this customer's contacts — saveRecordEdit would reject). */
export async function findContactReferences(client, contactSfId) {
    const { rows } = await client.query(`SELECT 'truck'::text AS kind, id, sf_name, fcr_collision_customer AS cust FROM fcr_core.truck   WHERE fcr_collision_contacts = $1 AND deleted_at IS NULL AND is_test = false
     UNION ALL
     SELECT 'trailer'::text, id, sf_name, fcr_collision_account         AS cust FROM fcr_core.trailer WHERE fcr_collision_contact  = $1 AND deleted_at IS NULL AND is_test = false`, [contactSfId]);
    return rows.map((r) => ({ kind: r.kind, id: r.id, unitNumber: r.sf_name, customerSfId: r.cust }));
}
/**
 * Reassign every referencing unit to `replacementSfId`, then soft-hide the contact + open the 30-day window.
 *  - references exist but no replacement given → `needs_reassign` (the UI then shows the picker).
 *  - any reassignment fails (incl. SF push) → `reassign_failed`, and the contact is NOT deleted (so we never
 *    leave a unit pointing at a deleted contact).
 *  - replacement == the contact being deleted → rejected.
 * The soft-hide is one audited mutation; the SF delete waits for the day-30 purge (Slice 2 PR 2).
 */
export async function softDeleteContact(commit, client, reassign, args) {
    const refs = await findContactReferences(client, args.contactSfId);
    if (refs.length > 0) {
        // Cross-customer references can't be reassigned here (the replacement picker is this customer's contacts,
        // and saveRecordEdit enforces the contact belongs to the unit's customer). Surface them specifically rather
        // than returning a misleading reassign error (data drift only — well-formed synced data pairs them).
        const crossCustomer = refs.filter((r) => r.customerSfId !== args.contactCustomerSfId);
        if (crossCustomer.length > 0)
            return { ok: false, reason: "cross_customer", units: crossCustomer };
        if (!args.replacementSfId)
            return { ok: false, reason: "needs_reassign", references: refs };
        if (args.replacementSfId === args.contactSfId) {
            return { ok: false, reason: "reassign_failed", errors: ["Pick a DIFFERENT contact to reassign these units to."], reassigned: [] };
        }
        const errors = [];
        const reassigned = [];
        for (const r of refs) {
            const res = await reassign(r.kind, r.id, args.replacementSfId);
            if (res.ok)
                reassigned.push(r);
            else
                errors.push(`${r.kind} ${r.unitNumber ?? r.id}: ${res.error ?? "reassignment failed"}`);
        }
        // Never soft-delete while a unit still points at the contact — a partial reassignment would wedge the
        // eventual SF purge (truck→contact is restrictedDelete). Report which units DID move (self-heals on retry;
        // the operator sees the partial state rather than a blanket "nothing happened").
        if (errors.length > 0)
            return { ok: false, reason: "reassign_failed", errors, reassigned };
    }
    const { rows: pre } = await client.query(`SELECT sf_name FROM fcr_core.unit_contact WHERE sf_id = $1 AND deleted_at IS NULL LIMIT 1`, [args.contactSfId]);
    const preRow = pre[0];
    if (!preRow)
        return { ok: false, reason: "not_found" };
    // Atomic no-live-references guard baked into the write (mirrors softDeleteUnit): a unit reassigned ONTO this
    // contact between findContactReferences and here must NOT leave it soft-deleted-but-referenced. Effect is then
    // confirmed by read-back, since commitWithEvent returns no row count.
    await commit({
        source: "app",
        resourceType: "unit_contact",
        resourceId: args.contactId,
        action: "record.delete",
        actor: { label: args.actorLabel },
        changes: [],
        metadata: { name: preRow.sf_name, reassigned: refs.length, recoveryWindowDays: RECOVERY_WINDOW_DAYS },
    }, {
        text: `UPDATE fcr_core.unit_contact
                SET deleted_at = NOW(),
                    pending_delete_at = NOW(),
                    pending_delete_by = $2,
                    pending_delete_purge_at = NOW() + ($3 || ' days')::interval,
                    updated_at = NOW()
              WHERE sf_id = $1 AND deleted_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM fcr_core.truck   WHERE fcr_collision_contacts = $1 AND deleted_at IS NULL AND is_test = false)
                AND NOT EXISTS (SELECT 1 FROM fcr_core.trailer WHERE fcr_collision_contact  = $1 AND deleted_at IS NULL AND is_test = false)`,
        params: [args.contactSfId, args.actorLabel, String(RECOVERY_WINDOW_DAYS)],
    });
    const { rows: post } = await client.query(`SELECT pending_delete_at::text AS pending_delete_at FROM fcr_core.unit_contact WHERE sf_id = $1 LIMIT 1`, [args.contactSfId]);
    if (!post[0] || post[0].pending_delete_at === null) {
        // 0-row UPDATE: a race reassigned a unit back onto it, or it was concurrently deleted.
        const raceRefs = await findContactReferences(client, args.contactSfId);
        return raceRefs.length > 0
            ? { ok: false, reason: "needs_reassign", references: raceRefs }
            : { ok: false, reason: "not_found" };
    }
    return { ok: true, purgeAt: new Date(Date.now() + RECOVERY_WINDOW_DAYS * 86400_000).toISOString(), reassigned: refs.length };
}
/** Restore a contact deleted within its recovery window (inline Undo). Does NOT un-reassign the units — the
 *  reassignment stands; this only un-hides the contact record. Bounded on purge_at > NOW() so a contact already
 *  being purged can't be resurrected (mirrors restoreUnit). */
export async function restoreContact(commit, client, args) {
    const { rows: pre } = await client.query(`SELECT sf_name FROM fcr_core.unit_contact WHERE sf_id = $1 AND pending_delete_at IS NOT NULL AND pending_delete_purge_at > NOW() LIMIT 1`, [args.contactSfId]);
    const preRow = pre[0];
    if (!preRow)
        return { ok: false };
    await commit({
        source: "app",
        resourceType: "unit_contact",
        resourceId: args.contactId,
        action: "record.restore",
        actor: { label: args.actorLabel },
        changes: [],
        metadata: { name: preRow.sf_name },
    }, {
        text: `UPDATE fcr_core.unit_contact
                SET deleted_at = NULL, pending_delete_at = NULL, pending_delete_by = NULL,
                    pending_delete_purge_at = NULL, updated_at = NOW()
              WHERE sf_id = $1 AND pending_delete_at IS NOT NULL AND pending_delete_purge_at > NOW()`,
        params: [args.contactSfId],
    });
    return { ok: true };
}
