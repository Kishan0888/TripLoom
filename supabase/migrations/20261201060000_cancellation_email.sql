-- Cancellation notice: the guest (creator in CC) is emailed when a sent invoice is cancelled.
alter table public.email_log drop constraint if exists email_log_kind_check;
alter table public.email_log add constraint email_log_kind_check
  check (kind in ('invoice','reminder','cancelled','test','payment_success','payment_failed','payment_cancelled'));
