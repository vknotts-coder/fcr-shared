// @fcr/core/records — the record-DELETE access gate (#537). Extracted from fcr-dispatch's
// src/lib/records/flags.ts (2026-12-02, #537 port) so every app that surfaces delete gates it identically.
// (The record-EDIT gate `canEditRecords` stays app-local in fcr-dispatch — only delete is being shared.)
//
// Deleting a record removes it from fcr_core AND (at the day-30 purge) Salesforce, so it is far more dangerous
// than the editor — restricted to an explicit username allowlist, NOT isAdmin. Van's rule (2026-12-01):
// "managers only, plus Jordan and Melissa." An isAdmin arm is deliberately avoided so a future non-manager
// admin account never silently inherits delete. Plain (non-sensitive) env var so it reads back; empty/unset ⇒
// nobody (fail-closed). The server action re-checks this — panel visibility is a convenience only. A future
// hardening can migrate it to a real `delete:record` RBAC grant (as reports moved to grants in #59 Slice C).
//
// Each app sets its OWN RECORD_DELETE_USERS (dispatch→amanda, estimating→jordan, sales→melissa): the gate reads
// the env of the app it runs in, so the allowlists stay per-app even though the code is shared.
//
//   RECORD_DELETE_USERS=<manager-logins>,jordan,melissa

export function recordDeleteUsers(): string[] {
  return (process.env.RECORD_DELETE_USERS ?? "")
    .split(",")
    .map((u) => u.trim().toLowerCase())
    .filter(Boolean);
}

export function canDeleteRecords(username: string | undefined | null): boolean {
  if (!username) return false;
  return recordDeleteUsers().includes(username.trim().toLowerCase());
}
