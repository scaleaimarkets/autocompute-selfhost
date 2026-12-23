-- Durable store for Panel build artifacts (static deployment files and
-- CloudServices objects). The CosmoBase storage service writes files to an
-- ephemeral disk on a free Render service: after a sleep or restart the files
-- are gone while their storage.objects rows stay behind. AutoCompute now keeps
-- artifact bytes in this table instead of calling the storage API.
--
-- Idempotent: safe to run more than once.

create table if not exists panel_storage_objects (
  bucket text not null,
  key text not null,
  content_type text not null default 'application/octet-stream',
  size_bytes bigint not null default 0,
  data_b64 text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (bucket, key)
);

create index if not exists panel_storage_objects_bucket_key_idx
  on panel_storage_objects (bucket, key text_pattern_ops);

-- Delete exact keys; returns how many rows were removed.
create or replace function panel_storage_delete(p_bucket text, p_keys text[]) returns integer
language sql security definer set search_path = public as $$
  with d as (delete from panel_storage_objects where bucket = p_bucket and key = any(p_keys) returning 1)
  select count(*)::int from d;
$$;

-- One level of a prefix listing: names plus whether each entry is a folder.
create or replace function panel_storage_list(p_bucket text, p_prefix text, p_limit int default 1000, p_offset int default 0)
returns table(name text, is_folder boolean)
language sql stable security definer set search_path = public as $$
  with p as (select case when coalesce(p_prefix,'') = '' then '' else rtrim(p_prefix,'/') || '/' end as pre),
  rel as (
    select substr(o.key, length((select pre from p)) + 1) as rest
    from panel_storage_objects o
    where o.bucket = p_bucket and left(o.key, length((select pre from p))) = (select pre from p)
  ),
  firsts as (select split_part(rest, '/', 1) as nm, (strpos(rest, '/') > 0) as folder from rel where rest <> ''),
  g as (
    select nm, bool_or(folder) as folder from firsts group by nm
    order by nm limit greatest(coalesce(p_limit,1000),1) offset greatest(coalesce(p_offset,0),0)
  )
  select nm, folder from g;
$$;

grant select, insert, update, delete on panel_storage_objects to anon, authenticated, service_role;
grant execute on function panel_storage_delete(text, text[]) to anon, authenticated, service_role;
grant execute on function panel_storage_list(text, text, int, int) to anon, authenticated, service_role;

notify pgrst, 'reload schema';
