-- 0003: digital loyalty engine.
--
-- Integrity guarantees are enforced by constraints, not application code alone:
--   * loyalty_ledger is append-only (trigger) and unique per (organization_id, source_event_id)
--     -> a duplicate source event can never create a second stamp
--   * issued_rewards unique per (account, reward_rule, cycle) -> no duplicate issuance
--   * reward_redemptions unique per issued_reward -> a reward can be redeemed once only

create table loyalty_programs (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  name text not null,
  status text not null default 'draft' check (status in ('draft', 'active', 'archived')),
  -- Stamps on one card. The next card cycle starts automatically when it is full.
  cycle_length int not null default 10 check (cycle_length between 1 and 100),
  stamps_per_class int not null default 1 check (stamps_per_class between 1 and 10),
  -- Members must enrol; stamps accrue from enrolment forward by default.
  historical_credit_enabled boolean not null default false,
  historical_credit_cutoff date,
  -- Eligibility rules: {membership_types?, class_type_ids?, location_ids?, booking_channels?}
  -- An absent key means "no restriction".
  eligibility jsonb not null default '{}'::jsonb,
  -- Ceiling on combined multipliers from overlapping promotions.
  max_stamp_multiplier int not null default 2 check (max_stamp_multiplier >= 1),
  terms text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (not historical_credit_enabled or historical_credit_cutoff is not null)
);
create unique index loyalty_one_active_program on loyalty_programs (organization_id) where status = 'active';
create trigger loyalty_programs_touch before update on loyalty_programs
  for each row execute function app.touch_updated_at();

create table loyalty_accounts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  program_id uuid not null references loyalty_programs(id) on delete restrict,
  member_id uuid not null references members(id) on delete cascade,
  -- Public identifier shown on the card / encoded in the QR code. Not a secret.
  account_code text not null unique,
  status text not null default 'active' check (status in ('active', 'suspended', 'closed')),
  enrolled_at timestamptz not null default now(),
  -- Cached from the ledger inside the same transaction; reconcile_loyalty verifies it.
  lifetime_stamps int not null default 0 check (lifetime_stamps >= 0),
  last_earned_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (program_id, member_id)
);
create index loyalty_accounts_org_idx on loyalty_accounts (organization_id);
create index loyalty_accounts_member_idx on loyalty_accounts (member_id);
create trigger loyalty_accounts_touch before update on loyalty_accounts
  for each row execute function app.touch_updated_at();

create table reward_rules (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  program_id uuid not null references loyalty_programs(id) on delete cascade,
  name text not null,
  description text,
  reward_type text not null check (reward_type in
    ('grip_socks', 'merchandise', 'guest_pass', 'complimentary_class', 'retail_discount', 'custom_experience', 'custom')),
  -- Position within a card cycle (e.g. 5 and 10 on a ten-stamp card).
  milestone_stamps int not null check (milestone_stamps >= 1),
  repeat_each_cycle boolean not null default true,
  -- NULL = every studio. Otherwise only redeemable at the listed studios.
  applicable_location_ids uuid[],
  fulfillment_cost_cents int not null default 0 check (fulfillment_cost_cents >= 0),
  retail_value_cents int not null default 0 check (retail_value_cents >= 0),
  expiration_days int check (expiration_days > 0),
  inventory_remaining int check (inventory_remaining >= 0),   -- NULL = unlimited
  -- Class/package rewards need a staff task: we never claim an Arketa credit was delivered.
  requires_staff_fulfillment boolean not null default false,
  eligibility jsonb not null default '{}'::jsonb,
  terms text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index reward_rules_program_idx on reward_rules (program_id);
create trigger reward_rules_touch before update on reward_rules
  for each row execute function app.touch_updated_at();

create table promotions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  name text not null,
  status text not null default 'draft' check (status in ('draft', 'active', 'ended', 'canceled')),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  -- {class_ids?, class_type_ids?, location_ids?} absent key = no restriction
  class_selector jsonb not null default '{}'::jsonb,
  member_eligibility jsonb not null default '{}'::jsonb,
  -- reservation_after_start: only reservations made after starts_at qualify (default).
  -- any_booking: members already booked at start may also qualify (admin opt-in).
  min_action text not null default 'reservation_after_start'
    check (min_action in ('reservation_after_start', 'any_booking')),
  multiplier int not null default 2 check (multiplier between 2 and 10),
  max_bonus_stamps_per_member int check (max_bonus_stamps_per_member > 0),
  max_bonus_stamps_total int check (max_bonus_stamps_total > 0),
  terms text not null,
  campaign_id uuid,   -- FK added in 0004
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at > starts_at)
);
create index promotions_org_idx on promotions (organization_id, starts_at);
create trigger promotions_touch before update on promotions
  for each row execute function app.touch_updated_at();

