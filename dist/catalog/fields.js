// Field-builder helpers for the reportable-object catalog (lifted from fcr-dispatch's registry.ts, #107
// Slice 1). Terse, consistent constructors for RegistryField rows. Pure — types only, no server/DB import;
// safe in any bundle. The object CATALOGS (truck.ts / trailer.ts) use these to declare their field tables.
import { isNumericType } from "../reports/definition.js";
export const f = (type, key, label, section, opts = {}) => ({
    key,
    label,
    type,
    section,
    path: opts.path ?? key,
    filterable: opts.filterable ?? true,
    // isNumericType is the shared single-source-of-truth (definition.ts); reused here so a future numeric
    // FieldType can't desync this catalog's summable/groupable defaults from the runner/framework grids.
    groupable: opts.groupable ?? !isNumericType(type),
    summable: opts.summable ?? isNumericType(type),
    sensitive: opts.sensitive,
    enumValues: opts.enumValues,
});
export const str = (key, label, section, path) => f("string", key, label, section, { path, summable: false });
export const dateF = (key, label, section, path) => f("date", key, label, section, { path, summable: false });
// A `date` field backed by a `timestamptz` column (America/Chicago local-date semantics in the runner).
export const dateTzF = (key, label, section, path) => ({ ...dateF(key, label, section, path), dateTz: true });
export const numF = (key, label, section, path) => f("number", key, label, section, { path });
export const money = (key, label, section, sensitive = true, path) => f("money", key, label, section, { path, sensitive, groupable: false });
// A boolean field (OPERATORS_BY_TYPE boolean: eq / isNull / notNull). Groupable (true/false buckets), not summable.
export const bool = (key, label, section, path) => f("boolean", key, label, section, { path, summable: false });
// The central-tz (America/Chicago) calendar TODAY as a SQL date — the basis for every now()-relative computed
// field (day-counts, turn-times), so a tz-basis change is ONE edit. Matches the record page's dayDiff so
// counts don't drift a day in the evening (UTC).
export const tzToday = "timezone('America/Chicago', now())::date";
// An SF turn-time duration: `IF(ISBLANK(end), TODAY()-start, end-start)` → elapsed-so-far when the end date is
// missing, else the completed span. Args are qualified column refs (e.g. "trailer.delivery_date"). Postgres
// `date - date` = whole days and `date - NULL` = NULL, so a null start yields NULL, exactly like SF.
// OPEN-INCLUSIVE (blends in-progress rows into any aggregate), so a field built from this is display-only —
// leave it NOT summable (the catalog default for computed fields).
export const sfDuration = (endCol, startCol) => `COALESCE(${endCol}, ${tzToday}) - ${startCol}`;
// The Salesforce-style A-Z/# alpha bucket for a name column: its uppercase leading letter, or "#" for a
// digit/symbol/blank/NULL lead. ONE canonical trusted-SQL form so the customer rail, the contact rail, and
// the contact's customer rail can't drift (they were authored in two different idioms before). `col` is a
// TRUSTED, qualified column ref OR a parenthesized scalar subquery (evaluated once by substring). substring
// with the POSIX pattern returns the leading letter or NULL → coalesce to "#".
export const initialExpr = (col) => `upper(coalesce(substring(${col} from '^[A-Za-z]'), '#'))`;
// A COMPUTED field — maps to a registry-authored SQL `expr` instead of a column (see RegistryField.expr;
// requires @fcr/core reports ≥ v0.7.0). `expr` is TRUSTED registry SQL, never user input; qualify columns
// with the object's table alias (its key) or a join alias. Derived metrics default to NOT groupable /
// NOT summable (a day-count sum is meaningless); override per case.
export const computed = (type, key, label, section, expr, opts = {}) => ({
    key,
    label,
    type,
    section,
    expr,
    filterable: opts.filterable ?? true,
    groupable: opts.groupable ?? false,
    summable: opts.summable ?? false,
    sensitive: opts.sensitive,
});
// TRUSTED SQL for a trailer transport "mode" derived from a free-text driver column — trailers have no
// tow/drive column like trucks, so the mode is inferred from the driver field (interim; Van 2026-11-05). The
// column holds either a real driver name or one of fcr-dispatch's customer-arrangement tokens (ARRANGEMENT_KEYS:
// CUSTOMER DROP OFF / CUSTOMER PICKUP / ARRANGED BY CUSTOMER / N/A). Label each arrangement by its meaning,
// treat the N/A placeholder as no-mode, and call any real driver a Pick Up / Delivery. Both legs recognize all
// four tokens (a pickup leg can legitimately hold "CUSTOMER PICKUP"); only `driverLabel` differs per leg.
// ⚠ KEEP IN SYNC with fcr-dispatch ARRANGEMENT_KEYS (src/lib/drivers.ts), the WRITE-path source of truth: if a
// token is added or re-spelled there, add/adjust the pattern here, else that value falls through to the driver
// branch and a customer-arranged leg renders as a phantom Pick Up/Delivery (the class fixed in ee17744). ILIKE
// substring matching absorbs casing/spacing drift; a genuinely new token or spelling is not absorbed.
// `col` is a TRUSTED, qualified column reference (never user input), matching the computed() contract.
export const driverModeExpr = (col, driverLabel) => `CASE WHEN ${col} ILIKE '%customer drop off%' THEN 'Customer Drop Off' ` +
    `WHEN ${col} ILIKE '%customer pickup%' THEN 'Customer Pickup' ` +
    `WHEN ${col} ILIKE '%arranged by customer%' THEN 'Arranged by Customer' ` +
    `WHEN upper(btrim(${col})) = 'N/A' THEN NULL ` +
    `WHEN NULLIF(btrim(${col}), '') IS NOT NULL THEN '${driverLabel}' END`;
