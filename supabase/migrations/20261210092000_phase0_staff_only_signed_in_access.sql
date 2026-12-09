-- Phase 0 (studio app), gap 1: "any signed-in user changes roles" and the signup + USING (true) finding.
-- Not applied anywhere yet.
--
-- Problem: 106 policies say `to authenticated using (true)`. Anyone who can get a Supabase
-- session for this project (for example by calling auth signUp with the public key, which
-- useAuth.signUp exposes) is "authenticated" and can read and change every student, payment
-- and enrollment, and can grant themselves admin through user_roles.
--
-- Fix: every one of those policies now requires a staff member (a public.users row linked to
-- auth.uid() with an organization role: admin, manager, instructor or frontdesk).
-- Role changes (user_roles writes), settings writes and manager_student_access writes need
-- an admin, or a manager without scope_restricted (the same rule as GlobalAdminRoute in App.tsx).
-- A signed-in user may always read their own users row (useAuth needs it).
-- Only staff who can manage staff may change users.auth_id or users.scope_restricted.
--
-- Role by role after this migration:
--   admin, unscoped manager   read and write all studio tables; manage roles, settings, manager access.
--   scoped manager, instructor, frontdesk
--                             read and write all studio tables as today; cannot change roles,
--                             settings, manager access, or anyone's auth_id / scope_restricted.
--   signed-in, no staff role  nothing, except reading their own users row.
--   accounts in private.phase0_superadmins
--                             same as admin. HomePage treats "signed in with no staff record" as a
--                             superadmin today; such accounts must be listed here or they lose access.
--   anon, service_role        unchanged by this migration.
-- Storage policies (photos, class-media buckets) are not changed here; they are bucket-scoped
-- and owned by the storage schema.
--
-- Pre-apply preview (read only), to run on the target project before applying:
--   -- 1. Signed-in accounts with no staff role (they lose access unless added to private.phase0_superadmins):
--   select a.id as auth_id, a.email, u.id as user_id, u.name
--   from auth.users a left join public.users u on u.auth_id = a.id
--   where not exists (
--     select 1 from public.user_roles ur join public.roles r on r.id = ur.role_id
--     where ur.user_id = u.id and r.name in ('admin','manager','instructor','frontdesk'))
--   order by a.created_at;
--   -- 2. Staff accounts by role (they keep access):
--   select r.name, count(distinct u.id) from public.users u
--   join public.user_roles ur on ur.user_id = u.id join public.roles r on r.id = ur.role_id
--   where u.auth_id is not null group by r.name order by r.name;
--   -- 3. Open policies this migration changes (expect 106 rows):
--   select tablename, policyname, cmd from pg_policies
--   where schemaname = 'public' and 'authenticated' = any(roles) and (qual = 'true' or with_check = 'true')
--   order by 1, 2;
-- If any policy below is missing in the target project, ALTER POLICY fails and the whole
-- migration rolls back (it runs in one transaction). The final check also rolls back if any
-- `authenticated ... true` policy is left in public.

begin;

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create table if not exists private.phase0_superadmins (
  auth_id uuid primary key,
  note text not null,
  added_at timestamptz not null default now()
);
comment on table private.phase0_superadmins is
  'Signed-in accounts with no public.users staff row that must keep full access. Each row needs Manas''s line.';

create or replace function public.is_org_staff()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select auth.uid() is not null and (
    exists (
      select 1
      from public.users u
      join public.user_roles ur on ur.user_id = u.id
      join public.roles r on r.id = ur.role_id
      where u.auth_id = auth.uid()
        and r.name in ('admin', 'manager', 'instructor', 'frontdesk')
    )
    or exists (select 1 from private.phase0_superadmins s where s.auth_id = auth.uid())
  );
$$;

create or replace function public.can_manage_staff()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select auth.uid() is not null and (
    exists (
      select 1
      from public.users u
      join public.user_roles ur on ur.user_id = u.id
      join public.roles r on r.id = ur.role_id
      where u.auth_id = auth.uid()
        and (r.name = 'admin' or (r.name = 'manager' and coalesce(u.scope_restricted, false) = false))
    )
    or exists (select 1 from private.phase0_superadmins s where s.auth_id = auth.uid())
  );
