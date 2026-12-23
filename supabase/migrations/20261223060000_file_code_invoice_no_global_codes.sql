-- File code and Invoice No. entered by the person creating the invoice, and one invoice-code pattern for every organisation.
--   invoices.file_code    e.g. 27/03/0521/HTPT/RAG/BTPL  (optional, up to 80 characters)
--   invoices.invoice_ref  the operator's own invoice number, e.g. 1347 (optional, up to 40 characters)
--   invoices.number       now generated as INV-YYMMDD-NNNNN for every organisation (IST date + a random 5-digit number,
--                         unique across all organisations). Existing invoices keep their numbers.
alter table public.invoices add column if not exists file_code text, add column if not exists invoice_ref text;

create or replace function private.assign_invoice_number() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v text; k int := 0;
begin
  if new.number is null then
    loop
      v := 'INV-' || to_char(now() at time zone 'Asia/Kolkata', 'YYMMDD') || '-' || lpad((10000 + floor(random() * 90000))::int::text, 5, '0');
      exit when not exists (select 1 from public.invoices where number = v);
      k := k + 1;
      if k > 50 then raise exception 'Could not assign an invoice code, please try again'; end if;
    end loop;
    new.number := v;
  end if;
  new.created_by := coalesce(new.created_by, (select auth.uid()));
  return new;
end $$;

create or replace view public.invoice_summary with (security_invoker = true) as
 SELECT i.id,
    i.org_id,
    i.number,
    i.customer_id,
    c.name AS customer_name,
    c.email AS customer_email,
    i.currency,
    i.trip,
    i.travel_date,
    i.pax,
    i.issue_date,
    i.tax_pct,
    i.notes,
    i.status,
    i.public_token,
    i.created_at,
    t.subtotal,
    round(((t.subtotal * i.tax_pct) / (100)::numeric), 2) AS tax,
    round((t.subtotal * ((1)::numeric + (i.tax_pct / (100)::numeric))), 2) AS total,
    t.paid,
    (round((t.subtotal * ((1)::numeric + (i.tax_pct / (100)::numeric))), 2) - t.paid) AS due,
    ( SELECT count(*) AS count
           FROM instalments s
          WHERE (s.invoice_id = i.id)) AS instalment_count,
    n.due_date AS next_due_date,
    n.remaining AS next_due_amount,
    n.label AS next_due_label,
        CASE
            WHEN (i.status = 'draft'::text) THEN 'draft'::text
            WHEN (i.status = 'cancelled'::text) THEN 'cancelled'::text
            WHEN ((t.paid >= (round((t.subtotal * ((1)::numeric + (i.tax_pct / (100)::numeric))), 2) - 0.005)) AND (t.subtotal > (0)::numeric)) THEN 'paid'::text
            WHEN ((EXISTS ( SELECT 1
               FROM instalment_status x
              WHERE ((x.invoice_id = i.id) AND (x.status = 'overdue'::text)))) OR (EXISTS ( SELECT 1
               FROM instalment_status x
              WHERE ((x.invoice_id = i.id) AND (x.status = 'part'::text) AND (x.due_date < ((now() AT TIME ZONE 'Asia/Kolkata'::text))::date))))) THEN 'overdue'::text
            WHEN (t.paid > (0)::numeric) THEN 'partial'::text
            ELSE 'sent'::text
        END AS display_status,
    i.file_code,
    i.invoice_ref
   FROM (((invoices i
     JOIN customers c ON ((c.id = i.customer_id)))
     CROSS JOIN LATERAL ( SELECT COALESCE(( SELECT sum((l.qty * l.rate)) AS sum
                   FROM invoice_lines l
                  WHERE (l.invoice_id = i.id)), (0)::numeric) AS subtotal,
            COALESCE(( SELECT sum(p.amount) AS sum
                   FROM payments p
                  WHERE ((p.invoice_id = i.id) AND (p.status = 'success'::text))), (0)::numeric) AS paid) t)
     LEFT JOIN LATERAL ( SELECT x.due_date,
            x.remaining,
            x.label
           FROM instalment_status x
          WHERE ((x.invoice_id = i.id) AND (x.status <> 'paid'::text))
          ORDER BY x."position", x.due_date
         LIMIT 1) n ON (true));

