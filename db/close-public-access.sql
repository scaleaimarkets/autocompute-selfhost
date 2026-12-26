-- Closes the control database to the public API roles.
--
-- `anon` is what anyone holding the public key is, and `authenticated` is what
-- anyone who signs up is. Neither may read, write or run anything here. The
-- platform's own servers use `service_role`, which keeps every right it had:
-- the whole change rolls back if it would lose one.
--
-- Safe to run again. Run it after any other file in this folder.
begin;

create temp table _before on commit drop as
  select 'r' k, c.oid, p.p from pg_class c, unnest(array['SELECT','INSERT','UPDATE','DELETE']) p(p)
   where c.relnamespace in ('public'::regnamespace, 'storage'::regnamespace) and c.relkind in ('r','p','v','m')
     and has_table_privilege('service_role', c.oid, p.p)
  union all
  select 'S', c.oid, 'USAGE' from pg_class c
   where c.relnamespace in ('public'::regnamespace, 'storage'::regnamespace) and case when c.relkind = 'S' then has_sequence_privilege('service_role', c.oid, 'USAGE') else false end
  union all
  select 'f', p.oid, 'EXECUTE' from pg_proc p
   where p.pronamespace in ('public'::regnamespace, 'storage'::regnamespace)
     and has_function_privilege('service_role', p.oid, 'EXECUTE');

revoke all on all tables    in schema public, storage from anon, authenticated, public;
revoke all on all sequences in schema public, storage from anon, authenticated, public;
revoke create on schema public from anon, authenticated, public;
revoke all on schema public, storage from anon, authenticated;

-- Functions are open to PUBLIC by default, so name the roles that keep them first.
do $$
declare f record;
begin
  for f in
    select p.oid::regprocedure sig, p.prokind from pg_proc p
     where p.pronamespace in ('public'::regnamespace, 'storage'::regnamespace)
       and not exists (select 1 from pg_depend d where d.objid = p.oid and d.classid = 'pg_proc'::regclass and d.deptype = 'e')
  loop
    execute format('grant execute on %s %s to service_role', case f.prokind when 'p' then 'procedure' else 'function' end, f.sig);
    execute format('revoke all on %s %s from public, anon, authenticated', case f.prokind when 'p' then 'procedure' else 'function' end, f.sig);
  end loop;
end $$;

-- New tables and functions start closed too.
alter default privileges in schema public revoke all on tables    from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke all on functions from anon, authenticated;
alter default privileges revoke execute on functions from public;

do $$
declare lost int; open_left int;
begin
  select count(*) into lost from _before b where not case b.k
    when 'r' then has_table_privilege('service_role', b.oid, b.p)
    when 'S' then has_sequence_privilege('service_role', b.oid, b.p)
    else has_function_privilege('service_role', b.oid, b.p) end;
  if lost > 0 then raise exception 'service_role would lose % rights; nothing was changed', lost; end if;

  select count(*) into open_left from pg_class c, unnest(array['anon','authenticated']) r(r)
   where c.relnamespace in ('public'::regnamespace, 'storage'::regnamespace) and c.relkind in ('r','p','v','m')
     and has_table_privilege(r.r, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER');
  if open_left > 0 then raise exception '% tables would still be open; nothing was changed', open_left; end if;

  select count(*) into open_left from pg_proc p, unnest(array['anon','authenticated']) r(r)
   where p.pronamespace in ('public'::regnamespace, 'storage'::regnamespace) and p.prosecdef
     and has_function_privilege(r.r, p.oid, 'EXECUTE');
  if open_left > 0 then raise exception '% privileged functions would still be open; nothing was changed', open_left; end if;
end $$;

commit;
notify pgrst, 'reload schema';
