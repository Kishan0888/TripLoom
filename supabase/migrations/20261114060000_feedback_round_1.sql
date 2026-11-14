-- Feedback round 1 (Nov 2026): guest details, schedule by amount, pay per schedule, numeric order IDs,
-- AMEX and ICICI Bank gateways, logo upload fix. Existing invoices keep working exactly as before.

-- ============ guests: full billing details, one guest per email in each organisation ============
alter table public.customers add column if not exists company text;
alter table public.customers add column if not exists address_line1 text;
alter table public.customers add column if not exists address_line2 text;
alter table public.customers add column if not exists city text;
alter table public.customers add column if not exists state text;
alter table public.customers add column if not exists zip text;
alter table public.customers add column if not exists tax_id text;
create unique index if not exists customers_org_email_key on public.customers (org_id, lower(trim(email)));

-- ============ schedules can be set as an amount instead of a percentage ============
alter table public.instalments add column if not exists amount numeric(14,2) check (amount is null or amount >= 0);

-- Same view as before; a schedule row with a fixed amount uses it instead of total × %.
-- The last row still takes whatever is left, so the schedule always adds up to the invoice total.
create or replace view public.instalment_status with (security_invoker = true) as
with tot as (
  select i.id invoice_id,
    round(coalesce((select sum(l.qty*l.rate) from public.invoice_lines l where l.invoice_id=i.id),0) * (1 + i.tax_pct/100), 2) total,
    coalesce((select sum(p.amount) from public.payments p where p.invoice_id=i.id and p.status='success'),0) paid
  from public.invoices i
), amt as (
  select s.*, t.total, t.paid,
    case when row_number() over w = count(*) over (partition by s.invoice_id)
      then t.total - coalesce(sum(coalesce(s.amount, round(t.total*s.pct/100,2))) over (w rows between unbounded preceding and 1 preceding),0)
      else coalesce(s.amount, round(t.total*s.pct/100,2)) end amount_calc
  from public.instalments s join tot t on t.invoice_id=s.invoice_id
  window w as (partition by s.invoice_id order by s.position, s.due_date)
), cum as (
  select a.*, coalesce(sum(a.amount_calc) over (partition by a.invoice_id order by a.position, a.due_date rows between unbounded preceding and 1 preceding),0) before
  from amt a
)
select c.id, c.invoice_id, c.org_id, c.label, c.pct, c.due_date, c.position, c.amount_calc as amount,
  greatest(0, least(c.amount_calc, c.paid - c.before)) paid_amount,
  c.amount_calc - greatest(0, least(c.amount_calc, c.paid - c.before)) remaining,
  case when c.paid - c.before >= c.amount_calc - 0.005 then 'paid'
       when c.paid - c.before > 0 then 'part'
       when c.due_date < (now() at time zone 'Asia/Kolkata')::date then 'overdue'
       else 'open' end status
from cum c;

-- create_invoice: same as before, plus schedules by amount (p.schedule_by = 'amount', each instalment has "amount").
create or replace function public.create_invoice(p jsonb) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare v_id uuid; v_org uuid := (p->>'org_id')::uuid; s numeric; k int := 0; e jsonb;
  v_by_amount boolean := coalesce(p->>'schedule_by','percent') = 'amount'; v_total numeric; v_amt numeric;
begin
  if not private.is_member(v_org) then raise exception 'Not a member of this organisation'; end if;
  if jsonb_array_length(coalesce(p->'lines','[]'::jsonb)) = 0 then raise exception 'Add at least one service'; end if;
  if jsonb_array_length(coalesce(p->'instalments','[]'::jsonb)) = 0 then raise exception 'Add at least one schedule'; end if;
  select round(coalesce(sum((x->>'qty')::numeric * (x->>'rate')::numeric),0) * (1 + coalesce((p->>'tax_pct')::numeric,0)/100), 2)
    into v_total from jsonb_array_elements(p->'lines') x;
  if v_by_amount then
    if exists(select 1 from jsonb_array_elements(p->'instalments') x where coalesce((x->>'amount')::numeric,-1) < 0) then
      raise exception 'Give every schedule an amount'; end if;
    select coalesce(sum((x->>'amount')::numeric),0) into s from jsonb_array_elements(p->'instalments') x;
    if abs(s - v_total) >= 0.01 then raise exception 'Schedule amounts add up to % but the invoice total is %', s, v_total; end if;
  else
    select coalesce(sum((x->>'pct')::numeric),0) into s from jsonb_array_elements(p->'instalments') x;
    if abs(s-100) >= 0.01 then raise exception 'Instalments must add up to 100%% (now %)', s; end if;
  end if;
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
    v_amt := case when v_by_amount then round((e->>'amount')::numeric, 2) end;
    insert into public.instalments(invoice_id, org_id, label, pct, due_date, position, amount)
    values (v_id, v_org, e->>'label',
            case when v_by_amount then case when v_total > 0 then round(v_amt / v_total * 100, 2) else 0 end else (e->>'pct')::numeric end,
            (e->>'due_date')::date, k, v_amt); k := k+1;
  end loop;
  insert into public.activity(org_id, invoice_id, text, actor)
  values (v_org, v_id, case when coalesce((p->>'send')::boolean,false) then 'Invoice created and sent' else 'Draft created' end, (select auth.uid()));
  return v_id;
end $$;
revoke execute on function public.create_invoice(jsonb) from public, anon;
grant execute on function public.create_invoice(jsonb) to authenticated;

