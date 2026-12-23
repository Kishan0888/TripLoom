import { useState } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { supabase, must } from '../../lib/supabase';
import { useLoad } from '../../lib/session';
import { useOrg } from '../../components/OrgLayout';
import { Loading, ErrorBox, Icon, StatusPill, InstPill, When, Modal, Field, Pill, useToast, copyText } from '../../components/ui';
import { OrgLogo } from '../../components/LogoUpload';
import { money, fd, fds, payLink, istDate, istTime, today, invStatus } from '../../lib/format';
import { providerName } from '../../lib/gateways';
import { emailInvoice } from '../../lib/email';
import { PayTable } from './Payments';

// Emails a payment reminder from the organisation's own mailbox (Settings → Email). The mailer logs it in the invoice activity.
export async function remind(orgId, invoiceId, name, toast) {
  toast(`Sending reminder to ${name}…`);
  const r = await emailInvoice(invoiceId, 'reminder');
  toast(r.sent ? `Reminder emailed to ${r.to}`
    : r.reason === 'not_configured' ? 'Reminders are emailed from your own mailbox. Set it up in Settings → Email.'
    : `Reminder not sent: ${r.error}`);
}

export default function InvoiceDetail() {
  const { id } = useParams();
  const { org, base, refreshCounts, can } = useOrg();
  const nav = useNavigate();
  const [recording, setRecording] = useState(false);
  const toast = useToast();
  const [confirm, setConfirm] = useState(null);
  const { data, loading, error, reload } = useLoad(async () => {
    const [inv, inst, lines, pays, act, cust, fails, orders] = await Promise.all([
      supabase.from('invoice_summary').select('*').eq('id', id).single(),
      supabase.from('instalment_status').select('*').eq('invoice_id', id).order('position'),
      supabase.from('invoice_lines').select('*').eq('invoice_id', id).order('position'),
      supabase.from('payment_details').select('*').eq('invoice_id', id).order('paid_at'),
      supabase.from('activity').select('*').eq('invoice_id', id).order('created_at', { ascending: false }),
      supabase.from('invoices').select('customers(*)').eq('id', id).single(),
      supabase.from('payment_failures').select('id,created_at,provider,amount,currency,status,reason,method,gateway_ref,order_id').eq('invoice_id', id).order('created_at', { ascending: false }),
      supabase.from('gateway_orders').select('order_id,provider,amount,currency,status,gateway_ref,created_at').eq('invoice_id', id).order('created_at', { ascending: false }),
    ]);
    return { inv: must(inv), inst: must(inst), lines: must(lines), pays: must(pays), act: must(act), cust: must(cust).customers,
      fails: fails.error ? [] : fails.data, orders: orders.error ? [] : orders.data };
  }, [id]);

  if (loading && !data) return <Loading />;
  if (error) return <><Link className="crumb" to={`${base}/invoices`}>← Invoices</Link><ErrorBox error={{ message: 'This invoice could not be found.' }} /></>;
  const { inv: i, inst, lines, pays, act, cust: c, fails, orders } = data;
  const log = transactionLog(pays, fails, orders);
  const addr = [c.address_line1, c.address_line2, [c.city, c.state, c.zip].filter(Boolean).join(', '), c.country].filter(Boolean);
  const pc = Number(i.total) ? Math.min(100, (i.paid / i.total) * 100) : 0;
  const link = payLink(i.public_token, org);
  const events = [...act.map((a) => ({ date: a.created_at, text: a.text }))];
  pays.forEach((p) => { if (p.credit_date) events.push({ date: p.credit_date + 'T12:00:00+05:30', text: `Bank credit of ${money(p.credit_amount, p.credit_currency || 'INR')} logged${p.utr ? ` · UTR ${p.utr}` : ''}` }); });
  if (!act.some((a) => /captured/i.test(a.text))) pays.forEach((p) => events.push({ date: p.paid_at, text: `Payment of ${money(p.amount, p.currency)} captured (${p.method})` }));
  events.sort((a, b) => String(b.date).localeCompare(String(a.date)));

  async function act2(kind) {
    if (kind === 'send') {
      const { error: e } = await supabase.from('invoices').update({ status: 'sent', issue_date: new Date().toISOString().slice(0, 10) }).eq('id', i.id);
      if (!e) await supabase.from('activity').insert({ org_id: org.id, invoice_id: i.id, text: 'Invoice sent to customer' });
      if (e) toast(e.message);
      else {
        const r = await emailInvoice(i.id, 'invoice');
        toast(r.sent ? `Invoice sent and emailed to ${r.to}` : r.reason === 'not_configured' ? 'Invoice sent. Share the payment link with your customer.' : `Invoice sent, but the email wasn’t sent: ${r.error}`);
      }
    } else if (kind === 'delete') {
      const { error: e } = await supabase.from('invoices').delete().eq('id', i.id);
      if (e) { toast(e.message); return; } toast('Draft deleted'); nav(`${base}/invoices`); return;
    } else if (kind === 'cancel') {
      const { error: e } = await supabase.from('invoices').update({ status: 'cancelled' }).eq('id', i.id);
      if (e) toast(e.message);
      else {
        await supabase.from('activity').insert({ org_id: org.id, invoice_id: i.id, text: 'Invoice cancelled. Payment link disabled.' });
        // let the customer know (creator in CC); only sent invoices can be cancelled, drafts are deleted instead
        const r = await emailInvoice(i.id, 'cancelled');
        toast(r.sent ? `Invoice cancelled and the customer was emailed at ${r.to}` : r.reason === 'not_configured' ? 'Invoice cancelled' : `Invoice cancelled, but the email wasn’t sent: ${r.error}`);
      }
    }
    setConfirm(null); refreshCounts(); reload();
  }

  return (
    <>
      <div className="pagehead">
        <div><Link className="crumb" to={`${base}/invoices`}>← Invoices</Link>
          <div className="dhead"><h1 style={{ fontSize: 24 }}>{i.number}</h1><StatusPill s={invStatus(i)} /></div>
          <p className="sub">{i.customer_name}{i.trip ? ` · ${i.trip}` : ''}{i.invoice_ref ? ` · Invoice No. ${i.invoice_ref}` : ''}{i.file_code ? ` · File code ${i.file_code}` : ''}</p></div>
        <div className="actions">
          <Link className="btn" to={`${base}/invoices/${i.id}/print?print=1`} target="_blank"><Icon name="inv" />Download PDF</Link>
          {(i.status === 'draft' || (i.status === 'sent' && i.display_status !== 'paid' && can(['owner', 'accounts']))) && <Link className="btn" to={`${base}/invoices/${i.id}/edit`}>Edit</Link>}
          {i.status === 'draft' && <><button className="btn danger" onClick={() => setConfirm('delete')}>Delete draft</button><button className="btn primary" onClick={() => act2('send')}>Send invoice</button></>}
          {i.status === 'sent' && <>
            {i.display_status !== 'paid' && <><button className="btn" onClick={() => remind(org.id, i.id, i.customer_name, toast).then(reload)}><Icon name="bell" />Send reminder</button>
              <button className="btn" onClick={() => copyText(link, toast)}><Icon name="link" />Copy payment link</button></>}
            {i.display_status !== 'paid' && can(['owner', 'accounts']) && <button className="btn" onClick={() => setRecording(true)}>Record payment</button>}
            {Number(i.paid) === 0 && <button className="btn ghost" onClick={() => setConfirm('cancel')}>Cancel invoice</button>}
            <a className="btn primary" href={link} target="_blank" rel="noreferrer"><Icon name="eye" />Customer view</a>
          </>}
        </div>
      </div>
      <div className="grid2">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18, minWidth: 0 }}>
          <section className="card">
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap', alignItems: 'flex-start', paddingBottom: 16, marginBottom: 16, borderBottom: '1px solid var(--line)' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {org.logo_url ? <OrgLogo org={org} size={48} /> : <b style={{ fontFamily: 'var(--f-display)', fontSize: 18 }}>{org.name}</b>}
                <span className="muted" style={{ fontSize: 12.5 }}>{[org.address, org.gstin && `GSTIN ${org.gstin}`].filter(Boolean).join(' · ')}</span>
              </div>
              <div style={{ textAlign: 'right' }}><span className="eyebrow">Invoice</span><div className="mono" style={{ fontSize: 14 }}>{i.number}</div><span className="muted" style={{ fontSize: 12.5 }}>Issued {fd(i.issue_date)}</span></div>
            </div>
            <div className="amounts"><div><span>Invoice total</span><b>{money(i.total, i.currency)}</b></div><div><span>Collected</span><b style={{ color: 'var(--good)' }}>{money(i.paid, i.currency)}</b></div><div><span>Balance</span><b>{money(Math.max(0, i.due), i.currency)}</b></div></div>
            <div className="prog" style={{ marginTop: 14, height: 8 }}><span style={{ width: `${pc}%` }} /></div>
          </section>
          <section className="card"><div className="card-h"><div><h2>Payment schedule</h2><p>Paid amounts are applied to schedules in order.</p></div></div>
            <div className="tw"><table className="t"><thead><tr><th>Schedule</th><th>Due</th><th className="right">Amount</th><th className="right">Paid</th><th>Status</th></tr></thead><tbody>
              {inst.map((s) => <tr key={s.id}><td><b>{s.label}</b><span className="l2">{Number(s.pct)}% of total</span></td><td>{fd(s.due_date)}{s.status !== 'paid' && i.status === 'sent' && <span className="l2"><When due={s.due_date} /></span>}</td>
                <td className="right num">{money(s.amount, i.currency)}</td><td className="right num">{money(s.paid_amount, i.currency)}</td><td><InstPill s={s.status} /></td></tr>)}
            </tbody></table></div>
          </section>
          <section className="card"><div className="card-h"><h2>Services</h2></div>
            <div className="tw"><table className="t"><thead><tr><th>Description</th><th className="right">Qty</th><th className="right">Rate</th><th className="right">Amount</th></tr></thead><tbody>
              {lines.map((l) => <tr key={l.id}><td>{l.description}</td><td className="right num">{Number(l.qty)}</td><td className="right num">{money(l.rate, i.currency)}</td><td className="right num">{money(l.qty * l.rate, i.currency)}</td></tr>)}
            </tbody><tfoot>
              {Number(i.tax) > 0 && <tr><td colSpan={3} className="right">Tax ({Number(i.tax_pct)}%)</td><td className="right num">{money(i.tax, i.currency)}</td></tr>}
              <tr><td colSpan={3} className="right">Total</td><td className="right num">{money(i.total, i.currency)}</td></tr></tfoot></table></div>
          </section>
          <section className="card"><div className="card-h"><div><h2>Payments on this invoice</h2><p>INR settled after conversion and gateway fees</p></div></div>
            {pays.length ? <PayTable rows={pays} base={base} onInvoice /> : <div className="empty">No payments yet.</div>}</section>
          {log.length > 0 && (
            <section className="card"><div className="card-h"><div><h2>Transaction log ({log.length})</h2><p>Every payment attempt on this invoice and its payment link: successful, failed, cancelled or left unfinished, with the gateway’s reason.</p></div></div>
              <div className="tw"><table className="t"><thead><tr><th>Date</th><th>Gateway</th><th>Order ID</th><th className="right">Amount</th><th>Result</th></tr></thead><tbody>
                {log.map((t) => (
                  <tr key={t.key}>
                    <td style={{ whiteSpace: 'nowrap' }}>{fds(istDate(t.at))}<span className="l2">{istTime(t.at)}</span></td>
                    <td>{providerName(t.provider)}{t.method && <span className="l2">{t.method}</span>}</td>
                    <td className="mono" style={{ fontSize: 12.5 }}>{t.order || '—'}{t.ref && <span className="l2">{t.ref}</span>}</td>
                    <td className="right num">{t.amount != null ? money(t.amount, t.currency || i.currency) : '—'}</td>
                    <td style={{ minWidth: 190 }}><Pill kind={t.kind === 'success' ? 'paid' : t.kind === 'started' ? '' : t.kind === 'cancelled' ? 'awaiting' : 'fail'}>{{ success: 'Success', failed: 'Failed', cancelled: 'Cancelled', started: 'No result' }[t.kind]}</Pill>
                      {t.reason && <span className="l2" style={{ whiteSpace: 'normal', marginTop: 4 }}>{t.reason}</span>}</td>
                  </tr>
                ))}
              </tbody></table></div>
            </section>
          )}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18, minWidth: 0 }}>
          <section className="card">
            <h2 style={{ marginBottom: 12 }}>Customer</h2>
            <dl className="kv"><dt>Name</dt><dd>{c.name}</dd>{c.company && <><dt>Company</dt><dd>{c.company}</dd></>}<dt>Email</dt><dd>{c.email}</dd><dt>Phone</dt><dd>{c.phone || '—'}</dd>
              <dt>Address</dt><dd>{addr.length ? addr.map((x) => <div key={x}>{x}</div>) : '—'}</dd>{c.tax_id && <><dt>Tax / VAT ID</dt><dd className="mono">{c.tax_id}</dd></>}<dt>Issued</dt><dd>{fd(i.issue_date)}</dd></dl>
            {i.trip && <><h2 style={{ margin: '18px 0 12px' }}>Trip</h2>
              <dl className="kv"><dt>Trip</dt><dd>{i.trip}</dd>{i.travel_date && <><dt>Travel</dt><dd>{fd(i.travel_date)}</dd></>}<dt>Travellers</dt><dd>{i.pax}</dd></dl></>}
          </section>
          {i.status === 'sent' && (
            <section className="card"><h2 style={{ marginBottom: 12 }}>Payment link</h2>
              <div className="copyrow"><input className="in" id="d-link" readOnly value={link} /><button className="btn" onClick={() => copyText(link, toast)}>Copy</button></div>
              <p className="muted" style={{ fontSize: 12.5, marginTop: 8 }}>Opens the invoice with a pay button for each unpaid schedule.</p></section>
          )}
          <section className="card"><h2 style={{ marginBottom: 14 }}>Activity</h2>
            <div className="timeline">{events.map((e, k) => <div className="ev" key={k}><time>{fds(istDate(e.date))}</time><span>{e.text}</span></div>)}</div></section>
        </div>
      </div>
      {recording && <RecordPayment inv={i} onClose={() => setRecording(false)} onSaved={(m) => { setRecording(false); toast(m); refreshCounts(); reload(); }} />}
      {confirm && (
        <Modal title={confirm === 'delete' ? 'Delete this draft?' : 'Cancel this invoice?'} onClose={() => setConfirm(null)}
          footer={<><button className="btn ghost" onClick={() => setConfirm(null)}>Keep it</button><button className="btn primary" onClick={() => act2(confirm)}>{confirm === 'delete' ? 'Delete draft' : 'Cancel invoice'}</button></>}>
          <p>{confirm === 'delete' ? 'The draft and its services are removed permanently.' : 'The payment link stops working. The invoice stays in your records as cancelled.'}</p>
        </Modal>
      )}
    </>
  );
}