-- Records exactly which promotion terms applied when the member booked.
create table promotion_enrollments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  promotion_id uuid not null references promotions(id) on delete cascade,
  member_id uuid not null references members(id) on delete cascade,
  class_id uuid not null references classes(id) on delete cascade,
  reservation_id uuid references reservations(id) on delete set null,
  enrolled_at timestamptz not null default now(),
  terms_snapshot jsonb not null,
  unique (promotion_id, member_id, class_id)
);
create index promotion_enrollments_member_idx on promotion_enrollments (member_id);

create table loyalty_ledger (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  account_id uuid not null references loyalty_accounts(id) on delete restrict,
  member_id uuid not null references members(id) on delete restrict,
  entry_type text not null check (entry_type in ('earn', 'bonus', 'historical_credit', 'adjustment', 'reversal')),
  stamps int not null check (stamps <> 0),
  -- Idempotency key, e.g. 'attendance:<attendance_event_id>' or 'bonus:<event>:<promotion>'.
  source_event_id text not null,
  attendance_event_id uuid references attendance_events(id) on delete restrict,
  class_id uuid references classes(id) on delete restrict,
  promotion_id uuid references promotions(id) on delete restrict,
  reverses_entry_id uuid references loyalty_ledger(id) on delete restrict,
  lifetime_after int not null check (lifetime_after >= 0),
  reason text,
  created_by uuid,
  created_at timestamptz not null default now(),
  unique (organization_id, source_event_id),
  check ((entry_type = 'reversal') = (reverses_entry_id is not null)),
  check (entry_type in ('adjustment', 'reversal') or stamps > 0)
);
create index loyalty_ledger_account_idx on loyalty_ledger (account_id, created_at);
create index loyalty_ledger_org_created_idx on loyalty_ledger (organization_id, created_at desc);
-- A given entry can be compensated at most once.
create unique index loyalty_ledger_one_reversal on loyalty_ledger (reverses_entry_id) where reverses_entry_id is not null;
create trigger loyalty_ledger_append_only before update or delete on loyalty_ledger
  for each row execute function app.forbid_mutation();

create table issued_rewards (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  account_id uuid not null references loyalty_accounts(id) on delete restrict,
  member_id uuid not null references members(id) on delete restrict,
  reward_rule_id uuid not null references reward_rules(id) on delete restrict,
  cycle_number int not null check (cycle_number >= 1),
  status text not null default 'available'
    check (status in ('available', 'redeemed', 'expired', 'voided')),
  issued_at timestamptz not null default now(),
  expires_at timestamptz,
  -- Short human-enterable code for manual validation; the signed QR token embeds the id.
  redemption_code text not null unique,
  fulfillment_cost_cents int not null default 0,
  retail_value_cents int not null default 0,
  void_reason text,
  updated_at timestamptz not null default now(),
  unique (account_id, reward_rule_id, cycle_number)
);
create index issued_rewards_member_idx on issued_rewards (member_id, status);
create index issued_rewards_org_status_idx on issued_rewards (organization_id, status);
create trigger issued_rewards_touch before update on issued_rewards
  for each row execute function app.touch_updated_at();

