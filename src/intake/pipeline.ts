// The generic unit-intake write path — the ONE place a truck or trailer is created or edited.
// Ties a per-unit-type spec (form-fields + status engine + validation) to the event-log
// chokepoint (commitWithEvent), so every write is: parse → engine → validate effective state
// → dedupe (create) → diff → atomic mutation + audit. Lifted and generalized from
// fcr-trailers' lib/trailer/mutate.ts (trailer-only) to truck + trailer.
//
// ⚠ REVERSE-SYNC REALITY (do not overclaim): the write sets `local_edit_at` so fcr-dispatch's
// reverse-sync CAN carry the row to Salesforce. A locally-created unit (sf_id NULL) is pushed
// to SF by dispatch's `syncCoreToSf()` create path on the next cron tick when DISPATCH_PUSH_LIVE=1.
// That is exactly why every consumer gates create/edit behind a dark *_WRITE_LIVE flag and dev
// runs on a copy-on-write Neon branch (no sync cron there). This package writes fcr_core only;
// it never calls Salesforce.

import { randomUUID } from "node:crypto";
import { commitWithEvent, eventInsert, diffChanges } from "../events/index.js";
import type { Queryable, Statement, TxRunner } from "../rbac/index.js";
import { parseEdits } from "./coerce.js";
import { buildCustomerInsert, buildContactInsert } from "./customer.js";
import type { Actor, ContactInput, CreateUnitsResult, CustomerInput, DuplicateHit, IntakeSpec, BatchUnitResult, SaveResult, ValidationError } from "./types.js";

// Bookkeeping / identity columns written but NOT business facts — kept out of the audit diff
// so a re-save (or the create INSERT's own id) emits no phantom field change.
const BASE_DIFF_EXCLUDE = ["id", "sf_id", "updated_by", "local_edit_at", "created_by", "created_by_name"];

// The two unit tables + their VIN columns — the dedupe guard checks a VIN across BOTH, so a
// duplicate unit can't be created in either table. Table/column names are package constants
// (trusted identifiers, never user input) — the same boundary as the reports registry SQL.
const VIN_TABLES: { unitType: string; table: string; vinCol: string }[] = [
  { unitType: "truck", table: "truck", vinCol: "vin" },
  { unitType: "trailer", table: "trailer", vinCol: "full_vin" },
];

function isUuid(v: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

function diffExcludeFor(spec: IntakeSpec): Set<string> {
  return new Set([...BASE_DIFF_EXCLUDE, ...(spec.diffExclude ?? [])]);
}

/** Verify submitted account/contact SF ids resolve to real fcr_core rows (a soft link — no DB
 *  FK enforces it). Only checks a reference that is PRESENT and CHANGED from the before-image. */
async function checkReferences(
  spec: IntakeSpec,
  edits: Record<string, unknown>,
  before: Record<string, unknown>,
  db: Queryable,
  skipColumns?: Set<string>,
): Promise<ValidationError[]> {
  const checks: Promise<ValidationError | null>[] = [];
  for (const ref of spec.references ?? []) {
    if (skipColumns?.has(ref.column)) continue; // batch dry-run skips a not-yet-created customer/contact ref
    const val = edits[ref.column];
    if (typeof val === "string" && val && val !== before[ref.column]) {
      // A ref column holds EITHER an existing row's sf_id OR a just-created row's local UUID (the
      // inline-customer/contact convention — see customer.ts). Resolve a UUID against `id`, an sf_id
      // against `sf_id`, so a customer/contact created in the same intake flow validates rather than
      // failing "not found" because its sf_id is still NULL pending reverse-sync.
      const keyCol = isUuid(val) ? "id" : "sf_id";
      checks.push(
        db
          // `deleted_at IS NULL` matches the dedupe + update reads (sf_id survives a soft delete),
          // so a soft-deleted account/contact resolves as not-found rather than a dangling soft-FK
          // that reverse-sync would push to the real SF org.
          .query(`SELECT 1 FROM fcr_core.${ref.table} WHERE ${keyCol} = $1 AND deleted_at IS NULL LIMIT 1`, [val])
          .then((r) =>
            r.rows.length === 0
              ? { field: ref.column, message: `${ref.label} "${val}" was not found — pick a valid ${ref.label}.` }
              : null,
          ),
      );
    }
  }
  return (await Promise.all(checks)).filter((e): e is ValidationError => e !== null);
}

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
export async function findDuplicates(
  spec: IntakeSpec,
  cols: Record<string, unknown>,
  db: Queryable,
): Promise<DuplicateHit[]> {
  const hits: DuplicateHit[] = [];
  const seen = new Set<string>();

  const vin = cols[spec.vinColumn];
  if (typeof vin === "string" && vin.trim()) {
    const v = vin.trim().toUpperCase();
    for (const t of VIN_TABLES) {
      const r = await db.query<{ id: string; sf_name: string | null; deleted: boolean }>(
        `SELECT id, sf_name, (deleted_at IS NOT NULL) AS deleted FROM fcr_core.${t.table}
          WHERE UPPER(TRIM(${t.vinCol})) = $1 ORDER BY deleted LIMIT 5`,
        [v],
      );
      for (const row of r.rows) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        hits.push({ unitType: t.unitType, id: row.id, sfName: row.sf_name, matchedOn: "vin", deleted: row.deleted });
      }
    }
  }

  const name = cols[spec.nameColumn];
  if (typeof name === "string" && name.trim()) {
    const r = await db.query<{ id: string; sf_name: string | null; deleted: boolean }>(
      `SELECT id, sf_name, (deleted_at IS NOT NULL) AS deleted FROM fcr_core.${spec.table}
        WHERE UPPER(TRIM(${spec.nameColumn})) = $1 ORDER BY deleted LIMIT 5`,
      [name.trim().toUpperCase()],
    );
    for (const row of r.rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      hits.push({ unitType: spec.unitType, id: row.id, sfName: row.sf_name, matchedOn: "name", deleted: row.deleted });
    }
  }

  return hits;
}

