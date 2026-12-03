-- Pre-extracted text for uploads (cost-optimisation Commit C, 2026-12-03).
--
-- The drafter's source-blocks builder currently runs pdf-parse on every
-- Claude call to decide whether an attached PDF fits as text. That re-
-- parses the same files repeatedly (once per section drafted, 10-150
-- sections per document). Pre-extracting at upload time + storing the
-- text + char count on document_uploads lets subsequent calls read the
-- text straight from the DB.
--
-- Hash-shared: if another upload with the same contentHash already has
-- extractedText, the extractor copies it instead of re-parsing. One
-- parse per unique file, platform-wide.
--
-- Scope: TEXT PDFs only. Scanned PDFs produce an empty string + a
-- non-null extractedTextChars=0 so retries don't re-attempt. DOCX /
-- plain-text uploads also populate this column (handled by the worker).
--
-- Additive only; rollback = DROP COLUMN each.

ALTER TABLE "document_uploads"
  ADD COLUMN "extractedText"      TEXT,
  ADD COLUMN "extractedTextChars" INTEGER;

-- Partial index to find "already extracted" rows by content hash cheaply.
-- The source-blocks builder's hash-shared lookup hits this when deciding
-- whether to reuse text from another project's upload of the same file.
CREATE INDEX "document_uploads_contentHash_extractedText_idx"
  ON "document_uploads" ("contentHash")
  WHERE "extractedText" IS NOT NULL;
