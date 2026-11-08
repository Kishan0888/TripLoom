create extension if not exists pgcrypto;
create schema if not exists private;

-- ============ tenancy ============
create table public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique check (slug ~ '^[a-z0-9-]{2,40}$'),
  email text, phone text, gstin text, address text, logo_url text,
  invoice_prefix text not null default 'INV',
  fy text not null default '26-27',
  next_invoice_no int not null default 1,
  settle_days int not null default 3,
  fee_pct numeric(5,2) not null default 3.00,
  fee_gst numeric(5,2) not null default 18.00,
  reminder_days int not null default 3,
  terms text,
  status text not null default 'active' check (status in ('active','suspended')),
  plan text not null default 'standard',
  created_at timestamptz not null default now()
);

create table public.platform_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table public.org_members (
  org_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'sales' check (role in ('owner','accounts','sales')),
  full_name text, email text,
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index on public.org_members(user_id);

-- reference FX rates (INR per unit), maintained by platform admin
create table public.fx_rates (
  currency text primary key check (currency ~ '^[A-Z]{3}$'),
  rate_to_inr numeric(12,4) not null,
  updated_at timestamptz not null default now()
);

-- ============ operator data ============
create table public.customers (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  name text not null, email text not null, phone text, country text,
  currency text not null default 'USD',
  created_at timestamptz not null default now()
);
create index on public.customers(org_id);

create table public.items (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  name text not null, category text not null default 'General', unit text not null default 'each',
  price numeric(14,2) not null default 0, currency text not null default 'USD',
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create index on public.items(org_id);

create table public.invoices (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  number text,
  customer_id uuid not null references public.customers(id),
  currency text not null,
  trip text not null default '',
  travel_date date, pax int not null default 1,
  issue_date date not null default (now() at time zone 'Asia/Kolkata')::date,
  tax_pct numeric(5,2) not null default 0,
  notes text,
  status text not null default 'draft' check (status in ('draft','sent','cancelled')),
  public_token text not null unique default encode(gen_random_bytes(12),'hex'),
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  unique (org_id, number)
);
create index on public.invoices(org_id); create index on public.invoices(customer_id);

create table public.invoice_lines (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  org_id uuid not null references public.organizations(id) on delete cascade,
  description text not null, qty numeric(10,2) not null default 1, rate numeric(14,2) not null default 0,
  position int not null default 0
);
create index on public.invoice_lines(invoice_id); create index on public.invoice_lines(org_id);

create table public.instalments (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  org_id uuid not null references public.organizations(id) on delete cascade,
  label text not null, pct numeric(6,2) not null, due_date date not null,
  position int not null default 0
);
create index on public.instalments(invoice_id); create index on public.instalments(org_id);

create table public.payments (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  amount numeric(14,2) not null, currency text not null,
  fx_rate numeric(12,4) not null default 1,
  inr_amount numeric(14,2) not null, fee_inr numeric(14,2) not null default 0, net_inr numeric(14,2) not null,
  paid_at timestamptz not null default now(),
  gateway text not null default 'ccavenue',
  order_id text unique, tracking_id text, method text,
  status text not null default 'success' check (status in ('initiated','success','failed','aborted')),
  raw jsonb,
  created_at timestamptz not null default now()
);
create index on public.payments(org_id); create index on public.payments(invoice_id);

create table public.bank_credits (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  payment_id uuid not null unique references public.payments(id) on delete cascade,
  credit_date date not null, utr text not null, amount numeric(14,2) not null, note text,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now()
);
create index on public.bank_credits(org_id);

create table public.activity (
  id bigint generated always as identity primary key,
  org_id uuid not null references public.organizations(id) on delete cascade,
  invoice_id uuid references public.invoices(id) on delete cascade,
  text text not null, actor uuid references auth.users(id),
  created_at timestamptz not null default now()
);
create index on public.activity(org_id); create index on public.activity(invoice_id);

-- gateway credentials: never readable by browsers (no select policy); read by server functions only
create table public.gateway_configs (
  org_id uuid primary key references public.organizations(id) on delete cascade,
  provider text not null default 'ccavenue',
  environment text not null default 'demo' check (environment in ('demo','test','live')),
  merchant_id text, access_code text, working_key text,
  currencies text[] not null default array['INR','USD','EUR','GBP','AUD','AED'],
  updated_at timestamptz not null default now()
);

-- ============ helper functions (private schema, not exposed over the API) ============
create or replace function private.is_platform_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.platform_admins where user_id = (select auth.uid()));
$$;
create or replace function private.is_member(p_org uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.org_members m join public.organizations o on o.id=m.org_id
                where m.org_id = p_org and m.user_id = (select auth.uid()) and o.status='active');
$$;
create or replace function private.has_role(p_org uuid, p_roles text[]) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select 1 from public.org_members m join public.organizations o on o.id=m.org_id
                where m.org_id = p_org and m.user_id = (select auth.uid()) and m.role = any(p_roles) and o.status='active');
$$;
grant usage on schema private to authenticated, anon;
grant execute on all functions in schema private to authenticated;

-- invoice numbering: assigned when the invoice is first created
create or replace function private.assign_invoice_number() returns trigger
language plpgsql security definer set search_path = '' as $$
declare n int; o public.organizations;
begin
  if new.number is null then
    update public.organizations set next_invoice_no = next_invoice_no + 1 where id = new.org_id
      returning * into o;
    n := o.next_invoice_no - 1;
    new.number := o.invoice_prefix || '/' || o.fy || '/' || lpad(n::text, 4, '0');
  end if;
  new.created_by := coalesce(new.created_by, (select auth.uid()));
  return new;
