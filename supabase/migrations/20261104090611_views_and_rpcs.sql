-- ============ computed views (respect caller's RLS) ============
create or replace view public.instalment_status with (security_invoker = true) as
with tot as (
  select i.id invoice_id,
    round(coalesce((select sum(l.qty*l.rate) from public.invoice_lines l where l.invoice_id=i.id),0) * (1 + i.tax_pct/100), 2) total,
    coalesce((select sum(p.amount) from public.payments p where p.invoice_id=i.id and p.status='success'),0) paid
  from public.invoices i
), amt as (
  select s.*, t.total, t.paid,
    case when row_number() over w = count(*) over (partition by s.invoice_id)
      then t.total - coalesce(sum(round(t.total*s.pct/100,2)) over (w rows between unbounded preceding and 1 preceding),0)
      else round(t.total*s.pct/100,2) end amount
  from public.instalments s join tot t on t.invoice_id=s.invoice_id
  window w as (partition by s.invoice_id order by s.position, s.due_date)
), cum as (
  select a.*, coalesce(sum(a.amount) over (partition by a.invoice_id order by a.position, a.due_date rows between unbounded preceding and 1 preceding),0) before
  from amt a
)
select c.id, c.invoice_id, c.org_id, c.label, c.pct, c.due_date, c.position, c.amount,
  greatest(0, least(c.amount, c.paid - c.before)) paid_amount,
  c.amount - greatest(0, least(c.amount, c.paid - c.before)) remaining,
  case when c.paid - c.before >= c.amount - 0.005 then 'paid'
       when c.paid - c.before > 0 then 'part'
       when c.due_date < (now() at time zone 'Asia/Kolkata')::date then 'overdue'
       else 'open' end status
from cum c;

create or replace view public.invoice_summary with (security_invoker = true) as
select i.id, i.org_id, i.number, i.customer_id, c.name customer_name, c.email customer_email,
  i.currency, i.trip, i.travel_date, i.pax, i.issue_date, i.tax_pct, i.notes, i.status, i.public_token, i.created_at,
  t.subtotal, round(t.subtotal*i.tax_pct/100,2) tax, round(t.subtotal*(1+i.tax_pct/100),2) total, t.paid,
  round(t.subtotal*(1+i.tax_pct/100),2) - t.paid due,
  (select count(*) from public.instalments s where s.invoice_id=i.id) instalment_count,
  n.due_date next_due_date, n.remaining next_due_amount, n.label next_due_label,
  case when i.status='draft' then 'draft' when i.status='cancelled' then 'cancelled'
       when t.paid >= round(t.subtotal*(1+i.tax_pct/100),2) - 0.005 and t.subtotal > 0 then 'paid'
       when exists(select 1 from public.instalment_status x where x.invoice_id=i.id and x.status='overdue')
         or exists(select 1 from public.instalment_status x where x.invoice_id=i.id and x.status='part' and x.due_date < (now() at time zone 'Asia/Kolkata')::date) then 'overdue'
       when t.paid > 0 then 'partial' else 'sent' end display_status
from public.invoices i
join public.customers c on c.id=i.customer_id
cross join lateral (select coalesce((select sum(l.qty*l.rate) from public.invoice_lines l where l.invoice_id=i.id),0) subtotal,
                           coalesce((select sum(p.amount) from public.payments p where p.invoice_id=i.id and p.status='success'),0) paid) t
left join lateral (select x.due_date, x.remaining, x.label from public.instalment_status x where x.invoice_id=i.id and x.status<>'paid' order by x.position, x.due_date limit 1) n on true;

create or replace view public.payment_details with (security_invoker = true) as
select p.*, i.number invoice_number, c.name customer_name, c.id customer_id,
  ((p.paid_at at time zone 'Asia/Kolkata')::date + o.settle_days) expected_credit_date,
  b.id credit_id, b.credit_date, b.utr, b.amount credit_amount, b.note credit_note,
  case when b.id is not null then 'credited'
       when ((p.paid_at at time zone 'Asia/Kolkata')::date + o.settle_days) < (now() at time zone 'Asia/Kolkata')::date then 'late'
       else 'awaiting' end settlement_status
from public.payments p
join public.invoices i on i.id=p.invoice_id
join public.customers c on c.id=i.customer_id
join public.organizations o on o.id=p.org_id
left join public.bank_credits b on b.payment_id=p.id
where p.status='success';

-- ============ create invoice atomically ============
create or replace function public.create_invoice(p jsonb) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare v_id uuid; v_org uuid := (p->>'org_id')::uuid; s numeric; k int := 0; e jsonb;
begin
  if not private.is_member(v_org) then raise exception 'Not a member of this organisation'; end if;
  select coalesce(sum((x->>'pct')::numeric),0) into s from jsonb_array_elements(p->'instalments') x;
  if abs(s-100) >= 0.01 then raise exception 'Instalments must add up to 100%% (now %)', s; end if;
  if jsonb_array_length(coalesce(p->'lines','[]'::jsonb)) = 0 then raise exception 'Add at least one service'; end if;
  insert into public.invoices(org_id, customer_id, currency, trip, travel_date, pax, tax_pct, notes, status)
  values (v_org, (p->>'customer_id')::uuid, p->>'currency', coalesce(p->>'trip',''), nullif(p->>'travel_date','')::date,
          coalesce((p->>'pax')::int,1), coalesce((p->>'tax_pct')::numeric,0), p->>'notes',
          case when coalesce((p->>'send')::boolean,false) then 'sent' else 'draft' end)
  returning id into v_id;
  for e in select * from jsonb_array_elements(p->'lines') loop
    insert into public.invoice_lines(invoice_id, org_id, description, qty, rate, position)
    values (v_id, v_org, e->>'description', (e->>'qty')::numeric, (e->>'rate')::numeric, k); k := k+1;
  end loop; k := 0;
  for e in select * from jsonb_array_elements(p->'instalments') loop
    insert into public.instalments(invoice_id, org_id, label, pct, due_date, position)
    values (v_id, v_org, e->>'label', (e->>'pct')::numeric, (e->>'due_date')::date, k); k := k+1;
  end loop;
  insert into public.activity(org_id, invoice_id, text, actor)
  values (v_org, v_id, case when coalesce((p->>'send')::boolean,false) then 'Invoice created and emailed to customer' else 'Draft created' end, (select auth.uid()));
  return v_id;
end $$;

-- ============ public payment page (anonymous, by token) ============
create or replace function public.get_public_invoice(p_token text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'invoice', to_jsonb(s) - 'org_id' - 'customer_id' - 'created_at',
    'org', jsonb_build_object('name', o.name, 'email', o.email, 'logo_url', o.logo_url, 'gateway_env', coalesce(g.environment,'demo')),
    'lines', (select coalesce(jsonb_agg(jsonb_build_object('description',l.description,'qty',l.qty,'rate',l.rate) order by l.position),'[]') from public.invoice_lines l where l.invoice_id=s.id),
    'instalments', (select coalesce(jsonb_agg(to_jsonb(x) - 'org_id' order by x.position),'[]') from public.instalment_status x where x.invoice_id=s.id))
  from public.invoice_summary s
  join public.organizations o on o.id=s.org_id
  left join public.gateway_configs g on g.org_id=o.id
  where s.public_token = p_token and s.status = 'sent' and o.status='active';
$$;
grant execute on function public.get_public_invoice(text) to anon, authenticated;

-- ============ record a successful payment (server-side only) ============
create or replace function private.record_payment(p_invoice uuid, p_amount numeric, p_order text, p_tracking text, p_method text, p_raw jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare i public.invoices; o public.organizations; fx numeric; v_inr numeric; v_fee numeric; v_id uuid;
begin
  select * into i from public.invoices where id=p_invoice;
  select * into o from public.organizations where id=i.org_id;
  select case when i.currency='INR' then 1 else coalesce((select rate_to_inr from public.fx_rates where currency=i.currency),1) end into fx;
  v_inr := round(p_amount*fx,2);
  v_fee := round(v_inr*o.fee_pct/100*(1+o.fee_gst/100),2);
  insert into public.payments(org_id, invoice_id, amount, currency, fx_rate, inr_amount, fee_inr, net_inr, order_id, tracking_id, method, status, raw)
  values (i.org_id, i.id, p_amount, i.currency, fx, v_inr, v_fee, v_inr-v_fee, p_order, p_tracking, p_method, 'success', p_raw)
  on conflict (order_id) do nothing returning id into v_id;
  if v_id is not null then
    insert into public.activity(org_id, invoice_id, text) values (i.org_id, i.id, format('Payment of %s %s captured (%s)', i.currency, to_char(p_amount,'FM999,999,990.00'), coalesce(p_method,'card')));
  end if;
  return v_id;
end $$;
revoke execute on function private.record_payment(uuid,numeric,text,text,text,jsonb) from public, anon, authenticated;

-- demo mode: lets the payment page complete a payment without a real gateway, only for organisations set to 'demo'
create or replace function public.demo_pay(p_token text, p_mode text, p_success boolean default true) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.invoice_summary; env text; amt numeric; v_order text; v_id uuid;
begin
  select * into s from public.invoice_summary where public_token=p_token and status='sent';
  if s.id is null then raise exception 'This payment link is not valid'; end if;
  select coalesce(environment,'demo') into env from public.gateway_configs where org_id=s.org_id;
  if coalesce(env,'demo') <> 'demo' then raise exception 'Demo payments are disabled for this organisation'; end if;
  if s.due <= 0 then raise exception 'Nothing is due on this invoice'; end if;
  amt := case when p_mode='full' then s.due else coalesce(s.next_due_amount, s.due) end;
  if not p_success then return jsonb_build_object('ok',false,'message','Payment declined by the card issuer'); end if;
  v_order := 'DEMO-' || upper(encode(gen_random_bytes(5),'hex'));
  v_id := private.record_payment(s.id, amt, v_order, '3130' || lpad((floor(random()*1e8))::text,8,'0'), 'Visa ••4242 (demo)', jsonb_build_object('demo',true));
  return jsonb_build_object('ok',true,'amount',amt,'currency',s.currency,'order_id',v_order,'payment_id',v_id);
end $$;
grant execute on function public.demo_pay(text,text,boolean) to anon, authenticated;

-- ============ gateway settings (owner only; key never returned) ============
create or replace function public.get_gateway_config(p_org uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare g public.gateway_configs;
begin
  if not (private.is_member(p_org) or private.is_platform_admin()) then raise exception 'Not allowed'; end if;
  select * into g from public.gateway_configs where org_id=p_org;
  return jsonb_build_object('environment', coalesce(g.environment,'demo'), 'merchant_id', g.merchant_id, 'access_code', g.access_code,
    'has_working_key', g.working_key is not null, 'currencies', coalesce(g.currencies, array['INR','USD','EUR','GBP','AUD','AED']), 'updated_at', g.updated_at);
end $$;
grant execute on function public.get_gateway_config(uuid) to authenticated;

create or replace function public.save_gateway_config(p_org uuid, p_env text, p_merchant text, p_access text, p_key text, p_currencies text[])
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not private.has_role(p_org, array['owner']) then raise exception 'Only the organisation owner can change gateway settings'; end if;
  insert into public.gateway_configs(org_id, environment, merchant_id, access_code, working_key, currencies, updated_at)
  values (p_org, p_env, p_merchant, p_access, nullif(p_key,''), p_currencies, now())
  on conflict (org_id) do update set environment=excluded.environment, merchant_id=excluded.merchant_id, access_code=excluded.access_code,
    working_key=coalesce(excluded.working_key, public.gateway_configs.working_key), currencies=excluded.currencies, updated_at=now();
end $$;
grant execute on function public.save_gateway_config(uuid,text,text,text,text,text[]) to authenticated;

-- ============ platform admin: organisation overview ============
create or replace function public.admin_org_overview() returns table(id uuid, name text, slug text, status text, plan text, created_at timestamptz,
  members bigint, invoices bigint, collected_inr numeric, last_activity timestamptz, gateway_env text, owner_email text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.is_platform_admin() then raise exception 'Platform admins only'; end if;
  return query select o.id, o.name, o.slug, o.status, o.plan, o.created_at,
    (select count(*) from public.org_members m where m.org_id=o.id),
    (select count(*) from public.invoices i where i.org_id=o.id and i.status<>'draft'),
    coalesce((select sum(p.inr_amount) from public.payments p where p.org_id=o.id and p.status='success'),0),
    (select max(a.created_at) from public.activity a where a.org_id=o.id),
    coalesce((select g.environment from public.gateway_configs g where g.org_id=o.id),'demo'),
    (select m.email from public.org_members m where m.org_id=o.id and m.role='owner' order by m.created_at limit 1)
  from public.organizations o order by o.created_at desc;
end $$;
grant execute on function public.admin_org_overview() to authenticated;

-- current user's context: admin flag + memberships
create or replace function public.my_context() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'is_platform_admin', private.is_platform_admin(),
    'memberships', coalesce((select jsonb_agg(jsonb_build_object('org_id',o.id,'name',o.name,'slug',o.slug,'role',m.role,'status',o.status) order by o.name)
       from public.org_members m join public.organizations o on o.id=m.org_id where m.user_id=(select auth.uid())),'[]'));
$$;
grant execute on function public.my_context() to authenticated;

revoke execute on function public.create_invoice(jsonb) from anon;
revoke execute on function public.admin_org_overview() from anon;
revoke execute on function public.my_context() from anon;
revoke execute on function public.get_gateway_config(uuid) from anon;
revoke execute on function public.save_gateway_config(uuid,text,text,text,text,text[]) from anon;

insert into public.fx_rates(currency, rate_to_inr) values ('USD',88.40),('EUR',102.60),('GBP',117.30),('AUD',57.90),('AED',24.07),('SGD',68.10),('CAD',63.20),('INR',1);
