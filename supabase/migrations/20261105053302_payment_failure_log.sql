-- Log of payment attempts that did not complete (declined, failed, cancelled), shown under each invoice.
create table public.payment_failures (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  provider text not null,
  gateway_id uuid references public.gateway_accounts(id) on delete set null,
  order_id text,
  gateway_ref text,
  amount numeric(14,2),
  currency text,
  status text not null default 'failed' check (status in ('failed','cancelled')),
  reason text,
  method text,
  raw jsonb,
  dedupe_key text unique,
  created_at timestamptz not null default now()
);
create index on public.payment_failures(org_id);
create index on public.payment_failures(invoice_id);
alter table public.payment_failures enable row level security;
create policy pf_read on public.payment_failures for select to authenticated using (private.is_member(org_id));

create or replace function private.log_payment_failure(p_invoice uuid, p_provider text, p_gateway_id uuid, p_order text, p_ref text,
  p_amount numeric, p_currency text, p_status text, p_reason text, p_method text, p_raw jsonb, p_key text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_org uuid; v_id uuid; v_status text; v_name text; v_reason text;
begin
  select org_id into v_org from public.invoices where id = p_invoice;
  if v_org is null then return null; end if;
  v_status := case when p_status = 'cancelled' then 'cancelled' else 'failed' end;
  v_reason := nullif(left(trim(coalesce(p_reason,'')), 300), '');
  insert into public.payment_failures(org_id, invoice_id, provider, gateway_id, order_id, gateway_ref, amount, currency, status, reason, method, raw, dedupe_key)
  values (v_org, p_invoice, p_provider, p_gateway_id, p_order, p_ref, p_amount, p_currency, v_status, v_reason, nullif(p_method,''), p_raw, p_key)
  on conflict (dedupe_key) do nothing returning id into v_id;
  if v_id is not null then
    v_name := case p_provider when 'razorpay' then 'Razorpay' when 'ccavenue' then 'CCAvenue' when 'payu' then 'PayU' when 'cashfree' then 'Cashfree'
      when 'paypal' then 'PayPal' when 'stripe' then 'Stripe' when 'demo' then 'demo checkout'
      else coalesce((select label from public.gateway_accounts where id = p_gateway_id), initcap(p_provider)) end;
    insert into public.activity(org_id, invoice_id, text) values (v_org, p_invoice,
      format('Payment attempt%s %s via %s%s',
        case when p_amount is not null then format(' of %s %s', p_currency, to_char(p_amount,'FM999,999,990.00')) else '' end,
        v_status, v_name, case when v_reason is not null then ': ' || v_reason else '' end));
  end if;
  return v_id;
end $$;
revoke execute on function private.log_payment_failure(uuid,text,uuid,text,text,numeric,text,text,text,text,jsonb,text) from public, anon, authenticated;

create or replace function public.server_log_payment_failure(p_invoice uuid, p_provider text, p_gateway_id uuid, p_order text, p_ref text,
  p_amount numeric, p_currency text, p_status text, p_reason text, p_method text, p_raw jsonb, p_key text)
returns uuid language sql security definer set search_path = '' as $$
  select private.log_payment_failure(p_invoice, p_provider, p_gateway_id, p_order, p_ref, p_amount, p_currency, p_status, p_reason, p_method, p_raw, p_key);
$$;
revoke execute on function public.server_log_payment_failure(uuid,text,uuid,text,text,numeric,text,text,text,text,jsonb,text) from public, anon, authenticated;
grant execute on function public.server_log_payment_failure(uuid,text,uuid,text,text,numeric,text,text,text,text,jsonb,text) to service_role;

-- demo checkout: identical to before, except a declined demo payment is now logged too
create or replace function public.demo_pay(p_token text, p_mode text, p_success boolean default true) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.invoice_summary; o public.organizations; amt numeric; v_order text; v_id uuid;
begin
  select * into s from public.invoice_summary where public_token=p_token and status='sent';
  if s.id is null then raise exception 'This payment link is not valid'; end if;
  select * into o from public.organizations where id=s.org_id;
  if o.status <> 'active' then raise exception 'This payment link is not active'; end if;
  if o.payment_mode <> 'demo' then raise exception 'Demo payments are turned off for this organisation'; end if;
  if s.due <= 0 then raise exception 'Nothing is due on this invoice'; end if;
  amt := case when p_mode='full' then s.due else coalesce(s.next_due_amount, s.due) end;
  if not p_success then
    perform private.log_payment_failure(s.id, 'demo', null, null, null, amt, s.currency, 'failed', 'Payment declined by the card issuer (demo)', 'Visa ••4242 (demo)', null, null);
    return jsonb_build_object('ok',false,'message','Payment declined by the card issuer. No money was taken.');
  end if;
  v_order := 'DEMO-' || upper(encode(extensions.gen_random_bytes(5),'hex'));
  v_id := private.record_payment_v2(s.id, amt, v_order, '3130' || lpad((floor(random()*1e8))::text,8,'0'), 'Visa ••4242 (demo)', jsonb_build_object('demo',true), 'demo', null);
  return jsonb_build_object('ok',true,'amount',amt,'currency',s.currency,'order_id',v_order,'payment_id',v_id);
end $$;
revoke execute on function public.demo_pay(text,text,boolean) from public;
grant execute on function public.demo_pay(text,text,boolean) to anon, authenticated;
