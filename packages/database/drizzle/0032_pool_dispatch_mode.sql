ALTER TABLE model_pools ADD COLUMN IF NOT EXISTS dispatch_mode text NOT NULL DEFAULT 'worker_agent';
ALTER TABLE model_pools ADD CONSTRAINT model_pools_dispatch_mode_check CHECK (dispatch_mode IN ('worker_agent','direct_comfyui'));
