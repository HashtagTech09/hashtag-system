-- Phase 0 (studio app), gap 1, last part: /register no longer uses the public anon key for
-- family data. Every read and write for a family now goes through the parent-portal edge
-- function (service role), which answers only for the OTP-verified phone or signed-in staff.
-- This drops the 11 anon policies the earlier Phase 0 migration had to keep.
-- Not applied anywhere yet. Apply only AFTER the parent-portal function and the new site are
-- live: the old site still reads these tables from the browser and would break.
--
-- Role by role after this migration:
--   anon           loses: users select/insert; students select/insert; enrollments select;
--                  drop_ins select; enrollment_cycles select; student_promotions select;
--                  abandoned_carts select/insert/update.
--   anon           keeps: catalogue reads only (batches, batch_sessions, studios, plan_cycles,
--                  subscription_plans, subscription_plan_cycles, pricing_plans, system_settings).
--   authenticated  unchanged (staff-only since 20261210092000).
--   service_role   unchanged (bypasses RLS).
--
-- Pre-apply preview (read only): the policies this drops that exist in the target project.
--   select tablename, policyname from pg_policies where schemaname = 'public' and policyname in (
--     'Allow anon read users','Allow anon insert users','Allow anon read students','Allow anon insert students',
--     'Allow anon read enrollments','Allow anon read drop_ins','Allow anon read enrollment_cycles',
--     'Allow anon read student_promotions','Allow anon read abandoned_carts','Allow anon insert abandoned_carts',
--     'Allow anon update abandoned_carts')
--   order by 1, 2;   -- expect 11 rows
--
-- UNDO (recreates every dropped policy exactly as it exists today):
--   create policy "Allow anon read users" on public.users for select to anon using (true);
--   create policy "Allow anon insert users" on public.users for insert to anon with check (true);
--   create policy "Allow anon read students" on public.students for select to anon using (true);
--   create policy "Allow anon insert students" on public.students for insert to anon with check (true);
--   create policy "Allow anon read enrollments" on public.enrollments for select to anon using (true);
--   create policy "Allow anon read drop_ins" on public.drop_ins for select to anon using (true);
--   create policy "Allow anon read enrollment_cycles" on public.enrollment_cycles for select to anon using (true);
--   create policy "Allow anon read student_promotions" on public.student_promotions for select to anon using (true);
--   create policy "Allow anon read abandoned_carts" on public.abandoned_carts for select to anon using (true);
--   create policy "Allow anon insert abandoned_carts" on public.abandoned_carts for insert to anon with check (true);
--   create policy "Allow anon update abandoned_carts" on public.abandoned_carts for update to anon using (true);

begin;

drop policy if exists "Allow anon read users" on public.users;
drop policy if exists "Allow anon insert users" on public.users;

drop policy if exists "Allow anon read students" on public.students;
drop policy if exists "Allow anon insert students" on public.students;

drop policy if exists "Allow anon read enrollments" on public.enrollments;
drop policy if exists "Allow anon read drop_ins" on public.drop_ins;
drop policy if exists "Allow anon read enrollment_cycles" on public.enrollment_cycles;
drop policy if exists "Allow anon read student_promotions" on public.student_promotions;

drop policy if exists "Allow anon read abandoned_carts" on public.abandoned_carts;
drop policy if exists "Allow anon insert abandoned_carts" on public.abandoned_carts;
drop policy if exists "Allow anon update abandoned_carts" on public.abandoned_carts;

-- Fail closed: anon must be left with catalogue reads only on these tables.
do $$
declare
  leftover text;
begin
  select string_agg(tablename || ':' || policyname, ', ') into leftover
  from pg_policies
  where schemaname = 'public'
    and tablename in ('users', 'students', 'enrollments', 'drop_ins', 'enrollment_cycles', 'student_promotions', 'abandoned_carts')
    and ('anon' = any (roles) or 'public' = any (roles));
  if leftover is not null then
    raise exception 'Phase 0: anon policies still open on family tables: %', leftover;
  end if;
end $$;

commit;
