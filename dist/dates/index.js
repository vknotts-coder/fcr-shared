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
function asDate(v) {
    if (v instanceof Date)
        return Number.isNaN(v.getTime()) ? null : v;
    if (typeof v === "string") {
        const d = new Date(v);
        return Number.isNaN(d.getTime()) ? null : d;
    }
    return null;
}
/**
 * A date value → `MM/DD/YYYY`. Accepts a date-only `"YYYY-MM-DD"` (formatted in UTC so no day shift), a Date,
 * or an ISO datetime (its date in the shop zone). null / blank / unparseable → `""`.
 */
export function formatDate(v) {
    if (v === null || v === undefined || v === "")
        return "";
    if (typeof v === "string" && DATE_ONLY_RE.test(v))
        return DATE_UTC.format(new Date(`${v}T00:00:00Z`));
    const d = asDate(v);
    return d ? DATE_SHOP.format(d) : "";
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
    return d ? DATETIME_SHOP.format(d) : "";
}
