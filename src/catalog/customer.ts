// Customer reportable-object catalog (epic robert83976/fcr-dispatch#645 — the shared Trucks/Customers/Contacts
// surface). The SCHEMA half of the customer list-view object (table/baseWhere/fields over the SHARED
// fcr_core.customer) lives here so every app shares ONE source of truth instead of copy-pasting it — the same
// pattern as truck.ts/trailer.ts. The app-SPECIFIC half is injected (capability gate + detail-page link).
//
// Extracted from fcr-sales' app-local `customer` registry object (epic fcr-sales#104), which bolted it on via
// an `as unknown as ListView` cast because the ListViewObject union was closed. The union now includes
// "customer" (listviews.ts), so apps consume this object directly. The VIEW definitions (Cash/Inactive filters,
// A-Z alpha) stay in the per-app list helper (customer-views.ts) — they are app policy, not schema.
//
// No join: customer IS the base table. Cash Customer + Inactive are app-only booleans (never SF-synced); the
// default list EXCLUDES them via a VIEW filter (not baseWhere) so the "Cash"/"Inactive" views can still see them.

import type { Principal } from "../contracts/index.js";
import type { RegistryField, RegistryObject } from "../reports/registry-core.js";
import { str, numF, bool, dateTzF, computed, initialExpr } from "./fields.js";

/** The customer object's field table (schema-coupled; identical across apps). */
export const customerFields: RegistryField[] = [
  // Identity / address
  str("sf_name", "Customer", "identity"),
  str("billing_city", "City", "identity"),
  str("billing_state", "State", "identity"),
  str("billing_street_address", "Street", "identity"),
  str("billing_zip_code", "Zip", "identity"),
  str("business_phone", "Phone", "identity"),
  str("terms", "Terms", "identity"),
  numF("one_way_miles", "One-way miles", "identity"),
  numF("round_trip_miles", "Round-trip miles", "identity"),
  // App-only flags (fcr-sales #104 Slice C migration 202612171500 — columns on the shared fcr_core.customer).
  // Filterable so the default view can exclude them and the Cash/Inactive views can select them.
  bool("cash_customer", "Cash Customer", "identity"),
  bool("inactive", "Inactive", "identity"),
  dateTzF("created_at", "Created", "identity"),
  // Units on file — a correlated count of this customer's non-deleted trucks + trailers (the sf_id FKs the
  // unit/search paths use). Bare scalar expr; the runner parenthesizes it once.
  computed(
    "number",
    "unit_count",
    "Units",
    "identity",
    "(SELECT count(*) FROM fcr_core.truck t WHERE t.fcr_collision_customer = customer.sf_id AND t.deleted_at IS NULL AND t.is_test = false) " +
      "+ (SELECT count(*) FROM fcr_core.trailer t WHERE t.fcr_collision_account = customer.sf_id AND t.deleted_at IS NULL AND t.is_test = false)",
    { filterable: true, groupable: false, summable: false },
  ),
  // Name initial — the Salesforce-style alpha/numeric bucket the A-Z/# filter filters on with `eq`. A leading
  // letter → its uppercase; anything else (digit, symbol, blank) → the single "#" bucket. Filter-only (not a
  // default column). Uses the shared initialExpr so the customer/contact rails can't drift.
  computed("string", "initial", "Initial", "identity", initialExpr("customer.sf_name"), {
    filterable: true,
    groupable: true,
    summable: false,
  }),
];

export type CustomerObjectOptions = {
  /** Object gate — may this principal report on customers at all. Required (same contract as truckObject). */
  capability: (p: Principal) => boolean;
  /** Detail-page hyperlink for tabular rows (app routing). */
  link?: { path: string; href: (id: string) => string };
  /** Optional per-run gate for `link` (e.g. a cutover flag). Absent ⇒ link always active. */
  linkEnabled?: () => boolean;
  /** Row-level owner column; null ⇒ shared data (v1 default). */
  ownerField?: string | null;
  /** Row-scope widening predicate (forward hook for per-owner objects). */
  seesAllCapability?: (p: Principal) => boolean;
};

/** Build the customer RegistryObject, injecting the app's gate + routing. */
export function customerObject(opts: CustomerObjectOptions): RegistryObject {
  return {
    key: "customer",
    label: "Customers",
    description: "Collision customer accounts (fcr_core.customer). Reportable list-view object.",
    table: "fcr_core.customer",
    // Mandatory base filter (soft-deleted + test fixtures). The Cash/Inactive default-exclusion is a VIEW
    // filter (customer-views.ts), NOT here, so the "Cash"/"Inactive" views can still see those rows.
    baseWhere: "customer.deleted_at IS NULL AND customer.is_test = false",
    capability: opts.capability,
    ownerField: opts.ownerField ?? null,
    seesAllCapability: opts.seesAllCapability,
    link: opts.link,
    linkEnabled: opts.linkEnabled,
    fields: customerFields,
  };
}
