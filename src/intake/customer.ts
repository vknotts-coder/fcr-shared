// Inline customer/contact creation for intake — lifted from fcr-sales' resolveCustomerRef/
// resolveContactRef (src/app/intake/new/actions.ts) and routed through the event-log chokepoint
// (commitWithEvent) so every app that creates a customer/contact gets the audit trail sales lacked.
//
// ⚠ THE UUID-REF CONVENTION (load-bearing — do not "fix" it away): a NEW customer/contact is
// inserted with sf_id NULL, so a unit can't store its Salesforce id yet. Instead the unit stores
// the new row's LOCAL UUID in its customer/contact ref column as a placeholder; dispatch's
// reverse-sync pushes the customer to the real SF org first (PUSH_ORDER: customer → contact →
// unit) and resolves the UUID → the real SF Id at push time. So a ref column holds EITHER an
// existing row's sf_id OR a pending local UUID. checkReferences (pipeline.ts) is UUID-aware to
// match. This is the exact mechanism fcr-sales already runs in prod.
//
// Each `build*Insert` returns the ref plus (for a NEW row) the built INSERT+event statement WITHOUT
// executing it, so createUnits can run the whole batch (customer + contact + N units) inside ONE
// TxRunner transaction (fcr-shared#22 batch atomicity). resolveCustomerRef/resolveContactRef keep
// their execute-immediately behavior for the single-write / sequential-fallback paths.

import { randomUUID } from "node:crypto";
import { eventInsert, diffChanges } from "../events/index.js";
import { isBlank } from "./coerce.js";
import type { Queryable, Statement } from "../rbac/index.js";
import type { Actor, CustomerInput, ContactInput } from "./types.js";

// Trim to a stored value or null — reuses coerce.ts's isBlank so blank semantics can't drift.
const nn = (v: string | null | undefined): string | null => (isBlank(v) ? null : (v as string).trim());

/** Build the customer resolution: an existing ref unchanged (no statement), or a new
 *  fcr_core.customer row's LOCAL UUID + the built INSERT+event statement (not yet executed). */
export async function buildCustomerInsert(input: CustomerInput, actor: Actor, opts: { localLinkage?: boolean } = {}): Promise<{ ref: string; statement?: Statement }> {
  if ("existingSfId" in input) return { ref: input.existingSfId };
  const c = input.newCustomer;
  const id = randomUUID();
  const cols: Record<string, unknown> = {
    id,
    sf_name: c.sfName.trim(),
    business_phone: nn(c.businessPhone),
    billing_street_address: nn(c.billingStreet),
    billing_city: nn(c.billingCity),
    billing_state: nn(c.billingState),
    billing_zip_code: nn(c.billingZip),
    created_by: actor.name,
    updated_by: actor.name,
  };
  // W6 (#75): at SF severance the app can no longer rely on Salesforce to mint an sf_id. When
  // localLinkage is on, stamp the row's own uuid as its sf_id so the sf_id-keyed joins keep matching
  // for records created in-app after cutover. OFF (default) = pre-severance behavior (sf_id NULL,
  // reverse-sync mints the real SF Id). Existing rows are never touched.
  // ⚠ CUTOVER INTERLOCK (consumers): a non-NULL sf_id is a platform-wide PROXY for "this row is synced
  // to Salesforce ⇒ run SF against this id". Stamping a uuid here flips EVERY sf_id-presence guard, so a
  // consuming app MUST NOT enable localLinkage while ANY live-SF path keyed on sf_id presence is still
  // wired. Known consumers of the proxy, all of which must be off/severed first:
  //   (a) fcr-dispatch reverse-CREATE push cron (WHERE sf_id IS NULL, gated by DISPATCH_PUSH_LIVE) — a
  //       uuid makes a new row look already-synced → silently never pushed (permanent core/SF divergence);
  //   (b) @fcr/core records/purge.ts purgeDue (item.sfId ? sfDelete/shouldWithhold : skip-SF) — a uuid
  //       makes purge run SF withhold-probes + the irreversible sfDelete against a non-existent SF Id;
  //   (c) @fcr/core records/contact-delete.ts (listCustomerContacts `sf_id IS NOT NULL` = "synced ⇒
  //       deletable" + reassign's saveRecordEdit reverse-sync, a SYNCHRONOUS path NOT gated by
  //       DISPATCH_PUSH_LIVE) — a brand-new in-app contact's uuid handed to the SF reassign/delete API.
  // Enable localLinkage ONLY once ALL of (a)-(c) are off at SF severance — derive localLinkage and the
  // SF write/read-probe paths from ONE severance kill-switch at the app layer, verified before cutover.
  if (opts.localLinkage) cols.sf_id = id;
  const changes = diffChanges({}, cols, { numericCols: new Set(), dateCols: new Set(), exclude: new Set(["id", "sf_id", "created_by", "updated_by"]) });
  const keys = Object.keys(cols);
  const placeholders = keys.map((_, i) => `$${i + 1}`);
  const { text, params } = await eventInsert(
    { source: "app", resourceType: "customer", resourceId: id, action: "create", actor: { label: actor.name }, changes, metadata: { form: "customer" } },
    {
      text: `INSERT INTO fcr_core.customer (${keys.join(", ")}, created_at, updated_at)
             VALUES (${placeholders.join(", ")}, NOW(), NOW())`,
      params: keys.map((k) => cols[k]),
    },
  );
  return { ref: id, statement: { text, params } };
}

