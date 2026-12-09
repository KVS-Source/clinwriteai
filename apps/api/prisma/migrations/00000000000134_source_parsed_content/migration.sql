-- Lossless parsed-content cache for source uploads.
--
-- Agreed design (user, 2026-12-10): all source files (project uploads + Master
-- Library uploads) get parsed once at upload time into a structured JSONB
-- payload. The drafter reads this payload instead of re-parsing the PDF /
-- DOCX on every section call. Hash-shared across uploads (via contentHash)
-- so the same file uploaded to different projects parses once.
--
-- Shape of parsed_content (schemaVersion 1):
-- {
--   schemaVersion: 1,
--   contentType:   string,        -- MIME type at parse time
--   parsedAt:      ISO timestamp,
--   totalPages:    number,        -- 1 for DOCX / text / JSON
--   pages: [
--     { pageNumber: 1, text: "...", charCount: N, isScanned: bool }
--   ],
--   tablesHtml:    string | null, -- DOCX only: mammoth-preserved <table> blocks
--   parseError:    string | null
-- }
--
-- Why JSONB on document_uploads (not a separate table): keeps the one-to-one
-- relationship obvious, and hash dedup already stamps contentHash on the row.
-- A 500-page CSR parses to ~2 MB JSONB — fine for Postgres row storage.
--
-- Backward compatibility: extractedText + extractedTextChars columns stay for
-- one release so source-blocks.ts can fall back to the 100KB flat cache while
-- the new consumer rolls out. They'll be dropped in a follow-up migration.

ALTER TABLE "document_uploads" ADD COLUMN "parsed_content" JSONB;

-- Partial index on parsed_content presence — supports the drafter's fast-path
-- query ("is this upload's content already parsed?") without scanning every
-- row of a wide table.
CREATE INDEX "document_uploads_parsed_content_present_idx"
  ON "document_uploads" (("parsed_content" IS NOT NULL))
  WHERE "parsed_content" IS NOT NULL;
