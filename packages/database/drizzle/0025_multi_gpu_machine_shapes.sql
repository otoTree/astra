-- Preserve provider machine shapes as first-class scheduling targets. Existing
-- rows and pools represented one-GPU replicas, so the expand/backfill default
-- is deliberately 1.

ALTER TABLE provider_inventory
  ADD COLUMN gpu_count integer NOT NULL DEFAULT 1 CHECK (gpu_count > 0);

DROP INDEX provider_inventory_provider_region_gpu_unique;
CREATE UNIQUE INDEX provider_inventory_provider_region_gpu_count_unique
  ON provider_inventory(provider, region_id, gpu_sku, gpu_count);

ALTER TABLE model_pools
  ADD COLUMN gpu_count integer NOT NULL DEFAULT 1 CHECK (gpu_count > 0);
ALTER TABLE replicas
  ADD COLUMN gpu_count integer NOT NULL DEFAULT 1 CHECK (gpu_count > 0);
ALTER TABLE model_rollouts
  ADD COLUMN gpu_count integer NOT NULL DEFAULT 1 CHECK (gpu_count > 0);

UPDATE model_pools
SET gpu_targets = COALESCE((
  SELECT jsonb_agg(
    CASE
      WHEN target ? 'gpu_count' THEN target
      ELSE target || jsonb_build_object('gpu_count', 1)
    END
  )
  FROM jsonb_array_elements(gpu_targets) AS target
), '[]'::jsonb);
