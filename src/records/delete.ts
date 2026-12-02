// @fcr/core/records — in-app record delete for UNITS (truck/trailer). #537 Slice 1.
//
// Extracted from fcr-dispatch/src/lib/records/delete.ts (2026-12-02, #537 port) so dispatch, estimating and
// sales share ONE copy of the delete logic — the no-orphans safety fixes (swap-slot runs, unit_sf_id-keyed
// history, backorder parts keyed on sf_id) must never drift across apps. The DB is an INJECTED `Queryable`
// and the audited write an INJECTED `CommitWithEvent`, exactly like @fcr/core/rbac + /events + /parts, so this
// package never imports an app's db/events module and runs under vitest against a copy-on-write Neon branch.
//
// Policy (Van, 2026-12-01):
//  • Delete is BLOCKED when the unit has ANY history. Only a "clean" unit (a mistaken/duplicate entry with no
//    history) is deletable; a used unit is archived/hidden, never hard-deleted. `unitDeleteBlockers` is the gate.
//  • A delete SOFT-HIDES the row now (`deleted_at`, the existing reconcile column — hides it from every
//    `deleted_at IS NULL` surface) and records a 30-day recovery window (`pending_delete_*`). The real
//    Salesforce delete runs at purge (purge.ts); nothing here touches SF. Verified 2026-12-01 that nothing
//    clears `deleted_at`, so the hide is stable against the forward sync with no sync change.
//
// ⚠ SAFETY: a unit judged "clean" is later HARD-deleted from Salesforce (purge), so the blocker list MUST be an
// exhaustive enumeration of every surface that references a unit. It is defined ONCE in `blockerSources` and
// drives BOTH the count (for the UI) AND the atomic no-history guard baked into the soft-delete UPDATE, so the
// two can never drift (round-1 review #538: the first cut keyed everything on unit_id and missed swap-slot runs
// and the unit_sf_id-keyed driver/charge history — a swap-only or driver-active unit was wrongly deletable).

import type { EventInput } from "../contracts/index.js";
import type { Mutation } from "../events/index.js";

/** The bound event-log commit (one audited mutation+event): the app supplies it (commitWithEvent partially
 *  applied over its pool()), so this module never imports an app's db/events wiring. Mirrors the signature in
 *  fcr-dispatch's dispatch-edit.ts. */
export type CommitWithEvent = (input: EventInput, mutation: Mutation) => Promise<{ correlationId: string }>;

export type UnitKind = "truck" | "trailer";

export function isUnitKind(x: string): x is UnitKind {
  return x === "truck" || x === "trailer";
}

export type Queryable = {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
};

export type DeleteBlocker = { label: string; count: number };

/** One referencing surface: a labelled table + WHERE that matches its references to the record being deleted.
 *  Placeholders (`$1`…) are parameterised in by the caller so the SAME source list serves the count query and
 *  the UPDATE guard. Shared by the unit (`delete.ts`) and customer (`customer-delete.ts`) blocker builders. */
export type BlockerSource = { label: string; from: string; where: string };

/** Count the referencing history that BLOCKS a delete: one `DeleteBlocker` per source that has rows (empty ⇒
 *  clean, safe to delete), ordered by count. The single builder behind every blocker-count surface so a change
 *  to the shape lands in one place. `params` bind the sources' placeholders. */
export async function countBlockers(client: Queryable, sources: BlockerSource[], params: unknown[]): Promise<DeleteBlocker[]> {
  const union = sources
    .map((s) => `SELECT '${s.label}'::text AS label, count(*) AS n FROM ${s.from} WHERE ${s.where}`)
    .join(" UNION ALL ");
  const { rows } = await client.query<{ label: string; n: string }>(
    `WITH b AS (${union}) SELECT label, n FROM b WHERE n > 0 ORDER BY n DESC`,
    params,
  );
  return rows.map((r) => ({ label: r.label, count: Number(r.n) }));
}

