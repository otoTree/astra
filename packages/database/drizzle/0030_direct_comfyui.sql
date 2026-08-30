CREATE TABLE IF NOT EXISTS worker_endpoints (
  id text PRIMARY KEY,
  replica_id text NOT NULL REFERENCES replicas(id),
  provider_resource_id text NOT NULL,
  scheme text NOT NULL CHECK (scheme IN ('http', 'https')),
  host text NOT NULL,
  port integer NOT NULL CHECK (port BETWEEN 1 AND 65535),
  base_url text NOT NULL,
  source text NOT NULL CHECK (source IN ('provider_remote_port', 'manual', 'discovered')),
  status text NOT NULL CHECK (status IN ('active', 'degraded', 'unknown', 'draining', 'expired')),
  generation integer NOT NULL CHECK (generation > 0),
  last_probe_at timestamptz,
  last_success_at timestamptz,
  consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  expires_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (replica_id, generation)
);
CREATE INDEX IF NOT EXISTS worker_endpoints_status_idx ON worker_endpoints(status, updated_at);

CREATE TABLE IF NOT EXISTS dispatch_attempts (
  id text PRIMARY KEY,
  attempt_id text NOT NULL UNIQUE REFERENCES attempts(id),
  execution_key text NOT NULL UNIQUE,
  endpoint_id text NOT NULL REFERENCES worker_endpoints(id),
  endpoint_generation integer NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  remote_prompt_id text,
  status text NOT NULL CHECK (status IN ('pending', 'uploading', 'submitted', 'polling', 'downloading', 'completed', 'failed', 'canceling', 'canceled', 'unknown')),
  retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  last_error jsonb,
  submitted_at timestamptz,
  last_polled_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS dispatch_attempts_status_idx ON dispatch_attempts(status, updated_at);
