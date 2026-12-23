import { useState, useMemo, useRef, useEffect } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { supabase, must } from '../../lib/supabase';
import { useLoad } from '../../lib/session';
import { useOrg } from '../../components/OrgLayout';
import { Loading, Field, Thread, useToast } from '../../components/ui';
import { money, today, addDays, fd, r2, CURRENCIES } from '../../lib/format';
import { CustomerModal } from './Customers';
import { emailInvoice } from '../../lib/email';

const PRESETS = ['100', '30,70', '50,50', '20,40,40'];
const sched = (k) => `Schedule #${k + 1}`;

export default function InvoiceNew() {
  const { org, base, refreshCounts, can } = useOrg();
  const { id: editId } = useParams(); // set when editing an existing invoice (/invoices/:id/edit)
  const nav = useNavigate();
  const toast = useToast();
  const { data, loading, reload } = useLoad(async () => {
    const [cs, items, fx, inv, lines, inst] = await Promise.all([
      supabase.from('customers').select('*').eq('org_id', org.id).order('name'),
      supabase.from('items').select('*').eq('org_id', org.id).eq('active', true).order('category').order('name'),
      supabase.from('fx_rates').select('*'),
      editId ? supabase.from('invoice_summary').select('*').eq('id', editId).single() : null,
      editId ? supabase.from('invoice_lines').select('*').eq('invoice_id', editId).order('position') : null,
      editId ? supabase.from('instalments').select('*').eq('invoice_id', editId).order('position') : null,
    ]);
    return { cs: must(cs), items: must(items), fx: Object.fromEntries(must(fx).map((r) => [r.currency, Number(r.rate_to_inr)])),
      inv: inv ? must(inv) : null, lines: lines ? must(lines) : [], inst: inst ? must(inst) : [] };
  }, [org.id, editId]);
  const t = today();
  const [d, setD] = useState({ customer_id: '', currency: 'USD', tax_pct: 0, notes: '', schedule_by: 'percent', file_code: '', invoice_ref: '',
    lines: [{ description: '', qty: 1, rate: 0 }],
    instalments: [{ label: sched(0), pct: 100, amount: '', due_date: addDays(t, 3) }] });
  const [errs, setErrs] = useState([]);
  const [busy, setBusy] = useState(false);
  const [newCust, setNewCust] = useState(null);
  const [filled, setFilled] = useState(!editId);
  const editing = data?.inv || null;
  const paidSoFar = Number(editing?.paid || 0);
  const locked = paidSoFar > 0.005; // money received: guest and currency can't change
  const editBlock = !editing ? '' : editing.status === 'cancelled' ? 'Cancelled invoices can’t be edited.'
    : editing.display_status === 'paid' ? 'This invoice is paid in full, so it can’t be edited.'
    : editing.status === 'sent' && !can(['owner', 'accounts']) ? 'Only owners and accounts can edit a sent invoice.' : '';
  const editable = !editBlock;
  useEffect(() => {
    if (!editId || filled || !data?.inv) return;
    const byAmount = data.inst.some((s) => s.amount != null);
    setD({ customer_id: data.inv.customer_id, currency: data.inv.currency, tax_pct: Number(data.inv.tax_pct) || 0, notes: data.inv.notes || '',
      file_code: data.inv.file_code || '', invoice_ref: data.inv.invoice_ref || '',
      schedule_by: byAmount ? 'amount' : 'percent',
      lines: data.lines.map((l) => ({ description: l.description, qty: Number(l.qty), rate: Number(l.rate) })),
      instalments: data.inst.map((s) => ({ label: s.label, pct: Number(s.pct), amount: s.amount != null ? Number(s.amount) : '', due_date: s.due_date })) });
    setFilled(true);
  }, [editId, filled, data]);

  const totals = useMemo(() => {
    const sub = d.lines.reduce((a, l) => a + (Number(l.qty) || 0) * (Number(l.rate) || 0), 0);
    const tax = r2(sub * (Number(d.tax_pct) || 0) / 100);
    const total = r2(sub + tax);
    let acc = 0;
    const byAmt = d.schedule_by === 'amount';
    const inst = d.instalments.map((s, k) => {
      const amt = byAmt ? r2(s.amount) : k === d.instalments.length - 1 ? r2(total - acc) : r2(total * (Number(s.pct) || 0) / 100);
      acc = r2(acc + amt); return amt;
    });
    const pcts = d.instalments.map((s, k) => (byAmt ? (total > 0 ? r2((Number(s.amount) || 0) / total * 100) : 0) : Number(s.pct) || 0));
    return { sub: r2(sub), tax, total, inst, pcts, pctSum: r2(d.instalments.reduce((a, s) => a + (Number(s.pct) || 0), 0)),
      amtSum: r2(d.instalments.reduce((a, s) => a + (Number(s.amount) || 0), 0)) };
  }, [d]);

  if ((loading && !data) || (editId && !filled)) return <Loading />;
  const cust = data.cs.find((c) => c.id === d.customer_id);
  const fx = (c) => (c === 'INR' ? 1 : data.fx[c] || 1);
  const upd = (k, v) => setD((p) => ({ ...p, [k]: v }));
  const updLine = (i, k, v) => setD((p) => ({ ...p, lines: p.lines.map((l, j) => (j === i ? { ...l, [k]: v } : l)) }));
  const updInst = (i, k, v) => setD((p) => ({ ...p, instalments: p.instalments.map((l, j) => (j === i ? { ...l, [k]: v } : l)) }));
  function addItem(id) {
    const it = data.items.find((x) => x.id === id); if (!it) return;
    const rate = r2(Number(it.price) * fx(it.currency) / fx(d.currency));
    const line = { description: it.name, qty: 1, rate };
    setD((p) => {
      const blank = p.lines.findIndex((l) => !l.description.trim() && !(Number(l.rate) > 0));
      const lines = [...p.lines]; if (blank >= 0) lines[blank] = line; else lines.push(line);
      return { ...p, lines };
    });
  }
  // Splits the total by percentages; the last schedule takes the rounding difference.
  const splitAmounts = (pcts, total) => { let acc = 0; return pcts.map((pc, k) => { const a = k === pcts.length - 1 ? r2(total - acc) : r2(total * pc / 100); acc = r2(acc + a); return a; }); };
  function preset(key) {
    const pcts = key.split(',').map(Number);
    const amts = splitAmounts(pcts, totals.total);
    setD((p) => ({ ...p, instalments: pcts.map((pct, k) => ({ label: sched(k), pct, amount: amts[k] || '',
      due_date: p.instalments[k]?.due_date || (k === 0 ? addDays(t, 3) : addDays(t, 30 * k)) })) }));
  }
  const presetOn = (key) => { const pcts = key.split(','); return pcts.length === d.instalments.length && pcts.every((pc, k) => Math.abs(totals.pcts[k] - Number(pc)) < 0.01); };
  function setScheduleBy(mode) {
    if (mode === d.schedule_by) return;
    setD((p) => {
      if (mode === 'amount') return { ...p, schedule_by: mode, instalments: p.instalments.map((s, k) => ({ ...s, amount: totals.inst[k] || '' })) };
      let acc = 0;
      return { ...p, schedule_by: mode, instalments: p.instalments.map((s, k) => {
        const pc = k === p.instalments.length - 1 ? r2(100 - acc) : (totals.total > 0 ? r2((Number(s.amount) || 0) / totals.total * 100) : 0); acc = r2(acc + pc); return { ...s, pct: pc }; }) };
    });
  }
  const byAmt = d.schedule_by === 'amount';
  const schedOk = byAmt ? Math.abs(totals.amtSum - totals.total) < 0.01 : Math.abs(totals.pctSum - 100) < 0.01;
  function validate() {
    const e = [];
    if (!d.customer_id) e.push('Choose a guest.');
    if (!d.lines.some((l) => l.description.trim() && l.qty * l.rate > 0)) e.push('Add at least one service with a quantity and rate.');
    if (!schedOk) e.push(byAmt ? `Schedules add up to ${money(totals.amtSum, d.currency)}. They must equal the invoice total of ${money(totals.total, d.currency)}.` : `Schedules add up to ${totals.pctSum}%. They must total 100%.`);
    if (d.instalments.some((s) => !s.due_date)) e.push('Give every schedule a due date.');
    return e;
  }
  async function saveEdit(email) {
    const e = validate();
    if (paidSoFar > 0.005 && totals.total < paidSoFar - 0.005) e.push(`The new total can’t be less than the ${money(paidSoFar, d.currency)} already paid.`);
    setErrs(e); if (e.length) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    setBusy(true);
    const lines = d.lines.filter((l) => l.description.trim() && l.qty * l.rate > 0).map((l) => ({ description: l.description.trim(), qty: Number(l.qty), rate: Number(l.rate) }));
    const { error } = await supabase.rpc('update_invoice', { p_invoice: editId, p: { customer_id: d.customer_id, currency: d.currency, tax_pct: d.tax_pct, notes: d.notes,
      file_code: d.file_code.trim(), invoice_ref: d.invoice_ref.trim(),
      schedule_by: d.schedule_by, lines,
      instalments: d.instalments.map((s, k) => ({ label: s.label || sched(k), pct: Number(s.pct), amount: byAmt ? Number(s.amount) || 0 : undefined, due_date: s.due_date || addDays(t, 30) })) } });
    if (error) { setBusy(false); setErrs([error.message]); window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    if (email) {
      const r = await emailInvoice(editId, 'invoice');
      toast(r.sent ? `Invoice updated and emailed to ${r.to}` : r.reason === 'not_configured' ? 'Invoice updated. Set up Settings → Email to email invoices automatically.' : `Invoice updated, but the email wasn’t sent: ${r.error}`);
    } else toast('Invoice updated');
    setBusy(false);
    refreshCounts(); nav(`${base}/invoices/${editId}`);
  }
  async function save(send) {
    const e = send ? validate() : (!d.customer_id ? ['Choose a customer before saving a draft.'] : []);
    setErrs(e); if (e.length) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    setBusy(true);
    const lines = d.lines.filter((l) => l.description.trim() && l.qty * l.rate > 0).map((l) => ({ description: l.description.trim(), qty: Number(l.qty), rate: Number(l.rate) }));
    const { data: id, error } = await supabase.rpc('create_invoice', { p: { org_id: org.id, customer_id: d.customer_id, currency: d.currency, tax_pct: d.tax_pct, notes: d.notes, trip: '', pax: 1, send,
      file_code: d.file_code.trim(), invoice_ref: d.invoice_ref.trim(),
      schedule_by: d.schedule_by,
      lines: lines.length ? lines : [{ description: 'To be confirmed', qty: 1, rate: 0 }],
      instalments: d.instalments.map((s, k) => ({ label: s.label || sched(k), pct: Number(s.pct), amount: byAmt ? Number(s.amount) || 0 : undefined, due_date: s.due_date || addDays(t, 30) })) } });
    if (error) { setBusy(false); setErrs([error.message]); window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    if (send) {
      const r = await emailInvoice(id, 'invoice');
      toast(r.sent ? `Invoice created and emailed to ${r.to}`
        : r.reason === 'not_configured' ? `Invoice created. Share the payment link with ${cust?.name}, or set up Settings → Email to send invoices automatically.`
        : `Invoice created, but the email wasn’t sent: ${r.error}`);
    } else toast('Draft saved');
    setBusy(false);
    refreshCounts(); nav(`${base}/invoices/${id}`);
  }

  return (
    <>
      <div className="pagehead">
        {editId ? <>
          <div><Link className="crumb" to={`${base}/invoices/${editId}`}>← {editing?.number || 'Invoice'}</Link><h1>Edit invoice</h1></div>
          <div className="actions"><Link className="btn ghost" to={`${base}/invoices/${editId}`}>Cancel</Link>
            {editing?.status === 'sent'
              ? <><button className="btn" onClick={() => saveEdit(false)} disabled={busy || !editable}>Save changes</button><button className="btn primary" onClick={() => saveEdit(true)} disabled={busy || !editable}>{busy ? 'Saving…' : 'Save & email guest'}</button></>
              : <button className="btn primary" onClick={() => saveEdit(false)} disabled={busy || !editable}>{busy ? 'Saving…' : 'Save changes'}</button>}</div>
        </> : <>
          <div><Link className="crumb" to={`${base}/invoices`}>← Invoices</Link><h1>New invoice</h1></div>
          <div className="actions"><Link className="btn ghost" to={`${base}/invoices`}>Discard</Link><button className="btn" onClick={() => save(false)} disabled={busy}>Save draft</button><button className="btn primary" onClick={() => save(true)} disabled={busy}>{busy ? 'Saving…' : 'Create & send'}</button></div>
        </>}
      </div>
      {editId && editing && !editable && <div className="alert warn" style={{ marginBottom: 16 }}>{editBlock}</div>}
      {editId && editing && editable && editing.status === 'sent' && <div className={`alert ${locked ? 'warn' : 'info'}`} style={{ marginBottom: 16 }}>The invoice number and payment link stay the same, and changes show on the payment link straight away.{locked && ` ${money(paidSoFar, d.currency)} has already been paid, so the guest and currency are locked.`}</div>}
      {errs.length > 0 && <div className="alert bad">{errs.map((x) => <div key={x}>{x}</div>)}</div>}
      <div className="builder">
        <div className="bmain">
          <section className="card"><div className="card-h"><h2>Guest</h2><button className="link" onClick={() => setNewCust({})}>+ New guest</button></div>
            <div className="fgrid">
              <Field label="Search by email" id="b-cust"><GuestPicker customers={data.cs} value={d.customer_id} locked={locked}
                onPick={(c) => setD((p) => ({ ...p, customer_id: c?.id || '', currency: c?.currency || p.currency }))} onNew={(email) => setNewCust({ email })} /></Field>
              <Field label="Invoice currency" id="b-cur" hint="The guest pays in this currency. You receive INR."><select className="in" id="b-cur" value={d.currency} disabled={locked} onChange={(e) => upd('currency', e.target.value)}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></Field>
              <Field label="File Code" id="b-file"><input className="in mono" id="b-file" maxLength={80} placeholder="e.g. 27/03/0521/HTPT/RAG/BTPL" value={d.file_code} onChange={(e) => upd('file_code', e.target.value)} /></Field>
              <Field label="Invoice No." id="b-ref"><input className="in mono" id="b-ref" maxLength={40} placeholder="e.g. 1347" value={d.invoice_ref} onChange={(e) => upd('invoice_ref', e.target.value)} /></Field>
            </div>
          </section>
          <section className="card"><div className="card-h"><h2>Services</h2></div>
            <div className="tw"><table className="t lines"><thead><tr><th style={{ minWidth: 200 }}>Description</th><th style={{ width: 80 }}>Qty</th><th style={{ width: 130 }}>Rate ({d.currency})</th><th className="right" style={{ width: 130 }}>Amount</th><th style={{ width: 40 }} /></tr></thead><tbody>
              {d.lines.map((l, k) => (
                <tr key={k}>
                  <td><input className="in" id={`ld-${k}`} value={l.description} onChange={(e) => updLine(k, 'description', e.target.value)} placeholder="Service or package" /></td>
                  <td><input className="in num" id={`lq-${k}`} type="number" min="0" value={l.qty} onChange={(e) => updLine(k, 'qty', e.target.value)} /></td>
                  <td><input className="in num" id={`lr-${k}`} type="number" min="0" step="0.01" value={l.rate} onChange={(e) => updLine(k, 'rate', e.target.value)} /></td>
                  <td className="right num">{money((Number(l.qty) || 0) * (Number(l.rate) || 0), d.currency)}</td>
                  <td><button className="btn ghost sm" aria-label="Remove line" disabled={d.lines.length < 2} onClick={() => setD((p) => ({ ...p, lines: p.lines.filter((_, j) => j !== k) }))}>✕</button></td>
                </tr>
              ))}
            </tbody></table></div>
            <div className="addrow">
              <select className="in sm" id="b-additem" style={{ width: 'auto', maxWidth: 280 }} value="" onChange={(e) => addItem(e.target.value)}>
                <option value="">+ Add from catalogue</option>{data.items.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>
              <button className="btn sm" onClick={() => setD((p) => ({ ...p, lines: [...p.lines, { description: '', qty: 1, rate: 0 }] }))}>Add custom line</button>
              <div className="field" style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginLeft: 'auto' }}><label htmlFor="b-tax">Tax %</label><input className="in sm num" id="b-tax" type="number" min="0" step="0.01" style={{ width: 80 }} value={d.tax_pct} onChange={(e) => upd('tax_pct', e.target.value)} /></div>
            </div>
            <p className="muted" style={{ fontSize: 12.5, marginTop: 10 }}>Catalogue prices convert at the platform’s reference rate. Edit any rate before sending.</p>
          </section>
          <section className="card"><div className="card-h"><div><h2>Payment schedule</h2><p>Each schedule gets its own due date and pay button on the payment link.</p></div>
            <div className="seg" role="group" aria-label="Schedule by">
              <button type="button" className={!byAmt ? 'on' : ''} onClick={() => setScheduleBy('percent')}>% of total</button>
              <button type="button" className={byAmt ? 'on' : ''} onClick={() => setScheduleBy('amount')}>Amount</button></div></div>
            <div className="presets">{PRESETS.map((k) => <button key={k} className={`chip ${presetOn(k) ? 'on' : ''}`} onClick={() => preset(k)}>{k === '100' ? 'Full payment' : k.replace(/,/g, ' / ')}</button>)}</div>
            <div className="tw"><table className="t lines"><thead><tr><th style={{ minWidth: 150 }}>Schedule</th><th style={{ width: 130 }}>{byAmt ? `Amount (${d.currency})` : '% of total'}</th><th style={{ width: 160 }}>Due date</th><th className="right" style={{ width: 130 }}>{byAmt ? '% of total' : 'Amount'}</th><th style={{ width: 40 }} /></tr></thead><tbody>
              {d.instalments.map((s, k) => (
                <tr key={k}>
                  <td><input className="in" id={`sl-${k}`} value={s.label} onChange={(e) => updInst(k, 'label', e.target.value)} /></td>
                  <td>{byAmt
                    ? <input className="in num" id={`sa-${k}`} type="number" min="0" step="0.01" value={s.amount} onChange={(e) => updInst(k, 'amount', e.target.value)} />
                    : <input className="in num" id={`sp-${k}`} type="number" min="0" max="100" step="0.01" value={s.pct} onChange={(e) => updInst(k, 'pct', e.target.value)} />}</td>
                  <td><input className="in" id={`sd-${k}`} type="date" value={s.due_date} onChange={(e) => updInst(k, 'due_date', e.target.value)} /></td>
                  <td className="right num">{byAmt ? `${totals.pcts[k]}%` : money(totals.inst[k], d.currency)}</td>
                  <td><button className="btn ghost sm" aria-label="Remove schedule" disabled={d.instalments.length < 2} onClick={() => setD((p) => ({ ...p, instalments: p.instalments.filter((_, j) => j !== k) }))}>✕</button></td>
                </tr>
              ))}
            </tbody></table></div>
            <div className="addrow">
              <button className="btn sm" onClick={() => setD((p) => ({ ...p, instalments: [...p.instalments, { label: sched(p.instalments.length),
                pct: Math.max(0, r2(100 - totals.pctSum)), amount: Math.max(0, r2(totals.total - totals.amtSum)) || '', due_date: addDays(p.instalments.at(-1)?.due_date || t, 30) }] }))}>Add schedule</button>
              <span style={{ marginLeft: 'auto', fontSize: 13, fontWeight: 600, color: schedOk ? 'var(--good)' : 'var(--bad)' }}>
                {byAmt ? (schedOk ? `Adds up to ${money(totals.total, d.currency)}` : `Adds up to ${money(totals.amtSum, d.currency)} of ${money(totals.total, d.currency)}.`)
                  : (schedOk ? 'Adds up to 100%' : `Adds up to ${totals.pctSum}%. Make it 100%.`)}</span>
            </div>
          </section>
          <section className="card"><div className="card-h"><h2>Note to customer</h2></div><textarea className="in" id="b-notes" rows={3} placeholder="Shown on the payment page" value={d.notes} onChange={(e) => upd('notes', e.target.value)} /></section>
        </div>
        <aside><div className="card sticky">
          <span className="eyebrow">Summary</span>
          <div style={{ margin: '10px 0 14px' }}>{cust ? <><b>{cust.name}</b><div className="muted" style={{ fontSize: 12.5 }}>{cust.email}</div></> : <span className="muted">No guest chosen yet</span>}</div>
          <div className="sumrow"><span className="sub">Subtotal</span><span className="num">{money(totals.sub, d.currency)}</span></div>
          {Number(d.tax_pct) > 0 && <div className="sumrow"><span className="sub">Tax ({d.tax_pct}%)</span><span className="num">{money(totals.tax, d.currency)}</span></div>}
          <div className="sumrow total"><span>Total</span><span className="num">{money(totals.total, d.currency)}</span></div>
          <div style={{ marginTop: 16 }}><Thread currency={d.currency} money={money} items={d.instalments.map((s, k) => ({ label: s.label, amount: totals.inst[k], sub: `${s.due_date ? fd(s.due_date) : 'No due date'} · ${totals.pcts[k]}%` }))} /></div>
          <p className="muted" style={{ fontSize: 12.5, marginTop: 12 }}>One payment link opens the invoice with a pay button for each schedule.</p>
        </div></aside>
      </div>
      {newCust && <CustomerModal initial={newCust} onClose={() => setNewCust(null)} onSaved={(c) => { setNewCust(null); reload(); setD((p) => ({ ...p, customer_id: c.id, currency: c.currency })); toast(`${c.name} added`); }} />}
    </>
  );
}

// Search guests by email (or name / company). If nobody matches, offer to add a new guest with that email.
function GuestPicker({ customers, value, onPick, onNew, locked }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  useEffect(() => {
    const close = (e) => { if (box.current && !box.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', close); return () => document.removeEventListener('mousedown', close);
  }, []);
  const sel = customers.find((c) => c.id === value);
  if (sel) {
    return (
      <div className="gpick-sel">
        <div className="grow"><b>{sel.name}</b><div className="muted" style={{ fontSize: 12.5 }}>{[sel.email, sel.company, [sel.city, sel.country].filter(Boolean).join(', ')].filter(Boolean).join(' · ')}</div></div>
        {!locked && <button type="button" className="btn sm ghost" onClick={() => { onPick(null); setQ(''); setOpen(true); }}>Change</button>}
      </div>
    );
  }
  const ql = q.trim().toLowerCase();
  const hits = ql ? customers.filter((c) => `${c.email} ${c.name} ${c.company || ''}`.toLowerCase().includes(ql)).slice(0, 8) : customers.slice(0, 8);
  const isEmail = /^\S+@\S+\.\S+$/.test(q.trim());
  const exact = customers.some((c) => c.email.trim().toLowerCase() === ql);
  return (
    <div className="gpick" ref={box}>
      <input className="in" id="b-cust" type="search" autoComplete="off" placeholder="Search guest by email" value={q}
        onFocus={() => setOpen(true)} onChange={(e) => { setQ(e.target.value); setOpen(true); }}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (hits[0]) onPick(hits[0]); else if (isEmail) onNew(q.trim()); } }} />
      {open && (
        <div className="gpick-list" role="listbox">
          {hits.map((c) => (
            <button type="button" role="option" key={c.id} onClick={() => { onPick(c); setOpen(false); }}>
              <b>{c.email}</b><span>{[c.name, c.company].filter(Boolean).join(' · ')} · {c.currency}</span></button>
          ))}
          {hits.length === 0 && <div className="gpick-empty">{ql ? 'No guest with this email.' : 'No guests yet.'}</div>}
          {!exact && <button type="button" className="gpick-new" onClick={() => { setOpen(false); onNew(isEmail ? q.trim() : ''); }}>+ Add new guest{isEmail ? ` with ${q.trim()}` : ''}</button>}
        </div>
      )}
    </div>
  );
}
