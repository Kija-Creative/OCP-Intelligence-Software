-- 0009: "current membership" must reflect what a member can actually use.
-- A member may hold several memberships at once (e.g. an expired pack AND an active
-- unlimited plan). Picking merely the newest snapshot could misclassify them as lapsed.
-- Preference: active, then frozen, then anything else; newest first within each.
create or replace view current_memberships with (security_invoker = true) as
  select distinct on (member_id) *
  from membership_snapshots
  order by member_id,
           case status when 'active' then 1 when 'frozen' then 2 else 3 end,
           as_of desc, id;

-- security_invoker view: RLS of membership_snapshots still applies to the caller; the role just needs SELECT on the view.
grant select on current_memberships to authenticated;