/** Build the contact resolution: an existing ref unchanged (no statement), or a new
 *  fcr_core.unit_contact row's LOCAL UUID + the built INSERT+event statement (linked to customerRef). */
export async function buildContactInsert(input: ContactInput, customerRef: string, actor: Actor, opts: { localLinkage?: boolean } = {}): Promise<{ ref: string; statement?: Statement }> {
  if ("existingRef" in input) return { ref: input.existingRef };
  const c = input.newContact;
  const id = randomUUID();
  const cols: Record<string, unknown> = {
    id,
    sf_name: c.sfName.trim(),
    fcr_collision_account: customerRef,
    phone: nn(c.phone),
    email_address: nn(c.email),
    contact_role: nn(c.role),
    status: "Active",
    created_by_name: actor.name,
  };
  if (opts.localLinkage) cols.sf_id = id; // W6 (#75) — see buildCustomerInsert
  const changes = diffChanges({}, cols, { numericCols: new Set(), dateCols: new Set(), exclude: new Set(["id", "sf_id", "created_by_name"]) });
  const keys = Object.keys(cols);
  const placeholders = keys.map((_, i) => `$${i + 1}`);
  const { text, params } = await eventInsert(
    { source: "app", resourceType: "unit_contact", resourceId: id, action: "create", actor: { label: actor.name }, changes, metadata: { form: "unit_contact" } },
    {
      text: `INSERT INTO fcr_core.unit_contact (${keys.join(", ")}, created_at, updated_at)
             VALUES (${placeholders.join(", ")}, NOW(), NOW())`,
      params: keys.map((k) => cols[k]),
    },
  );
  return { ref: id, statement: { text, params } };
}

/**
 * Resolve the customer for an intake: return an existing customer's ref unchanged, or create a new
 * fcr_core.customer row (audited) and return its LOCAL UUID. Executes immediately (single-write /
 * sequential-fallback path); createUnits' transactional path uses buildCustomerInsert instead.
 */
export async function resolveCustomerRef(input: CustomerInput, actor: Actor, db: Queryable, opts: { localLinkage?: boolean } = {}): Promise<string> {
  const { ref, statement } = await buildCustomerInsert(input, actor, opts);
  if (statement) await db.query(statement.text, statement.params);
  return ref;
}

/**
 * Resolve the contact for an intake: return an existing contact's ref unchanged, or create a new
 * fcr_core.unit_contact row (audited) linked to `customerRef` and return its LOCAL UUID. Executes
 * immediately; createUnits' transactional path uses buildContactInsert instead.
 */
export async function resolveContactRef(input: ContactInput, customerRef: string, actor: Actor, db: Queryable, opts: { localLinkage?: boolean } = {}): Promise<string> {
  const { ref, statement } = await buildContactInsert(input, customerRef, actor, opts);
  if (statement) await db.query(statement.text, statement.params);
  return ref;
}
