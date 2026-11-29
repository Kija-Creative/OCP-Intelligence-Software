-- 0001: multi-tenant core, staff access model, audit trail, RLS helper functions.
--
-- Conventions (see DATABASE.md):
--   * every tenant-owned row carries organization_id (NOT NULL, FK, indexed)
--   * timestamps are timestamptz (UTC); local display zone lives in organization_settings
--   * money is integer cents; loyalty stamps are integers
--   * external records are unique per (organization_id, source, external_id)
--   * authorization is enforced in the app AND by RLS policies keyed on app.actor_*()

create schema if not exists app;

-- ---------------------------------------------------------------------------
-- Actor context. The server sets app.user_id / app.member_id with set_config(...,
-- is_local := true) inside a transaction, then `SET LOCAL ROLE authenticated`, so
-- RLS applies to every request. Direct PostgREST callers fall back to auth.uid().
-- ---------------------------------------------------------------------------
create or replace function app.actor_user_id() returns uuid
language sql stable as
$$ select coalesce(nullif(current_setting('app.user_id', true), '')::uuid, auth.uid()) $$;

create or replace function app.actor_member_id() returns uuid
language sql stable as
$$ select nullif(current_setting('app.member_id', true), '')::uuid $$;

create or replace function app.touch_updated_at() returns trigger
language plpgsql as
$$ begin new.updated_at = now(); return new; end $$;

create or replace function app.forbid_mutation() returns trigger
language plpgsql as
$$ begin
  raise exception '% is append-only; record a compensating entry instead', tg_table_name
    using errcode = 'restrict_violation';
end $$;

-- ---------------------------------------------------------------------------
-- Organizations
-- ---------------------------------------------------------------------------
create table organizations (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name text not null,
  status text not null default 'active' check (status in ('active', 'suspended')),
  is_demo boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger organizations_touch before update on organizations
  for each row execute function app.touch_updated_at();

create table organization_settings (
  organization_id uuid primary key references organizations(id) on delete cascade,
  timezone text not null default 'America/Chicago',
  currency text not null default 'USD' check (currency ~ '^[A-Z]{3}$'),
  -- Brand identity used by the member portal, messages and wallet passes.
  branding jsonb not null default '{}'::jsonb,
  -- Tunable engine configuration. Every threshold in the spec is configurable here.
  retention_config jsonb not null default '{}'::jsonb,
  occupancy_config jsonb not null default '{}'::jsonb,
  messaging_config jsonb not null default '{}'::jsonb,
  cost_config jsonb not null default '{}'::jsonb,
  -- Hard safety switch: no promotional message leaves the system unless true.
  promotional_sending_enabled boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger organization_settings_touch before update on organization_settings
  for each row execute function app.touch_updated_at();

create table locations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  source text not null default 'arketa',
  external_id text not null,
  name text not null,
  slug text not null,
  address jsonb not null default '{}'::jsonb,
  timezone text,
  schedule_url text,        -- verified public schedule page; never an invented deep link
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, source, external_id),
  unique (organization_id, slug)
);
create index locations_org_idx on locations (organization_id);
create trigger locations_touch before update on locations
  for each row execute function app.touch_updated_at();

-- ---------------------------------------------------------------------------
-- Staff identity and roles
-- ---------------------------------------------------------------------------
create table staff_roles (
  role text primary key,
  rank int not null,
  description text not null,
  permissions text[] not null default '{}'
);

create table staff_users (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null,
  full_name text not null,
  is_demo boolean not null default false,
  created_at timestamptz not null default now()
);

create table organization_memberships (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  user_id uuid not null references staff_users(id) on delete cascade,
  role text not null references staff_roles(role) check (role <> 'member'),
  -- Studios this person may access. owner/org_admin/analyst see all studios;
  -- studio_manager and front_desk are restricted to this list.
  location_ids uuid[] not null default '{}',
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (organization_id, user_id)
);
create index organization_memberships_user_idx on organization_memberships (user_id) where is_active;

-- ---------------------------------------------------------------------------
-- Audit log (append-only)
-- ---------------------------------------------------------------------------
create table audit_logs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  actor_type text not null check (actor_type in ('staff', 'member', 'system')),
  actor_user_id uuid,
  actor_member_id uuid,
  action text not null,
  entity_type text,
  entity_id text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index audit_logs_org_created_idx on audit_logs (organization_id, created_at desc);