$$;

revoke all on function public.is_org_staff() from public;
revoke all on function public.can_manage_staff() from public;
grant execute on function public.is_org_staff() to authenticated, anon, service_role;
grant execute on function public.can_manage_staff() to authenticated, anon, service_role;

-- Staff who cannot manage staff, and the anon key (/register inserts users), may not link a
-- login (auth_id) or lift a scope restriction. Service role (edge functions such as create-staff-auth) is not affected.
create or replace function public.guard_users_privileged_columns()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- Only API callers (browser keys) are checked; service role, migrations and the SQL editor pass.
  if coalesce(auth.role(), '') not in ('authenticated', 'anon') then
    return new;
  end if;
  if public.can_manage_staff() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.auth_id is not null or coalesce(new.scope_restricted, false) then
      raise exception 'Only an admin or unscoped manager can set auth_id or scope_restricted';
    end if;
  elsif new.auth_id is distinct from old.auth_id
     or new.scope_restricted is distinct from old.scope_restricted then
    raise exception 'Only an admin or unscoped manager can change auth_id or scope_restricted';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_users_privileged_columns on public.users;
create trigger guard_users_privileged_columns
  before insert or update on public.users
  for each row execute function public.guard_users_privileged_columns();

-- 106 policies: `authenticated ... true` becomes a staff check.
alter policy "Allow authenticated all abandoned_carts" on public.abandoned_carts using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow authenticated delete application_cases" on public.application_cases using (public.is_org_staff());
alter policy "Allow authenticated insert application_cases" on public.application_cases with check (public.is_org_staff());
alter policy "Allow authenticated read application_cases" on public.application_cases using (public.is_org_staff());
alter policy "Allow authenticated update application_cases" on public.application_cases using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow insert attendance" on public.attendance with check (public.is_org_staff());
alter policy "Allow read attendance" on public.attendance using (public.is_org_staff());
alter policy "Allow update attendance" on public.attendance using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow delete batch_sessions" on public.batch_sessions using (public.is_org_staff());
alter policy "Allow insert batch_sessions" on public.batch_sessions with check (public.is_org_staff());
alter policy "Allow read batch_sessions" on public.batch_sessions using (public.is_org_staff());
alter policy "Allow update batch_sessions" on public.batch_sessions using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow delete batches" on public.batches using (public.is_org_staff());
alter policy "Allow insert batches" on public.batches with check (public.is_org_staff());
alter policy "Allow read batches" on public.batches using (public.is_org_staff());
alter policy "Allow update batches" on public.batches using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow authenticated all cash_payment_requests" on public.cash_payment_requests using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow authenticated delete choreography_uploads" on public.choreography_uploads using (public.is_org_staff());
alter policy "Allow authenticated insert choreography_uploads" on public.choreography_uploads with check (public.is_org_staff());
alter policy "Allow authenticated read choreography_uploads" on public.choreography_uploads using (public.is_org_staff());
alter policy "Allow authenticated update choreography_uploads" on public.choreography_uploads using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow delete cycle_adjustments" on public.cycle_adjustments using (public.is_org_staff());
alter policy "Allow insert cycle_adjustments" on public.cycle_adjustments with check (public.is_org_staff());
alter policy "Allow read cycle_adjustments" on public.cycle_adjustments using (public.is_org_staff());
alter policy "Allow update cycle_adjustments" on public.cycle_adjustments using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow authenticated delete drop_in_credits" on public.drop_in_credits using (public.is_org_staff());
alter policy "Allow authenticated insert drop_in_credits" on public.drop_in_credits with check (public.is_org_staff());
alter policy "Allow authenticated read drop_in_credits" on public.drop_in_credits using (public.is_org_staff());
alter policy "Allow authenticated update drop_in_credits" on public.drop_in_credits using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow delete drop_ins" on public.drop_ins using (public.is_org_staff());
alter policy "Allow insert drop_ins" on public.drop_ins with check (public.is_org_staff());
alter policy "Allow insert dropins" on public.drop_ins with check (public.is_org_staff());
alter policy "Allow read drop_ins" on public.drop_ins using (public.is_org_staff());
alter policy "Allow read dropins" on public.drop_ins using (public.is_org_staff());
alter policy "Allow update drop_ins" on public.drop_ins using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow update dropins" on public.drop_ins using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow delete enrollment_cycles" on public.enrollment_cycles using (public.is_org_staff());
alter policy "Allow insert enrollment_cycles" on public.enrollment_cycles with check (public.is_org_staff());
alter policy "Allow read enrollment_cycles" on public.enrollment_cycles using (public.is_org_staff());
alter policy "Allow update enrollment_cycles" on public.enrollment_cycles using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow delete enrollments" on public.enrollments using (public.is_org_staff());
alter policy "Allow insert enrollments" on public.enrollments with check (public.is_org_staff());
alter policy "Allow read enrollments" on public.enrollments using (public.is_org_staff());
alter policy "Allow update enrollments" on public.enrollments using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow authenticated delete instructor_reports" on public.instructor_reports using (public.is_org_staff());
alter policy "Allow authenticated insert instructor_reports" on public.instructor_reports with check (public.is_org_staff());
alter policy "Allow authenticated read instructor_reports" on public.instructor_reports using (public.is_org_staff());
alter policy "Allow authenticated update instructor_reports" on public.instructor_reports using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow authenticated all manager_student_access" on public.manager_student_access using (public.is_org_staff()) with check (public.can_manage_staff());
alter policy "Allow authenticated insert notification_log" on public.notification_log with check (public.is_org_staff());
alter policy "Allow authenticated read notification_log" on public.notification_log using (public.is_org_staff());
alter policy "Allow read organizations" on public.organizations using (public.is_org_staff());
alter policy "Allow authenticated delete payment_allocations" on public.payment_allocations using (public.is_org_staff());
alter policy "Allow authenticated insert payment_allocations" on public.payment_allocations with check (public.is_org_staff());
alter policy "Allow authenticated read payment_allocations" on public.payment_allocations using (public.is_org_staff());
alter policy "Allow authenticated update payment_allocations" on public.payment_allocations using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow insert payments" on public.payments with check (public.is_org_staff());
alter policy "Allow read payments" on public.payments using (public.is_org_staff());
alter policy "Allow update payments" on public.payments using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow authenticated insert pending_enrollments" on public.pending_enrollments with check (public.is_org_staff());
alter policy "Allow authenticated read pending_enrollments" on public.pending_enrollments using (public.is_org_staff());
alter policy "Allow authenticated update pending_enrollments" on public.pending_enrollments using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow delete plan_cycles" on public.plan_cycles using (public.is_org_staff());
alter policy "Allow insert plan_cycles" on public.plan_cycles with check (public.is_org_staff());
alter policy "Allow read plan_cycles" on public.plan_cycles using (public.is_org_staff());
alter policy "Allow update plan_cycles" on public.plan_cycles using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow delete pricing" on public.pricing_plans using (public.is_org_staff());
alter policy "Allow insert pricing" on public.pricing_plans with check (public.is_org_staff());
alter policy "Allow read pricing" on public.pricing_plans using (public.is_org_staff());
alter policy "Allow update pricing" on public.pricing_plans using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow read roles" on public.roles using (public.is_org_staff());
alter policy "Allow delete staff" on public.staff_users using (public.is_org_staff());
alter policy "Allow insert staff" on public.staff_users with check (public.is_org_staff());
alter policy "Allow read staff" on public.staff_users using (public.is_org_staff());
alter policy "Allow update staff" on public.staff_users using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow authenticated delete student_promotions" on public.student_promotions using (public.is_org_staff());
alter policy "Allow authenticated insert student_promotions" on public.student_promotions with check (public.is_org_staff());
alter policy "Allow authenticated read student_promotions" on public.student_promotions using (public.is_org_staff());
alter policy "Allow authenticated update student_promotions" on public.student_promotions using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow delete students" on public.students using (public.is_org_staff());
alter policy "Allow insert students" on public.students with check (public.is_org_staff());
alter policy "Allow read students" on public.students using (public.is_org_staff());
alter policy "Allow update students" on public.students using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow delete studios" on public.studios using (public.is_org_staff());
alter policy "Allow insert studios" on public.studios with check (public.is_org_staff());
alter policy "Allow read studios" on public.studios using (public.is_org_staff());
alter policy "Allow update studios" on public.studios using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow delete subscription_plan_cycles" on public.subscription_plan_cycles using (public.is_org_staff());
alter policy "Allow insert subscription_plan_cycles" on public.subscription_plan_cycles with check (public.is_org_staff());
alter policy "Allow read subscription_plan_cycles" on public.subscription_plan_cycles using (public.is_org_staff());
alter policy "Allow update subscription_plan_cycles" on public.subscription_plan_cycles using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow delete subscription_plans" on public.subscription_plans using (public.is_org_staff());
alter policy "Allow insert subscription_plans" on public.subscription_plans with check (public.is_org_staff());
alter policy "Allow read subscription_plans" on public.subscription_plans using (public.is_org_staff());
alter policy "Allow update subscription_plans" on public.subscription_plans using (public.is_org_staff()) with check (public.is_org_staff());
alter policy "Allow insert settings" on public.system_settings with check (public.can_manage_staff());
alter policy "Allow read settings" on public.system_settings using (public.is_org_staff());
alter policy "Allow update settings" on public.system_settings using (public.can_manage_staff()) with check (public.can_manage_staff());
alter policy "Allow delete user_roles" on public.user_roles using (public.can_manage_staff());
alter policy "Allow insert user_roles" on public.user_roles with check (public.can_manage_staff());
alter policy "Allow read user_roles" on public.user_roles using (public.is_org_staff());
alter policy "Allow update user_roles" on public.user_roles using (public.can_manage_staff()) with check (public.can_manage_staff());
alter policy "Allow delete users" on public.users using (public.is_org_staff());
alter policy "Allow insert users" on public.users with check (public.is_org_staff());
alter policy "Allow read users" on public.users using (public.is_org_staff() or auth_id = auth.uid());
alter policy "Allow update users" on public.users using (public.is_org_staff()) with check (public.is_org_staff());

