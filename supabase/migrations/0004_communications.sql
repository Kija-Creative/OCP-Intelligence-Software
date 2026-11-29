-- 0004: campaigns, consent, suppression and the notification outbox.
--
-- Safety properties:
--   * promotional vs transactional consent are separate categories (communication_preferences)
--   * notifications carry an idempotency_key unique per organization -> no duplicate sends
--   * message bodies are NOT stored; we keep template id + version + rule version for audit

create table notification_templates (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  key text not null,
  channel text not null check (channel in ('email', 'sms', 'wallet', 'in_app')),
  kind text not null check (kind in ('promotional', 'transactional')),
  version int not null default 1 check (version >= 1),
  name text not null,
  subject text,
  body text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (organization_id, key, channel, version)
);

create table campaigns (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  name text not null,
  objective text not null check (objective in
    ('quiet_class', 'win_back', 'intro_conversion', 'referral', 'last_minute_vacancy', 'custom')),
  status text not null default 'draft' check (status in
    ('draft', 'pending_approval', 'approved', 'scheduled', 'running', 'paused', 'completed', 'canceled', 'failed')),
  location_ids uuid[] not null default '{}',
  channels text[] not null default '{email}',
  -- Trigger/segment/incentive definitions. Versioned copies live in campaign_rules.
  trigger_rule jsonb not null default '{}'::jsonb,
  segment jsonb not null default '{}'::jsonb,
  incentive jsonb not null default '{}'::jsonb,
  template_key text,
  target_class_id uuid references classes(id) on delete set null,
  promotion_id uuid references promotions(id) on delete set null,
  holdout_pct int not null default 10 check (holdout_pct between 0 and 50),
  budget_cents int check (budget_cents >= 0),
  estimated_reward_cost_cents int not null default 0,
  estimated_delivery_cost_cents int not null default 0,
  scheduled_at timestamptz,
  approved_by uuid references staff_users(id),
  approved_at timestamptz,
  stopped_reason text,
  rules_version int not null default 1,
  created_by uuid references staff_users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index campaigns_org_status_idx on campaigns (organization_id, status);
create trigger campaigns_touch before update on campaigns
  for each row execute function app.touch_updated_at();

alter table promotions add constraint promotions_campaign_fk
  foreign key (campaign_id) references campaigns(id) on delete set null;

create table campaign_rules (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  campaign_id uuid not null references campaigns(id) on delete cascade,
  version int not null,
  rules jsonb not null,
  created_by uuid references staff_users(id),
  created_at timestamptz not null default now(),
  unique (campaign_id, version)
);

create table notifications (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  member_id uuid references members(id) on delete set null,
  campaign_id uuid references campaigns(id) on delete set null,
  channel text not null check (channel in ('email', 'sms', 'wallet', 'in_app')),
  kind text not null check (kind in ('promotional', 'transactional')),
  status text not null default 'queued' check (status in
    ('queued', 'sending', 'sent', 'delivered', 'failed', 'suppressed', 'preview')),
  provider text not null default 'mock',
  provider_message_id text,
  template_key text,
  template_version int,
  rules_version int,
  -- Per-organization dedupe key, e.g. campaign:<id>:member:<id>:class:<id>:channel:<c>
  idempotency_key text not null,
  scheduled_for timestamptz not null default now(),
  sent_at timestamptz,
  attempts int not null default 0,
  error text,
  cost_cents int not null default 0,
  suppression_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, idempotency_key)
);
create index notifications_org_status_idx on notifications (organization_id, status, scheduled_for);
create index notifications_member_idx on notifications (member_id, created_at desc);
create trigger notifications_touch before update on notifications
  for each row execute function app.touch_updated_at();

create table campaign_recipients (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  campaign_id uuid not null references campaigns(id) on delete cascade,
  member_id uuid not null references members(id) on delete cascade,
  target_class_id uuid references classes(id) on delete set null,
  -- eligible: would be messaged. excluded: removed with an explained reason.
  -- holdout: eligible but randomly withheld to measure incrementality.
  status text not null check (status in
    ('eligible', 'excluded', 'holdout', 'queued', 'sent', 'failed', 'suppressed', 'converted')),
  exclusion_reason text,
  explanation jsonb not null default '{}'::jsonb,
  notification_id uuid references notifications(id) on delete set null,
  rules_version int not null default 1,
  evaluated_at timestamptz not null default now(),
  unique (campaign_id, member_id)
);
create index campaign_recipients_campaign_idx on campaign_recipients (campaign_id, status);
create index campaign_recipients_member_idx on campaign_recipients (member_id);

create table communication_preferences (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  member_id uuid not null references members(id) on delete cascade,
  channel text not null check (channel in ('email', 'sms', 'wallet', 'in_app')),
  category text not null check (category in ('promotional', 'transactional')),
  -- A booking email/phone is NOT promotional consent: default is 'unknown', which sends nothing.
  status text not null default 'unknown' check (status in ('opted_in', 'opted_out', 'unknown')),
  source text,
  consent_text_version text,
  updated_at timestamptz not null default now(),
  unique (organization_id, member_id, channel, category)
);
create index communication_preferences_member_idx on communication_preferences (member_id);

create table suppression_lists (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  channel text not null check (channel in ('email', 'sms')),
  -- sha256(lowercased address) so we can suppress without retaining extra PII.
  address_hash text not null,
  reason text not null check (reason in ('unsubscribe', 'stop', 'bounce', 'complaint', 'manual')),
  created_at timestamptz not null default now(),
  unique (organization_id, channel, address_hash)
);

create table campaign_budgets (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  month date not null check (extract(day from month) = 1),
  budget_cents int not null check (budget_cents >= 0),
  -- Administrator-approved override that lets automation exceed the budget.
  exception_cents int not null default 0 check (exception_cents >= 0),
  exception_approved_by uuid references staff_users(id),
  created_at timestamptz not null default now(),
  unique (organization_id, month)
);

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
call app.secure_table('notification_templates', array['owner','org_admin']);
call app.secure_table('campaigns', array['owner','org_admin','studio_manager']);
call app.secure_table('campaign_rules', array['owner','org_admin','studio_manager']);
call app.secure_table('campaign_recipients', array['owner','org_admin','studio_manager']);
call app.secure_table('notifications', member_col => 'member_id');
call app.secure_table('suppression_lists', array['owner','org_admin','studio_manager'],
  array['owner','org_admin','studio_manager']);
call app.secure_table('campaign_budgets', array['owner','org_admin']);
call app.secure_table('communication_preferences', array['owner','org_admin','studio_manager'], member_col => 'member_id');

-- Members manage only their own consent, and only for their own organization.
grant insert, update on communication_preferences to authenticated;
create policy member_manage_own on communication_preferences for all to authenticated
  using (member_id = (select app.actor_member_id()))
  with check (member_id = (select app.actor_member_id()) and organization_id = (select app.actor_member_org()));
