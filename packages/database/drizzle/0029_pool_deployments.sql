-- Pools are resource partitions. The legacy model_pools.release_id is retained only
-- for historical reads; the single current image is recorded independently here.
ALTER TABLE model_pools ALTER COLUMN release_id DROP NOT NULL;
ALTER TABLE rollout_impact_previews ALTER COLUMN source_release_id DROP NOT NULL;

CREATE TABLE IF NOT EXISTS pool_deployments (
  pool_id text PRIMARY KEY REFERENCES model_pools(id),
  project_id text NOT NULL REFERENCES projects(id),
  release_id text NOT NULL REFERENCES model_releases(id),
  image_digest text NOT NULL CHECK (
    image_digest ~ '^sha256:[0-9a-f]{64}$'
    OR (release_id = 'release_local_reference' AND image_digest = 'sha256:local-reference')
  ),
  accept_new_tasks boolean NOT NULL DEFAULT false,
  accept_existing_tasks boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- The table may have been created by a partially completed local bootstrap.
-- Reassert the same constraint so rerunning this migration is idempotent.
ALTER TABLE pool_deployments DROP CONSTRAINT IF EXISTS pool_deployments_image_digest_check;
ALTER TABLE pool_deployments ADD CONSTRAINT pool_deployments_image_digest_check CHECK (
  image_digest ~ '^sha256:[0-9a-f]{64}$'
  OR (release_id = 'release_local_reference' AND image_digest = 'sha256:local-reference')
);

INSERT INTO pool_deployments (pool_id, project_id, release_id, image_digest, accept_new_tasks, accept_existing_tasks, version, updated_at, created_at)
SELECT p.id, p.project_id, p.release_id, r.image_digest, r.accept_new_tasks, r.accept_existing_tasks, 1, now(), p.created_at
FROM model_pools p
JOIN model_releases r ON r.id = p.release_id
WHERE p.release_id IS NOT NULL
ON CONFLICT (pool_id) DO NOTHING;

CREATE INDEX IF NOT EXISTS pool_deployments_project_updated_idx
  ON pool_deployments(project_id, updated_at DESC, pool_id);
