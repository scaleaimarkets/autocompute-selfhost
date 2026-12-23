-- CosmoBase storage schema roles and RLS.
-- Apply once to the CosmoBase database (idempotent, runs as the database owner).
-- It gives the storage API roles the same grants they have on Supabase, turns
-- RLS on for every storage table, and lets service_role (the storage service's
-- key) use every storage table. anon and authenticated have no policies, so
-- they cannot read or write storage tables directly; public buckets are served
-- by the storage API itself.
GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA storage TO anon, authenticated, service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA storage TO anon, authenticated, service_role;
GRANT ALL ON ALL FUNCTIONS IN SCHEMA storage TO anon, authenticated, service_role;

ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE storage.prefixes ENABLE ROW LEVEL SECURITY;
ALTER TABLE storage.s3_multipart_uploads ENABLE ROW LEVEL SECURITY;
ALTER TABLE storage.s3_multipart_uploads_parts ENABLE ROW LEVEL SECURITY;
ALTER TABLE storage.migrations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS storage_service_role_all ON storage.buckets;
CREATE POLICY storage_service_role_all ON storage.buckets FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS storage_service_role_all ON storage.objects;
CREATE POLICY storage_service_role_all ON storage.objects FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS storage_service_role_all ON storage.prefixes;
CREATE POLICY storage_service_role_all ON storage.prefixes FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS storage_service_role_all ON storage.s3_multipart_uploads;
CREATE POLICY storage_service_role_all ON storage.s3_multipart_uploads FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS storage_service_role_all ON storage.s3_multipart_uploads_parts;
CREATE POLICY storage_service_role_all ON storage.s3_multipart_uploads_parts FOR ALL TO service_role USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS storage_service_role_all ON storage.migrations;
CREATE POLICY storage_service_role_all ON storage.migrations FOR ALL TO service_role USING (true) WITH CHECK (true);

-- Prefix rows must go away with their bucket, and a renamed or moved object
-- must drop the prefix it leaves behind. storage-api v1.19.3 does not do this
-- (upstream fixed it in later releases), so a bucket delete fails with a
-- foreign key error after a move/copy. These two changes close that gap.
ALTER TABLE storage.prefixes DROP CONSTRAINT IF EXISTS "prefixes_bucketId_fkey";
ALTER TABLE storage.prefixes ADD CONSTRAINT "prefixes_bucketId_fkey" FOREIGN KEY (bucket_id) REFERENCES storage.buckets(id) ON DELETE CASCADE;

CREATE OR REPLACE FUNCTION storage.objects_update_delete_prefix_trigger() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prefix text;
BEGIN
  IF NEW.bucket_id IS DISTINCT FROM OLD.bucket_id OR NEW.name IS DISTINCT FROM OLD.name THEN
    prefix := storage.get_prefix(OLD.name);
    IF coalesce(prefix, '') <> '' THEN
      PERFORM storage.delete_prefix(OLD.bucket_id, prefix);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS objects_update_delete_prefix ON storage.objects;
CREATE TRIGGER objects_update_delete_prefix AFTER UPDATE ON storage.objects FOR EACH ROW EXECUTE FUNCTION storage.objects_update_delete_prefix_trigger();
