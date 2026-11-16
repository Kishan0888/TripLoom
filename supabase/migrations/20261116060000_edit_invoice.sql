-- Edit an existing invoice (draft or sent). Same validation as create_invoice.
-- Rules: drafts can be edited by any member; sent invoices by owner/accounts. Paid or cancelled invoices can't be edited.
-- Once money has been received, the guest and currency are locked and the new total can't drop below what's paid.
-- The invoice number and payment link stay the same.
create or replace function public.update_invoice(p_invoice uuid, p jsonb) returns uuid
language plpgsql security definer set search_path = '' as $$
declare i public.invoices; v_paid numeric; v_old_total numeric; v_total numeric; s numeric; k int := 0; e jsonb; v_amt numeric;
  v_by_amount boolean := coalesce(p->>'schedule_by','percent') = 'amount'; v_changes text[] := '{}'; v_cust uuid; v_cur text;
begin
  select * into i from public.invoices where id = p_invoice for update;
  if i.id is null or not private.is_member(i.org_id) then raise exception 'Invoice not found'; end if;
  if i.status = 'cancelled' then raise exception 'Cancelled invoices can''t be edited'; end if;
  if i.status = 'sent' and not private.has_role(i.org_id, array['owner','accounts']) then
    raise exception 'Only owners and accounts can edit a sent invoice'; end if;
  select coalesce(sum(amount),0) into v_paid from public.payments where invoice_id = i.id and status = 'success';
  select total into v_old_total from public.invoice_summary where id = i.id;
  if i.status = 'sent' and v_paid > 0 and v_paid >= v_old_total - 0.005 then raise exception 'This invoice is paid in full and can''t be edited'; end if;
  if i.status = 'sent' and exists(select 1 from public.gateway_orders where invoice_id = i.id and status = 'initiated' and created_at > now() - interval '20 minutes') then
    raise exception 'A payment was started on this invoice in the last 20 minutes. Please try again shortly so the payment isn''t affected.'; end if;

  v_cust := coalesce((p->>'customer_id')::uuid, i.customer_id);
  v_cur := coalesce(nullif(p->>'currency',''), i.currency);
  if not exists(select 1 from public.customers where id = v_cust and org_id = i.org_id) then raise exception 'Choose a guest from this organisation'; end if;
  if v_paid > 0 and (v_cust <> i.customer_id or v_cur <> i.currency) then
    raise exception 'A payment has already been received, so the guest and currency can''t change. Cancel this invoice and create a new one instead.'; end if;

  if jsonb_array_length(coalesce(p->'lines','[]'::jsonb)) = 0 then raise exception 'Add at least one service'; end if;
  if jsonb_array_length(coalesce(p->'instalments','[]'::jsonb)) = 0 then raise exception 'Add at least one schedule'; end if;
  select round(coalesce(sum((x->>'qty')::numeric * (x->>'rate')::numeric),0) * (1 + coalesce((p->>'tax_pct')::numeric,0)/100), 2)
    into v_total from jsonb_array_elements(p->'lines') x;
  if v_total < v_paid - 0.005 then raise exception 'The new total (%) is less than the % already paid', v_total, v_paid; end if;
  if v_by_amount then
    if exists(select 1 from jsonb_array_elements(p->'instalments') x where coalesce((x->>'amount')::numeric,-1) < 0) then
      raise exception 'Give every schedule an amount'; end if;
    select coalesce(sum((x->>'amount')::numeric),0) into s from jsonb_array_elements(p->'instalments') x;
    if abs(s - v_total) >= 0.01 then raise exception 'Schedule amounts add up to % but the invoice total is %', s, v_total; end if;
  else
    select coalesce(sum((x->>'pct')::numeric),0) into s from jsonb_array_elements(p->'instalments') x;
    if abs(s-100) >= 0.01 then raise exception 'Instalments must add up to 100%% (now %)', s; end if;
  end if;

  if v_cur <> i.currency then v_changes := v_changes || format('currency %s → %s', i.currency, v_cur); end if;
  if v_cust <> i.customer_id then v_changes := v_changes || 'guest changed'; end if;
  if abs(v_total - coalesce(v_old_total,0)) >= 0.005 then
    v_changes := v_changes || format('total %s %s → %s %s', i.currency, to_char(coalesce(v_old_total,0),'FM999,999,990.00'), v_cur, to_char(v_total,'FM999,999,990.00')); end if;

  update public.invoices set customer_id = v_cust, currency = v_cur, tax_pct = coalesce((p->>'tax_pct')::numeric,0), notes = p->>'notes'
    where id = i.id;
  delete from public.invoice_lines where invoice_id = i.id;
  delete from public.instalments where invoice_id = i.id;
  for e in select * from jsonb_array_elements(p->'lines') loop
    insert into public.invoice_lines(invoice_id, org_id, description, qty, rate, position)
    values (i.id, i.org_id, e->>'description', (e->>'qty')::numeric, (e->>'rate')::numeric, k); k := k+1;
  end loop; k := 0;
  for e in select * from jsonb_array_elements(p->'instalments') loop
    v_amt := case when v_by_amount then round((e->>'amount')::numeric, 2) end;
    insert into public.instalments(invoice_id, org_id, label, pct, due_date, position, amount)
    values (i.id, i.org_id, e->>'label',
            case when v_by_amount then case when v_total > 0 then round(v_amt / v_total * 100, 2) else 0 end else (e->>'pct')::numeric end,
            (e->>'due_date')::date, k, v_amt); k := k+1;
  end loop;
  insert into public.activity(org_id, invoice_id, text, actor)
  values (i.org_id, i.id, 'Invoice edited' || case when array_length(v_changes,1) > 0 then ': ' || array_to_string(v_changes, ', ') else '' end, (select auth.uid()));
  return i.id;
end $$;
revoke execute on function public.update_invoice(uuid, jsonb) from public, anon;
grant execute on function public.update_invoice(uuid, jsonb) to authenticated;
