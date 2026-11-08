-- ============ logos ============
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('org-logos','org-logos', true, 1048576, array['image/png','image/jpeg','image/webp','image/svg+xml'])
on conflict (id) do nothing;

create policy logo_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'org-logos' and (private.has_role(((storage.foldername(name))[1])::uuid, array['owner']) or private.is_platform_admin()));
create policy logo_update on storage.objects for update to authenticated
  using (bucket_id = 'org-logos' and (private.has_role(((storage.foldername(name))[1])::uuid, array['owner']) or private.is_platform_admin()));
create policy logo_delete on storage.objects for delete to authenticated
  using (bucket_id = 'org-logos' and (private.has_role(((storage.foldername(name))[1])::uuid, array['owner']) or private.is_platform_admin()));

-- ============ payment mode + gateway accounts ============
alter table public.organizations add column if not exists payment_mode text not null default 'demo' check (payment_mode in ('demo','live'));

create table public.gateway_accounts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  provider text not null check (provider in ('razorpay','ccavenue','payu','cashfree','paypal','stripe','custom')),
  label text not null,
  environment text not null default 'test' check (environment in ('test','live')),
  public_config jsonb not null default '{}'::jsonb,
  secret_config jsonb not null default '{}'::jsonb,
  currencies text[] not null default array['INR'],
  fee_pct numeric(5,2),
  enabled boolean not null default true,
  priority int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index on public.gateway_accounts(org_id);
alter table public.gateway_accounts enable row level security;
comment on table public.gateway_accounts is 'Server-only: credentials. No browser policies by design; read via RPCs (masked) and edge functions (service role).';

-- carry over existing CCAvenue settings (disabled until the owner reviews them)
insert into public.gateway_accounts(org_id, provider, label, environment, public_config, secret_config, currencies, enabled)
select org_id, 'ccavenue', 'CCAvenue', case when environment='live' then 'live' else 'test' end,
  jsonb_strip_nulls(jsonb_build_object('merchant_id', merchant_id, 'access_code', access_code)),
  jsonb_strip_nulls(jsonb_build_object('working_key', working_key)), currencies, false
from public.gateway_configs where merchant_id is not null;

alter table public.gateway_orders add column if not exists provider text not null default 'ccavenue';
alter table public.gateway_orders add column if not exists gateway_id uuid references public.gateway_accounts(id) on delete set null;
alter table public.gateway_orders add column if not exists gateway_ref text;
alter table public.gateway_orders add column if not exists return_origin text;
create index if not exists gateway_orders_ref_idx on public.gateway_orders(gateway_ref);

alter table public.payments add column if not exists gateway_id uuid references public.gateway_accounts(id) on delete set null;
alter table public.payments alter column gateway set default 'demo';

