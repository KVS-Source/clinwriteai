// Whether Authors sign at Submit for review and Reviewers at Mark review done. Off since 2026-12-18: only Approvers
// e-sign (Approve & E-sign); submitting and marking a review done ask for no password. Mirrors the API's
// AUTHOR_REVIEWER_ESIGN_ENABLED (apps/api/.../signatures/workflow-chain.ts) — set VITE_AUTHOR_REVIEWER_ESIGN=true in
// the web build when the API has it on. The two must move together: with the API on and this off, the password
// boxes are missing and every submit is refused (password_required).
export const AUTHOR_REVIEWER_ESIGN_ENABLED = import.meta.env.VITE_AUTHOR_REVIEWER_ESIGN === 'true'