create table reward_redemptions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  issued_reward_id uuid not null unique references issued_rewards(id) on delete restrict,
  member_id uuid not null references members(id) on delete restrict,
  reward_rule_id uuid not null references reward_rules(id) on delete restrict,
  location_id uuid not null references locations(id) on delete restrict,
  staff_user_id uuid not null references staff_users(id) on delete restrict,
  method text not null check (method in ('qr', 'code', 'manual')),
  redeemed_at timestamptz not null default now(),
  fulfillment_cost_cents int not null default 0,
  notes text
);
create index reward_redemptions_org_idx on reward_redemptions (organization_id, redeemed_at desc);

create table fulfillment_tasks (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  issued_reward_id uuid not null references issued_rewards(id) on delete cascade,
  member_id uuid not null references members(id) on delete cascade,
  task_type text not null check (task_type in ('grant_class_credit', 'grant_guest_pass', 'other')),
  status text not null default 'open' check (status in ('open', 'done', 'canceled')),
  instructions text not null,
  completed_by uuid references staff_users(id),
  completed_at timestamptz,
  created_at timestamptz not null default now()
);
create index fulfillment_tasks_org_status_idx on fulfillment_tasks (organization_id, status);

create table staff_adjustments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  account_id uuid not null references loyalty_accounts(id) on delete restrict,
  member_id uuid not null references members(id) on delete restrict,
  staff_user_id uuid not null references staff_users(id) on delete restrict,
  stamps_delta int not null check (stamps_delta <> 0),
  reason text not null check (length(trim(reason)) >= 3),
  ledger_entry_id uuid references loyalty_ledger(id) on delete restrict,
  created_at timestamptz not null default now()
);
create index staff_adjustments_account_idx on staff_adjustments (account_id);

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
call app.secure_table('loyalty_programs', array['owner','org_admin']);
call app.secure_table('reward_rules', array['owner','org_admin']);
call app.secure_table('promotions', array['owner','org_admin']);
call app.secure_table('promotion_enrollments', member_col => 'member_id');
call app.secure_table('loyalty_accounts', member_col => 'member_id');
call app.secure_table('loyalty_ledger', member_col => 'member_id');
call app.secure_table('issued_rewards', array['owner','org_admin','studio_manager','front_desk'], member_col => 'member_id');
call app.secure_table('fulfillment_tasks', array['owner','org_admin','studio_manager','front_desk']);
call app.secure_table('staff_adjustments', array['owner','org_admin','studio_manager']);

-- Members read the program catalogue of their own organization.
create policy member_catalogue on loyalty_programs for select to authenticated
  using (organization_id = (select app.actor_member_org()));
create policy member_catalogue on reward_rules for select to authenticated
  using (organization_id = (select app.actor_member_org()));
create policy member_catalogue on promotions for select to authenticated
  using (organization_id = (select app.actor_member_org()) and status = 'active');

-- Redemptions: staff may insert only as themselves; rows can never be altered.
alter table reward_redemptions enable row level security;
revoke all on reward_redemptions from anon, authenticated;
grant select, insert on reward_redemptions to authenticated;
create policy redemption_select on reward_redemptions for select to authenticated
  using (organization_id in (select app.staff_orgs(array['owner','org_admin','studio_manager','front_desk','analyst'])) or member_id = (select app.actor_member_id()));
create policy redemption_insert on reward_redemptions for insert to authenticated
  with check (organization_id in (select app.staff_orgs(array['owner','org_admin','studio_manager','front_desk']))
              and staff_user_id = (select app.actor_user_id())
              and location_id in (select app.staff_location_ids()));

-- Manual staff corrections post compensating ledger entries (still append-only).
create policy ledger_staff_adjust on loyalty_ledger for insert to authenticated
  with check (entry_type in ('adjustment', 'reversal')
              and organization_id in (select app.staff_orgs(array['owner','org_admin','studio_manager'])));
grant insert on loyalty_ledger to authenticated;