-- ============ recording payments ============
create or replace function private.record_payment_v2(p_invoice uuid, p_amount numeric, p_order text, p_tracking text, p_method text, p_raw jsonb,
  p_gateway text, p_gateway_id uuid, p_paid_at timestamptz default now(), p_actor uuid default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare i public.invoices; o public.organizations; fx numeric; v_inr numeric; v_fee numeric; v_pct numeric; v_id uuid;
begin
  select * into i from public.invoices where id=p_invoice;
  if i.id is null then raise exception 'Invoice not found'; end if;
  select * into o from public.organizations where id=i.org_id;
  select case when i.currency='INR' then 1 else coalesce((select rate_to_inr from public.fx_rates where currency=i.currency),1) end into fx;
  select coalesce((select fee_pct from public.gateway_accounts where id=p_gateway_id), case when p_gateway in ('manual','demo') and p_gateway='manual' then 0 else o.fee_pct end) into v_pct;
  v_inr := round(p_amount*fx,2);
  v_fee := round(v_inr*v_pct/100*(1+o.fee_gst/100),2);
  insert into public.payments(org_id, invoice_id, amount, currency, fx_rate, inr_amount, fee_inr, net_inr, paid_at, gateway, gateway_id, order_id, tracking_id, method, status, raw)
  values (i.org_id, i.id, p_amount, i.currency, fx, v_inr, v_fee, v_inr-v_fee, p_paid_at, p_gateway, p_gateway_id, p_order, p_tracking, p_method, 'success', p_raw)
  on conflict (order_id) do nothing returning id into v_id;
  if v_id is not null then
    insert into public.activity(org_id, invoice_id, text, actor) values (i.org_id, i.id,
      format('Payment of %s %s %s (%s)', i.currency, to_char(p_amount,'FM999,999,990.00'), case when p_gateway='manual' then 'recorded manually' else 'captured' end, coalesce(p_method,'card')), p_actor);
    update public.gateway_orders set status='paid' where order_id=p_order;
  end if;
  return v_id;
end $$;

create or replace function private.record_payment(p_invoice uuid, p_amount numeric, p_order text, p_tracking text, p_method text, p_raw jsonb)
returns uuid language sql security definer set search_path = '' as $$
  select private.record_payment_v2(p_invoice, p_amount, p_order, p_tracking, p_method, p_raw, 'demo', null);
$$;

create or replace function public.server_record_gateway_payment(p_invoice uuid, p_amount numeric, p_order text, p_tracking text, p_method text, p_raw jsonb, p_gateway text, p_gateway_id uuid)
returns uuid language sql security definer set search_path = '' as $$
  select private.record_payment_v2(p_invoice, p_amount, p_order, p_tracking, p_method, p_raw, p_gateway, p_gateway_id);
$$;
revoke execute on function public.server_record_gateway_payment(uuid,numeric,text,text,text,jsonb,text,uuid) from public, anon, authenticated;
grant execute on function public.server_record_gateway_payment(uuid,numeric,text,text,text,jsonb,text,uuid) to service_role;

-- manual payments (bank transfer, cash, custom gateway without webhook)
create or replace function public.record_manual_payment(p_invoice uuid, p_amount numeric, p_paid_on date, p_method text, p_reference text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare i public.invoice_summary;
begin
  select * into i from public.invoice_summary where id=p_invoice;
  if i.id is null or not private.has_role(i.org_id, array['owner','accounts']) then raise exception 'Only owners and accounts can record payments'; end if;
  if i.status <> 'sent' then raise exception 'Payments can only be recorded on sent invoices'; end if;
  if p_amount <= 0 or p_amount > i.due + 0.005 then raise exception 'Amount must be between 0 and the balance due (%)', i.due; end if;
  return private.record_payment_v2(p_invoice, p_amount, 'MAN-' || upper(encode(extensions.gen_random_bytes(5),'hex')), nullif(p_reference,''),
    coalesce(nullif(p_method,''),'Bank transfer'), jsonb_build_object('manual',true), 'manual', null, (p_paid_on::text || ' 12:00:00+05:30')::timestamptz, (select auth.uid()));
end $$;
revoke execute on function public.record_manual_payment(uuid,numeric,date,text,text) from public, anon;
grant execute on function public.record_manual_payment(uuid,numeric,date,text,text) to authenticated;

-- ============ gateway management RPCs ============
create or replace function public.list_gateways(p_org uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not (private.is_member(p_org) or private.is_platform_admin()) then raise exception 'Not allowed'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id',g.id,'provider',g.provider,'label',g.label,'environment',g.environment,
      'public_config',g.public_config,'secrets_set',(select coalesce(jsonb_agg(k),'[]') from jsonb_object_keys(g.secret_config) k),
      'currencies',g.currencies,'fee_pct',g.fee_pct,'enabled',g.enabled,'priority',g.priority,'updated_at',g.updated_at) order by g.priority, g.created_at)
    from public.gateway_accounts g where g.org_id=p_org), '[]'::jsonb);
end $$;

create or replace function public.save_gateway(p_org uuid, p_id uuid, p_provider text, p_label text, p_env text, p_public jsonb, p_secret jsonb,
  p_currencies text[], p_fee_pct numeric, p_enabled boolean) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid; v_new jsonb;
begin
  if not private.has_role(p_org, array['owner']) then raise exception 'Only the organisation owner can change payment gateways'; end if;
  -- ignore blank secret fields so saved keys are kept
  select coalesce(jsonb_object_agg(key, value),'{}'::jsonb) into v_new from jsonb_each(coalesce(p_secret,'{}'::jsonb)) where value <> '""'::jsonb and value <> 'null'::jsonb;
  if p_id is null then
    if p_provider = 'custom' and not v_new ? 'webhook_secret' then
      v_new := v_new || jsonb_build_object('webhook_secret', encode(extensions.gen_random_bytes(24),'hex'));
    end if;
    insert into public.gateway_accounts(org_id, provider, label, environment, public_config, secret_config, currencies, fee_pct, enabled, priority)
    values (p_org, p_provider, coalesce(nullif(p_label,''), initcap(p_provider)), p_env, coalesce(p_public,'{}'), v_new, p_currencies, p_fee_pct, p_enabled,
            (select coalesce(max(priority),0)+1 from public.gateway_accounts where org_id=p_org))
    returning id into v_id;
  else
    update public.gateway_accounts set label=coalesce(nullif(p_label,''),label), environment=p_env, public_config=coalesce(p_public,'{}'),
      secret_config = secret_config || v_new, currencies=p_currencies, fee_pct=p_fee_pct, enabled=p_enabled, updated_at=now()
    where id=p_id and org_id=p_org returning id into v_id;
    if v_id is null then raise exception 'Gateway not found'; end if;
  end if;
  return v_id;
end $$;

