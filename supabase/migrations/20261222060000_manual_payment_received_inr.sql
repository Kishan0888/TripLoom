-- Record payment: money received in INR against an invoice in another currency (e.g. a USD invoice paid by INR bank transfer).
-- p_amount is what it clears on the invoice (invoice currency); p_received_amount is the INR actually received.
-- The payment is reconciled in INR: raw.fx.charged_currency = 'INR', so payment_details.settle_currency is INR and the
-- bank credit defaults to INR. The existing record_manual_payment (same-currency payments) is unchanged.
create or replace function public.record_manual_payment_inr(p_invoice uuid, p_amount numeric, p_paid_on date, p_method text, p_reference text, p_received_inr numeric)
returns uuid language plpgsql security definer set search_path = '' as $$
declare i public.invoice_summary; v_id uuid; v_rate numeric;
begin
  select * into i from public.invoice_summary where id = p_invoice;
  if i.id is null or not private.has_role(i.org_id, array['owner','accounts']) then raise exception 'Only owners and accounts can record payments'; end if;
  if i.status <> 'sent' then raise exception 'Payments can only be recorded on sent invoices'; end if;
  if i.currency = 'INR' then raise exception 'This invoice is already in INR'; end if;
  if p_amount <= 0 or p_amount > i.due + 0.005 then raise exception 'Amount must be between 0 and the balance due (%)', i.due; end if;
  if not (p_received_inr > 0) then raise exception 'Enter the INR amount received'; end if;
  v_rate := round(p_received_inr / p_amount, 6);
  v_id := private.record_payment_v2(p_invoice, p_amount, 'MAN-' || upper(encode(extensions.gen_random_bytes(5),'hex')), nullif(p_reference,''),
    coalesce(nullif(p_method,''),'Bank transfer'),
    jsonb_build_object('manual', true, 'fx', jsonb_build_object('invoice_amount', p_amount, 'invoice_currency', i.currency, 'rate', v_rate,
      'charged_amount', round(p_received_inr, 2), 'charged_currency', 'INR', 'source', 'recorded manually')),
    'manual', null, (p_paid_on::text || ' 12:00:00+05:30')::timestamptz, (select auth.uid()));
  if v_id is not null then
    update public.payments set fx_rate = v_rate, inr_amount = round(p_received_inr, 2), fee_inr = 0, net_inr = round(p_received_inr, 2) where id = v_id;
    insert into public.activity(org_id, invoice_id, text, actor) values (i.org_id, i.id,
      format('Received as INR %s (rate %s)', to_char(p_received_inr, 'FM999,999,999,990.00'), v_rate), (select auth.uid()));
  end if;
  return v_id;
end $$;
revoke execute on function public.record_manual_payment_inr(uuid, numeric, date, text, text, numeric) from public, anon;
grant execute on function public.record_manual_payment_inr(uuid, numeric, date, text, text, numeric) to authenticated;
