alter table public.invoices alter column public_token set default encode(extensions.gen_random_bytes(12),'hex');

create or replace function public.demo_pay(p_token text, p_mode text, p_success boolean default true) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.invoice_summary; env text; amt numeric; v_order text; v_id uuid;
begin
  select * into s from public.invoice_summary where public_token=p_token and status='sent';
  if s.id is null then raise exception 'This payment link is not valid'; end if;
  if (select status from public.organizations where id=s.org_id) <> 'active' then raise exception 'This payment link is not active'; end if;
  select coalesce(environment,'demo') into env from public.gateway_configs where org_id=s.org_id;
  if coalesce(env,'demo') <> 'demo' then raise exception 'Demo payments are disabled for this organisation'; end if;
  if s.due <= 0 then raise exception 'Nothing is due on this invoice'; end if;
  amt := case when p_mode='full' then s.due else coalesce(s.next_due_amount, s.due) end;
  if not p_success then return jsonb_build_object('ok',false,'message','Payment declined by the card issuer. No money was taken.'); end if;
  v_order := 'DEMO-' || upper(encode(extensions.gen_random_bytes(5),'hex'));
  v_id := private.record_payment(s.id, amt, v_order, '3130' || lpad((floor(random()*1e8))::text,8,'0'), 'Visa ••4242 (demo)', jsonb_build_object('demo',true));
  return jsonb_build_object('ok',true,'amount',amt,'currency',s.currency,'order_id',v_order,'payment_id',v_id);
end $$;
revoke execute on function public.demo_pay(text,text,boolean) from public;
grant execute on function public.demo_pay(text,text,boolean) to anon, authenticated;
