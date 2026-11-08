-- ============ per-organisation SMTP (server-only, like gateway credentials) ============
create table public.smtp_configs (
  org_id uuid primary key references public.organizations(id) on delete cascade,
  host text not null,
  port int not null check (port in (465, 2525)),
  username text not null,
  password text,
  from_name text,
  from_email text not null,
  reply_to text,
  enabled boolean not null default true,
  verified_at timestamptz,
  last_error text,
  updated_at timestamptz not null default now()
);
alter table public.smtp_configs enable row level security;
comment on table public.smtp_configs is 'Server-only: SMTP credentials. No browser policies by design; read via get_smtp (masked) and the mailer edge function.';

-- TravoCloud's own mailbox, used to deliver website demo requests to sales
create table public.platform_mail (
  id int primary key default 1 check (id = 1),
  host text, port int check (port in (465, 2525)), username text, password text,
  from_name text default 'TravoCloud Website', from_email text,
  lead_email text not null default 'sales@travocloud.com',
  enabled boolean not null default true,
  verified_at timestamptz, last_error text, updated_at timestamptz not null default now()
);
insert into public.platform_mail(id) values (1) on conflict do nothing;
alter table public.platform_mail enable row level security;

-- every email the platform sends on an organisation's behalf
create table public.email_log (
  id bigint generated always as identity primary key,
  org_id uuid not null references public.organizations(id) on delete cascade,
  invoice_id uuid references public.invoices(id) on delete cascade,
  kind text not null check (kind in ('invoice','reminder','test')),
  to_email text not null,
  status text not null check (status in ('sent','failed')),
  error text,
  actor uuid references auth.users(id),
  created_at timestamptz not null default now()
);
create index on public.email_log(org_id); create index on public.email_log(invoice_id);
alter table public.email_log enable row level security;
create policy el_read on public.email_log for select to authenticated using (private.is_member(org_id));

-- website demo requests: popup fields, plan, delivery tracking
alter table public.demo_requests alter column city drop not null;
alter table public.demo_requests add column if not exists plan text check (plan is null or length(plan) <= 40);
alter table public.demo_requests add column if not exists message text check (message is null or length(message) <= 1000);
alter table public.demo_requests add column if not exists notified_at timestamptz;
alter table public.demo_requests drop constraint if exists demo_requests_intent_check;
alter table public.demo_requests add constraint demo_requests_intent_check check (intent in ('demo','trial','payments','pricing'));

-- ============ RPCs ============
create or replace function public.get_smtp(p_org uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare c public.smtp_configs;
begin
  if not (private.is_member(p_org) or private.is_platform_admin()) then raise exception 'Not allowed'; end if;
  select * into c from public.smtp_configs where org_id = p_org;
  if c.org_id is null then return jsonb_build_object('configured', false); end if;
  return jsonb_build_object('configured', true, 'host', c.host, 'port', c.port, 'username', c.username, 'has_password', c.password is not null,
    'from_name', c.from_name, 'from_email', c.from_email, 'reply_to', c.reply_to, 'enabled', c.enabled,
    'verified_at', c.verified_at, 'last_error', c.last_error, 'updated_at', c.updated_at);
end $$;

create or replace function public.save_smtp(p_org uuid, p_host text, p_port int, p_username text, p_password text,
  p_from_name text, p_from_email text, p_reply_to text, p_enabled boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.has_role(p_org, array['owner']) then raise exception 'Only the organisation owner can change email settings'; end if;
  if p_port not in (465, 2525) then raise exception 'Use port 465 (SSL) or 2525. Ports 25 and 587 are blocked by the hosting provider.'; end if;
  if coalesce(p_from_email,'') !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Enter a valid sender email address'; end if;
  insert into public.smtp_configs(org_id, host, port, username, password, from_name, from_email, reply_to, enabled, verified_at, last_error, updated_at)
  values (p_org, trim(p_host), p_port, trim(p_username), nullif(p_password,''), nullif(trim(p_from_name),''), trim(p_from_email), nullif(trim(p_reply_to),''), p_enabled, null, null, now())
  on conflict (org_id) do update set host=excluded.host, port=excluded.port, username=excluded.username,
    password=coalesce(excluded.password, public.smtp_configs.password), from_name=excluded.from_name, from_email=excluded.from_email,
    reply_to=excluded.reply_to, enabled=excluded.enabled,
    verified_at = case when public.smtp_configs.host=excluded.host and public.smtp_configs.port=excluded.port and public.smtp_configs.username=excluded.username
                        and excluded.password is null then public.smtp_configs.verified_at else null end,
    last_error = null, updated_at = now();
end $$;

create or replace function public.delete_smtp(p_org uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.has_role(p_org, array['owner']) then raise exception 'Only the organisation owner can change email settings'; end if;
  delete from public.smtp_configs where org_id = p_org;
end $$;

create or replace function public.get_platform_mail() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare c public.platform_mail;
begin
  if not private.is_platform_admin() then raise exception 'Platform admins only'; end if;
  select * into c from public.platform_mail where id = 1;
  return jsonb_build_object('host', c.host, 'port', c.port, 'username', c.username, 'has_password', c.password is not null,
    'from_name', c.from_name, 'from_email', c.from_email, 'lead_email', c.lead_email, 'enabled', c.enabled,
    'verified_at', c.verified_at, 'last_error', c.last_error, 'updated_at', c.updated_at);
end $$;

create or replace function public.save_platform_mail(p_host text, p_port int, p_username text, p_password text,
  p_from_name text, p_from_email text, p_lead_email text, p_enabled boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not private.is_platform_admin() then raise exception 'Platform admins only'; end if;
  if p_port not in (465, 2525) then raise exception 'Use port 465 (SSL) or 2525. Ports 25 and 587 are blocked by the hosting provider.'; end if;
  if coalesce(p_lead_email,'') !~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Enter a valid email to receive demo requests'; end if;
  update public.platform_mail set host=trim(p_host), port=p_port, username=trim(p_username), password=coalesce(nullif(p_password,''), password),
    from_name=nullif(trim(p_from_name),''), from_email=trim(p_from_email), lead_email=trim(p_lead_email), enabled=p_enabled,
    verified_at=null, last_error=null, updated_at=now() where id = 1;
end $$;

revoke execute on function public.get_smtp(uuid) from public, anon;
revoke execute on function public.save_smtp(uuid,text,int,text,text,text,text,text,boolean) from public, anon;
revoke execute on function public.delete_smtp(uuid) from public, anon;
revoke execute on function public.get_platform_mail() from public, anon;
revoke execute on function public.save_platform_mail(text,int,text,text,text,text,text,boolean) from public, anon;
grant execute on function public.get_smtp(uuid) to authenticated;
grant execute on function public.save_smtp(uuid,text,int,text,text,text,text,text,boolean) to authenticated;
grant execute on function public.delete_smtp(uuid) to authenticated;
grant execute on function public.get_platform_mail() to authenticated;
grant execute on function public.save_platform_mail(text,int,text,text,text,text,text,boolean) to authenticated;

-- the activity line written at creation should not claim an email was sent; the mailer now logs real deliveries
do $$ declare d text; begin
  d := pg_get_functiondef('public.create_invoice(jsonb)'::regprocedure);
  if position('Invoice created and emailed to customer' in d) > 0 then
    execute replace(d, 'Invoice created and emailed to customer', 'Invoice created and sent');
  end if;
end $$;