-- Public invoice: same payload, with the guest's billing details for the invoice's "Bill to".
create or replace function public.get_public_invoice(p_token text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'invoice', to_jsonb(s) - 'org_id' - 'customer_id' - 'created_at',
    'org', jsonb_build_object('name', o.name, 'email', o.email, 'phone', o.phone, 'logo_url', o.logo_url, 'payment_mode', o.payment_mode,
                              'address', o.address, 'gstin', o.gstin, 'terms', o.terms),
    'customer', jsonb_build_object('name', c.name, 'email', c.email, 'phone', c.phone, 'country', c.country, 'company', c.company,
                                   'address_line1', c.address_line1, 'address_line2', c.address_line2, 'city', c.city, 'state', c.state,
                                   'zip', c.zip, 'tax_id', c.tax_id),
    'gateways', (select coalesce(jsonb_agg(jsonb_build_object('id',g.id,'provider',g.provider,'label',g.label) order by g.priority, g.created_at),'[]')
                 from public.gateway_accounts g where g.org_id=o.id and g.enabled and s.currency = any(g.currencies)),
    'lines', (select coalesce(jsonb_agg(jsonb_build_object('description',l.description,'qty',l.qty,'rate',l.rate) order by l.position),'[]') from public.invoice_lines l where l.invoice_id=s.id),
    'instalments', (select coalesce(jsonb_agg(to_jsonb(x) - 'org_id' order by x.position),'[]') from public.instalment_status x where x.invoice_id=s.id),
    'payments', (select coalesce(jsonb_agg(jsonb_build_object('paid_at',p.paid_at,'amount',p.amount,'method',p.method,'tracking_id',p.tracking_id) order by p.paid_at),'[]')
                 from public.payments p where p.invoice_id=s.id and p.status='success'))
  from public.invoice_summary s
  join public.organizations o on o.id=s.org_id
  join public.customers c on c.id=s.customer_id
  where s.public_token = p_token and s.status = 'sent' and o.status='active';
$$;
revoke execute on function public.get_public_invoice(text) from public;
grant execute on function public.get_public_invoice(text) to anon, authenticated;

-- ============ pay a chosen schedule ============
-- Amount for a payment-page choice: 'full' = whole balance; 'upto:<instalment id>' = that schedule plus any unpaid ones before it
-- (payments are applied to schedules in order); anything else = the next unpaid schedule.
create or replace function private.amount_for_mode(p_invoice uuid, p_mode text) returns numeric
language plpgsql stable security definer set search_path = '' as $$
declare v_pos int; v_due numeric; v_next numeric; v_target uuid;
begin
  select due, next_due_amount into v_due, v_next from public.invoice_summary where id = p_invoice;
  if p_mode = 'full' then return v_due; end if;
  if p_mode like 'upto:%' then
    begin v_target := substring(p_mode from 6)::uuid; exception when others then raise exception 'This schedule is not available'; end;
    select position into v_pos from public.instalments where id = v_target and invoice_id = p_invoice;
    if v_pos is null then raise exception 'This schedule is not available'; end if;
    return (select coalesce(sum(x.remaining),0) from public.instalment_status x where x.invoice_id = p_invoice and x.position <= v_pos);
  end if;
  return coalesce(v_next, v_due);
end $$;
revoke execute on function private.amount_for_mode(uuid,text) from public, anon, authenticated;
grant execute on function private.amount_for_mode(uuid,text) to service_role;

create or replace function public.server_amount_for_mode(p_invoice uuid, p_mode text) returns numeric
language sql stable security definer set search_path = '' as $$ select private.amount_for_mode(p_invoice, p_mode); $$;
revoke execute on function public.server_amount_for_mode(uuid,text) from public, anon, authenticated;
grant execute on function public.server_amount_for_mode(uuid,text) to service_role;

-- demo checkout: identical to before, except it also accepts 'upto:<schedule>'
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
  amt := private.amount_for_mode(s.id, p_mode);
  if not (amt > 0) then raise exception 'This schedule is already paid'; end if;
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

-- ============ numeric order IDs sent to gateways: YYMMDD + running number, e.g. 261114000125 ============
create sequence if not exists public.gateway_order_seq;
revoke all on sequence public.gateway_order_seq from public, anon, authenticated;
create or replace function public.server_next_order_id() returns text
language sql volatile security definer set search_path = '' as $$
  select to_char(now() at time zone 'Asia/Kolkata', 'YYMMDD') || lpad(nextval('public.gateway_order_seq')::text, 6, '0');
$$;
revoke execute on function public.server_next_order_id() from public, anon, authenticated;
grant execute on function public.server_next_order_id() to service_role;

-- ============ AMEX and ICICI Bank gateways ============
alter table public.gateway_accounts drop constraint if exists gateway_accounts_provider_check;
alter table public.gateway_accounts add constraint gateway_accounts_provider_check
  check (provider in ('razorpay','ccavenue','payu','cashfree','paypal','stripe','amex','icici','custom'));

do $$ declare d text; begin
  d := pg_get_functiondef('private.log_payment_failure(uuid,text,uuid,text,text,numeric,text,text,text,text,jsonb,text)'::regprocedure);
  if position('when ''amex''' in d) = 0 then
    execute replace(d, 'when ''stripe'' then ''Stripe''', 'when ''stripe'' then ''Stripe'' when ''amex'' then ''American Express'' when ''icici'' then ''ICICI Bank''');
  end if;
end $$;

-- ============ logo upload: the uploader must be able to read back the file it just stored ============
drop policy if exists logo_read on storage.objects;
create policy logo_read on storage.objects for select to authenticated using (bucket_id = 'org-logos');
