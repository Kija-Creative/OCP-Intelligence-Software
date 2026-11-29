-- 0005: derived intelligence — attendance profiles, risk, occupancy, attribution.
-- Written only by trusted jobs. Every figure must be reproducible from source tables.

create table member_attendance_profiles (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  member_id uuid not null references members(id) on delete cascade,
  as_of date not null,
  attended_28d int not null default 0,
  attended_56d int not null default 0,
  -- Classes per week over the member's own established window.
  weekly_cadence numeric(6,2) not null default 0,
  typical_interval_days numeric(6,2),
  last_attended_at timestamptz,
  first_attended_at timestamptz,
  cancellations_28d int not null default 0,
  upcoming_bookings int not null default 0,
  preferred_location_id uuid references locations(id) on delete set null,
  preferred_instructor_ids uuid[] not null default '{}',
  preferred_hours int[] not null default '{}',
  preferred_weekdays int[] not null default '{}',
  total_attended int not null default 0,
  unique (organization_id, member_id, as_of)
);
create index member_attendance_profiles_org_idx on member_attendance_profiles (organization_id, as_of);

create table member_risk_snapshots (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  member_id uuid not null references members(id) on delete cascade,
  as_of date not null,
  score int not null check (score between 0 and 100),
  classification text not null check (classification in
    ('healthy', 'declining', 'at_risk', 'inactive', 'insufficient_history')),
  -- Human-readable factor breakdown. The score is explainable, never opaque.
  factors jsonb not null default '[]'::jsonb,
  days_since_last_attendance int,
  config_version int not null default 1,
  created_at timestamptz not null default now(),
  unique (organization_id, member_id, as_of)
);
create index member_risk_org_idx on member_risk_snapshots (organization_id, as_of, classification);

create table class_occupancy_snapshots (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  class_id uuid not null references classes(id) on delete cascade,
  location_id uuid not null references locations(id) on delete cascade,
  kind text not null check (kind in ('reserved', 'attended')),
  snapshot_at timestamptz not null default now(),
  bookable_capacity int not null,
  confirmed int not null,
  waitlisted int not null default 0,
  canceled int not null default 0,
  fill_pct numeric(5,2) not null,
  hours_before_start numeric(7,2),
  unique (class_id, kind, snapshot_at)
);
create index class_occupancy_org_idx on class_occupancy_snapshots (organization_id, snapshot_at desc);

create table experiment_assignments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  campaign_id uuid not null references campaigns(id) on delete cascade,
  member_id uuid not null references members(id) on delete cascade,
  arm text not null check (arm in ('treatment', 'holdout')),
  seed text not null,
  assigned_at timestamptz not null default now(),
  unique (campaign_id, member_id)
);

create table revenue_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  member_id uuid references members(id) on delete set null,
  campaign_id uuid references campaigns(id) on delete set null,
  event_type text not null check (event_type in (
    'paid_drop_in', 'class_pack_purchase', 'class_pack_redemption', 'unlimited_attendance',
    'membership_purchase', 'membership_reactivation', 'membership_retained',
    'reward_fulfillment_cost', 'communication_cost')),
  -- Signed: revenue positive, costs negative.
  amount_cents int not null,
  occurred_at timestamptz not null,
  -- direct: observed purchase after exposure; estimated: modelled; unattributed: no link.
  attribution text not null default 'unattributed' check (attribution in ('direct', 'estimated', 'unattributed')),
  source_ref text,
  created_at timestamptz not null default now(),
  unique (organization_id, event_type, source_ref)
);
create index revenue_events_org_idx on revenue_events (organization_id, occurred_at desc);

create table campaign_attribution (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  campaign_id uuid not null references campaigns(id) on delete cascade,
  recipient_id uuid references campaign_recipients(id) on delete set null,
  member_id uuid not null references members(id) on delete cascade,
  event_type text not null check (event_type in ('exposure', 'booking', 'attendance', 'purchase')),
  event_ref text not null,
  occurred_at timestamptz not null,
  attribution text not null check (attribution in ('direct', 'estimated', 'unattributed')),
  revenue_event_id uuid references revenue_events(id) on delete set null,
  unique (campaign_id, member_id, event_type, event_ref)
);
create index campaign_attribution_campaign_idx on campaign_attribution (campaign_id, event_type);

call app.secure_table('member_attendance_profiles');
call app.secure_table('member_risk_snapshots');
call app.secure_table('class_occupancy_snapshots', location_col => 'location_id');
call app.secure_table('experiment_assignments');
call app.secure_table('revenue_events', read_roles => array['owner','org_admin','studio_manager','analyst']);
call app.secure_table('campaign_attribution', read_roles => array['owner','org_admin','studio_manager','analyst']);
