import type { Queryable } from "../rbac/index.js";
export type RecentType = "truck" | "trailer";
export type RecentUnit = {
    id: string;
    type: RecentType;
    name: string;
};
export declare const RECENT_KEEP = 20;
/** Record that the owner opened a unit (upsert viewed_at = now), then OCCASIONALLY prune to the newest
 *  RECENT_KEEP. Caller guarantees the table exists + is gated. */
export declare function recordView(db: Queryable, ownerKey: string, type: RecentType, id: string): Promise<void>;
/** The newest units this owner viewed (with names). Degrades to empty on a query error. */
export declare function fetchRecentlyViewed(db: Queryable, ownerKey: string, limit?: number): Promise<RecentUnit[]>;
//# sourceMappingURL=index.d.ts.map