CREATE OR REPLACE FUNCTION public.create_invoice(p jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare v_id uuid; v_org uuid := (p->>'org_id')::uuid; s numeric; k int := 0; e jsonb;
  v_by_amount boolean := coalesce(p->>'schedule_by','percent') = 'amount'; v_total numeric; v_amt numeric;
begin
  if not private.is_member(v_org) then raise exception 'Not a member of this organisation'; end if;
  if jsonb_array_length(coalesce(p->'lines','[]'::jsonb)) = 0 then raise exception 'Add at least one service'; end if;
  if jsonb_array_length(coalesce(p->'instalments','[]'::jsonb)) = 0 then raise exception 'Add at least one schedule'; end if;
  select round(coalesce(sum((x->>'qty')::numeric * (x->>'rate')::numeric),0) * (1 + coalesce((p->>'tax_pct')::numeric,0)/100), 2)
    into v_total from jsonb_array_elements(p->'lines') x;
  if v_by_amount then
    if exists(select 1 from jsonb_array_elements(p->'instalments') x where coalesce((x->>'amount')::numeric,-1) < 0) then
      raise exception 'Give every schedule an amount'; end if;
    select coalesce(sum((x->>'amount')::numeric),0) into s from jsonb_array_elements(p->'instalments') x;
    if abs(s - v_total) >= 0.01 then raise exception 'Schedule amounts add up to % but the invoice total is %', s, v_total; end if;
  else
    select coalesce(sum((x->>'pct')::numeric),0) into s from jsonb_array_elements(p->'instalments') x;
    if abs(s-100) >= 0.01 then raise exception 'Instalments must add up to 100%% (now %)', s; end if;
  end if;
  insert into public.invoices(org_id, customer_id, currency, trip, travel_date, pax, tax_pct, notes, status, file_code, invoice_ref)
  values (v_org, (p->>'customer_id')::uuid, p->>'currency', coalesce(p->>'trip',''), nullif(p->>'travel_date','')::date,
          coalesce((p->>'pax')::int,1), coalesce((p->>'tax_pct')::numeric,0), p->>'notes',
          case when coalesce((p->>'send')::boolean,false) then 'sent' else 'draft' end,
          left(nullif(btrim(p->>'file_code'),''), 80), left(nullif(btrim(p->>'invoice_ref'),''), 40))
  returning id into v_id;
  for e in select * from jsonb_array_elements(p->'lines') loop
    insert into public.invoice_lines(invoice_id, org_id, description, qty, rate, position)
    values (v_id, v_org, e->>'description', (e->>'qty')::numeric, (e->>'rate')::numeric, k); k := k+1;
  end loop; k := 0;
  for e in select * from jsonb_array_elements(p->'instalments') loop
    v_amt := case when v_by_amount then round((e->>'amount')::numeric, 2) end;
    insert into public.instalments(invoice_id, org_id, label, pct, due_date, position, amount)
    values (v_id, v_org, e->>'label',
            case when v_by_amount then case when v_total > 0 then round(v_amt / v_total * 100, 2) else 0 end else (e->>'pct')::numeric end,
            (e->>'due_date')::date, k, v_amt); k := k+1;
  end loop;
  insert into public.activity(org_id, invoice_id, text, actor)
  values (v_org, v_id, case when coalesce((p->>'send')::boolean,false) then 'Invoice created and sent' else 'Draft created' end, (select auth.uid()));
  return v_id;
end $function$;

CREATE OR REPLACE FUNCTION public.update_invoice(p_invoice uuid, p jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare i public.invoices; v_paid numeric; v_old_total numeric; v_total numeric; s numeric; k int := 0; e jsonb; v_amt numeric;
  v_by_amount boolean := coalesce(p->>'schedule_by','percent') = 'amount'; v_changes text[] := '{}'; v_cust uuid; v_cur text; v_file text; v_ref text;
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

  v_file := case when p ? 'file_code' then left(nullif(btrim(p->>'file_code'),''), 80) else i.file_code end;
  v_ref := case when p ? 'invoice_ref' then left(nullif(btrim(p->>'invoice_ref'),''), 40) else i.invoice_ref end;
  if v_file is distinct from i.file_code then v_changes := v_changes || format('file code %s', coalesce(v_file,'removed')); end if;
  if v_ref is distinct from i.invoice_ref then v_changes := v_changes || format('invoice no. %s', coalesce(v_ref,'removed')); end if;
  if v_cur <> i.currency then v_changes := v_changes || format('currency %s → %s', i.currency, v_cur); end if;
  if v_cust <> i.customer_id then v_changes := v_changes || 'guest changed'; end if;
  if abs(v_total - coalesce(v_old_total,0)) >= 0.005 then
    v_changes := v_changes || format('total %s %s → %s %s', i.currency, to_char(coalesce(v_old_total,0),'FM999,999,990.00'), v_cur, to_char(v_total,'FM999,999,990.00')); end if;

  update public.invoices set customer_id = v_cust, currency = v_cur, tax_pct = coalesce((p->>'tax_pct')::numeric,0), notes = p->>'notes',
    file_code = v_file, invoice_ref = v_ref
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
end $function$;
