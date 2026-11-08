-- Demo / trial requests from the marketing website. Anyone can submit; nobody can read through the API (view in the Supabase dashboard).
create table public.demo_requests (
  id uuid primary key default gen_random_uuid(),
  full_name text not null check (length(full_name) between 2 and 120),
  company text not null check (length(company) between 2 and 160),
  email text not null check (email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$' and length(email) <= 200),
  phone text not null check (length(phone) between 6 and 30),
  city text not null check (length(city) between 2 and 80),
  business_type text not null check (business_type in ('Domestic','Inbound / DMC','Outbound','Mixed')),
  team_size text not null check (team_size in ('1–2','3–10','11–25','26–50','50+')),
  current_software text check (length(current_software) <= 200),
  preferred_time timestamptz,
  intent text not null default 'demo' check (intent in ('demo','trial','payments')),
  consent boolean not null check (consent),
  created_at timestamptz not null default now()
);
alter table public.demo_requests enable row level security;
create policy demo_insert on public.demo_requests for insert to anon, authenticated with check (true);
create policy demo_admin_read on public.demo_requests for select to authenticated using (private.is_platform_admin());
grant insert on public.demo_requests to anon, authenticated;
