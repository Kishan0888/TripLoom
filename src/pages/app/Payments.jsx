import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { supabase, must } from '../../lib/supabase';
import { useLoad } from '../../lib/session';
import { useOrg } from '../../components/OrgLayout';
import { Loading, ErrorBox, SettlePill, Pill, Modal, Field, When, Empty, useToast } from '../../components/ui';
import { money, inr0, fd, fds, istDate, istTime, today, diffDays, r2 } from '../../lib/format';
import { providerName } from '../../lib/gateways';

export function PayTable({ rows, base, onInvoice }) {
  if (!rows.length) return <Empty>No payments in this view.</Empty>;
  return (
    <div className="tw"><table className="t"><thead><tr><th>Date</th>{!onInvoice && <th>Customer & invoice</th>}<th>Gateway & reference</th><th className="right">Amount paid</th><th className="right">INR gross</th><th className="right">Fee</th><th className="right">Net to bank</th><th>Settlement</th></tr></thead><tbody>
      {rows.map((p) => (
        <tr key={p.id}>
          <td>{fds(istDate(p.paid_at))}<span className="l2">{istTime(p.paid_at)}</span></td>
          {!onInvoice && <td><b>{p.customer_name}</b><span className="l2"><Link className="link" to={`${base}/invoices/${p.invoice_id}`}>{p.invoice_number}</Link></span></td>}
          <td><span className="mono">{p.tracking_id || '—'}</span><span className="l2">{providerName(p.gateway)} · {p.method}</span></td>
          <td className="right num"><b>{money(p.amount, p.currency)}</b>{p.currency !== 'INR' && <span className="l2">@ {Number(p.fx_rate)}</span>}</td>
          <td className="right num">{money(p.inr_amount, 'INR')}</td>
          <td className="right num muted">−{money(p.fee_inr, 'INR')}</td>
          <td className="right num"><b>{money(p.net_inr, 'INR')}</b></td>
          <td><SettlePill s={p.settlement_status} /></td>
        </tr>
      ))}
    </tbody></table></div>
  );
}

// Reconciliation is done in the currency the guest paid in. Credits logged before this existed were entered in INR (credit_currency 'INR').
const credCur = (p) => p.credit_currency || 'INR';
// currency the bank credit arrives in: the payment's currency, or INR for an AMEX payment converted to INR
const settleCur = (p) => p.settle_currency || p.currency;
const expectedFor = (p) => (credCur(p) === p.currency ? Number(p.net_amount ?? p.net_inr) : Number(p.net_inr));
// Totals across currencies, e.g. "₹1,20,000 + $1,250.00"
function perCurrency(rows, val, cur) {
  const t = {}; rows.forEach((p) => { const c = cur(p); t[c] = (t[c] || 0) + val(p); });
  const ks = Object.keys(t).sort((a, b) => (a === 'INR' ? -1 : b === 'INR' ? 1 : a.localeCompare(b)));
  return ks.length ? ks.map((c) => (c === 'INR' ? inr0(t[c]) : money(t[c], c))).join(' + ') : inr0(0);
}
function signedPerCurrency(rows) {
  const t = {}; rows.forEach((p) => { const c = credCur(p); t[c] = (t[c] || 0) + (Number(p.credit_amount) - expectedFor(p)); });
  const ks = Object.keys(t).filter((c) => Math.abs(t[c]) >= 0.005);
  return { bad: ks.length > 0, text: ks.length ? ks.map((c) => `${t[c] < 0 ? '−' : '+'}${money(Math.abs(t[c]), c)}`).join(' ') : money(0, 'INR') };
}

// Payments Received: every payment (gateway or recorded by the team) and its bank reconciliation, in one place.
// Filters: all, marked paid (recorded by the team), paid and pending reconciliation, paid and reconciled.
// Reconciliation is in the currency the money was received in (settle_currency), e.g. INR for a USD invoice paid in INR.
const FILTERS = [['all', 'All payments'], ['manual', 'Marked paid'], ['pending', 'Paid · pending reconciliation'], ['reconciled', 'Paid · reconciled']];
const inFilter = (p, f) => (f === 'manual' ? p.gateway === 'manual' : f === 'pending' ? p.settlement_status !== 'credited' : f === 'reconciled' ? p.settlement_status === 'credited' : true);

