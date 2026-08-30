-- A provider snapshot can contain several machine shapes for the same GPU SKU.
-- snapshot_version is metadata, not part of the inventory identity; keeping the
-- old uniqueness rule prevents one-, two-, four- and eight-GPU offers from being
-- stored in the same snapshot.

DO $$
DECLARE
  snapshot_index record;
BEGIN
  FOR snapshot_index IN
    SELECT c.relname, con.conname
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
    JOIN pg_class table_class ON table_class.oid = i.indrelid
    LEFT JOIN pg_constraint con ON con.conindid = c.oid AND con.contype = 'u'
    CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS key_column(attnum, ordinality)
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = key_column.attnum
    WHERE table_class.oid = 'public.provider_inventory'::regclass
      AND i.indisunique
      AND i.indpred IS NULL
      AND i.indexprs IS NULL
    GROUP BY c.oid, c.relname, con.conname
    HAVING array_agg(a.attname::text ORDER BY key_column.ordinality) =
      ARRAY['provider', 'region_id', 'gpu_sku', 'snapshot_version']::text[]
  LOOP
    IF snapshot_index.conname IS NOT NULL THEN
      EXECUTE format(
        'ALTER TABLE public.provider_inventory DROP CONSTRAINT %I',
        snapshot_index.conname
      );
    ELSE
      EXECUTE format('DROP INDEX IF EXISTS public.%I', snapshot_index.relname);
    END IF;
  END LOOP;
END $$;