/**
 * Create a new unit. Generates the fcr_core uuid (sf_id stays null until dispatch's reverse
 * sync creates the SF record and backfills it). Unless `confirmDuplicate` is set, a dedupe
 * hit short-circuits with `{ ok:false, duplicates }` so the UI can offer "create anyway".
 */
/** The validate-and-dedupe front half of a create, WITHOUT writing — parse → engine → validate →
 *  reference-check → dedupe. Returns the effective columns to insert, or the failure. Shared by
 *  createUnit (which then inserts) and createUnits' dry-run gate (which uses it to decide whether a
 *  unit is writable BEFORE creating the customer/contact, so an all-failing batch can't orphan them).
 *  `skipRefColumns` omits a soft-FK existence check for a ref that will only exist after this call
 *  (a customer/contact being created in the same batch). */
async function prepareCreate(
  spec: IntakeSpec,
  formData: FormData,
  db: Queryable,
  opts: { confirmDuplicate?: boolean; skipRefColumns?: Set<string> } = {},
): Promise<{ ok: true; cols: Record<string, unknown>; emails: string[] } | { ok: false; errors: ValidationError[] } | { ok: false; duplicates: DuplicateHit[] }> {
  const edits = parseEdits(formData, spec.formFields, spec.numericCols, spec.dateCols, spec.boolCols);
  const before: Record<string, unknown> = {};

  const { derived, emails } = spec.engine(before, edits, { isNew: true });
  const cols: Record<string, unknown> = { ...edits, ...derived };

  const errors = [...spec.validate(cols, { isNew: true }), ...(await checkReferences(spec, edits, before, db, opts.skipRefColumns))];
  if (errors.length) return { ok: false, errors };

  if (!opts.confirmDuplicate) {
    const duplicates = await findDuplicates(spec, cols, db);
    if (duplicates.length) return { ok: false, duplicates };
  }
  return { ok: true, cols, emails };
}

/** Build the create INSERT+event statement for a unit from its prepared cols, WITHOUT executing —
 *  stamps the uuid + bookkeeping, diffs the audit, and returns the built statement + the new id.
 *  Shared by createUnit (which then runs it) and createUnits' transactional path (which collects
 *  every statement and runs the whole batch in one TxRunner transaction). Mutates `cols`. */
