// Shared record-history / activity formatting (pure, no React). Date VALUES route through @fcr/core/dates
// (MM/DD/YYYY; timestamps keep the time, shop tz — epic #679) so the platform's one date format applies here
// too; this module keeps the history-specific bits: em dash for blanks, non-date passthrough, field label.
// Each app keeps its OWN action vocabulary (ACTION_LABELS differs per app), so `actionLabel` stays app-local.

import { formatDate, formatDateTime } from "../dates/index.js";

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/**
 * Format an event_log before/after value for display. These are jsonb, so a date round-trips as either a
 * date-only "YYYY-MM-DD" or a full ISO datetime; format both (MM/DD/YYYY, shop tz) instead of rendering raw
 * (e.g. "2026-12-22T15:56:19.000Z"). A non-date string passes through; null/blank → em dash; an object → JSON.
 */
export function histValue(v: unknown): string {
  if (v === null || v === undefined || v === "") return "—";
  if (typeof v === "string") {
    if (DATE_ONLY_RE.test(v)) return formatDate(v);
    if (DATETIME_RE.test(v)) { const s = formatDateTime(v); if (s) return s; }
    return v;
  }
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** Format an instant (timestamptz, e.g. occurred_at / last_synced_at) in the shop's zone; unparseable → em dash. */
export function formatCentral(d: Date | string): string {
  return formatDateTime(d) || "—";
}

/** Humanize a column name for display: snake_case → spaced. */
export function fieldLabel(field: string): string {
  return field.replace(/_/g, " ");
}

// Shared correlation-id grouping for fcr_core.event_log readers. Both the per-unit record history
// (records history loaders) and the global dashboard activity feed collapse event_log rows into one entry
// per write (correlation_id): first-row-wins header, accumulate the per-field rows, preserve input order.
// Parameterized on the entry shape + the per-row projection so each reader keeps its own payload (the record
// timeline carries before/after changes; the feed carries just the field names).
export function groupByCorrelation<Row extends { correlation_id: string }, Entry>(
  rows: Row[],
  init: (row: Row) => Entry,
  addRow: (entry: Entry, row: Row) => void,
): Entry[] {
  const byCorrelation = new Map<string, Entry>();
  for (const row of rows) {
    let entry = byCorrelation.get(row.correlation_id);
    if (!entry) {
      entry = init(row);
      byCorrelation.set(row.correlation_id, entry);
    }
    addRow(entry, row);
  }
  return [...byCorrelation.values()];
}
