-- Master Library → project source link (2026-12-17).
--
-- The New Document wizard now has a "Master Library" tab in step 2 so a
-- PM creating a CSR can pick an approved Protocol / Protocol Amendment /
-- SAP / IB sitting in the tenant's Master Documents instead of
-- re-uploading it. The pick creates a "shadow" DocumentUpload row:
--   - its blobKey is the Master Library LibrarySection's blob (no byte
--     copy — the same file serves every pick),
--   - master_library_source_id points at the LibrarySection row.
--
-- "Always resolve to current" (SME preference): the pre-draft preflight
-- follows the LibrarySection.supersededBy chain to find the current row
-- and swaps the shadow upload's blobKey to match. The PM doesn't have
-- to re-pin after a new version is pushed.
--
-- No FK at the SQL level because LibrarySection rows are soft-managed
-- (the retire flow sets retiredAt without deleting; see migrations 71 +
-- 88). A soft reference keeps old shadow uploads intact when the origin
-- is withdrawn, so the audit trail stays.

ALTER TABLE "document_uploads"
  ADD COLUMN "master_library_source_id" TEXT;

CREATE INDEX "document_uploads_master_library_source_id_idx"
  ON "document_uploads"("master_library_source_id");
