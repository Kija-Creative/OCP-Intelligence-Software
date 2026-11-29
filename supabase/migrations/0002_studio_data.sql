-- 0002: studio data mirrored from the booking system (Arketa is authoritative).
-- These tables are written only by sync jobs / import providers (trusted context).

create table members (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  source text not null default 'arketa',
  external_id text not null,
  first_name text not null,
  last_name text not null default '',
  email text,
  phone text,
  preferred_location_id uuid references locations(id) on delete set null,
  joined_at timestamptz,
  status text not null default 'active' check (status in ('active', 'inactive', 'prospect')),
  -- Administrative exclusion from automated outreach (never deletes data).
  excluded boolean not null default false,
  exclusion_reason text,
  is_demo boolean not null default false,
  -- Optional link to a Supabase auth user. Members normally use secure links instead.
  auth_user_id uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, source, external_id)
);
create index members_org_idx on members (organization_id);
create index members_org_email_idx on members (organization_id, lower(email));
create trigger members_touch before update on members
  for each row execute function app.touch_updated_at();

create table instructors (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  source text not null default 'arketa',
  external_id text not null,
  name text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (organization_id, source, external_id)
);
create index instructors_org_idx on instructors (organization_id);

create table class_types (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  source text not null default 'arketa',
  external_id text not null,
  name text not null,
  category text not null default 'reformer',
  is_reformer boolean not null default true,
  default_capacity int check (default_capacity > 0),
  created_at timestamptz not null default now(),
  unique (organization_id, source, external_id)
);
create index class_types_org_idx on class_types (organization_id);

create table rooms (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  location_id uuid not null references locations(id) on delete cascade,
  source text not null default 'arketa',
  external_id text not null,
  name text not null,
  capacity int check (capacity > 0),
  unique (organization_id, source, external_id)
);
create index rooms_org_idx on rooms (organization_id);

create table classes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  source text not null default 'arketa',
  external_id text not null,
  location_id uuid not null references locations(id) on delete cascade,
  room_id uuid references rooms(id) on delete set null,
  class_type_id uuid references class_types(id) on delete set null,
  instructor_id uuid references instructors(id) on delete set null,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  -- capacity: total spots. bookable_capacity: spots actually offered online
  -- (e.g. excludes held/blocked reformers). Occupancy uses bookable_capacity.
  capacity int not null check (capacity >= 0),
  bookable_capacity int not null check (bookable_capacity >= 0),
  waitlist_count int not null default 0 check (waitlist_count >= 0),
  status text not null default 'scheduled' check (status in ('scheduled', 'canceled', 'completed')),
  booking_url text,         -- only a URL that was verified; never fabricated
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at > starts_at),
  check (bookable_capacity <= capacity),
  unique (organization_id, source, external_id)
);
create index classes_org_start_idx on classes (organization_id, starts_at);
create index classes_loc_start_idx on classes (location_id, starts_at);
create trigger classes_touch before update on classes
  for each row execute function app.touch_updated_at();

create table reservations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  source text not null default 'arketa',
  external_id text not null,
  class_id uuid not null references classes(id) on delete cascade,
  member_id uuid not null references members(id) on delete cascade,
  location_id uuid not null references locations(id) on delete cascade,
  -- Booking state only. Attendance lives in attendance_events.
  status text not null check (status in ('confirmed', 'canceled', 'late_canceled', 'waitlisted')),
  booked_at timestamptz not null,
  canceled_at timestamptz,
  booking_channel text not null default 'unknown',
  payment_type text not null default 'unknown'
    check (payment_type in ('unlimited', 'class_pack', 'intro_offer', 'drop_in', 'other', 'unknown')),
  updated_at timestamptz not null default now(),
  unique (organization_id, source, external_id),
  unique (class_id, member_id)
);
create index reservations_org_class_idx on reservations (organization_id, class_id);
create index reservations_member_idx on reservations (member_id, booked_at desc);
create trigger reservations_touch before update on reservations
  for each row execute function app.touch_updated_at();

create table attendance_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  source text not null default 'arketa',
  external_id text not null,
  reservation_id uuid references reservations(id) on delete set null,
  class_id uuid not null references classes(id) on delete cascade,
  member_id uuid not null references members(id) on delete cascade,
  location_id uuid not null references locations(id) on delete cascade,
  status text not null check (status in ('checked_in', 'no_show')),
  occurred_at timestamptz not null,
  -- verified = confirmed by the studio system (check-in/attendance report), not inferred.
  verified boolean not null default false,
  updated_at timestamptz not null default now(),
  unique (organization_id, source, external_id)
);
create index attendance_org_member_idx on attendance_events (organization_id, member_id, occurred_at desc);
create index attendance_class_idx on attendance_events (class_id);
create trigger attendance_touch before update on attendance_events
  for each row execute function app.touch_updated_at();

create table membership_snapshots (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  member_id uuid not null references members(id) on delete cascade,
  source text not null default 'arketa',
  external_id text not null,
  membership_type text not null
    check (membership_type in ('unlimited', 'class_pack', 'intro_offer', 'drop_in', 'none', 'other')),
  plan_name text,
  status text not null check (status in ('active', 'frozen', 'canceled', 'expired', 'none')),
  started_at timestamptz,
  ends_at timestamptz,
  credits_remaining int check (credits_remaining >= 0),  -- NULL = unknown / not applicable
  price_cents int check (price_cents >= 0),
  as_of timestamptz not null default now(),
  unique (organization_id, source, external_id)
);
create index membership_snapshots_member_idx on membership_snapshots (member_id, as_of desc);

create table purchase_records (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  source text not null default 'arketa',
  external_id text not null,
  member_id uuid references members(id) on delete set null,
  location_id uuid references locations(id) on delete set null,
  purchased_at timestamptz not null,
  kind text not null
    check (kind in ('drop_in', 'class_pack', 'intro_offer', 'membership', 'retail', 'gift_card', 'other')),
  description text,
  amount_cents int not null check (amount_cents >= 0),
  refunded_cents int not null default 0 check (refunded_cents >= 0),
  class_credits int check (class_credits >= 0),
  unique (organization_id, source, external_id)
);
create index purchase_records_member_idx on purchase_records (member_id, purchased_at desc);
create index purchase_records_org_idx on purchase_records (organization_id, purchased_at desc);

-- Current membership per member, derived from the newest snapshot.
create view current_memberships with (security_invoker = true) as
  select distinct on (member_id) *
  from membership_snapshots
  order by member_id, as_of desc, id;

-- ---------------------------------------------------------------------------
-- RLS. Studio data is written only by the trusted sync context. Staff read it;
-- members read only their own reservations and attendance.
-- ---------------------------------------------------------------------------
call app.secure_table('members', array['owner','org_admin','studio_manager'], member_col => 'id');
call app.secure_table('instructors');
call app.secure_table('class_types');
call app.secure_table('rooms');
call app.secure_table('classes', location_col => 'location_id');
call app.secure_table('reservations', member_col => 'member_id', location_col => 'location_id');
call app.secure_table('attendance_events', member_col => 'member_id', location_col => 'location_id');
call app.secure_table('membership_snapshots', member_col => 'member_id');
call app.secure_table('purchase_records', member_col => 'member_id');

-- Members need the public class catalogue for recommendations and booking links.
create policy member_catalogue on classes for select to authenticated
  using (organization_id = (select app.actor_member_org()));
create policy member_catalogue on class_types for select to authenticated
  using (organization_id = (select app.actor_member_org()));
create policy member_catalogue on instructors for select to authenticated
  using (organization_id = (select app.actor_member_org()));
