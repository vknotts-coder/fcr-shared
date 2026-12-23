import type { EngineResult, FormField, IntakeSpec, TransitionClass, ValidationError } from "../types.js";
export declare const ESTIMATOR_NAMES: string[];
export declare const TRUCK_NUMERIC_COLS: Set<string>;
export declare const TRUCK_DATE_COLS: Set<string>;
export declare const TRUCK_BOOL_COLS: Set<string>;
export declare const TRUCK_FORM_FIELDS: FormField[];
/** Classify a status move for the #667 confirm-popup gate (the engine never BLOCKS — the client confirms a
 *  backwards|skip move and the server re-checks an "I confirm" flag). "normal" = forward by one step; "skip"
 *  = forward past intermediate stages; "backwards" = to an earlier pipeline stage; "none" = no change, or
 *  either status is unknown/legacy (unclassifiable → don't prompt).
 *  ⚠ The exact friction policy (whether a forward multi-step jump, or a move into a terminal off-ramp like
 *  Hold/REWORK/Total Loss, should prompt) is a UX knob to confirm with Van/Amanda when the confirm-popup UI
 *  slice lands — this classifier is pure and its threshold can be tuned there without touching the write path. */
export declare function classifyTruckTransition(from: string | null | undefined, to: string | null | undefined): TransitionClass;
/** Truck status engine. CREATE: seed status from the pickup arrangement (Customer Drop Off mode → "Customer
 *  Drop Off"; a pickup address → "Awaiting Pickup"; else "Awaiting Pickup Info"), set notify_date +
 *  status_date to today if blank. UPDATE (#667): RECIPROCAL — a first-time milestone date advances the status
 *  to its paired value (highest-ranked such date wins, forward only), and a manual status change stamps its
 *  paired milestone date (if blank) + status_date. Real-change-only: a no-op re-save derives nothing. The
 *  net move is classified (transition) for the confirm gate. No emails (truck alerts run via the #229
 *  reconcile-scan engine, not this write path). */
export declare function applyTruckStatusEngine(before: Record<string, unknown>, edits: Record<string, unknown>, opts?: {
    isNew?: boolean;
    today?: string;
}): EngineResult;
export declare function validateTruck(state: Record<string, unknown>, opts?: {
    isNew?: boolean;
    before?: Record<string, unknown>;
}): ValidationError[];
export declare const truckSpec: IntakeSpec;
//# sourceMappingURL=truck.d.ts.map