async function buildUnitStatement(
  spec: IntakeSpec,
  cols: Record<string, unknown>,
  actor: Actor,
  opts: { localLinkage?: boolean } = {},
): Promise<{ id: string; statement: Statement }> {
  const id = randomUUID();
  cols.id = id;
  // W6 (#75): stamp the unit's own uuid as sf_id when SF can no longer mint one (post-severance).
  // OFF (default) = sf_id NULL until reverse-sync mints the real SF Id. Existing units untouched.
  if (opts.localLinkage) cols.sf_id = id;
  cols.created_by = actor.username;
  cols.created_by_name = actor.name;
  cols.updated_by = actor.name;
  cols.local_edit_at = new Date();

  // before-image is empty on create; the audit diff is the full new row minus bookkeeping.
  const changes = diffChanges({}, cols, {
    numericCols: spec.numericCols,
    dateCols: spec.dateCols,
    exclude: diffExcludeFor(spec),
  });

  const keys = Object.keys(cols);
  const placeholders = keys.map((_, i) => `$${i + 1}`);
  const { text, params } = await eventInsert(
    {
      source: "app",
      resourceType: spec.unitType,
      resourceId: id,
      action: "create",
      actor: { label: actor.name },
      changes,
      metadata: { form: spec.unitType },
    },
    {
      text: `INSERT INTO fcr_core.${spec.table} (${keys.join(", ")}, created_at, updated_at)
             VALUES (${placeholders.join(", ")}, NOW(), NOW())`,
      params: keys.map((k) => cols[k]),
    },
  );
  return { id, statement: { text, params } };
}

export async function createUnit(
  spec: IntakeSpec,
  formData: FormData,
  actor: Actor,
  db: Queryable,
  opts: { confirmDuplicate?: boolean; localLinkage?: boolean } = {},
): Promise<SaveResult> {
  const prep = await prepareCreate(spec, formData, db, opts);
  if (!prep.ok) return prep;
  const { id, statement } = await buildUnitStatement(spec, prep.cols, actor, { localLinkage: opts.localLinkage });
  await db.query(statement.text, statement.params);
  return { ok: true, id, emails: prep.emails };
}

/**
 * Create MANY units for ONE customer in a single intake (the "one customer, multiple units at
 * once" flow). Resolves the customer + contact ONCE (an existing ref, or a new inline row) and
 * BUILDS the audited INSERT+event statement for the customer, the contact, and each writable unit
 * (buildCustomerInsert / buildContactInsert / buildUnitStatement) — the same audited create shape
 * as a single createUnit, but built rather than executed inline.
 *
 * ORPHAN-SAFE (review #20): the customer/contact are only built after a dry-run proves at least one
 * unit is writable — so an all-failing batch can't leave a customer/contact with sf_id NULL and
 * zero units, which reverse-sync would push to the real SF org as a junk unit-less record. The dry
 * run parses/validates/dedupes each unit WITHOUT writing; a new customer/contact ref doesn't exist
 * yet, so its soft-FK existence check is skipped for the dry run (a placeholder satisfies the
 * required-field validation) and enforced for real once the row is created. The dry run ALSO
 * dedupes within the batch (a later unit sharing sf_name / non-blank VIN with an earlier writable
 * one, unless confirmDuplicate is set), since none of the batch's own inserts are visible to it.
 *
 * ATOMICITY (fcr-shared#22): pass `opts.tx` (a TxRunner) and the whole batch — customer + contact +
 * writable units — commits or rolls back in ONE transaction, so a mid-batch failure can never
 * orphan a customer/contact + partial units. WITHOUT a TxRunner it falls back to running the built
 * statements sequentially on `db`: partial success is possible (a mid-batch throw leaves earlier
 * writes committed), the pre-#22 behavior. `ok` is true iff every unit was created, either way.
 *
 * Caller still validates a new customer/contact has a non-empty name, as the app action does today.
 */
// A non-blank stand-in for a not-yet-created customer/contact ref during the dry run — it satisfies
// the spec's "account/contact required" validation while its existence check is skipped.
const DRYRUN_REF = "__dryrun_pending__";

type PrepResult = Awaited<ReturnType<typeof prepareCreate>>;

