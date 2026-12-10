-- Phase 0 (studio app), gaps 2, 3 and 6: columns the edge functions on
-- claude/one-phase0-studio-app need. Additive only. Not applied anywhere yet.
--
-- Used by:
--   whatsapp_otp.otp_hash / attempts  -> _shared/otpStore.ts (send-whatsapp-otp, verify-whatsapp-otp, registration-api)
--   whatsapp_otp.otp nullable         -> new rows store only the hash; legacy rows keep working until they expire
--   payments.expected_amount          -> create-razorpay-order stores the server price; razorpayCompletion compares it
--                                        with what Razorpay captured (gap 2)
--   pending_enrollments.claimed_at    -> razorpayCompletion: one claim per payment, stale claims (5 min) can be retaken (gap 6)
--   pending_enrollments.status        -> new value 'review_amount_mismatch' (text column, no check constraint today)
--
-- Pre-apply preview (read only):
--   select count(*) filter (where verified = false and expires_at > now()) as live_codes, count(*) as all_rows from public.whatsapp_otp;
--   select status, count(*) from public.pending_enrollments group by status order by status;
--
-- UNDO (run only if this migration has to be reverted; drops the new columns and their data):
--   drop index if exists public.whatsapp_otp_phone_verified_created_idx;
--   drop index if exists public.pending_enrollments_status_claimed_idx;
--   alter table public.pending_enrollments drop column if exists claimed_at;
--   alter table public.payments drop column if exists expected_amount;
--   alter table public.whatsapp_otp drop column if exists attempts;
--   alter table public.whatsapp_otp drop column if exists otp_hash;
--   -- otp was NOT NULL before. Hash-only rows have otp = null, so clear them first:
--   delete from public.whatsapp_otp where otp is null;
--   alter table public.whatsapp_otp alter column otp set not null;

begin;

alter table public.whatsapp_otp
  alter column otp drop not null,
  add column if not exists otp_hash text,
  add column if not exists attempts integer not null default 0;

comment on column public.whatsapp_otp.otp_hash is
  'HMAC-SHA256(pepper, "<phone10>:<otp>"). Plain otp is no longer stored (Phase 0 gap 3).';

create index if not exists whatsapp_otp_phone_verified_created_idx
  on public.whatsapp_otp (phone, verified, created_at desc);

alter table public.payments
  add column if not exists expected_amount numeric;

comment on column public.payments.expected_amount is
  'Server-priced total in rupees at order time. Razorpay capture below this is held for review (Phase 0 gap 2).';

alter table public.pending_enrollments
  add column if not exists claimed_at timestamptz;

comment on column public.pending_enrollments.claimed_at is
  'When webhook or confirm step claimed this row (status processing). Claims older than 5 minutes may be retaken (Phase 0 gap 6).';

create index if not exists pending_enrollments_status_claimed_idx
  on public.pending_enrollments (status, claimed_at);

commit;
