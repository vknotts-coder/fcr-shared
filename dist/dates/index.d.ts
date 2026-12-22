/**
 * A date value → `MM/DD/YYYY`. Accepts a date-only `"YYYY-MM-DD"` (formatted in UTC so no day shift), a Date,
 * or an ISO datetime (its date in the shop zone). null / blank / unparseable → `""`.
 */
export declare function formatDate(v: unknown): string;
/**
 * A timestamp → `MM/DD/YYYY, h:mm AM` in the shop zone. A date-only value (no real time) → {@link formatDate}.
 * null / blank / unparseable → `""`.
 */
export declare function formatDateTime(v: unknown): string;
//# sourceMappingURL=index.d.ts.map