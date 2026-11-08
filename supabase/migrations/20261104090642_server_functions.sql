create table public.gateway_orders (
  order_id text primary key,
  org_id uuid not null references public.organizations(id) on delete cascade,
  invoice_id uuid not null references public.invoices(id) on delete cascade,
  amount numeric(14,2) not null, currency text not null,
  status text not null default 'initiated',
  response jsonb,
  created_at timestamptz not null default now()
);
create index on public.gateway_orders(invoice_id);
create index on public.gateway_orders(org_id);
alter table public.gateway_orders enable row level security;
create policy go_read on public.gateway_orders for select to authenticated using (private.is_member(org_id));

-- service-role-only wrappers (used by edge functions)
create or replace function public.server_record_payment(p_invoice uuid, p_amount numeric, p_order text, p_tracking text, p_method text, p_raw jsonb)
returns uuid language sql security definer set search_path = '' as $$
  select private.record_payment(p_invoice, p_amount, p_order, p_tracking, p_method, p_raw);
$$;
revoke execute on function public.server_record_payment(uuid,numeric,text,text,text,jsonb) from public, anon, authenticated;
grant execute on function public.server_record_payment(uuid,numeric,text,text,text,jsonb) to service_role;
grant execute on function private.record_payment(uuid,numeric,text,text,text,jsonb) to service_role;

create or replace function public.server_find_user(p_email text) returns uuid
language sql stable security definer set search_path = '' as $$
  select id from auth.users where lower(email) = lower(p_email) limit 1;
$$;
revoke execute on function public.server_find_user(text) from public, anon, authenticated;
grant execute on function public.server_find_user(text) to service_role;

-- demo_pay should not be callable once a real gateway is configured; already enforced inside.
-- tighten default function privileges
revoke execute on function public.demo_pay(text,text,boolean) from public;
grant execute on function public.demo_pay(text,text,boolean) to anon, authenticated;
revoke execute on function public.get_public_invoice(text) from public;
grant execute on function public.get_public_invoice(text) to anon, authenticated;