-- Nothing open to every signed-in user may remain in public.
do $$
declare
  leftover text;
begin
  select string_agg(tablename || '.' || policyname, ', ' order by tablename, policyname)
    into leftover
  from pg_policies
  where schemaname = 'public'
    and 'authenticated' = any(roles)
    and (qual = 'true' or with_check = 'true');
  if leftover is not null then
    raise exception 'Phase 0: authenticated policies still open: %', leftover;
  end if;
end $$;

commit;

-- UNDO (restores the open policies exactly; drops the helpers, trigger and allow-list):
--   begin;
--   alter policy "Allow authenticated all abandoned_carts" on public.abandoned_carts using (true) with check (true);
--   alter policy "Allow authenticated delete application_cases" on public.application_cases using (true);
--   alter policy "Allow authenticated insert application_cases" on public.application_cases with check (true);
--   alter policy "Allow authenticated read application_cases" on public.application_cases using (true);
--   alter policy "Allow authenticated update application_cases" on public.application_cases using (true) with check (true);
--   alter policy "Allow insert attendance" on public.attendance with check (true);
--   alter policy "Allow read attendance" on public.attendance using (true);
--   alter policy "Allow update attendance" on public.attendance using (true) with check (true);
--   alter policy "Allow delete batch_sessions" on public.batch_sessions using (true);
--   alter policy "Allow insert batch_sessions" on public.batch_sessions with check (true);
--   alter policy "Allow read batch_sessions" on public.batch_sessions using (true);
--   alter policy "Allow update batch_sessions" on public.batch_sessions using (true) with check (true);
--   alter policy "Allow delete batches" on public.batches using (true);
--   alter policy "Allow insert batches" on public.batches with check (true);
--   alter policy "Allow read batches" on public.batches using (true);
--   alter policy "Allow update batches" on public.batches using (true) with check (true);
--   alter policy "Allow authenticated all cash_payment_requests" on public.cash_payment_requests using (true) with check (true);
--   alter policy "Allow authenticated delete choreography_uploads" on public.choreography_uploads using (true);
--   alter policy "Allow authenticated insert choreography_uploads" on public.choreography_uploads with check (true);
--   alter policy "Allow authenticated read choreography_uploads" on public.choreography_uploads using (true);
--   alter policy "Allow authenticated update choreography_uploads" on public.choreography_uploads using (true) with check (true);
--   alter policy "Allow delete cycle_adjustments" on public.cycle_adjustments using (true);
--   alter policy "Allow insert cycle_adjustments" on public.cycle_adjustments with check (true);
--   alter policy "Allow read cycle_adjustments" on public.cycle_adjustments using (true);
--   alter policy "Allow update cycle_adjustments" on public.cycle_adjustments using (true) with check (true);
--   alter policy "Allow authenticated delete drop_in_credits" on public.drop_in_credits using (true);
--   alter policy "Allow authenticated insert drop_in_credits" on public.drop_in_credits with check (true);
--   alter policy "Allow authenticated read drop_in_credits" on public.drop_in_credits using (true);
--   alter policy "Allow authenticated update drop_in_credits" on public.drop_in_credits using (true) with check (true);
--   alter policy "Allow delete drop_ins" on public.drop_ins using (true);
--   alter policy "Allow insert drop_ins" on public.drop_ins with check (true);
--   alter policy "Allow insert dropins" on public.drop_ins with check (true);
--   alter policy "Allow read drop_ins" on public.drop_ins using (true);
--   alter policy "Allow read dropins" on public.drop_ins using (true);
--   alter policy "Allow update drop_ins" on public.drop_ins using (true) with check (true);
--   alter policy "Allow update dropins" on public.drop_ins using (true) with check (true);
--   alter policy "Allow delete enrollment_cycles" on public.enrollment_cycles using (true);
--   alter policy "Allow insert enrollment_cycles" on public.enrollment_cycles with check (true);
--   alter policy "Allow read enrollment_cycles" on public.enrollment_cycles using (true);
--   alter policy "Allow update enrollment_cycles" on public.enrollment_cycles using (true) with check (true);
--   alter policy "Allow delete enrollments" on public.enrollments using (true);
--   alter policy "Allow insert enrollments" on public.enrollments with check (true);
--   alter policy "Allow read enrollments" on public.enrollments using (true);
--   alter policy "Allow update enrollments" on public.enrollments using (true) with check (true);
--   alter policy "Allow authenticated delete instructor_reports" on public.instructor_reports using (true);
--   alter policy "Allow authenticated insert instructor_reports" on public.instructor_reports with check (true);
--   alter policy "Allow authenticated read instructor_reports" on public.instructor_reports using (true);
--   alter policy "Allow authenticated update instructor_reports" on public.instructor_reports using (true) with check (true);
--   alter policy "Allow authenticated all manager_student_access" on public.manager_student_access using (true) with check (true);
--   alter policy "Allow authenticated insert notification_log" on public.notification_log with check (true);
--   alter policy "Allow authenticated read notification_log" on public.notification_log using (true);
--   alter policy "Allow read organizations" on public.organizations using (true);
--   alter policy "Allow authenticated delete payment_allocations" on public.payment_allocations using (true);
--   alter policy "Allow authenticated insert payment_allocations" on public.payment_allocations with check (true);
--   alter policy "Allow authenticated read payment_allocations" on public.payment_allocations using (true);
--   alter policy "Allow authenticated update payment_allocations" on public.payment_allocations using (true) with check (true);
--   alter policy "Allow insert payments" on public.payments with check (true);
--   alter policy "Allow read payments" on public.payments using (true);
--   alter policy "Allow update payments" on public.payments using (true) with check (true);
--   alter policy "Allow authenticated insert pending_enrollments" on public.pending_enrollments with check (true);
--   alter policy "Allow authenticated read pending_enrollments" on public.pending_enrollments using (true);
--   alter policy "Allow authenticated update pending_enrollments" on public.pending_enrollments using (true) with check (true);
--   alter policy "Allow delete plan_cycles" on public.plan_cycles using (true);
--   alter policy "Allow insert plan_cycles" on public.plan_cycles with check (true);
--   alter policy "Allow read plan_cycles" on public.plan_cycles using (true);
--   alter policy "Allow update plan_cycles" on public.plan_cycles using (true) with check (true);
--   alter policy "Allow delete pricing" on public.pricing_plans using (true);
--   alter policy "Allow insert pricing" on public.pricing_plans with check (true);
--   alter policy "Allow read pricing" on public.pricing_plans using (true);
--   alter policy "Allow update pricing" on public.pricing_plans using (true) with check (true);
--   alter policy "Allow read roles" on public.roles using (true);
--   alter policy "Allow delete staff" on public.staff_users using (true);
--   alter policy "Allow insert staff" on public.staff_users with check (true);
--   alter policy "Allow read staff" on public.staff_users using (true);
--   alter policy "Allow update staff" on public.staff_users using (true) with check (true);
--   alter policy "Allow authenticated delete student_promotions" on public.student_promotions using (true);
--   alter policy "Allow authenticated insert student_promotions" on public.student_promotions with check (true);
--   alter policy "Allow authenticated read student_promotions" on public.student_promotions using (true);
--   alter policy "Allow authenticated update student_promotions" on public.student_promotions using (true) with check (true);
--   alter policy "Allow delete students" on public.students using (true);
--   alter policy "Allow insert students" on public.students with check (true);
--   alter policy "Allow read students" on public.students using (true);
--   alter policy "Allow update students" on public.students using (true) with check (true);
--   alter policy "Allow delete studios" on public.studios using (true);
--   alter policy "Allow insert studios" on public.studios with check (true);
--   alter policy "Allow read studios" on public.studios using (true);
--   alter policy "Allow update studios" on public.studios using (true) with check (true);
--   alter policy "Allow delete subscription_plan_cycles" on public.subscription_plan_cycles using (true);
--   alter policy "Allow insert subscription_plan_cycles" on public.subscription_plan_cycles with check (true);
--   alter policy "Allow read subscription_plan_cycles" on public.subscription_plan_cycles using (true);
--   alter policy "Allow update subscription_plan_cycles" on public.subscription_plan_cycles using (true) with check (true);
--   alter policy "Allow delete subscription_plans" on public.subscription_plans using (true);
--   alter policy "Allow insert subscription_plans" on public.subscription_plans with check (true);
--   alter policy "Allow read subscription_plans" on public.subscription_plans using (true);
--   alter policy "Allow update subscription_plans" on public.subscription_plans using (true) with check (true);
--   alter policy "Allow insert settings" on public.system_settings with check (true);
--   alter policy "Allow read settings" on public.system_settings using (true);
--   alter policy "Allow update settings" on public.system_settings using (true) with check (true);
--   alter policy "Allow delete user_roles" on public.user_roles using (true);
--   alter policy "Allow insert user_roles" on public.user_roles with check (true);
--   alter policy "Allow read user_roles" on public.user_roles using (true);
--   alter policy "Allow update user_roles" on public.user_roles using (true) with check (true);
--   alter policy "Allow delete users" on public.users using (true);
--   alter policy "Allow insert users" on public.users with check (true);
--   alter policy "Allow read users" on public.users using (true);
--   alter policy "Allow update users" on public.users using (true) with check (true);
--   drop trigger if exists guard_users_privileged_columns on public.users;
--   drop function if exists public.guard_users_privileged_columns();
--   drop function if exists public.can_manage_staff();
--   drop function if exists public.is_org_staff();
--   drop table if exists private.phase0_superadmins;
--   drop schema if exists private;   -- only if nothing else uses it
--   commit;