export async function createUnits(
  spec: IntakeSpec,
  customer: CustomerInput,
  contact: ContactInput,
  units: FormData[],
  actor: Actor,
  db: Queryable,
  opts: { confirmDuplicate?: boolean; tx?: TxRunner; localLinkage?: boolean } = {},
): Promise<CreateUnitsResult> {
  // Empty batch → nothing to create; never resolve (and so never orphan) a customer/contact.
  if (units.length === 0) return { customerRef: "", contactRef: "", units: [], ok: false };

  // Dry-run gate. For a new customer/contact the ref doesn't exist yet — inject a placeholder and
  // skip its existence check; an existing ref is real and checked normally.
  const custIsNew = "newCustomer" in customer;
  const contactIsNew = "newContact" in contact;
  const skipRefColumns = new Set<string>();
  if (custIsNew) skipRefColumns.add(spec.customerRefColumn);
  if (contactIsNew) skipRefColumns.add(spec.contactRefColumn);
  const dryCustomerRef = custIsNew ? DRYRUN_REF : customer.existingSfId;
  const dryContactRef = contactIsNew ? DRYRUN_REF : contact.existingRef;

  // Dry-run gate + INTRA-BATCH dedupe. prepareCreate reads the live DB once per unit against the
  // pristine tables — so none of the batch's own inserts are visible to each other. We therefore
  // also reject a unit that duplicates an EARLIER writable unit in the SAME submission (same
  // sf_name, or same non-blank VIN), the check the old per-unit createUnit did against the
  // accumulating DB. Skipped when confirmDuplicate is set (operator already said "create anyway").
  const norm = (v: unknown): string => String(v ?? "").trim().toUpperCase();
  const seenNames = new Set<string>();
  const seenVins = new Set<string>();
  const dry: PrepResult[] = [];
  let anyWritable = false;
  for (const fd of units) {
    fd.set(spec.customerRefColumn, dryCustomerRef);
    fd.set(spec.contactRefColumn, dryContactRef);
    let prep = await prepareCreate(spec, fd, db, { confirmDuplicate: opts.confirmDuplicate, skipRefColumns });
    if (prep.ok && !opts.confirmDuplicate) {
      const sfName = String(fd.get(spec.nameColumn) ?? "");
      const name = norm(sfName);
      const vin = norm(fd.get(spec.vinColumn));
      const hit: DuplicateHit | null = name && seenNames.has(name)
        ? { unitType: spec.unitType, id: "", sfName, matchedOn: "name" }
        : vin && seenVins.has(vin)
          ? { unitType: spec.unitType, id: "", sfName, matchedOn: "vin" }
          : null;
      if (hit) prep = { ok: false, duplicates: [hit] };
      else {
        if (name) seenNames.add(name);
        if (vin) seenVins.add(vin);
      }
    }
    if (prep.ok) anyWritable = true;
    dry.push(prep);
  }

  // Nothing would be created → do NOT create the customer/contact. Return the per-unit failures.
  if (!anyWritable) {
    return { customerRef: "", contactRef: "", units: units.map((_, i) => ({ index: i, result: dry[i] as SaveResult })), ok: false };
  }

  // At least one unit is writable. BUILD the customer + contact + writable-unit statements (no
  // execution yet), reusing each unit's dry-run cols with the now-known real refs.
  const cust = await buildCustomerInsert(customer, actor, { localLinkage: opts.localLinkage });
  const cont = await buildContactInsert(contact, cust.ref, actor, { localLinkage: opts.localLinkage });
  const customerRef = cust.ref;
  const contactRef = cont.ref;

  const writeStmts: Statement[] = [];
  if (cust.statement) writeStmts.push(cust.statement);
  if (cont.statement) writeStmts.push(cont.statement);
  const builtByIndex = new Map<number, { id: string; emails: string[] }>();
  for (const [i, prep] of dry.entries()) {
    if (!prep.ok) continue;
    const cols = { ...prep.cols, [spec.customerRefColumn]: customerRef, [spec.contactRefColumn]: contactRef };
    const { id, statement } = await buildUnitStatement(spec, cols, actor, { localLinkage: opts.localLinkage });
    writeStmts.push(statement);
    builtByIndex.set(i, { id, emails: prep.emails });
  }

  // ONE place assembles the per-unit results from the dry outcomes + built ids (index-addressable).
  const assemble = (): BatchUnitResult[] =>
    dry.map((prep, i) => {
      if (!prep.ok) return { index: i, result: prep as SaveResult };
      const b = builtByIndex.get(i)!;
      return { index: i, result: { ok: true, id: b.id, emails: b.emails } };
    });

  if (opts.tx) {
    // ATOMIC path: the whole batch (customer + contact + writable units) commits or rolls back
    // together, so a mid-batch failure can NEVER leave an orphaned customer/contact + partial units.
    try {
      await opts.tx.transaction(writeStmts);
    } catch (e) {
      // Log the real driver error server-side; surface a generic message (no Postgres internals).
      console.error("[createUnits] atomic batch transaction failed", e);
      const results: BatchUnitResult[] = dry.map((prep, i) =>
        prep.ok
          ? { index: i, result: { ok: false, errors: [{ field: null, message: "The batch could not be saved. Please try again." }] } }
          : { index: i, result: prep as SaveResult },
      );
      return { customerRef: "", contactRef: "", units: results, ok: false };
    }
    const results = assemble();
    return { customerRef, contactRef, units: results, ok: results.every((r) => r.result.ok) };
  }

  // Sequential FALLBACK (no TxRunner): run the built statements in order. Partial success is
  // possible (the pre-#22 behavior) — a mid-batch throw leaves earlier writes committed. Callers
  // that need atomicity pass `opts.tx`.
  for (const s of writeStmts) await db.query(s.text, s.params);
  const results = assemble();
  return { customerRef, contactRef, units: results, ok: results.every((r) => r.result.ok) };
}

