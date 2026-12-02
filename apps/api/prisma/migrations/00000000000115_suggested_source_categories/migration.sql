-- New Document wizard, step 2: the source categories suggested for each document type, as confirmed with the
-- product team (2026-12-02). Data only, no schema change. A current template is moved only while it still has the
-- old default, so a template a Project Manager has already changed is left as it is.
-- Rollback = the same UPDATEs with the old and new arrays swapped.

UPDATE "document_templates" SET "requiredSourceCategories" = ARRAY['protocol','ib','csr','regulatory'], "updatedAt" = NOW()
 WHERE "type" = 'protocol' AND "isCurrent" = true AND "requiredSourceCategories" = ARRAY['ib','regulatory'];

UPDATE "document_templates" SET "requiredSourceCategories" = ARRAY['protocol','regulatory','ib'], "updatedAt" = NOW()
 WHERE "type" = 'protocol-amendment' AND "isCurrent" = true AND "requiredSourceCategories" = ARRAY['protocol','regulatory'];

UPDATE "document_templates" SET "requiredSourceCategories" = ARRAY['csr','regulatory','ib'], "updatedAt" = NOW()
 WHERE "type" = 'ib' AND "isCurrent" = true AND "requiredSourceCategories" = ARRAY['csr','regulatory'];

UPDATE "document_templates" SET "requiredSourceCategories" = ARRAY['protocol','icf','ib'], "updatedAt" = NOW()
 WHERE "type" = 'icf' AND "isCurrent" = true AND "requiredSourceCategories" = ARRAY['protocol','icf','regulatory'];

UPDATE "document_templates" SET "requiredSourceCategories" = ARRAY['crf','lab_data','protocol'], "updatedAt" = NOW()
 WHERE "type" = 'safety-narrative' AND "isCurrent" = true AND "requiredSourceCategories" = ARRAY['crf','lab_data'];

UPDATE "document_templates" SET "requiredSourceCategories" = ARRAY['csr','protocol','regulatory','ib'], "updatedAt" = NOW()
 WHERE "type" = 'dsur' AND "isCurrent" = true AND "requiredSourceCategories" = ARRAY['csr','protocol','regulatory'];

UPDATE "document_templates" SET "requiredSourceCategories" = ARRAY['csr','protocol','tlf'], "updatedAt" = NOW()
 WHERE "type" = 'end-of-study-summary' AND "isCurrent" = true AND "requiredSourceCategories" = ARRAY['csr'];
