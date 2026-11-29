-- 0008: remember how each attendance event was evaluated by the loyalty engine.
--
-- Without this, ineligible events (e.g. attended before enrolment) have no ledger row and
-- would be re-selected by every batch run, starving newer eligible events. An evaluation is
-- re-run only if the attendance record changes afterwards (event_version < updated_at),
-- e.g. an unverified check-in later becomes verified.
create table loyalty_event_evaluations (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  attendance_event_id uuid not null unique references attendance_events(id) on delete cascade,
  outcome text not null check (outcome in ('awarded', 'duplicate', 'ineligible', 'not_enrolled', 'no_program', 'not_found')),
  reasons text[] not null default '{}',
  event_version timestamptz not null,
  evaluated_at timestamptz not null default now()
);
create index loyalty_event_evaluations_org_idx on loyalty_event_evaluations (organization_id, evaluated_at desc);
call app.secure_table('loyalty_event_evaluations');
