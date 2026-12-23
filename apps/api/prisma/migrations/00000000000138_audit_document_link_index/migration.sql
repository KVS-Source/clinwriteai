-- Audit trail: look up a document's RACI and library entries by the document id in their details
-- (the document trail now reads them alongside the entries filed under the document itself).
-- Partial index, so it stays small: only the entity types that carry a document id.
-- No data is changed; the hash chain is untouched.
CREATE INDEX IF NOT EXISTS audit_events_document_link_idx
  ON audit_events ((details->>'documentId'), id)
  WHERE entity_type IN ('document_raci', 'library_section');
