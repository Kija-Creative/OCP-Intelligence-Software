-- 0010: least-privilege reads. The default staff read set (all five staff roles) is too broad
-- for sensitive tables. Front desk staff exist to validate and redeem rewards: they keep
-- member lookup and reward tables but cannot read campaigns, risk scores, consent records,
-- purchases or experiment data. app.secure_table is idempotent (it rebuilds the staff policies).

call app.secure_table('campaigns', array['owner','org_admin','studio_manager'], array['owner','org_admin','studio_manager','analyst']);
call app.secure_table('campaign_rules', array['owner','org_admin','studio_manager'], array['owner','org_admin','studio_manager','analyst']);
call app.secure_table('campaign_recipients', array['owner','org_admin','studio_manager'], array['owner','org_admin','studio_manager','analyst']);
call app.secure_table('notifications', '{}', array['owner','org_admin','studio_manager','analyst'], member_col => 'member_id');
call app.secure_table('communication_preferences', array['owner','org_admin','studio_manager'], array['owner','org_admin','studio_manager'], member_col => 'member_id');
call app.secure_table('member_attendance_profiles', '{}', array['owner','org_admin','studio_manager','analyst']);
call app.secure_table('member_risk_snapshots', '{}', array['owner','org_admin','studio_manager','analyst']);
call app.secure_table('experiment_assignments', '{}', array['owner','org_admin','studio_manager','analyst']);
call app.secure_table('class_occupancy_snapshots', '{}', array['owner','org_admin','studio_manager','analyst'], location_col => 'location_id');
call app.secure_table('loyalty_event_evaluations', '{}', array['owner','org_admin','studio_manager']);
call app.secure_table('staff_adjustments', array['owner','org_admin','studio_manager'], array['owner','org_admin','studio_manager','analyst']);
call app.secure_table('purchase_records', '{}', array['owner','org_admin','studio_manager','analyst'], member_col => 'member_id');
call app.secure_table('membership_snapshots', '{}', array['owner','org_admin','studio_manager','analyst'], member_col => 'member_id');

-- secure_table rebuilt these tables' policies from scratch: restore the member self-service
-- write path on communication_preferences that migration 0004 added on top.
grant insert, update on communication_preferences to authenticated;
drop policy if exists member_manage_own on communication_preferences;
create policy member_manage_own on communication_preferences for all to authenticated
  using (member_id = (select app.actor_member_id()))
  with check (member_id = (select app.actor_member_id()) and organization_id = (select app.actor_member_org()));