export default function Payments() {
  const { org, base, can, refreshCounts } = useOrg();
  const toast = useToast();
  const [sp, setSp] = useSearchParams();
  const f = FILTERS.some(([k]) => k === sp.get('f')) ? sp.get('f') : 'all';
  const setF = (k) => setSp(k === 'all' ? {} : { f: k }, { replace: true });
  const [q, setQ] = useState('');
  const [logging, setLogging] = useState(null);
  const { data, loading, error, reload } = useLoad(async () => must(await supabase.from('payment_details').select('*').eq('org_id', org.id).order('paid_at', { ascending: false })), [org.id]);
  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  const match = (p) => !q || `${p.customer_name} ${p.invoice_number} ${p.tracking_id} ${p.utr ?? ''}`.toLowerCase().includes(q.toLowerCase());
  const rows = data.filter((p) => inFilter(p, f) && match(p));
  const pend = data.filter((p) => p.settlement_status !== 'credited');
  const done = data.filter((p) => p.settlement_status === 'credited');
  const late = pend.filter((p) => p.settlement_status === 'late');
  const canWrite = can(['owner', 'accounts']);
  const count = (k) => data.filter((p) => inFilter(p, k)).length;
  return (
    <>
      <div className="pagehead"><div><h1>Payments Received</h1><p className="sub">Every payment captured through your gateways or marked paid by your team, and its bank reconciliation (usually {org.settle_days} days after payment).</p></div></div>
      <div className="kpis">
        <div className="kpi"><span className="k">Received</span><span className="v">{inr0(data.reduce((a, p) => a + Number(p.inr_amount), 0))}</span><span className="s">{data.length} payments · INR equivalent</span></div>
        <div className="kpi loud"><span className="k">Pending reconciliation</span><span className="v">{perCurrency(pend, (p) => Number(p.net_amount ?? p.net_inr), settleCur)}</span><span className="s">{pend.length} payments awaiting bank credit</span></div>
        <div className="kpi"><span className="k"><i style={{ background: 'var(--good)' }} />Reconciled</span><span className="v">{perCurrency(done, (p) => Number(p.credit_amount), credCur)}</span><span className="s">{done.length} matched to bank credits</span></div>
        <div className="kpi"><span className="k"><i style={{ background: 'var(--bad)' }} />Credit late</span><span className="v">{late.length}</span><span className="s">Past T+{org.settle_days}. Check with your gateway.</span></div>
      </div>
      <section className="card">
        <div className="toolbar"><div className="chips">{FILTERS.map(([k, l]) => <button key={k} className={`chip ${f === k ? 'on' : ''}`} onClick={() => setF(k)}>{l} ({count(k)})</button>)}</div>
          <input className="in sm search" type="search" placeholder="Search customer, invoice, reference or UTR" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        {!rows.length ? <Empty>No payments in this view.</Empty> : (
          <div className="tw"><table className="t"><thead><tr><th>Date</th><th>Customer & invoice</th><th>Gateway & reference</th><th className="right">Amount paid</th><th className="right">Net to bank</th><th>Reconciliation</th><th /></tr></thead><tbody>
            {rows.map((p) => {
              const sc = settleCur(p), fx = p.raw?.fx;
              const credited = p.settlement_status === 'credited';
              const cc = credCur(p), dv = credited ? r2(Number(p.credit_amount) - expectedFor(p)) : 0;
              const lateBy = diffDays(p.expected_credit_date, today());
              return (
                <tr key={p.id}>
                  <td>{fds(istDate(p.paid_at))}<span className="l2">{p.gateway === 'manual' ? 'Marked paid' : istTime(p.paid_at)}</span></td>
                  <td><b>{p.customer_name}</b><span className="l2"><Link className="link" to={`${base}/invoices/${p.invoice_id}`}>{p.invoice_number}</Link></span></td>
                  <td><span className="mono">{p.tracking_id || '—'}</span><span className="l2">{providerName(p.gateway)} · {p.method}</span></td>
                  <td className="right num"><b>{money(p.amount, p.currency)}</b>
                    {fx?.charged_currency && fx.charged_currency !== p.currency ? <span className="l2">received {money(fx.charged_amount, fx.charged_currency)}</span>
                      : p.currency !== 'INR' && <span className="l2">@ {Number(p.fx_rate)}</span>}</td>
                  <td className="right num"><b>{money(p.net_amount ?? p.net_inr, sc)}</b>{Number(p.fee_inr) > 0 && <span className="l2">after {money(p.fee_inr, 'INR')} fee</span>}</td>
                  <td>{credited ? (<>
                      {Math.abs(dv) < 0.005 ? <Pill kind="ok">Reconciled</Pill> : <Pill kind="warn">Reconciled {dv > 0 ? '+' : '−'}{money(Math.abs(dv), cc)}</Pill>}
                      <span className="l2">{fds(p.credit_date)} · <span className="mono">{p.utr}</span></span></>)
                    : (<><SettlePill s={p.settlement_status} />
                      <span className="l2">{p.settlement_status === 'late' ? <span className="when bad">{lateBy} day{lateBy === 1 ? '' : 's'} late</span> : <>Expected by {fds(p.expected_credit_date)}</>}</span></>)}</td>
                  <td className="right">{!credited && canWrite && <button className="btn sm primary" onClick={() => setLogging(p)}>Mark reconciled</button>}</td>
                </tr>
              );
            })}
          </tbody></table></div>)}
      </section>
      {logging && <CreditModal p={logging} onClose={() => setLogging(null)} onSaved={(amt, utr) => { const c = settleCur(logging); setLogging(null); toast(`Reconciled ${money(amt, c)} · ${utr}`); refreshCounts(); reload(); }} />}
    </>
  );
}

