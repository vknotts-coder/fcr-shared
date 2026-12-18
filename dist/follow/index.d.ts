import type { Queryable } from "../rbac/index.js";
/** Is this owner following this record? Caller guarantees the table exists + is gated. */
export declare function isFollowing(db: Queryable, ownerKey: string, recordType: string, id: string): Promise<boolean>;
/** Which of `ids` (of one type) the owner follows — ONE query for a whole list page, so a per-row Follow
 *  control needs no per-row probe. Empty when `ids` is empty. Both sides compared as uuid; the returned set is
 *  keyed as text so it matches the record ids the caller derives from the grid's hrefs. */
export declare function followedIdsAmong(db: Queryable, ownerKey: string, recordType: string, ids: string[]): Promise<Set<string>>;
/** ALL record ids of one type this owner follows (as text uuids), for scoping a "Following" list to the
 *  followed set via the report engine's restrict scope. A soft-deleted/test record whose id is still here is
 *  harmless: the object's baseWhere drops it from the list, it just never renders. */
export declare function allFollowedIds(db: Queryable, ownerKey: string, recordType: string): Promise<string[]>;
/** Follow a record (idempotent). */
export declare function followRecord(db: Queryable, ownerKey: string, recordType: string, id: string): Promise<void>;
/** Unfollow a record (idempotent). */
export declare function unfollowRecord(db: Queryable, ownerKey: string, recordType: string, id: string): Promise<void>;
//# sourceMappingURL=index.d.ts.map