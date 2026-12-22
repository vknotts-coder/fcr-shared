/**
 * A date value → `MM/DD/YYYY`. Accepts a date-only `"YYYY-MM-DD"` (formatted in UTC so no day shift), a
 * `date`-column Date (UTC midnight → UTC, no day shift), or an ISO datetime / real-time Date (its date in the
 * shop zone). null / blank / unparseable → `""`.
 */
export declare function formatDate(v: unknown): string;
/**
 * Like {@link formatDate} but keeps a weekday prefix: `Mon, MM/DD/YYYY`. For composed headers/labels that
 * want the day of week (schedule-board week headers, driver run days). Same UTC-midnight / shop-zone rule.
 */
export declare function formatDateWeekday(v: unknown): string;
/**
 * A timestamp → `MM/DD/YYYY, h:mm AM` in the shop zone. A date-only value (no real time) → {@link formatDate}.
 * null / blank / unparseable → `""`.
 */
export declare function formatDateTime(v: unknown): string;
//# sourceMappingURL=index.d.ts.map