/** When a unit's active-leg STATUS says the customer is handling the move — "Customer Drop Off" on the
 *  pickup leg, "Awaiting Customer Pickup" on the delivery leg — the unit should also carry the matching
 *  leg ARRANGEMENT, because the arrangement column is a DISPATCH_COLS (forward-overwrite-guarded) column
 *  that survives in fcr_core even if the status push to Salesforce later dead-letters, whereas a bare
 *  status edit can be pulled back by the SF→core forward sync. Co-stamping it is what keeps the unit off
 *  dispatch's board DURABLY (fcr-dispatch `isCustomerHandled` reads these arrangement columns).
 *
 *  The VALUES are DOMAIN-EXACT per the specs (the co-stamp must pass the spec validators + stay a valid
 *  <select> option, or it trips a validator / renders blank and gets nulled on the next save):
 *   - trailer uses the UPPERCASE arrangement constants ("CUSTOMER DROP OFF" on pickup_driver, "CUSTOMER
 *     PICKUP" on delivery_driver — the latter is exactly what the "Awaiting Customer Pickup" validator
 *     requires; trailer.ts:12-13,73,105,317);
 *   - truck pickup uses the "Customer Drop Off" PICKUP_MODES value on pickup_tow_drive (truck.ts:13,95);
 *   - truck DELIVERY has NO customer-pickup option (delivery_tow_drive's domain is Tow/Drive/Customer Drop
 *     Off/Other — truck.ts:106), so there's nothing valid to co-stamp; the "Awaiting Customer Pickup"
 *     STATUS is itself the marker isCustomerHandled reads for that case → return null.
 *  Returns the column + value to co-stamp, or null for any status/table with no valid durable arrangement. */
export type CustomerHandledStamp = { col: string; value: string };
export function customerHandledArrangement(table: string, status: string | null | undefined): CustomerHandledStamp | null {
  const s = (status ?? "").trim().toLowerCase();
  if (table === "truck") {
    if (s === "customer drop off") return { col: "pickup_tow_drive", value: "Customer Drop Off" };
    return null; // no valid delivery_tow_drive customer value; the status is the marker
  }
  if (table === "trailer") {
    if (s === "customer drop off") return { col: "pickup_driver", value: "CUSTOMER DROP OFF" };
    if (s === "awaiting customer pickup") return { col: "delivery_driver", value: "CUSTOMER PICKUP" };
  }
  return null;
}

/**
 * Edit an existing unit. Reads the before-image, runs the engine + validation over the
 * effective state, and writes the row + audit event atomically with an optimistic-concurrency
 * guard (the before-image's updated_at), so a concurrent edit can't be silently lost.
 */