create trigger audit_logs_append_only before update or delete on audit_logs
  for each row execute function app.forbid_mutation();

-- ---------------------------------------------------------------------------
-- RLS helper functions. SECURITY DEFINER so policies on organization_memberships
-- cannot recurse into themselves. search_path pinned to prevent hijacking.
-- ---------------------------------------------------------------------------
create or replace function app.org_role(org uuid) returns text
language sql stable security definer set search_path = public, app as
$$ select m.role from organization_memberships m
   where m.organization_id = org and m.user_id = app.actor_user_id() and m.is_active
   limit 1 $$;

create or replace function app.is_staff(org uuid) returns boolean
language sql stable security definer set search_path = public, app as
$$ select app.org_role(org) is not null $$;

create or replace function app.has_role(org uuid, roles text[]) returns boolean
language sql stable security definer set search_path = public, app as
$$ select coalesce(app.org_role(org) = any(roles), false) $$;

create or replace function app.can_access_location(org uuid, loc uuid) returns boolean
language sql stable security definer set search_path = public, app as
$$ select exists (
     select 1 from organization_memberships m
     where m.organization_id = org and m.user_id = app.actor_user_id() and m.is_active
       and (m.role in ('owner', 'org_admin', 'analyst') or loc is null or loc = any (m.location_ids))
   ) $$;

-- plpgsql (not sql) so the body is resolved lazily: `members` is created in 0002.
-- Set-returning helpers for RLS. Policies MUST use these in uncorrelated subqueries
--   organization_id in (select app.staff_orgs(...))
-- so Postgres evaluates them once per statement and probes a hash, instead of calling a function
-- (and running a subquery) for every row. Per-row function policies made a 17k-row scan unusable.
create or replace function app.staff_orgs(roles text[]) returns setof uuid
language sql stable security definer set search_path = public, app as
$$ select m.organization_id from organization_memberships m
   where m.user_id = app.actor_user_id() and m.is_active and m.role = any (roles) $$;

create or replace function app.staff_location_ids() returns setof uuid
language sql stable security definer set search_path = public, app as
$$ select l.id from locations l
   join organization_memberships m on m.organization_id = l.organization_id
   where m.user_id = app.actor_user_id() and m.is_active
     and (m.role in ('owner', 'org_admin', 'analyst') or l.id = any (m.location_ids)) $$;

create or replace function app.actor_member_org() returns uuid
language plpgsql stable security definer set search_path = public, app as
$$ declare org uuid;
begin
  select organization_id into org from members where id = app.actor_member_id();
  return org;
end $$;

-- ---------------------------------------------------------------------------
-- Generic table hardening. Keeps every table's policy set small, uniform and
-- reviewable. write_roles = {} makes the table read-only for end users (writes
-- happen only through the trusted server/job context, which bypasses RLS).
-- ---------------------------------------------------------------------------
create or replace procedure app.secure_table(
  tbl text,
  write_roles text[] default '{}',
  read_roles text[] default array['owner','org_admin','studio_manager','front_desk','analyst'],
  member_col text default null,
  location_col text default null
) language plpgsql as
$proc$
declare
  read_expr text;