/** The OR-joined `EXISTS (…)` clause that re-checks the same sources atomically inside a soft-delete UPDATE's
 *  WHERE (used as `AND NOT (<guard>)`), so a reference created between the count and the write can't slip
 *  through. Built from the SAME `BlockerSource[]` as `countBlockers`, so count and guard can never drift. */
export function blockerGuard(sources: BlockerSource[]): string {
  return sources.map((s) => `EXISTS (SELECT 1 FROM ${s.from} WHERE ${s.where})`).join(" OR ");
}

/**
 * The single source of truth for "what references a unit." Each source names a table + a WHERE that matches its
 * references to THIS unit, keyed off whichever column actually carries the link:
 *  • dispatch runs — `unit_id` OR either swap slot (`swap_deliver_unit_id`/`swap_pickup_unit_id`); on a swap-form
 *    run `unit_id` is NULL and the units live only in the swap slots (migration 202609291358).
 *  • charges / driver hooks / photos / extra miles / receipts — keyed by the unit's canonical `unit_sf_id`
 *    (`for_unit_sf_id` for receipts), NOT `unit_id` (nullable/best-effort or absent on those tables).
 *  • failed runs — the canonical `unit_sf_id` OR the best-effort `unit_id`/`unit_type` (either may be set).
 *  • pass-through costs / unit photos / files / trip events — `unit_id` + `unit_type`.
 *  • backorder parts — `unit_number` is a Salesforce lookup that stores the parent unit's record Id (`sf_id`),
 *    NOT its Name (fetch.ts / fcr-parts join `t.sf_id = b.unit_number`; verified 2026-12-01 against prod data,
 *    330/330 rows match sf_id, 0 match sf_name) — so it keys on `sf_id`.
 *  • driver feedback — `friction_feedback.unit_sf_id`.
 *
 * EXHAUSTIVENESS (verified 2026-12-01 by diffing this list against EVERY fcr_core column named unit_id /
 * unit_sf_id / for_unit_sf_id / unit_number / unit_type / swap_*_unit_id / resource_id): the list above is the
 * complete set of tables that carry a unit's HISTORY. Deliberately EXCLUDED, each for a reason, not an omission:
 *  - `event_log` (resource_id/type) — the immutable audit log the delete itself writes to; blocking on it would
 *    make every unit permanently undeletable. - `unit_alert_state` / `alert_dead_letter` — ephemeral,
 *    self-correcting alert caches (never history; reconcile.ts treats unit_alert_state the same way).
 *  - `permission` (resource_type) — an RBAC grant on the TYPE "truck"/"trailer", not a unit instance.
 *  - payroll (`payroll_unit_entry` keys on `driver_week`) + `mileage_bank_*` (key on `driver_key`) carry NO unit
 *    column — a unit's payroll is reachable only via `schedule_run`, already blocked, so they need no entry.
 * A new unit-referencing table MUST be added here (the enumeration test pins the known set).
 * `$<unit>` is the unit UUID; `$<kind>` is 'truck'/'trailer'. sf_id/sf_name resolve via scalar subqueries so
 * every source keys off the same unit. Placeholders are parameterised in so the SAME list serves the count
 * query ($1/$2) and the UPDATE guard ($1/$4).
 */