create or replace function public.delete_gateway(p_org uuid, p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.has_role(p_org, array['owner']) then raise exception 'Only the organisation owner can remove payment gateways'; end if;
  delete from public.gateway_accounts where id=p_id and org_id=p_org;
end $$;

-- webhook secret for custom gateways is shown to the owner so they can configure their provider
create or replace function public.get_custom_webhook_secret(p_org uuid, p_id uuid) returns text
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.has_role(p_org, array['owner']) then raise exception 'Only the organisation owner can view this'; end if;
  return (select secret_config->>'webhook_secret' from public.gateway_accounts where id=p_id and org_id=p_org and provider='custom');
end $$;

revoke execute on function public.list_gateways(uuid) from public, anon;
revoke execute on function public.save_gateway(uuid,uuid,text,text,text,jsonb,jsonb,text[],numeric,boolean) from public, anon;
revoke execute on function public.delete_gateway(uuid,uuid) from public, anon;
revoke execute on function public.get_custom_webhook_secret(uuid,uuid) from public, anon;
grant execute on function public.list_gateways(uuid) to authenticated;
grant execute on function public.save_gateway(uuid,uuid,text,text,text,jsonb,jsonb,text[],numeric,boolean) to authenticated;
grant execute on function public.delete_gateway(uuid,uuid) to authenticated;
grant execute on function public.get_custom_webhook_secret(uuid,uuid) to authenticated;

-- ============ public invoice: logo, mode and the gateways that accept this currency ============
create or replace function public.get_public_invoice(p_token text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'invoice', to_jsonb(s) - 'org_id' - 'customer_id' - 'created_at',
    'org', jsonb_build_object('name', o.name, 'email', o.email, 'phone', o.phone, 'logo_url', o.logo_url, 'payment_mode', o.payment_mode),
    'gateways', (select coalesce(jsonb_agg(jsonb_build_object('id',g.id,'provider',g.provider,'label',g.label) order by g.priority, g.created_at),'[]')
                 from public.gateway_accounts g where g.org_id=o.id and g.enabled and s.currency = any(g.currencies)),
    'lines', (select coalesce(jsonb_agg(jsonb_build_object('description',l.description,'qty',l.qty,'rate',l.rate) order by l.position),'[]') from public.invoice_lines l where l.invoice_id=s.id),
    'instalments', (select coalesce(jsonb_agg(to_jsonb(x) - 'org_id' order by x.position),'[]') from public.instalment_status x where x.invoice_id=s.id))
  from public.invoice_summary s
  join public.organizations o on o.id=s.org_id
  where s.public_token = p_token and s.status = 'sent' and o.status='active';
$$;
revoke execute on function public.get_public_invoice(text) from public;
grant execute on function public.get_public_invoice(text) to anon, authenticated;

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
  if not p_success then return jsonb_build_object('ok',false,'message','Payment declined by the card issuer. No money was taken.'); end if;
  v_order := 'DEMO-' || upper(encode(extensions.gen_random_bytes(5),'hex'));
  v_id := private.record_payment_v2(s.id, amt, v_order, '3130' || lpad((floor(random()*1e8))::text,8,'0'), 'Visa ••4242 (demo)', jsonb_build_object('demo',true), 'demo', null);
  return jsonb_build_object('ok',true,'amount',amt,'currency',s.currency,'order_id',v_order,'payment_id',v_id);
end $$;
revoke execute on function public.demo_pay(text,text,boolean) from public;
grant execute on function public.demo_pay(text,text,boolean) to anon, authenticated;

-- org overview: show mode and gateway count instead of the old single config
drop function if exists public.admin_org_overview();
create function public.admin_org_overview() returns table(id uuid, name text, slug text, status text, plan text, created_at timestamptz,
  members bigint, invoices bigint, collected_inr numeric, last_activity timestamptz, payment_mode text, gateways text, owner_email text, logo_url text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_platform_admin() then raise exception 'Platform admins only'; end if;
  return query select o.id, o.name, o.slug, o.status, o.plan, o.created_at,
    (select count(*) from public.org_members m where m.org_id=o.id),
    (select count(*) from public.invoices i where i.org_id=o.id and i.status<>'draft'),
    coalesce((select sum(p.inr_amount) from public.payments p where p.org_id=o.id and p.status='success'),0),
    (select max(a.created_at) from public.activity a where a.org_id=o.id),
    o.payment_mode,
    (select string_agg(distinct initcap(g.provider), ', ') from public.gateway_accounts g where g.org_id=o.id and g.enabled),
    (select m.email from public.org_members m where m.org_id=o.id and m.role='owner' order by m.created_at limit 1),
    o.logo_url
  from public.organizations o order by o.created_at desc;
end $$;
revoke execute on function public.admin_org_overview() from public, anon;
grant execute on function public.admin_org_overview() to authenticated;

-- retire the single-gateway functions
drop function if exists public.get_gateway_config(uuid);
drop function if exists public.save_gateway_config(uuid,text,text,text,text,text[]);
