-- Local / demo / CI shim that emulates the parts of Supabase the migrations rely on.
--
-- NEVER applied to a real Supabase project: Supabase already provides the `auth`
-- schema, `auth.uid()`, and the `anon` / `authenticated` / `service_role` roles.
-- The migration runner applies this file only for non-Supabase targets
-- (embedded PGlite demo database, local Postgres, CI Postgres).

-- Roles are cluster-global, so concurrent database setups can race to create them.
-- Each creation tolerates "already exists" from either the catalog check or the race.
do $$
begin
  begin create role anon nologin; exception when duplicate_object or unique_violation then null; end;
  begin create role authenticated nologin; exception when duplicate_object or unique_violation then null; end;
  begin create role service_role nologin bypassrls; exception when duplicate_object or unique_violation then null; end;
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
