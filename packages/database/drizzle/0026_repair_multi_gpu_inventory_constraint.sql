-- Repair installations where the multi-GPU migration was recorded but its
-- provider inventory constraint was not created (or an older index was kept).
-- Do not merge duplicate rows implicitly: the migration must fail loudly so
-- operators can review the conflicting inventory before retrying it.

ALTER TABLE provider_inventory
  ADD COLUMN IF NOT EXISTS gpu_count integer NOT NULL DEFAULT 1;
ALTER TABLE model_pools
  ADD COLUMN IF NOT EXISTS gpu_count integer NOT NULL DEFAULT 1;
ALTER TABLE replicas
  ADD COLUMN IF NOT EXISTS gpu_count integer NOT NULL DEFAULT 1;
ALTER TABLE model_rollouts
  ADD COLUMN IF NOT EXISTS gpu_count integer NOT NULL DEFAULT 1;

DO $$
DECLARE
  duplicate_count bigint;
BEGIN
  SELECT count(*) INTO duplicate_count
  FROM (
    SELECT provider, region_id, gpu_sku, gpu_count
    FROM provider_inventory
    GROUP BY provider, region_id, gpu_sku, gpu_count
    HAVING count(*) > 1
  ) duplicates;

  IF duplicate_count > 0 THEN
    RAISE EXCEPTION
      'provider_inventory_gpu_shape_duplicates:%; review duplicate rows before applying 0026',
      duplicate_count;
  END IF;
END $$;

-- Remove legacy three-column unique indexes, including installations where
-- the index was renamed. Constraint-backed indexes are dropped as constraints.
DO $$
DECLARE
  legacy_index record;
BEGIN
  FOR legacy_index IN
    SELECT c.oid, c.relname, con.conname
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
    JOIN pg_class table_class ON table_class.oid = i.indrelid
    LEFT JOIN pg_constraint con ON con.conindid = c.oid AND con.contype = 'u'
    CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS key_column(attnum, ordinality)
    WHERE table_class.oid = 'public.provider_inventory'::regclass
      AND i.indisunique
      AND i.indpred IS NULL
      AND i.indexprs IS NULL
    GROUP BY c.oid, c.relname, con.conname
    HAVING array_agg(
      (SELECT a.attname::text FROM pg_attribute a
       WHERE a.attrelid = i.indrelid AND a.attnum = key_column.attnum)
      ORDER BY key_column.ordinality
    ) = ARRAY['provider', 'region_id', 'gpu_sku']::text[]
  LOOP
    IF legacy_index.conname IS NOT NULL THEN
      EXECUTE format(
        'ALTER TABLE public.provider_inventory DROP CONSTRAINT %I',
        legacy_index.conname
      );
    ELSE
      EXECUTE format('DROP INDEX IF EXISTS public.%I', legacy_index.relname);
    END IF;
  END LOOP;
END $$;

DO $$
DECLARE
  has_shape_index boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
    JOIN pg_class table_class ON table_class.oid = i.indrelid
    CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS key_column(attnum, ordinality)
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = key_column.attnum
    WHERE table_class.oid = 'public.provider_inventory'::regclass
      AND i.indisunique
      AND i.indpred IS NULL
      AND i.indexprs IS NULL
    GROUP BY c.oid
    HAVING array_agg(a.attname::text ORDER BY key_column.ordinality) =
      ARRAY['provider', 'region_id', 'gpu_sku', 'gpu_count']::text[]
  ) INTO has_shape_index;

  IF NOT has_shape_index THEN
    CREATE UNIQUE INDEX provider_inventory_provider_region_gpu_count_unique
      ON provider_inventory(provider, region_id, gpu_sku, gpu_count);
  END IF;
END $$;
