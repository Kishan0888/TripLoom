-- 1) Payment emails: the guest (with the invoice creator in CC) is emailed when a payment succeeds, fails or is cancelled.
--    email_log records each one; ref_id is the payment or failed-attempt id, so the same event is never emailed twice.
alter table public.email_log add column if not exists ref_id uuid;
alter table public.email_log add column if not exists cc_email text;
alter table public.email_log drop constraint if exists email_log_kind_check;
alter table public.email_log add constraint email_log_kind_check
  check (kind in ('invoice','reminder','test','payment_success','payment_failed','payment_cancelled'));
create unique index if not exists email_log_ref_once on public.email_log(ref_id) where ref_id is not null;

-- demo checkout: also return the failed attempt's id so the payment page can trigger the email
create or replace function public.demo_pay(p_token text, p_mode text, p_success boolean DEFAULT true)
 returns jsonb language plpgsql security definer set search_path to ''
as $function$
declare s public.invoice_summary; o public.organizations; amt numeric; v_order text; v_id uuid;
begin
  select * into s from public.invoice_summary where public_token=p_token and status='sent';
  if s.id is null then raise exception 'This payment link is not valid'; end if;
  select * into o from public.organizations where id=s.org_id;
  if o.status <> 'active' then raise exception 'This payment link is not active'; end if;
  if o.payment_mode <> 'demo' then raise exception 'Demo payments are turned off for this organisation'; end if;
  if s.due <= 0 then raise exception 'Nothing is due on this invoice'; end if;
  amt := private.amount_for_mode(s.id, p_mode);
  if not (amt > 0) then raise exception 'This schedule is already paid'; end if;
  if not p_success then
    v_id := private.log_payment_failure(s.id, 'demo', null, null, null, amt, s.currency, 'failed', 'Payment declined by the card issuer (demo)', 'Visa ••4242 (demo)', null, null);
    return jsonb_build_object('ok',false,'message','Payment declined by the card issuer. No money was taken.','failure_id',v_id);
  end if;
  v_order := 'DEMO-' || upper(encode(extensions.gen_random_bytes(5),'hex'));
  v_id := private.record_payment_v2(s.id, amt, v_order, '3130' || lpad((floor(random()*1e8))::text,8,'0'), 'Visa ••4242 (demo)', jsonb_build_object('demo',true), 'demo', null);
  return jsonb_build_object('ok',true,'amount',amt,'currency',s.currency,'order_id',v_order,'payment_id',v_id);
end $function$;

-- 2) Reconciliation in the payment's currency. A bank credit is now entered in the currency the guest paid in.
--    Credits logged before this change were entered in INR and keep currency 'INR'.
alter table public.bank_credits add column if not exists currency text;
update public.bank_credits set currency = 'INR' where currency is null;

create or replace function private.bank_credit_currency() returns trigger
 language plpgsql security definer set search_path to ''
as $$
begin
  if new.currency is null then
    select currency into new.currency from public.payments where id = new.payment_id;
  end if;
  new.currency := coalesce(new.currency, 'INR');
  return new;
end $$;
revoke execute on function private.bank_credit_currency() from public, anon, authenticated;
drop trigger if exists bank_credit_currency on public.bank_credits;
create trigger bank_credit_currency before insert on public.bank_credits for each row execute function private.bank_credit_currency();

-- payment_details: two new columns at the end (existing columns unchanged)
--   net_amount       expected bank credit in the payment's own currency (amount less the gateway fee)
--   credit_currency  currency the bank credit was entered in
create or replace view public.payment_details with (security_invoker = true) as
 SELECT p.id, p.org_id, p.invoice_id, p.amount, p.currency, p.fx_rate, p.inr_amount, p.fee_inr, p.net_inr, p.paid_at, p.gateway, p.order_id,
    p.tracking_id, p.method, p.status, p.raw, p.created_at,
    i.number AS invoice_number, c.name AS customer_name, c.id AS customer_id,
    (p.paid_at AT TIME ZONE 'Asia/Kolkata'::text)::date + o.settle_days AS expected_credit_date,
    b.id AS credit_id, b.credit_date, b.utr, b.amount AS credit_amount, b.note AS credit_note,
    CASE
      WHEN b.id IS NOT NULL THEN 'credited'::text
      WHEN ((p.paid_at AT TIME ZONE 'Asia/Kolkata'::text)::date + o.settle_days) < (now() AT TIME ZONE 'Asia/Kolkata'::text)::date THEN 'late'::text
      ELSE 'awaiting'::text
    END AS settlement_status,
    CASE WHEN p.currency = 'INR' THEN p.net_inr ELSE round(p.amount - p.fee_inr / NULLIF(p.fx_rate, 0), 2) END AS net_amount,
    b.currency AS credit_currency
   FROM payments p
     JOIN invoices i ON i.id = p.invoice_id
     JOIN customers c ON c.id = i.customer_id
     JOIN organizations o ON o.id = p.org_id
     LEFT JOIN bank_credits b ON b.payment_id = p.id
  WHERE p.status = 'success'::text;