// Every attempt: successful payments, logged failures/cancellations, and gateway orders that never came back with a result.
function transactionLog(pays, fails, orders) {
  const rows = [];
  const done = new Set();
  pays.forEach((p) => { rows.push({ key: `p${p.id}`, at: p.paid_at, kind: 'success', provider: p.gateway, method: p.method, order: p.order_id, ref: p.tracking_id, amount: p.amount, currency: p.currency,
    reason: p.gateway === 'manual' ? 'Recorded manually' : null }); if (p.order_id) done.add(p.order_id); });
  fails.forEach((f) => { rows.push({ key: `f${f.id}`, at: f.created_at, kind: f.status === 'cancelled' ? 'cancelled' : 'failed', provider: f.provider, method: f.method, order: f.order_id, ref: f.gateway_ref,
    amount: f.amount, currency: f.currency, reason: f.reason }); if (f.order_id) done.add(f.order_id); });
  orders.forEach((o) => { if (!done.has(o.order_id) && o.status !== 'paid') rows.push({ key: `o${o.order_id}`, at: o.created_at, kind: 'started', provider: o.provider, order: o.order_id,
    ref: null, amount: o.amount, currency: o.currency, reason: 'Payment page opened; no result came back (the guest may have closed the page).' }); });
  return rows.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

function RecordPayment({ inv, onClose, onSaved }) {
  const [f, setF] = useState({ amount: Number(inv.next_due_amount ?? inv.due).toFixed(2), date: today(), method: 'Bank transfer', reference: '', recvIn: inv.currency, inr: '' });
  // Non-INR invoice paid in INR (e.g. a USD invoice settled by an INR bank transfer): reconciled in INR.
  const inInr = inv.currency !== 'INR' && f.recvIn === 'INR';
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  async function save() {
    if (!(Number(f.amount) > 0) || Number(f.amount) > Number(inv.due) + 0.005) { setErr(`Enter an amount up to the balance of ${money(inv.due, inv.currency)}.`); return; }
    if (inInr && !(Number(f.inr) > 0)) { setErr('Enter the INR amount received.'); return; }
    setBusy(true);
    const { error } = inInr
      ? await supabase.rpc('record_manual_payment_inr', { p_invoice: inv.id, p_amount: Number(f.amount), p_paid_on: f.date, p_method: f.method, p_reference: f.reference.trim(), p_received_inr: Number(f.inr) })
      : await supabase.rpc('record_manual_payment', { p_invoice: inv.id, p_amount: Number(f.amount), p_paid_on: f.date, p_method: f.method, p_reference: f.reference.trim() });
    if (error) { setErr(error.message); setBusy(false); return; }
    onSaved(inInr ? `${money(f.inr, 'INR')} recorded against ${money(f.amount, inv.currency)}` : `${money(f.amount, inv.currency)} recorded`);
  }
  return (
    <Modal title="Record a payment" sub={`${inv.number} · balance ${money(inv.due, inv.currency)}`} onClose={onClose}
      footer={<><button className="btn ghost" onClick={onClose}>Cancel</button><button className="btn primary" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Record payment'}</button></>}>
      <p className="muted" style={{ fontSize: 13 }}>For money received outside the payment link: a bank transfer, cash, or a custom gateway without a webhook.</p>
      <div className="fgrid">
        {inv.currency !== 'INR' && <Field label="Received in" id="rp-cur"><select className="in" id="rp-cur" value={f.recvIn} onChange={(e) => setF({ ...f, recvIn: e.target.value })}>
          <option value={inv.currency}>{inv.currency} (invoice currency)</option><option value="INR">INR</option></select></Field>}
        {inInr && <Field label="INR amount received" id="rp-inr"><input className="in num" id="rp-inr" type="number" step="0.01" min="0" placeholder="As credited to your bank" value={f.inr} onChange={(e) => setF({ ...f, inr: e.target.value })} /></Field>}
        <Field label={inInr ? `Clears on invoice (${inv.currency})` : `Amount (${inv.currency})`} id="rp-amt"><input className="in num" id="rp-amt" type="number" step="0.01" min="0" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
        <Field label="Received on" id="rp-date"><input className="in" id="rp-date" type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field>
        <Field label="Method" id="rp-method"><select className="in" id="rp-method" value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })}>
          {['Bank transfer', 'UPI', 'Cash', 'Cheque', 'Card machine', 'Other gateway'].map((m) => <option key={m}>{m}</option>)}</select></Field>
        <Field label="Reference (optional)" id="rp-ref"><input className="in mono" id="rp-ref" placeholder="UTR, cheque no. or transaction ID" value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} /></Field>
      </div>
      {inInr && Number(f.inr) > 0 && Number(f.amount) > 0 && <p className="muted" style={{ fontSize: 13 }}>Rate {(Number(f.inr) / Number(f.amount)).toFixed(4)} INR per {inv.currency}. This payment is reconciled in INR.</p>}
      {err && <div className="alert bad">{err}</div>}
    </Modal>
  );
}
