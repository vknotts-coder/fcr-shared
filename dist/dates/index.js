// @fcr/core/dates — ONE place for how the platform DISPLAYS dates (epic robert83976/fcr-dispatch#679).
// MM/DD/YYYY; timestamps keep the time in the shop's business zone. Pure (no React) so any server or client
// component can import it. Route every display/print/email/export date through here — do NOT reinvent an
// inline Intl.DateTimeFormat, or the fleet re-drifts back to the "Dec 21" / "12/21" / "December 21" mix this
// epic removed.
const SHOP_TZ = "America/Chicago";
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
// A date-only value has no time → format in UTC so a midnight-UTC parse echoes the exact Y-M-D (a shop-tz
// parse of 00:00:00Z rolls back to the previous day). A real instant → the shop's business zone.
const DATE_UTC = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", year: "numeric", month: "2-digit", day: "2-digit" });
const DATE_SHOP = new Intl.DateTimeFormat("en-US", { timeZone: SHOP_TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const DATETIME_SHOP = new Intl.DateTimeFormat("en-US", { timeZone: SHOP_TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric", minute: "2-digit" });
const WEEKDAY_DATE_UTC = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit" });
const WEEKDAY_DATE_SHOP = new Intl.DateTimeFormat("en-US", { timeZone: SHOP_TZ, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit" });
function asDate(v) {
    if (v instanceof Date)
        return Number.isNaN(v.getTime()) ? null : v;
    if (typeof v === "string") {
        const d = new Date(v);
        return Number.isNaN(d.getTime()) ? null : d;
    }
    return null;
}
// A Postgres `date` column hydrates (Neon, on a UTC server) as a Date at exactly 00:00:00.000 UTC — a
// date-only value with no real time-of-day. Formatting it in the shop zone rolls it back a day; format in
// UTC instead (what the hand-rolled per-app `getUTC*` helpers did). A Date with a real time is an instant.
// ⚠ This assumes a UTC runtime (prod = Vercel/UTC). A non-UTC dev box hydrates a `date` column off midnight,
// so there pass date-only values as "YYYY-MM-DD" strings (the string path is TZ-independent), not Dates.
function isUtcMidnight(d) {
    return d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;
}
/**
 * A date value → `MM/DD/YYYY`. Accepts a date-only `"YYYY-MM-DD"` (formatted in UTC so no day shift), a
 * `date`-column Date (UTC midnight → UTC, no day shift), or an ISO datetime / real-time Date (its date in the
 * shop zone). null / blank / unparseable → `""`.
 */
export function formatDate(v) {
    if (v === null || v === undefined || v === "")
        return "";
    if (typeof v === "string" && DATE_ONLY_RE.test(v))
        return DATE_UTC.format(new Date(`${v}T00:00:00Z`));
    const d = asDate(v);
    if (!d)
        return "";
    return isUtcMidnight(d) ? DATE_UTC.format(d) : DATE_SHOP.format(d);
}
/**
 * Like {@link formatDate} but keeps a weekday prefix: `Mon, MM/DD/YYYY`. For composed headers/labels that
 * want the day of week (schedule-board week headers, driver run days). Same UTC-midnight / shop-zone rule.
 */
export function formatDateWeekday(v) {
    if (v === null || v === undefined || v === "")
        return "";
    if (typeof v === "string" && DATE_ONLY_RE.test(v))
        return WEEKDAY_DATE_UTC.format(new Date(`${v}T00:00:00Z`));
    const d = asDate(v);
    if (!d)
        return "";
    return isUtcMidnight(d) ? WEEKDAY_DATE_UTC.format(d) : WEEKDAY_DATE_SHOP.format(d);
}
/**
 * A timestamp → `MM/DD/YYYY, h:mm AM` in the shop zone. A date-only value (no real time) → {@link formatDate}.
 * null / blank / unparseable → `""`.
 */
export function formatDateTime(v) {
    if (v === null || v === undefined || v === "")
        return "";
    if (typeof v === "string" && DATE_ONLY_RE.test(v))
        return formatDate(v);
    const d = asDate(v);
    if (!d)
        return "";
    // A hydrated `date` column (UTC-midnight Date) is a date-only value — route it to formatDate instead of
    // stamping a bogus "12:00 AM" + day-shift, consistent with the date-only string path and formatDate.
    return isUtcMidnight(d) ? formatDate(d) : DATETIME_SHOP.format(d);
}