function blockerSources(kind: UnitKind, unitPh: string, kindPh: string): BlockerSource[] {
  const partsTable = kind === "truck" ? "truck_backorder_part" : "trailer_backorder_part";
  const sfId = `(SELECT sf_id FROM fcr_core.${kind} WHERE id = ${unitPh})`;
  return [
    { label: "dispatch runs", from: "fcr_core.schedule_run", where: `unit_id = ${unitPh} OR swap_deliver_unit_id = ${unitPh} OR swap_pickup_unit_id = ${unitPh}` },
    { label: "charges", from: "fcr_core.unit_charge", where: `unit_sf_id = ${sfId}` },
    { label: "pass-through costs", from: "fcr_core.unit_pass_through_cost", where: `unit_id = ${unitPh} AND unit_type = ${kindPh}` },
    { label: "photos", from: "fcr_core.unit_photo", where: `unit_id = ${unitPh} AND unit_type = ${kindPh}` },
    { label: "files", from: "fcr_core.unit_file", where: `unit_id = ${unitPh} AND unit_type = ${kindPh}` },
    { label: "trip events", from: "fcr_core.trip_event", where: `unit_id = ${unitPh} AND unit_type = ${kindPh}` },
    { label: "failed runs", from: "fcr_core.driver_failed_run", where: `unit_sf_id = ${sfId} OR (unit_id = ${unitPh} AND unit_type = ${kindPh})` },
    { label: "driver hooks", from: "fcr_core.driver_hook", where: `unit_sf_id = ${sfId}` },
    { label: "driver photos", from: "fcr_core.driver_photo", where: `unit_sf_id = ${sfId}` },
    { label: "extra miles", from: "fcr_core.driver_extra_miles", where: `unit_sf_id = ${sfId}` },
    { label: "driver receipts", from: "fcr_core.driver_receipt", where: `for_unit_sf_id = ${sfId}` },
    { label: "driver feedback", from: "fcr_core.friction_feedback", where: `unit_sf_id = ${sfId}` },
    { label: "backorder parts", from: `fcr_core.${partsTable}`, where: `unit_number = ${sfId}` },
  ];
}

/**
 * Count the history that BLOCKS deleting a unit. One entry per referencing surface that has rows (empty ⇒ a
 * clean unit, safe to delete). Built from `blockerSources`, so it enumerates exactly what the UPDATE guard does.
 */
export async function unitDeleteBlockers(
  client: Queryable,
  kind: UnitKind,
  unitId: string,
): Promise<DeleteBlocker[]> {
  // Library-boundary guard: `kind` is interpolated into table identifiers (which can't be parameterised), so a
  // consumer forwarding an untrusted value must never reach the SQL. Fail CLOSED by throwing — returning [] here
  // would read as "clean, safe to delete" on an irreversible path. TS callers passing a UnitKind never hit this.
  if (!isUnitKind(kind)) throw new Error(`unitDeleteBlockers: invalid unit kind ${JSON.stringify(kind)}`);
  return countBlockers(client, blockerSources(kind, "$1", "$2"), [unitId, kind]);
}

export type DeleteResult =
  | { ok: true; purgeAt: string }
  | { ok: false; reason: "blocked"; blockers: DeleteBlocker[] }
  | { ok: false; reason: "not_found" };

/** Days a deleted unit stays recoverable before the purge job performs the real SF delete (decision ④). */
export const RECOVERY_WINDOW_DAYS = 30;

/**
 * Soft-delete a unit: refuse if it has history (block-if-history), else set `deleted_at` + the 30-day
 * pending-delete window in ONE audited mutation through the events chokepoint. The no-history condition is ALSO
 * re-checked ATOMICALLY in the UPDATE's WHERE (a `NOT (EXISTS … OR …)` built from the same `blockerSources`), so
 * a referencing row created between the count and the write cannot slip a used unit through; the effect is then
 * confirmed by read-back (the events commit returns only a correlationId, not a row count), returning
 * `not_found`/`blocked` when the guarded UPDATE matched nothing. `commit` + `client` are injected (pool() in app).
 */
