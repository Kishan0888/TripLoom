-- Branded custom domains (licensed operators). An organisation can have its own domain, e.g. payments.banyantours.com,
-- pointed at the TravoCloud server with a CNAME. On that domain the software shows only that organisation's name and logo.
-- white_label hides "Powered by TravoCloud" on its payment page, invoice PDF and emails.
-- Organisations without a custom domain are unaffected.
alter table public.organizations add column if not exists custom_domain text;
alter table public.organizations add column if not exists white_label boolean not null default false;
create unique index if not exists organizations_custom_domain_key on public.organizations (custom_domain) where custom_domain is not null;
alter table public.organizations drop constraint if exists organizations_custom_domain_format;
alter table public.organizations add constraint organizations_custom_domain_format
  check (custom_domain is null or custom_domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$');

-- Public: branding for a custom domain (used by the app before sign-in). Only name, slug and logo of an active organisation.
create or replace function public.get_domain_brand(p_domain text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('name', o.name, 'slug', o.slug, 'logo_url', o.logo_url, 'white_label', o.white_label)
  from public.organizations o
  where o.custom_domain = lower(trim(p_domain)) and o.status = 'active';
$$;
revoke execute on function public.get_domain_brand(text) from public;
grant execute on function public.get_domain_brand(text) to anon, authenticated;

-- Platform admin: set or clear an organisation's custom domain and white-label switch.
create or replace function public.admin_set_org_domain(p_org uuid, p_domain text, p_white_label boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare d text := nullif(lower(trim(both '/' from regexp_replace(trim(coalesce(p_domain,'')), '^https?://', '', 'i'))), '');
begin
  if not private.is_platform_admin() then raise exception 'Platform admins only'; end if;
  if d is not null and d !~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$' then raise exception 'Enter a domain like payments.example.com'; end if;
  if d ~ '(^|\.)(travocloud\.[a-z.]+|triploom\.in|vercel\.app|hostingersite\.com|supabase\.co)$' then raise exception 'Use the client''s own domain'; end if;
  if d is not null and exists (select 1 from public.organizations where custom_domain = d and id <> p_org) then raise exception 'This domain is already used by another organisation'; end if;
  update public.organizations set custom_domain = d, white_label = coalesce(p_white_label, false) where id = p_org;
  if not found then raise exception 'Organisation not found'; end if;
  return jsonb_build_object('custom_domain', d, 'white_label', coalesce(p_white_label, false));
end $$;
revoke execute on function public.admin_set_org_domain(uuid, text, boolean) from public, anon;
grant execute on function public.admin_set_org_domain(uuid, text, boolean) to authenticated;

-- Payment page: also tells the page whether to hide "Powered by TravoCloud" (one new key in org; nothing else changes).
create or replace function public.get_public_invoice(p_token text) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'invoice', to_jsonb(s) - 'org_id' - 'customer_id' - 'created_at',
    'org', jsonb_build_object('name', o.name, 'email', o.email, 'phone', o.phone, 'logo_url', o.logo_url, 'payment_mode', o.payment_mode,
                              'address', o.address, 'gstin', o.gstin, 'terms', o.terms, 'white_label', o.white_label),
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

-- Owners can update their organisation (settings, logo, payment mode); the domain and white-label switch stay platform-admin only.
create or replace function private.guard_org_branding() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if (new.custom_domain is distinct from old.custom_domain or new.white_label is distinct from old.white_label)
     and auth.uid() is not null and not private.is_platform_admin() then
    raise exception 'Only the platform admin can change the custom domain or white-label setting';
  end if;
  return new;
end $$;
revoke execute on function private.guard_org_branding() from public, anon, authenticated;
drop trigger if exists guard_org_branding on public.organizations;
create trigger guard_org_branding before update on public.organizations for each row execute function private.guard_org_branding();
