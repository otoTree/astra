-- User-owned images do not need Astra OCI annotations. Runtime capabilities
-- are discovered by the Worker Agent and kept separately from immutable image
-- metadata so the Release can remain auditable.
ALTER TABLE model_releases
  ADD COLUMN IF NOT EXISTS capabilities_status text NOT NULL DEFAULT 'verified',
  ADD COLUMN IF NOT EXISTS runtime_capabilities jsonb;

ALTER TABLE model_releases
  DROP CONSTRAINT IF EXISTS model_releases_capabilities_status_check;
ALTER TABLE model_releases
  ADD CONSTRAINT model_releases_capabilities_status_check
  CHECK (capabilities_status IN ('pending', 'verified', 'failed'));

CREATE INDEX IF NOT EXISTS model_releases_capabilities_status_idx
  ON model_releases(project_id, capabilities_status, accept_new_tasks);
