-- 0006: integration connections, durable sync/job infrastructure, wallet passes.

create table integration_connections (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  provider text not null check (provider in
    ('arketa', 'csv', 'mock', 'resend', 'twilio', 'apple_wallet', 'google_wallet')),
  -- mock = fixtures only. live = real credentials. A mock row is never presented as live.
  mode text not null default 'mock' check (mode in ('mock', 'live')),
  status text not null default 'demo' check (status in ('connected', 'disabled', 'error', 'demo')),
  -- AES-256-GCM encrypted JSON (see lib/security/crypto). Never selectable by end users.
  config_encrypted text,
  last_health_at timestamptz,
  health jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, provider)
);
create trigger integration_connections_touch before update on integration_connections
  for each row execute function app.touch_updated_at();

create table sync_jobs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  connection_id uuid references integration_connections(id) on delete set null,
  job_type text not null,
  status text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed', 'dead')),
  attempt int not null default 1,
  correlation_id text not null,
  started_at timestamptz,
  finished_at timestamptz,
  stats jsonb not null default '{}'::jsonb,
  error text,
  created_at timestamptz not null default now()
);
create index sync_jobs_org_idx on sync_jobs (organization_id, created_at desc);

create table sync_checkpoints (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  connection_id uuid references integration_connections(id) on delete cascade,
  resource text not null,
  cursor text,
  last_synced_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (organization_id, connection_id, resource)
);

create table failed_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  source text not null,
  event_type text not null,
  -- Payloads can hold personal data: kept minimal and purged by retention policy.
  payload jsonb not null default '{}'::jsonb,
  error text not null,
  attempts int not null default 1,
  status text not null default 'pending' check (status in ('pending', 'retried', 'dead', 'resolved')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create index failed_events_org_idx on failed_events (organization_id, status);

-- Generic durable queue. organization_id nullable only for platform-level jobs.
create table scheduled_jobs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid references organizations(id) on delete cascade,
  job_type text not null,
  -- One logical execution per key: re-enqueueing the same key is a no-op.
  idempotency_key text not null unique,
  status text not null default 'queued'
    check (status in ('queued', 'running', 'succeeded', 'failed', 'dead')),
  payload jsonb not null default '{}'::jsonb,
  run_at timestamptz not null default now(),
  attempts int not null default 0,
  max_attempts int not null default 5,
  -- Lease: a crashed worker's job becomes claimable again once locked_until passes.
  locked_by text,
  locked_until timestamptz,
  correlation_id text,
  started_at timestamptz,
  finished_at timestamptz,
  duration_ms int,
  last_error text,
  result jsonb,
  created_at timestamptz not null default now()
);
create index scheduled_jobs_claim_idx on scheduled_jobs (status, run_at);
create index scheduled_jobs_org_idx on scheduled_jobs (organization_id, created_at desc);

create table wallet_passes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  member_id uuid not null references members(id) on delete cascade,
  platform text not null check (platform in ('apple', 'google')),
  serial_number text not null unique,
  -- Only a hash of the pass authentication token is stored.
  auth_token_hash text not null,
  -- preview = rendered for design review, NOT a functional wallet pass.
  status text not null default 'preview' check (status in ('preview', 'active', 'voided')),
  pass_version int not null default 1,
  last_content_hash text,
  last_updated_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (organization_id, member_id, platform)
);

create table wallet_devices (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  pass_id uuid not null references wallet_passes(id) on delete cascade,
  device_library_id text not null,
  push_token text not null,
  registered_at timestamptz not null default now(),
  unique (pass_id, device_library_id)
);

call app.secure_table('integration_connections', read_roles => array['owner','org_admin']);
-- Defence in depth: end-user roles can never read the encrypted credential blob.
revoke select on integration_connections from authenticated;
grant select (id, organization_id, provider, mode, status, last_health_at, health, created_at, updated_at)
  on integration_connections to authenticated;

call app.secure_table('sync_jobs', read_roles => array['owner','org_admin','studio_manager']);
call app.secure_table('sync_checkpoints', read_roles => array['owner','org_admin']);
call app.secure_table('failed_events', read_roles => array['owner','org_admin']);
call app.secure_table('scheduled_jobs', read_roles => array['owner','org_admin','studio_manager']);
call app.secure_table('wallet_passes', member_col => 'member_id');
call app.secure_table('wallet_devices', read_roles => array['owner','org_admin']);
revoke select on wallet_passes from authenticated;
grant select (id, organization_id, member_id, platform, serial_number, status, pass_version, last_updated_at, created_at)
  on wallet_passes to authenticated;
