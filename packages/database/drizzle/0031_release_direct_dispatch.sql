ALTER TABLE model_releases ADD COLUMN IF NOT EXISTS dispatch_mode text NOT NULL DEFAULT 'worker_agent';
ALTER TABLE model_releases ADD COLUMN IF NOT EXISTS workflow_profile text NOT NULL DEFAULT 'minimax-h3-ref2va';
ALTER TABLE model_releases ADD COLUMN IF NOT EXISTS comfyui_port integer NOT NULL DEFAULT 8188;
ALTER TABLE model_releases ADD COLUMN IF NOT EXISTS max_concurrency integer NOT NULL DEFAULT 1;
ALTER TABLE model_releases ADD CONSTRAINT model_releases_dispatch_mode_check CHECK (dispatch_mode IN ('worker_agent','direct_comfyui'));
ALTER TABLE model_releases ADD CONSTRAINT model_releases_comfyui_port_check CHECK (comfyui_port BETWEEN 1 AND 65535);
ALTER TABLE model_releases ADD CONSTRAINT model_releases_max_concurrency_check CHECK (max_concurrency BETWEEN 1 AND 16);
