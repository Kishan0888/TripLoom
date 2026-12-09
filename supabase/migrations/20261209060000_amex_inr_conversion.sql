-- American Express accepts INR only. An AMEX gateway that accepts INR is now also offered on invoices in other currencies:
-- the gateway function converts the amount to INR at the live exchange rate and charges that (see supabase/functions/gateway).
-- Nothing changes for INR invoices or for any other gateway.
create or replace function public.get_public_invoice(p_token text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'invoice', to_jsonb(s) - 'org_id' - 'customer_id' - 'created_at',
    'org', jsonb_build_object('name', o.name, 'email', o.email, 'phone', o.phone, 'logo_url', o.logo_url, 'payment_mode', o.payment_mode,
                              'address', o.address, 'gstin', o.gstin, 'terms', o.terms),
    'customer', jsonb_build_object('name', c.name, 'email', c.email, 'phone', c.phone, 'country', c.country, 'company', c.company,
                                   'address_line1', c.address_line1, 'address_line2', c.address_line2, 'city', c.city, 'state', c.state,
                                   'zip', c.zip, 'tax_id', c.tax_id),
    'gateways', (select coalesce(jsonb_agg(jsonb_build_object('id',g.id,'provider',g.provider,'label',g.label,
                   'charge_currency', case when s.currency = any(g.currencies) then null else 'INR' end) order by g.priority, g.created_at),'[]')
                 from public.gateway_accounts g where g.org_id=o.id and g.enabled
                   and (s.currency = any(g.currencies) or (g.provider = 'amex' and 'INR' = any(g.currencies)))),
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

-- A converted AMEX payment settles to the bank in INR: its payment row carries raw.fx.charged_currency = 'INR'.
-- Bank credits for it default to INR, and the expected credit is the INR net.
create or replace function private.bank_credit_currency() returns trigger
 language plpgsql security definer set search_path to ''
as $$
begin
  if new.currency is null then
    select coalesce(raw->'fx'->>'charged_currency', currency) into new.currency from public.payments where id = new.payment_id;
  end if;
  new.currency := coalesce(new.currency, 'INR');
  return new;
end $$;
revoke execute on function private.bank_credit_currency() from public, anon, authenticated;

-- payment_details: one new column at the end (settle_currency); net_amount is the INR net when the payment settles in INR.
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
    CASE WHEN coalesce(p.raw->'fx'->>'charged_currency', p.currency) = 'INR' THEN p.net_inr ELSE round(p.amount - p.fee_inr / NULLIF(p.fx_rate, 0), 2) END AS net_amount,
    b.currency AS credit_currency,
    coalesce(p.raw->'fx'->>'charged_currency', p.currency) AS settle_currency
   FROM payments p
     JOIN invoices i ON i.id = p.invoice_id
     JOIN customers c ON c.id = i.customer_id
     JOIN organizations o ON o.id = p.org_id
     LEFT JOIN bank_credits b ON b.payment_id = p.id
  WHERE p.status = 'success'::text;