begin
  execute format('alter table %I enable row level security', tbl);
  execute format('revoke all on %I from anon, authenticated', tbl);

  read_expr := format('organization_id in (select app.staff_orgs(%L::text[]))', read_roles);
  if location_col is not null then
    read_expr := format('(%s and %I in (select app.staff_location_ids()))', read_expr, location_col);
  end if;
  if member_col is not null then
    read_expr := format('(%s or %I = (select app.actor_member_id()))', read_expr, member_col);
  end if;

  execute format('drop policy if exists staff_select on %I', tbl);
  execute format('create policy staff_select on %I for select to authenticated using (%s)', tbl, read_expr);
  execute format('grant select on %I to authenticated', tbl);

  if cardinality(write_roles) > 0 then
    execute format('drop policy if exists staff_write on %I', tbl);
    execute format(
      'create policy staff_write on %I for all to authenticated
         using (organization_id in (select app.staff_orgs(%L::text[])))
         with check (organization_id in (select app.staff_orgs(%L::text[])))', tbl, write_roles, write_roles);
    execute format('grant insert, update, delete on %I to authenticated', tbl);
  end if;
end
$proc$;

-- ---------------------------------------------------------------------------
-- Policies for the tables defined in this migration
-- ---------------------------------------------------------------------------
alter table organizations enable row level security;
revoke all on organizations from anon, authenticated;
grant select, update on organizations to authenticated;
create policy org_select on organizations for select to authenticated
  using (id in (select app.staff_orgs(array['owner','org_admin','studio_manager','front_desk','analyst'])) or id = (select app.actor_member_org()));
create policy org_update on organizations for update to authenticated
  using (id in (select app.staff_orgs(array['owner','org_admin'])))
  with check (id in (select app.staff_orgs(array['owner','org_admin'])));

call app.secure_table('organization_settings', array['owner','org_admin'],
  array['owner','org_admin','studio_manager','front_desk','analyst']);
-- Members may read brand/timezone of their own studio's organization.
create policy member_select on organization_settings for select to authenticated
  using (organization_id = (select app.actor_member_org()));

alter table locations enable row level security;
revoke all on locations from anon, authenticated;
grant select on locations to authenticated;
grant insert, update, delete on locations to authenticated;
create policy location_staff_select on locations for select to authenticated
  using (organization_id in (select app.staff_orgs(array['owner','org_admin','studio_manager','front_desk','analyst'])) and id in (select app.staff_location_ids()));
create policy location_member_select on locations for select to authenticated
  using (organization_id = (select app.actor_member_org()));
create policy location_admin_write on locations for all to authenticated
  using (organization_id in (select app.staff_orgs(array['owner','org_admin'])))
  with check (organization_id in (select app.staff_orgs(array['owner','org_admin'])));

alter table staff_roles enable row level security;
revoke all on staff_roles from anon, authenticated;
grant select on staff_roles to authenticated;
create policy roles_read on staff_roles for select to authenticated using (true);

alter table staff_users enable row level security;
revoke all on staff_users from anon, authenticated;
grant select, update on staff_users to authenticated;
create policy staff_user_select on staff_users for select to authenticated
  using (id = (select app.actor_user_id())
         or exists (select 1 from organization_memberships m
                    where m.user_id = staff_users.id and m.organization_id in (select app.staff_orgs(array['owner','org_admin','studio_manager','front_desk','analyst']))));
create policy staff_user_update_self on staff_users for update to authenticated
  using (id = (select app.actor_user_id())) with check (id = (select app.actor_user_id()));

call app.secure_table('organization_memberships', array['owner','org_admin']);

alter table audit_logs enable row level security;
revoke all on audit_logs from anon, authenticated;
grant select, insert on audit_logs to authenticated;
create policy audit_select on audit_logs for select to authenticated
  using (organization_id in (select app.staff_orgs(array['owner','org_admin','analyst'])));
create policy audit_insert on audit_logs for insert to authenticated
  with check (organization_id in (select app.staff_orgs(array['owner','org_admin','studio_manager','front_desk','analyst'])) and actor_user_id = (select app.actor_user_id()));

insert into staff_roles (role, rank, description, permissions) values
  ('owner', 100, 'Owner: full control incl. organization settings and billing',
    array['org.manage','settings.manage','staff.manage','rewards.manage','rewards.redeem','campaigns.manage','campaigns.approve','reports.view','reports.export','integrations.manage','members.view','loyalty.adjust']),
  ('org_admin', 90, 'Organization administrator',
    array['settings.manage','staff.manage','rewards.manage','rewards.redeem','campaigns.manage','campaigns.approve','reports.view','reports.export','integrations.manage','members.view','loyalty.adjust']),
  ('studio_manager', 60, 'Studio manager: assigned studios only',
    array['rewards.redeem','campaigns.manage','reports.view','members.view','loyalty.adjust']),
  ('front_desk', 40, 'Front desk: validate and redeem rewards',
    array['rewards.redeem','members.view']),
  ('analyst', 20, 'Analyst: read-only approved reports',
    array['reports.view','reports.export']),
  ('member', 10, 'Member: own rewards, profile and preferences only',
    array['self.view','self.preferences']);