end $$;
create trigger trg_invoice_number before insert on public.invoices for each row execute function private.assign_invoice_number();

-- keep org_id on child rows consistent with the parent invoice (prevents cross-org writes)
create or replace function private.child_org_from_invoice() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  select org_id into new.org_id from public.invoices where id = new.invoice_id;
  return new;
end $$;
create trigger trg_lines_org before insert or update on public.invoice_lines for each row execute function private.child_org_from_invoice();
create trigger trg_inst_org before insert or update on public.instalments for each row execute function private.child_org_from_invoice();

create or replace function private.credit_org_from_payment() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  select org_id into new.org_id from public.payments where id = new.payment_id;
  new.created_by := coalesce(new.created_by, (select auth.uid()));
  return new;
end $$;
create trigger trg_credit_org before insert or update on public.bank_credits for each row execute function private.credit_org_from_payment();

-- ============ row level security ============
alter table public.organizations enable row level security;
alter table public.platform_admins enable row level security;
alter table public.org_members enable row level security;
alter table public.fx_rates enable row level security;
alter table public.customers enable row level security;
alter table public.items enable row level security;
alter table public.invoices enable row level security;
alter table public.invoice_lines enable row level security;
alter table public.instalments enable row level security;
alter table public.payments enable row level security;
alter table public.bank_credits enable row level security;
alter table public.activity enable row level security;
alter table public.gateway_configs enable row level security;

create policy org_read on public.organizations for select to authenticated using (private.is_member(id) or private.is_platform_admin());
create policy org_owner_update on public.organizations for update to authenticated using (private.has_role(id, array['owner']) or private.is_platform_admin());
create policy org_admin_insert on public.organizations for insert to authenticated with check (private.is_platform_admin());

create policy pa_self on public.platform_admins for select to authenticated using (user_id = (select auth.uid()));

create policy mem_read on public.org_members for select to authenticated using (private.is_member(org_id) or private.is_platform_admin());
create policy mem_owner_write on public.org_members for update to authenticated using (private.has_role(org_id, array['owner']) or private.is_platform_admin());
create policy mem_owner_delete on public.org_members for delete to authenticated using ((private.has_role(org_id, array['owner']) and user_id <> (select auth.uid())) or private.is_platform_admin());

create policy fx_read on public.fx_rates for select to authenticated using (true);
create policy fx_admin_write on public.fx_rates for all to authenticated using (private.is_platform_admin()) with check (private.is_platform_admin());

-- operator tables: members read; writes by role
create policy cust_read on public.customers for select to authenticated using (private.is_member(org_id));
create policy cust_write on public.customers for insert to authenticated with check (private.is_member(org_id));
create policy cust_update on public.customers for update to authenticated using (private.is_member(org_id));

create policy item_read on public.items for select to authenticated using (private.is_member(org_id));
create policy item_insert on public.items for insert to authenticated with check (private.has_role(org_id, array['owner','accounts']));
create policy item_update on public.items for update to authenticated using (private.has_role(org_id, array['owner','accounts']));

create policy inv_read on public.invoices for select to authenticated using (private.is_member(org_id));
create policy inv_insert on public.invoices for insert to authenticated with check (private.is_member(org_id));
create policy inv_update on public.invoices for update to authenticated using (private.is_member(org_id));
create policy inv_delete on public.invoices for delete to authenticated using (private.is_member(org_id) and status = 'draft');

create policy line_read on public.invoice_lines for select to authenticated using (private.is_member(org_id));
create policy line_insert on public.invoice_lines for insert to authenticated with check (exists(select 1 from public.invoices i where i.id = invoice_id and private.is_member(i.org_id)));
create policy line_update on public.invoice_lines for update to authenticated using (private.is_member(org_id));
create policy line_delete on public.invoice_lines for delete to authenticated using (private.is_member(org_id));

create policy inst_read on public.instalments for select to authenticated using (private.is_member(org_id));
create policy inst_insert on public.instalments for insert to authenticated with check (exists(select 1 from public.invoices i where i.id = invoice_id and private.is_member(i.org_id)));
create policy inst_update on public.instalments for update to authenticated using (private.is_member(org_id));
create policy inst_delete on public.instalments for delete to authenticated using (private.is_member(org_id));

-- payments are written only by the gateway server functions
create policy pay_read on public.payments for select to authenticated using (private.is_member(org_id));

create policy credit_read on public.bank_credits for select to authenticated using (private.is_member(org_id));
create policy credit_insert on public.bank_credits for insert to authenticated with check (exists(select 1 from public.payments p where p.id = payment_id and private.has_role(p.org_id, array['owner','accounts'])));
create policy credit_update on public.bank_credits for update to authenticated using (private.has_role(org_id, array['owner','accounts']));
create policy credit_delete on public.bank_credits for delete to authenticated using (private.has_role(org_id, array['owner','accounts']));

create policy act_read on public.activity for select to authenticated using (private.is_member(org_id));
create policy act_insert on public.activity for insert to authenticated with check (private.is_member(org_id));
-- gateway_configs: no browser policies at all (server-only)
