-- 0007: tenant-leading indexes. RLS policies and every service query filter on
-- organization_id; tables whose other indexes lead with a different column get one.
create index if not exists reward_rules_org_idx on reward_rules (organization_id);
create index if not exists promotion_enrollments_org_idx on promotion_enrollments (organization_id);
create index if not exists staff_adjustments_org_idx on staff_adjustments (organization_id);
create index if not exists campaign_rules_org_idx on campaign_rules (organization_id);
create index if not exists campaign_recipients_org_idx on campaign_recipients (organization_id);
create index if not exists experiment_assignments_org_idx on experiment_assignments (organization_id);
create index if not exists campaign_attribution_org_idx on campaign_attribution (organization_id);
create index if not exists wallet_devices_org_idx on wallet_devices (organization_id);
