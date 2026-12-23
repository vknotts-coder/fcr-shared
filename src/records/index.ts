// @fcr/core/records — the ONE shared copy of the in-app record-delete logic (#537), consumed by
// fcr-dispatch, fcr-estimating and fcr-sales. Soft-delete + 30-day recovery for units (truck/trailer),
// contacts and customers; the irreversible day-30 Salesforce purge is RUN only from fcr-dispatch's
// record-purge cron over the shared fcr_core (estimating/sales surface soft-delete + restore only). Every
// function takes an injected `Queryable` (the app's pool()/sql()) + `CommitWithEvent` (commitWithEvent bound
// over that pool), so this package imports no app db/events wiring — same pattern as @fcr/core/parts.
//
// SAFETY note for consumers: a record judged "clean" is HARD-deleted from Salesforce at purge, so the blocker
// enumerations (blockerSources in delete.ts / customer-delete.ts) are the safety gate — they are pinned by the
// records.test.ts enumeration tests. A new referencing table/column MUST be added there, not worked around.

export {
  type UnitKind,
  type Queryable,
  type CommitWithEvent,
  type DeleteBlocker,
  type BlockerSource,
  type DeleteResult,
  RECOVERY_WINDOW_DAYS,
  isUnitKind,
  countBlockers,
  blockerGuard,
  unitDeleteBlockers,
  softDeleteUnit,
  restoreUnit,
} from "./delete.js";

export {
  type CustomerDeleteResult,
  customerDeleteBlockers,
  softDeleteCustomer,
  restoreCustomer,
} from "./customer-delete.js";

export {
  type ContactRow,
  type ContactRef,
  type ReassignUnitContact,
  type ContactDeleteResult,
  listCustomerContacts,
  findContactReferences,
  softDeleteContact,
  restoreContact,
} from "./contact-delete.js";

export {
  type SfDelete,
  type SfHasChildren,
  type SfUnitLiveName,
  type SfContactReferenced,
  type SfCustomerHasChildren,
  type DeletableKind,
  type PurgeSummary,
  type PendingDeleteRow,
  SF_OBJECT,
  CHILD_PARTS_OBJECT,
  SF_CONTACT_OBJECT,
  SF_CUSTOMER_OBJECT,
  isDupMarked,
  purgeDueUnits,
  purgeDueContacts,
  purgeDueCustomers,
  listPendingDeletes,
} from "./purge.js";

export {
  recordDeleteUsers,
  canDeleteRecords,
} from "./flags.js";

export {
  type FormLike,
  type ApproveUnitKind,
  APPROVED_TRIGGER_BY_TYPE,
  APPROVED_STATUS,
  APPROVED_SOURCE_STATUS,
  decideApprovedMove,
  REVISED_TRIGGER_BY_TYPE,
  REVISED_RESET_SOURCE_STATUS,
  decideRevisedReset,
} from "./approve.js";
