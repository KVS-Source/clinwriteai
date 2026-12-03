-- Regulatory-writing DB-level defence-in-depth for two invariants the
-- API already enforces but that could silently regress if a direct SQL
-- write or a service-bug slipped through. Both complement — not
-- replace — the API-layer checks in
-- apps/api/src/modules/regulatory-writing/consistency/routes.ts.
--
-- 1. ectd_validation_results: count columns must be >= 0, and the
--    service-computed `passed` flag must stay consistent with the
--    counts (passed iff critical=0 AND major=0). Previously the API
--    read caller-supplied counts straight from the request body and
--    computed `passed` in TS; a CHECK constraint makes the invariant
--    unfakeable at the DB level and rejects any direct SQL / backfill
--    that wires an inconsistent row.
--
-- 2. redaction_records: an INSERT is only legal when the owning
--    regulatory_submissions.stage < 5 (DD-D-003 immutability). The
--    API blocks this today, but a BEFORE INSERT trigger adds the
--    same safety at the DB layer. The trigger reads the submission's
--    current stage at insert time; this is deliberately more defensive
--    than the existing `stageAtCreation` snapshot column (which stores
--    the stage WHEN the record was authored, without enforcing the
--    legality of inserting it).
--
-- Rollback (if ever needed):
--   ALTER TABLE ectd_validation_results DROP CONSTRAINT ectd_validation_counts_consistent;
--   DROP TRIGGER redaction_records_stage_guard ON redaction_records;
--   DROP FUNCTION redaction_records_stage_guard();

-- ---- (1) eCTD validation counts invariant ------------------------------
ALTER TABLE "ectd_validation_results"
  ADD CONSTRAINT "ectd_validation_counts_consistent"
    CHECK (
      "criticalCount" >= 0
      AND "majorCount" >= 0
      AND "minorCount" >= 0
      AND "passed" = ("criticalCount" = 0 AND "majorCount" = 0)
    );

-- ---- (2) Redaction-records stage lock ----------------------------------
CREATE OR REPLACE FUNCTION redaction_records_stage_guard()
RETURNS TRIGGER AS $$
DECLARE
  current_stage INT;
BEGIN
  SELECT stage INTO current_stage
    FROM regulatory_submissions
   WHERE id = NEW."submissionId";

  IF current_stage IS NULL THEN
    RAISE EXCEPTION 'redaction_records.submissionId references a missing submission (id=%)', NEW."submissionId"
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF current_stage >= 5 THEN
    RAISE EXCEPTION 'redactions_locked: cannot insert redaction_record when submission stage >= 5 (DD-D-003), current stage=%', current_stage
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "redaction_records_stage_guard"
  BEFORE INSERT ON "redaction_records"
  FOR EACH ROW
  EXECUTE FUNCTION redaction_records_stage_guard();
