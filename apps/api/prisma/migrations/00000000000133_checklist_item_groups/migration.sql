-- Checklist item groups (migration 133, 2026-12-09).
--
-- An SME checklist arrives in numbered groups ("1. Project initiation and
-- configuration" → "1.1 Create the protocol authoring project…"). Both the
-- template item and the document's snapshot carry the group heading and the
-- check's number so the Checklist tab and the Compliance Summary can show
-- the groups. Nullable: existing checklists have no groups and look as before.
--
-- Rollback = ALTER TABLE checklist_template_items DROP COLUMN "groupLabel", DROP COLUMN "itemNumber";
--            ALTER TABLE checklist_instance_items DROP COLUMN "groupLabel", DROP COLUMN "itemNumber";

ALTER TABLE "checklist_template_items"
  ADD COLUMN IF NOT EXISTS "groupLabel" TEXT,
  ADD COLUMN IF NOT EXISTS "itemNumber" TEXT;

ALTER TABLE "checklist_instance_items"
  ADD COLUMN IF NOT EXISTS "groupLabel" TEXT,
  ADD COLUMN IF NOT EXISTS "itemNumber" TEXT;
