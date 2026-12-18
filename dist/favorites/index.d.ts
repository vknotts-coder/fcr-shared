import type { Queryable } from "../rbac/index.js";
export type FavoriteKind = "record" | "listview";
export type Favorite = {
    kind: FavoriteKind;
    ref: string;
    label: string;
    href: string;
};
/** The owner's favorites, newest-pinned first. Degrades to empty on a query error rather than throwing. */
export declare function listFavorites(db: Queryable, ownerKey: string): Promise<Favorite[]>;
/** Pin a favorite (idempotent — re-pinning refreshes the label/href). */
export declare function addFavorite(db: Queryable, ownerKey: string, kind: FavoriteKind, ref: string, label: string, href: string): Promise<void>;
/** Unpin a favorite (idempotent). */
export declare function removeFavorite(db: Queryable, ownerKey: string, ref: string): Promise<void>;
//# sourceMappingURL=index.d.ts.map