-- Source-document categories become a lookup table (migration 116). Until now the "Upload source document"
-- dropdown was hardcoded. Rows with a null tenantId are the built-ins every organisation gets; Project
-- Managers add their organisation's own. The built-ins keep the keys already stored on
-- document_uploads.sourceCategory and in document_templates.requiredSourceCategories, so nothing is backfilled.
-- "Other" is deliberately not a row: it can no longer be picked, and files saved with it keep it.
--
-- Rollback: DROP TABLE "source_categories";

CREATE TABLE "source_categories" (
  "id"        TEXT         NOT NULL PRIMARY KEY,
  "tenantId"  TEXT,
  "key"       TEXT         NOT NULL,
  "label"     TEXT         NOT NULL,
  "sortOrder" INTEGER      NOT NULL DEFAULT 1000,
  "createdBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX "source_categories_key_key" ON "source_categories" ("key");
CREATE INDEX "source_categories_tenantId_idx" ON "source_categories" ("tenantId");
-- One name per organisation, ignoring case (not expressible in the Prisma schema).
CREATE UNIQUE INDEX "source_categories_tenant_label_unique" ON "source_categories" (COALESCE("tenantId", ''), LOWER("label"));

INSERT INTO "source_categories" ("id", "key", "label", "sortOrder") VALUES
  ('srccat-protocol',   'protocol',   'Protocol',                          10),
  ('srccat-sap',        'sap',        'Statistical Analysis Plan (SAP)',   20),
  ('srccat-tlf',        'tlf',        'Tables, listings & figures (TLF)',  30),
  ('srccat-ib',         'ib',         'Investigator''s Brochure',          40),
  ('srccat-icf',        'icf',        'Informed Consent Form',             50),
  ('srccat-crf',        'crf',        'CRF / EDC export',                  60),
  ('srccat-lab-data',   'lab_data',   'Lab data',                          70),
  ('srccat-csr',        'csr',        'Prior CSR',                         80),
  ('srccat-regulatory', 'regulatory', 'Regulatory correspondence',         90);
