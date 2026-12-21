// Contact reportable-object catalog (epic robert83976/fcr-dispatch#645 — the shared Trucks/Customers/Contacts
// surface). The SCHEMA half of the standalone Contacts list-view object (over the SHARED fcr_core.unit_contact)
// lives here so every app shares ONE source of truth — the same pattern as truck.ts/customer.ts. The app half
// is injected (capability gate + detail-page link).
//
// Extracted from fcr-sales' app-local `contact` registry object (epic fcr-sales#121/#126). The parent customer
// (account) name is resolved via a one-hop subquery (the account ref may be the customer's sf_id post-sync OR
// our local uuid pre-sync — match either). The Active/Inactive split is a VIEW filter on the computed
// `is_inactive` field (app policy in contact-views.ts), NOT the baseWhere — so the "Inactive" view can still
// see inactive rows, while the default view excludes them (matching every picker's hard `status` filter).

import type { Principal } from "../contracts/index.js";
import type { RegistryField, RegistryObject } from "../reports/registry-core.js";
import { str, computed } from "./fields.js";

// The contact's parent customer (account) name, resolved one hop from the account ref. A bare scalar SELECT;
// the runner wraps it in parens. Reused by BOTH the Customer column and the customer-name A-Z bucket so the
// column and its alpha rail can never diverge.
const CONTACT_CUSTOMER_NAME_SUBQ =
  "SELECT c.sf_name FROM fcr_core.customer c " +
  "WHERE (c.sf_id = contact.fcr_collision_account OR c.id::text = contact.fcr_collision_account) " +
  "AND c.deleted_at IS NULL ORDER BY (c.sf_id IS NULL) LIMIT 1";

/** The contact object's field table (schema-coupled; identical across apps). */
export const contactFields: RegistryField[] = [
  str("sf_name", "Name", "identity"),
  // Parent customer (account) name — computed one-hop lookup (see CONTACT_CUSTOMER_NAME_SUBQ).
  computed("string", "customer_name", "Customer", "identity", CONTACT_CUSTOMER_NAME_SUBQ, {
    filterable: true,
    groupable: true,
    summable: false,
  }),
  str("contact_role", "Role", "identity"),
  str("phone", "Phone", "identity"),
  str("email_address", "Email", "identity"),
  // SF-owned Status picklist (Status__c: Active/Inactive). Filterable so a view can key off it directly.
  str("status", "Status", "identity"),
  // Inactive flag the views filter on. COALESCE makes a NULL status read as NOT inactive (pickers treat NULL
  // as Active): the default view keeps NULL-status contacts, the Inactive view shows only explicit 'Inactive'.
  // Filter-only; eq "true"/"false" via the runner's coerceParam (same boolean-view idiom as customer flags).
  computed("boolean", "is_inactive", "Inactive", "identity", "COALESCE(contact.status = 'Inactive', false)", {
    filterable: true,
    groupable: true,
    summable: false,
  }),
  // Units on file for this contact — trucks + trailers whose contact ref matches (by sf_id or local uuid), the
  // inverse of the truck/trailer contact-name lookup. Bare scalar expr; the runner parenthesizes once.
  computed(
    "number",
    "unit_count",
    "Units",
    "identity",
    "(SELECT count(*) FROM fcr_core.truck t WHERE (t.fcr_collision_contacts = contact.sf_id OR t.fcr_collision_contacts = contact.id::text) AND t.deleted_at IS NULL) " +
      "+ (SELECT count(*) FROM fcr_core.trailer t WHERE (t.fcr_collision_contact = contact.sf_id OR t.fcr_collision_contact = contact.id::text) AND t.deleted_at IS NULL)",
    { filterable: true, groupable: false, summable: false },
  ),
  // A-Z/# bucket on the CONTACT's own name (the contact-name alpha rail). Filter-only.
  computed(
    "string",
    "initial",
    "Initial",
    "identity",
    "upper(coalesce(substring(contact.sf_name from '^[A-Za-z]'), '#'))",
    { filterable: true, groupable: true, summable: false },
  ),
  // A-Z/# bucket on the PARENT CUSTOMER's name (the customer-name alpha rail — "both axes"). Filter-only.
  // Single evaluation of the one-hop customer-name subquery; coalesce the leading letter or NULL to "#".
  computed(
    "string",
    "customer_initial",
    "Customer initial",
    "identity",
    `upper(coalesce(substring((${CONTACT_CUSTOMER_NAME_SUBQ}) from '^[A-Za-z]'), '#'))`,
    { filterable: true, groupable: true, summable: false },
  ),
];

export type ContactObjectOptions = {
  /** Object gate — may this principal report on contacts at all. Required (same contract as truckObject). */
  capability: (p: Principal) => boolean;
  /** Detail-page hyperlink for tabular rows (app routing). */
  link?: { path: string; href: (id: string) => string };
  /** Optional per-run gate for `link`. Absent ⇒ link always active. */
  linkEnabled?: () => boolean;
  /** Row-level owner column; null ⇒ shared data (v1 default). */
  ownerField?: string | null;
  /** Row-scope widening predicate (forward hook for per-owner objects). */
  seesAllCapability?: (p: Principal) => boolean;
};

/** Build the contact RegistryObject, injecting the app's gate + routing. */
export function contactObject(opts: ContactObjectOptions): RegistryObject {
  return {
    key: "contact",
    label: "Contacts",
    description: "Collision customer contacts (fcr_core.unit_contact). Reportable list-view object.",
    table: "fcr_core.unit_contact",
    // Non-deleted only. The Active/Inactive split is a VIEW filter (is_inactive), NOT the baseWhere — so the
    // "Inactive" view can still see inactive rows; the default view excludes them.
    baseWhere: "contact.deleted_at IS NULL",
    capability: opts.capability,
    ownerField: opts.ownerField ?? null,
    seesAllCapability: opts.seesAllCapability,
    link: opts.link,
    linkEnabled: opts.linkEnabled,
    fields: contactFields,
  };
}
