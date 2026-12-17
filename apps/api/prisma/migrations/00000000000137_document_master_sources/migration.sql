-- Document → Master Library source links, split from DocumentUpload (2026-12-17).
--
-- Replaces the shadow-upload design (migration 136). SME feedback was that
-- picking a Master Library document to source a CSR from should NOT make a
-- copy appear in the project's Source Documents list — the Master Library
-- row is the source of truth, and the project only records the link.
--
-- New table document_master_sources is a join between Document and
-- LibrarySection with the same role column DocumentSource has. The drafter
-- reads BOTH join tables at draft time; preflight counts them together.
--
-- The migration 136 column master_library_source_id on document_uploads
-- is removed in the same step — the only row that ever used it was the
-- shadow Protocol upload created by the earlier design, which the data
-- cleanup script deleted before this migration runs.

CREATE TABLE "document_master_sources" (
  "documentId"         TEXT        NOT NULL,
  "librarySectionId"   TEXT        NOT NULL,
  "linkedBy"           TEXT        NOT NULL,
  "role"               TEXT        NOT NULL DEFAULT 'evidence',
  "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "document_master_sources_pkey" PRIMARY KEY ("documentId", "librarySectionId")
);

CREATE INDEX "document_master_sources_librarySectionId_idx"
  ON "document_master_sources"("librarySectionId");

-- Drop the shadow-upload link column + its index.
DROP INDEX IF EXISTS "document_uploads_master_library_source_id_idx";
ALTER TABLE "document_uploads" DROP COLUMN IF EXISTS "master_library_source_id";