export async function updateUnit(
  spec: IntakeSpec,
  id: string,
  formData: FormData,
  actor: Actor,
  db: Queryable,
  // `reciprocal` gates the truck #667 status↔date engine (default false = pre-#667 behavior, so a repin is
  // behavior-neutral). A consuming app passes its per-app *_LIVE flag here to turn it on after a CoW drive.
  // Ignored by the trailer engine (already live). `confirmOutOfOrder` is the server half of the #667 confirm
  // popup: an out-of-order (backwards|skip) move returns a `needsConfirm` bounce and writes NOTHING unless this
  // is true — the client renders the popup and re-submits with it set. This is a UX guard against an ACCIDENTAL
  // silent jump: a well-behaved client's default (flag-absent) submit is bounced for confirmation. It is NOT a
  // security boundary — the flag is request-supplied, so a malicious client can set it and write the out-of-order
  // move with no popup (out-of-order moves are intentionally ALLOWED here, just confirmed; genuine server-side
  // ordering enforcement would derive authorization from the actor/permissions, not a request boolean). It only
  // ever bites when `reciprocal` is on (the dark engine classifies every move "none"). Optional + last so
  // existing 5-arg callers are unaffected.
  opts: { reciprocal?: boolean; confirmOutOfOrder?: boolean } = {},
): Promise<SaveResult> {
  if (!isUuid(id)) return { ok: false, errors: [{ field: null, message: `Invalid ${spec.unitType} id.` }] };

  const edits = parseEdits(formData, spec.formFields, spec.numericCols, spec.dateCols, spec.boolCols);
  const editableColumns = spec.formFields.map((f) => f.column);

  // Before-image columns = status_date (engine-written, not a form field — kept for the audit diff) + the
  // editable form fields + EVERY spec.dateCols column, deduped. The dateCols union is load-bearing: the
  // status engine's reciprocal guards read a milestone date's STORED value via eff()→before[col], and a
  // paired milestone column that is NOT a form field (truck arrival_date, repair_start_date, … — in
  // TRUCK_DATE_COLS but not TRUCK_FORM_FIELDS) would otherwise read back `undefined`, so the STATUS→DATE
  // clobber-guard `isBlank(eff(dateField))` was always true and a manual status change OVERWROTE a real
  // SF-synced date with today (data loss) + logged a false blank→today audit (#667 / PR #94 review).
  // `updated_at::text` is the exact-precision optimistic-concurrency guard (a timestamptz round-trips to a
  // ms-truncated Date, so key off the text form).
  const beforeColumns = Array.from(new Set(["status_date", ...editableColumns, ...spec.dateCols]));
  const found = await db.query<Record<string, unknown>>(
    `SELECT id, updated_at::text AS __guard, ${beforeColumns.join(", ")}
       FROM fcr_core.${spec.table}
      WHERE id = $1 AND deleted_at IS NULL
      LIMIT 1`,
    [id],
  );
  if (found.rows.length === 0) return { ok: false, errors: [{ field: null, message: `${spec.unitType} not found.` }] };
  const before = found.rows[0] as Record<string, unknown>;
  const guard = before.__guard as string;
  delete before.__guard;

  const { derived, transition, fromStatus, toStatus } = spec.engine(before, edits, {
    isNew: false,
    reciprocal: opts.reciprocal,
  });
  const cols: Record<string, unknown> = { ...edits, ...derived };

  // Durable customer-handled marker: if this edit CHANGES the status to a customer-handled value, co-stamp
  // the matching leg arrangement (forward-overwrite-guarded) so the unit stays off dispatch's board even if
  // the status push later dead-letters. Only when the status is actually changing to that value, and never
  // overriding an arrangement the same edit set explicitly.
  const arrange = customerHandledArrangement(spec.table, cols.status as string | null | undefined);
  if (arrange && !(arrange.col in edits) && String(before.status ?? "") !== String(cols.status ?? "")) {
    cols[arrange.col] = arrange.value;
  }

  const effectiveState = { ...before, ...cols };
  // Pass the before-image so a validator can scope a field rule to a field the edit actually CHANGED —
  // validate runs over the MERGED state, so an unchanged legacy value (e.g. an out-of-domain estimator_name)
  // must not fail an edit to an unrelated field.
  const errors = [...spec.validate(effectiveState, { isNew: false, before }), ...(await checkReferences(spec, edits, before, db))];
  if (errors.length) return { ok: false, errors };

  // #667 confirm-popup gate (server half). An out-of-order move — backwards to an earlier ladder stage, or a
  // skip forward past intermediate stages — is ALLOWED but must be CONFIRMED (never hard-blocked, never a
  // silent jump). Bounce with the classification and write NOTHING unless the caller passed confirmOutOfOrder;
  // the client renders the popup and re-submits the same edit with it set. `transition` is only ever
  // backwards|skip when the reciprocal engine is on (the dark path classifies every move "none"), so this is
  // inert on an un-flipped app. Runs AFTER validation (an invalid edit errors first) and before any mutation.
  if ((transition === "backwards" || transition === "skip") && !opts.confirmOutOfOrder) {
    return {
      ok: false,
      needsConfirm: { transition, from: fromStatus, to: toStatus, message: "This looks out of order — set it anyway?" },
    };
  }

  // No-op edit: skip the write, the audit event AND the local_edit_at stamp — otherwise an
  // empty save writes a fieldless event and spuriously triggers the reverse-sync push.
  const changes = diffChanges(before, cols, {
    numericCols: spec.numericCols,
    dateCols: spec.dateCols,
    exclude: diffExcludeFor(spec),
  });
  if (changes.length === 0) return { ok: true, id, emails: [] };

  cols.updated_by = actor.name;
  cols.local_edit_at = new Date();

  // Field-scoped reverse-sync (fcr-dispatch #119): union the columns that actually changed into
  // dispatch_dirty_cols, so the reverse push (pushDispatchEdits) can send ONLY what changed instead
  // of a whole-row PATCH that could clobber a concurrent SF-desk edit. The push intersects this with
  // its own DISPATCH_COLS allowlist, so recording every changed business column here is sufficient —
  // this package needn't know which columns are reverse-synced. Inert until DISPATCH_FIELD_SCOPED_SYNC
  // is on (the reverse sync ignores the column otherwise); safe to populate now. `changes` is
  // non-empty here (the no-op guard returned above), so this never writes an empty array.
  // Lifecycle: the reverse push (fcr-dispatch pushDispatchEdits / defaultClearFlag) OWNS clearing
  // dispatch_dirty_cols after it syncs — this path only accumulates. It is a denormalized mirror of
  // event_log.changes chosen deliberately to match the existing #119 field-scoped-sync mechanism the
  // reverse push already reads, rather than re-deriving a per-row watermark from event_log.
  const dirtyCols = changes.map((c) => c.field);

  const keys = Object.keys(cols);
  const setClause = keys.map((k, i) => `${k} = $${i + 1}`).join(", ");
  // Build the chokepoint statement with eventInsert and run it via db so we can read the
  // affected-row count — the reliable signal for "did my guarded UPDATE match?": if a concurrent
  // write moved updated_at, the UPDATE matches zero rows, the gated event INSERT (WHERE EXISTS upd)
  // writes zero rows too, and this is a lost-update conflict.
  const { text, params } = await eventInsert(
    {
      source: "app",
      resourceType: spec.unitType,
      resourceId: id,
      action: "edit",
      actor: { label: actor.name },
      changes,
      metadata: { form: spec.unitType },
    },
    {
      text: `UPDATE fcr_core.${spec.table}
                SET ${setClause},
                    dispatch_dirty_cols = ARRAY(SELECT DISTINCT unnest(COALESCE(dispatch_dirty_cols, '{}'::text[]) || $${keys.length + 1}::text[])),
                    updated_at = NOW()
              WHERE id = $${keys.length + 2} AND deleted_at IS NULL AND updated_at = $${keys.length + 3}::timestamptz`,
      params: [...keys.map((k) => cols[k]), dirtyCols, id, guard],
    },
  );
  const res = await db.query(text, params);
  // Real neon/pg pools return rowCount; fall back to rows.length for a bare Queryable.
  const affected = (res as { rowCount?: number }).rowCount ?? res.rows.length;
  if (affected === 0) {
    return { ok: false, errors: [{ field: null, message: `This ${spec.unitType} was changed by someone else — reload and try again.` }] };
  }

  const emails = spec.engine(before, edits, { isNew: false, reciprocal: opts.reciprocal }).emails;
  return { ok: true, id, emails };
}