export async function softDeleteUnit(
  commit: CommitWithEvent,
  client: Queryable,
  args: { kind: UnitKind; unitId: string; actorLabel: string },
): Promise<DeleteResult> {
  // Library-boundary guard (see unitDeleteBlockers): refuse an invalid kind before any identifier interpolation.
  if (!isUnitKind(args.kind)) return { ok: false, reason: "not_found" };
  const blockers = await unitDeleteBlockers(client, args.kind, args.unitId);
  if (blockers.length > 0) return { ok: false, reason: "blocked", blockers };

  const { rows: pre } = await client.query<{ sf_name: string | null }>(
    `SELECT sf_name FROM fcr_core.${args.kind} WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
    [args.unitId],
  );
  const preRow = pre[0];
  if (!preRow) return { ok: false, reason: "not_found" };

  // Atomic no-history guard baked into the write: $1=unitId, $2=actorLabel, $3=days, $4=kind.
  const guard = blockerGuard(blockerSources(args.kind, "$1", "$4"));

  await commit(
    {
      source: "app",
      resourceType: args.kind,
      resourceId: args.unitId,
      action: "record.delete",
      actor: { label: args.actorLabel },
      changes: [],
      metadata: { unitNumber: preRow.sf_name, recoveryWindowDays: RECOVERY_WINDOW_DAYS },
    },
    {
      text: `UPDATE fcr_core.${args.kind}
                SET deleted_at = NOW(),
                    pending_delete_at = NOW(),
                    pending_delete_by = $2,
                    pending_delete_purge_at = NOW() + ($3 || ' days')::interval,
                    updated_at = NOW()
              WHERE id = $1 AND deleted_at IS NULL AND NOT (${guard})`,
      params: [args.unitId, args.actorLabel, String(RECOVERY_WINDOW_DAYS), args.kind],
    },
  );

  // Confirm the guarded UPDATE actually landed (0 rows ⇒ raced: concurrently deleted, or a blocker appeared).
  const { rows: post } = await client.query<{ pending_delete_at: string | null }>(
    `SELECT pending_delete_at::text AS pending_delete_at FROM fcr_core.${args.kind} WHERE id = $1 LIMIT 1`,
    [args.unitId],
  );
  if (!post[0] || post[0].pending_delete_at === null) {
    const raceBlockers = await unitDeleteBlockers(client, args.kind, args.unitId);
    return raceBlockers.length > 0
      ? { ok: false, reason: "blocked", blockers: raceBlockers }
      : { ok: false, reason: "not_found" };
  }
  const purgeAt = new Date(Date.now() + RECOVERY_WINDOW_DAYS * 86400_000).toISOString();
  return { ok: true, purgeAt };
}

/**
 * Restore a unit deleted within its recovery window. Guarded on `pending_delete_at IS NOT NULL` so it can ONLY
 * un-hide an APP-initiated pending delete — never a reconcile soft-delete (a row SF already deleted), which must
 * stay hidden. Clears the hide + the whole pending-delete window. Audited.
 */
export async function restoreUnit(
  commit: CommitWithEvent,
  client: Queryable,
  args: { kind: UnitKind; unitId: string; actorLabel: string },
): Promise<{ ok: boolean }> {
  // Library-boundary guard (see unitDeleteBlockers): refuse an invalid kind before any identifier interpolation.
  if (!isUnitKind(args.kind)) return { ok: false };
  const { rows: pre } = await client.query<{ sf_name: string | null }>(
    // Also bounded on purge_at > NOW(): a past-due unit is being purged (SF delete in flight) and must NOT be
    // restorable — otherwise a restore could resurrect a unit whose SF record is already gone (#539 r1).
    `SELECT sf_name FROM fcr_core.${args.kind} WHERE id = $1 AND pending_delete_at IS NOT NULL AND pending_delete_purge_at > NOW() LIMIT 1`,
    [args.unitId],
  );
  const preRow = pre[0];
  if (!preRow) return { ok: false };

  await commit(
    {
      source: "app",
      resourceType: args.kind,
      resourceId: args.unitId,
      action: "record.restore",
      actor: { label: args.actorLabel },
      changes: [],
      metadata: { unitNumber: preRow.sf_name },
    },
    {
      text: `UPDATE fcr_core.${args.kind}
                SET deleted_at = NULL,
                    pending_delete_at = NULL,
                    pending_delete_by = NULL,
                    pending_delete_purge_at = NULL,
                    updated_at = NOW()
              WHERE id = $1 AND pending_delete_at IS NOT NULL AND pending_delete_purge_at > NOW()`,
      params: [args.unitId],
    },
  );
  return { ok: true };
}
