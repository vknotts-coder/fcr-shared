import type { Principal } from "../contracts/index.js";
import type { RegistryField, RegistryObject } from "../reports/registry-core.js";
/** The contact object's field table (schema-coupled; identical across apps). */
export declare const contactFields: RegistryField[];
export type ContactObjectOptions = {
    /** Object gate — may this principal report on contacts at all. Required (same contract as truckObject). */
    capability: (p: Principal) => boolean;
    /** Detail-page hyperlink for tabular rows (app routing). */
    link?: {
        path: string;
        href: (id: string) => string;
    };
    /** Optional per-run gate for `link`. Absent ⇒ link always active. */
    linkEnabled?: () => boolean;
    /** Row-level owner column; null ⇒ shared data (v1 default). */
    ownerField?: string | null;
    /** Row-scope widening predicate (forward hook for per-owner objects). */
    seesAllCapability?: (p: Principal) => boolean;
};
/** Build the contact RegistryObject, injecting the app's gate + routing. */
export declare function contactObject(opts: ContactObjectOptions): RegistryObject;
//# sourceMappingURL=contact.d.ts.map