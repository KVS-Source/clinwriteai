-- Medical Writing uploads join the cross-module `document_uploads` table
-- (migration 125, 2026-12-03). Follow-up to the templates consolidation
-- (migration 124) — same strategy: one table + a new nullable column
-- discriminating the tenant. Clinical Writing / Scientific Writing /
-- Regulatory Writing / Ideation have always lived in document_uploads;
-- Medical Writing kept its own content_uploads because its uploads
-- resolve to MedContentItem rows rather than clinical Document rows.
-- A single `mwContentItemId` column + `sourceCategory='mw_content'`
-- tagging is enough to unify them — the relationship was always soft
-- (no FK constraint in Prisma), so MW routes just move from
-- `contentUpload.findMany({where:{contentItemId}})` to
-- `documentUpload.findMany({where:{mwContentItemId}})` with no row-level
-- surprise.
--
-- Benefits once the rewiring (follow-up commit) lands:
--   • MW inherits the PDF-to-text cache (document_uploads.extractedText,
--     migration 118) — the drafter stops re-parsing on every call.
--   • MW inherits hash-shared ExampleDistillation (migration 114) — the
--     same PDF uploaded to CW and MW distills once.
--   • One upload-status + virus-scan pipeline across all five modules.
--
-- IDs are preserved on backfill so soft referrers (MedContentItem row
-- lookups that joined via the id from a previous upload) keep working.
--
-- `content_uploads` stays in place one-release as rollback safety; a
-- follow-up migration drops it once the rewiring is verified.

ALTER TABLE "document_uploads"
  ADD COLUMN "mwContentItemId" TEXT;

CREATE INDEX "document_uploads_mwContentItemId_idx"
  ON "document_uploads"("mwContentItemId");

-- ---- Backfill ---------------------------------------------------------
-- content_uploads has fewer columns than document_uploads (no classifier,
-- no sourceKind/contentHash, no extractedText). Map what exists; leave
-- the rest at their defaults. sourceCategory='mw_content' tags every
-- backfilled row so the SOURCE_CATEGORIES catalogue stays coherent — if
-- the key isn't in the catalogue today it falls into the same legacy
-- free-text bucket as pre-migration-116 rows allowed.

INSERT INTO "document_uploads" (
  "id",
  "projectId",
  "uploadedBy",
  "blobKey",
  "fileName",
  "fileSizeBytes",
  "contentType",
  "virusScanStatus",
  "classification",
  "status",
  "mwContentItemId",
  "sourceCategory",
  "createdAt",
  "updatedAt"
)
SELECT
  "id",
  "projectId",
  "uploadedBy",
  "blobKey",
  "fileName",
  "fileSizeBytes",
  "contentType",
  "virusScanStatus",
  "classification",
  "status",
  "contentItemId",
  'mw_content',
  "createdAt",
  "updatedAt"
FROM "content_uploads"
ON CONFLICT ("id") DO NOTHING;
