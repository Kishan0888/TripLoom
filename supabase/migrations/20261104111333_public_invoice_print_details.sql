-- Same payload as before, plus the details a printed invoice needs (company address/GSTIN/terms, bill-to, payments received).
create or replace function public.get_public_invoice(p_token text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'invoice', to_jsonb(s) - 'org_id' - 'customer_id' - 'created_at',
    'org', jsonb_build_object('name', o.name, 'email', o.email, 'phone', o.phone, 'logo_url', o.logo_url, 'payment_mode', o.payment_mode,
                              'address', o.address, 'gstin', o.gstin, 'terms', o.terms),
    'customer', jsonb_build_object('name', c.name, 'email', c.email, 'phone', c.phone, 'country', c.country),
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