function CreditModal({ p, onClose, onSaved }) {
  const { org } = useOrg();
  const cur = settleCur(p), expected = Number(p.net_amount ?? p.net_inr);
  const [f, setF] = useState({ date: today(), amt: expected.toFixed(2), utr: '', note: '' });
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const dv = r2(Number(f.amt) - expected);
  async function save() {
    const e = [];
    if (!f.date) e.push('Pick the credit date.'); if (!f.utr.trim()) e.push('Enter the UTR or bank reference from your statement.');
    if (!(Number(f.amt) > 0)) e.push('Enter the amount credited.'); if (f.date && f.date < istDate(p.paid_at)) e.push('Credit date cannot be before the payment date.');
    if (e.length) { setErr(e.join(' ')); return; }
    setBusy(true);
    const { error } = await supabase.from('bank_credits').insert({ org_id: org.id, payment_id: p.id, currency: cur, credit_date: f.date, utr: f.utr.trim(), amount: Number(f.amt), note: f.note.trim() || null });
    if (error) { setErr(error.message); setBusy(false); return; }
    await supabase.from('activity').insert({ org_id: org.id, invoice_id: p.invoice_id, text: `Bank credit of ${money(f.amt, cur)} logged · UTR ${f.utr.trim()}` });
    onSaved(Number(f.amt), f.utr.trim());
  }
  return (
    <Modal title="Log bank credit" sub={`${p.customer_name} · ${p.invoice_number}`} onClose={onClose}
      footer={<><button className="btn ghost" onClick={onClose}>Cancel</button><button className="btn primary" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Mark as reconciled'}</button></>}>
      <dl className="kv" style={{ background: 'var(--surface-2)', padding: '12px 14px', borderRadius: 10 }}>
        <dt>Payment</dt><dd>{money(p.amount, p.currency)} on {fd(istDate(p.paid_at))}</dd><dt>Gateway ref.</dt><dd className="mono">{p.tracking_id}</dd><dt>Expected net</dt><dd className="num">{money(expected, cur)}{cur !== 'INR' && <span className="muted"> (≈ {money(p.net_inr, 'INR')} at {Number(p.fx_rate)})</span>}</dd>
      </dl>
      <div className="fgrid">
        <Field label="Credit date" id="lc-date"><input className="in" id="lc-date" type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field>
        <Field label={`Amount credited (${cur})`} id="lc-amt"><input className="in num" id="lc-amt" type="number" step="0.01" value={f.amt} onChange={(e) => setF({ ...f, amt: e.target.value })} /></Field>
        <Field label="UTR or bank reference" id="lc-utr" span><input className="in mono" id="lc-utr" placeholder="From your bank statement" value={f.utr} onChange={(e) => setF({ ...f, utr: e.target.value })} /></Field>
        <Field label="Note (optional)" id="lc-note" span><input className="in" id="lc-note" placeholder="e.g. bank charge deducted" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>
      </div>
      {Math.abs(dv) < 0.005 ? <div className="alert ok">Matches the expected amount.</div> : <div className="alert warn">{dv > 0 ? 'More' : 'Less'} than expected by {money(Math.abs(dv), cur)}. Add a note explaining the difference.</div>}
      {err && <div className="alert bad">{err}</div>}
    </Modal>
  );
}
