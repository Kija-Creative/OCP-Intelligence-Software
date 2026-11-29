-- Local / demo / CI shim that emulates the parts of Supabase the migrations rely on.
--
-- NEVER applied to a real Supabase project: Supabase already provides the `auth`
-- schema, `auth.uid()`, and the `anon` / `authenticated` / `service_role` roles.
-- The migration runner applies this file only for non-Supabase targets
-- (embedded PGlite demo database, local Postgres, CI Postgres).

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin bypassrls;
  end if;
end
$$;

create schema if not exists auth;

create table if not exists auth.users (
  id uuid primary key default gen_random_uuid(),
  email text unique,
  created_at timestamptz not null default now()
);

-- Mirrors Supabase: the user id comes from the verified JWT claims.
create or replace function auth.uid() returns uuid
language sql stable as
$$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

grant usage on schema auth to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
