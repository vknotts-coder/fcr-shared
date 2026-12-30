/** The constant alert text the SF create flow writes verbatim into Backorder_Text_for_Email_Alert__c (26 chars;
 *  the column is varchar(60)). The in-app alert engine reads this field, so the string must match byte-for-byte. */
export declare const TRUCK_BACKORDER_ALERT_TEXT = "***Parts on Backorder***";
/** The four parent-truck columns this rollup can write. */
export type TruckParentRollupPatch = {
    awaiting_parts_date?: string;
    parts_eta_date?: string | null;
    parts_on_backorder_received?: string;
    backorder_text_for_email_alert?: string;
};
/**
 * Parent patch for a NEWLY CREATED child back-order-part row. Mirrors FCR_Collision_Backorder_Parts_Created:
 * all three fields are set unconditionally (Parts_ETA_Date tracks the child's ETA even when that is null).
 *
 * @param childEstimatedArrivalDate the new child's estimated_arrival_date (YYYY-MM-DD, or null/absent)
 * @param today  the business "today" (YYYY-MM-DD, America/Chicago) — passed in so the caller controls the clock
 */
export declare function computeTruckRollupOnCreate(childEstimatedArrivalDate: unknown, today: string): TruckParentRollupPatch;
/**
 * Parent patch for an EDITED child row. Mirrors FCR_Collision_Backorder_Parts_Edited: a field is rolled up only
 * when it was among the genuinely-changed columns AND its new value is non-null (the SF start filter is
 * `IsChanged AND IsNull=false`; clearing a value to null does NOT run the flow, so the parent keeps its prior
 * value). Returns an empty patch when neither relevant field moved → caller skips the parent write.
 *
 * @param changedFields  the names of the columns that actually changed on this edit (the writer's diff output)
 * @param childAfter     the merged post-edit child row (to read the new non-null values)
 */
export declare function computeTruckRollupOnEdit(changedFields: Iterable<string>, childAfter: Record<string, unknown>): TruckParentRollupPatch;
/** True when the patch would write at least one column (lets the writer skip a no-op UPDATE). */
export declare function hasRollupWrite(patch: TruckParentRollupPatch): boolean;
//# sourceMappingURL=rollup.d.ts.map