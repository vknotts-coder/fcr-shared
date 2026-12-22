/**
 * Format an event_log before/after value for display. These are jsonb, so a date round-trips as either a
 * date-only "YYYY-MM-DD" or a full ISO datetime; format both (MM/DD/YYYY, shop tz) instead of rendering raw
 * (e.g. "2026-12-22T15:56:19.000Z"). A non-date string passes through; null/blank → em dash; an object → JSON.
 */
export declare function histValue(v: unknown): string;
/** Format an instant (timestamptz, e.g. occurred_at / last_synced_at) in the shop's zone; unparseable → em dash. */
export declare function formatCentral(d: Date | string): string;
/** Humanize a column name for display: snake_case → spaced. */
export declare function fieldLabel(field: string): string;
export declare function groupByCorrelation<Row extends {
    correlation_id: string;
}, Entry>(rows: Row[], init: (row: Row) => Entry, addRow: (entry: Entry, row: Row) => void): Entry[];
//# sourceMappingURL=index.d.ts.map