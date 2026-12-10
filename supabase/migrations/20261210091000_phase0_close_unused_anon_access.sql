-- Phase 0 (studio app), gap 1 (public key) and gap 3 (OTP read access).
-- Drops anon-key policies that the browser no longer needs after this branch:
--   * OTPs, the notification log (it held test-mode OTPs), pending enrollments and cash
--     requests are now read and written only by edge functions (service role).
--   * The browser never writes payments, enrollments, enrollment cycles, allocations,
--     drop-ins or drop-in credits; only edge functions and signed-in staff do.
-- Not applied anywhere yet.
--
-- Role by role after this migration:
--   anon           loses: whatsapp_otp select/insert/update; notification_log select/insert;
--                  pending_enrollments select/insert/update; cash_payment_requests select/insert/update;
--                  payments insert; enrollments insert; enrollment_cycles insert;
--                  payment_allocations select/insert; drop_ins insert/update;
--                  drop_in_credits select/insert/update.
--   anon           keeps (still used by /register, closed in the next lane with a parent-portal function):
--                  users select/insert; students select/insert; enrollments select; drop_ins select;
--                  enrollment_cycles select; student_promotions select; abandoned_carts select/insert/update;
--                  catalogue reads (batches, batch_sessions, studios, plan_cycles, subscription_plans,
--                  subscription_plan_cycles, pricing_plans, system_settings).
--   authenticated  loses: whatsapp_otp all (staff never read OTPs).
--   service_role   unchanged (bypasses RLS).
--
-- Pre-apply preview (read only): the policies this drops that exist in the target project.
--   select tablename, policyname from pg_policies where schemaname = 'public' and policyname in (
--     'Allow anon insert whatsapp_otp','Allow anon select whatsapp_otp','Allow anon update whatsapp_otp',
--     'Allow authenticated all whatsapp_otp','Allow anon read notification_log','Allow anon insert notification_log',
--     'Allow anon insert pending_enrollments','Allow anon read pending_enrollments','Allow anon update pending_enrollments',
--     'Allow anon read cash_payment_requests','Allow anon update cash_payment_requests','Allow anon insert cash_payment_requests',
--     'Allow anon insert payments','Allow anon insert enrollments','Allow anon insert enrollment_cycles',
--     'Allow anon read payment_allocations','Allow anon insert payment_allocations',
--     'Allow anon insert drop_ins','Allow anon update drop_ins',
--     'Allow anon read drop_in_credits','Allow anon insert drop_in_credits','Allow anon update drop_in_credits')
--   order by 1, 2;   -- expect 22 rows
--
-- UNDO (recreates every dropped policy exactly as the original migrations wrote it):
--   create policy "Allow anon insert whatsapp_otp" on public.whatsapp_otp for insert to anon with check (true);
--   create policy "Allow anon select whatsapp_otp" on public.whatsapp_otp for select to anon using (true);
--   create policy "Allow anon update whatsapp_otp" on public.whatsapp_otp for update to anon using (true);
--   create policy "Allow authenticated all whatsapp_otp" on public.whatsapp_otp for all to authenticated using (true) with check (true);
--   create policy "Allow anon read notification_log" on public.notification_log for select to anon using (true);
--   create policy "Allow anon insert notification_log" on public.notification_log for insert to anon with check (true);
--   create policy "Allow anon insert pending_enrollments" on public.pending_enrollments for insert to anon with check (true);
--   create policy "Allow anon read pending_enrollments" on public.pending_enrollments for select to anon using (true);
--   create policy "Allow anon update pending_enrollments" on public.pending_enrollments for update to anon using (true);
--   create policy "Allow anon read cash_payment_requests" on public.cash_payment_requests for select to anon using (true);
--   create policy "Allow anon update cash_payment_requests" on public.cash_payment_requests for update to anon using (true);
--   create policy "Allow anon insert cash_payment_requests" on public.cash_payment_requests for insert to anon with check (true);
--   create policy "Allow anon insert payments" on public.payments for insert to anon with check (true);
--   create policy "Allow anon insert enrollments" on public.enrollments for insert to anon with check (true);
--   create policy "Allow anon insert enrollment_cycles" on public.enrollment_cycles for insert to anon with check (true);
--   create policy "Allow anon read payment_allocations" on public.payment_allocations for select to anon using (true);
--   create policy "Allow anon insert payment_allocations" on public.payment_allocations for insert to anon with check (true);
--   create policy "Allow anon insert drop_ins" on public.drop_ins for insert to anon with check (true);
--   create policy "Allow anon update drop_ins" on public.drop_ins for update to anon using (true);
--   create policy "Allow anon read drop_in_credits" on public.drop_in_credits for select to anon using (true);
--   create policy "Allow anon insert drop_in_credits" on public.drop_in_credits for insert to anon with check (true);
--   create policy "Allow anon update drop_in_credits" on public.drop_in_credits for update to anon using (true);

begin;

drop policy if exists "Allow anon insert whatsapp_otp" on public.whatsapp_otp;
drop policy if exists "Allow anon select whatsapp_otp" on public.whatsapp_otp;
drop policy if exists "Allow anon update whatsapp_otp" on public.whatsapp_otp;
drop policy if exists "Allow authenticated all whatsapp_otp" on public.whatsapp_otp;

drop policy if exists "Allow anon read notification_log" on public.notification_log;
drop policy if exists "Allow anon insert notification_log" on public.notification_log;

drop policy if exists "Allow anon insert pending_enrollments" on public.pending_enrollments;
drop policy if exists "Allow anon read pending_enrollments" on public.pending_enrollments;
drop policy if exists "Allow anon update pending_enrollments" on public.pending_enrollments;

drop policy if exists "Allow anon read cash_payment_requests" on public.cash_payment_requests;
drop policy if exists "Allow anon update cash_payment_requests" on public.cash_payment_requests;
drop policy if exists "Allow anon insert cash_payment_requests" on public.cash_payment_requests;

drop policy if exists "Allow anon insert payments" on public.payments;
drop policy if exists "Allow anon insert enrollments" on public.enrollments;
drop policy if exists "Allow anon insert enrollment_cycles" on public.enrollment_cycles;

drop policy if exists "Allow anon read payment_allocations" on public.payment_allocations;
drop policy if exists "Allow anon insert payment_allocations" on public.payment_allocations;

drop policy if exists "Allow anon insert drop_ins" on public.drop_ins;
drop policy if exists "Allow anon update drop_ins" on public.drop_ins;

drop policy if exists "Allow anon read drop_in_credits" on public.drop_in_credits;
drop policy if exists "Allow anon insert drop_in_credits" on public.drop_in_credits;
drop policy if exists "Allow anon update drop_in_credits" on public.drop_in_credits;

commit;
