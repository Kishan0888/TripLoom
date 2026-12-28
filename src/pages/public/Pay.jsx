import { useState, useEffect } from 'react';
import './pay.css';
import { useParams, useSearchParams } from 'react-router-dom';
import { supabase, callFunction } from '../../lib/supabase';
import { useLoad } from '../../lib/session';
import { Loading, Icon, Modal, When, InstPill } from '../../components/ui';
import { OrgLogo } from '../../components/LogoUpload';
import { money, fd, r2 } from '../../lib/format';
import { GATEWAY_FN, GatewayMark, PROVIDERS, loadScript } from '../../lib/gateways';
import AmexCardForm from '../../components/AmexCardForm';

// What the customer reads under each payment option (the gateway blurbs are written for the operator).
const GUEST_LINE = { amex: 'American Express cards' };

export default function Pay() {
  const { token } = useParams();
  const [sp, setSp] = useSearchParams();
  const [mode, setMode] = useState('next'); // the schedule being paid: 'upto:<schedule id>'
  const [gw, setGw] = useState(null);
  const [busy, setBusy] = useState(false);
  const [demo, setDemo] = useState(null);
  const [amexCard, setAmexCard] = useState(null); // American Express Direct API: card form
  const [result, setResult] = useState(null);
  const [err, setErr] = useState(null);
  const { data, loading, reload } = useLoad(async () => {
    const { data: d, error } = await supabase.rpc('get_public_invoice', { p_token: token });
    if (error) throw error; return d;
  }, [token]);
  useEffect(() => { if (data?.gateways?.length && !gw) setGw(data.gateways[0].id); }, [data, gw]);
  // An invoice reads like paper: this page (and its pop-ups) stay light even when the device is in dark mode.
  useEffect(() => {
    const el = document.documentElement, prev = el.getAttribute('data-theme');
    el.setAttribute('data-theme', 'light');
    return () => { if (prev === null) el.removeAttribute('data-theme'); else el.setAttribute('data-theme', prev); };
  }, []);

  const back = sp.get('status');
  if (loading && !data) return <Shell><div className="pv-state"><Loading label="Loading your invoice" /></div></Shell>;
  if (!data) return <Shell><div className="pv-doc pv-state"><h2>This payment link isn’t active</h2><p>It may have been cancelled or replaced. Please contact the company that sent it.</p></div></Shell>;

  const { invoice: i, org, lines, instalments, gateways } = data;
  // A pay button per unpaid schedule. Payments apply to schedules in order, so a later schedule's button also covers any unpaid ones before it.
  let carry = 0;
  const rows = instalments.map((s, k) => {
    const rem = Number(s.remaining) || 0;
    const covers = rem > 0.005 ? r2(carry + rem) : 0;
    const before = carry > 0.005; carry = r2(carry + rem);
    return { ...s, n: k + 1, rem, covers, before };
  });
  const unpaid = rows.filter((s) => s.rem > 0.005);
  const amtFor = (m) => (m.startsWith('upto:') ? rows.find((s) => `upto:${s.id}` === m)?.covers ?? Number(i.due) : Number(unpaid[0]?.rem ?? i.due));
  const busyFor = (m) => busy && mode === m;
  const isDemo = org.payment_mode === 'demo';
  const noGateway = !isDemo && gateways.length === 0;
  const chosen = gateways.find((g) => g.id === gw);

  async function pay(m) {
    setMode(m); setBusy(true); setErr(null);
    const amt = amtFor(m);
    const mode = m;
    try {
      const res = await fetch(`${GATEWAY_FN}/initiate`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, mode, gateway_id: gw, origin: window.location.origin }) });
      const j = await res.json();
      if (!res.ok || j.error) throw new Error(j.error || 'Could not start the payment.');
      if (j.demo) { setDemo(amt); setBusy(false); return; }
      if (j.type === 'redirect') { window.location.href = j.url; return; }
      if (j.type === 'form') {
        const form = document.createElement('form'); form.method = 'POST'; form.action = j.action;
        Object.entries(j.fields).forEach(([n, v]) => { const el = document.createElement('input'); el.type = 'hidden'; el.name = n; el.value = v ?? ''; form.appendChild(el); });
        document.body.appendChild(form); form.submit(); return;
      }
      if (j.type === 'cashfree') {
        await loadScript('https://sdk.cashfree.com/js/v3/cashfree.js');
        window.Cashfree({ mode: j.mode }).checkout({ paymentSessionId: j.payment_session_id, redirectTarget: '_self' }); return;
      }
      if (j.type === 'amex_card') { setAmexCard(j); setBusy(false); return; }
      if (j.type === 'mpgs') {
        await loadScript(`${j.host}/static/checkout/checkout.min.js`);
        window.Checkout.configure({ session: { id: j.session_id } });
        window.Checkout.showPaymentPage(); return;
      }
      if (j.type === 'razorpay') {
        await loadScript('https://checkout.razorpay.com/v1/checkout.js');
        const rzp = new window.Razorpay({
          key: j.key_id, order_id: j.rzp_order_id, amount: j.amount, currency: j.currency, name: j.name, description: j.description, image: j.image, prefill: j.prefill,
          theme: { color: '#26357A' },
          handler: async (r) => {
            const v = await fetch(`${GATEWAY_FN}/verify/razorpay`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...r, order: j.order }) });
            const vj = await v.json();
            if (!v.ok || vj.error) { setErr(vj.error || 'We couldn’t confirm the payment.'); setBusy(false); return; }
            window.location.href = vj.redirect;
          },
          modal: { ondismiss: () => setBusy(false) },
        });
        rzp.on('payment.failed', (r) => {
          setErr(r.error?.description || 'The payment failed. Please try again.'); setBusy(false);
          // Let the operator see this attempt on the invoice. The server confirms it with Razorpay before logging.
          const pid = r.error?.metadata?.payment_id;
          if (pid) fetch(`${GATEWAY_FN}/fail/razorpay`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order: j.order, payment_id: pid }) }).catch(() => {});
        });
        rzp.open(); return;
      }
      throw new Error('This payment option is not supported.');
    } catch (e) { setErr(e.message); setBusy(false); }
  }
  async function demoOutcome(success) {
    const { data: r, error } = await supabase.rpc('demo_pay', { p_token: token, p_mode: mode, p_success: success });
    setDemo(null);
    if (error) { setErr(error.message); return; }
    // email the guest (creator in CC) about this demo result; best-effort, the server checks the event itself
    const ev = r.ok ? { payment_id: r.payment_id } : { failure_id: r.failure_id };
    if (ev.payment_id || ev.failure_id) callFunction('mailer', { action: 'payment_event', ...ev, origin: window.location.origin }).catch(() => {});
    if (!r.ok) { setErr(r.message); return; }
    setResult(r); reload();
  }

  const success = result || back === 'success';
  const paidInFull = Number(i.due) <= 0.005;
  const canPay = !success && back !== 'pending' && !paidInFull;
  const next = unpaid[0];
  const dueDate = i.next_due_date || rows[rows.length - 1]?.due_date;
  const status = paidInFull ? ['paid', 'Paid'] : i.display_status === 'overdue' ? ['overdue', 'Overdue'] : Number(i.paid) > 0 ? ['part', 'Partly paid'] : ['due', 'Unpaid'];
  const c = data.customer || {};
  const custAddr = [c.address_line1, c.address_line2, [c.city, c.state, c.zip].filter(Boolean).join(', '), c.country].filter(Boolean);
  const payments = data.payments || [];
  const provName = chosen ? PROVIDERS[chosen.provider]?.name ?? chosen.label : 'the payment provider';
  const pdf = `/p/${token}/invoice?print=1`;

  return (
    <Shell org={org}>
      {success && (
        <div className="pv-banner good" role="status">
          <span className="pv-banner-ico">✓</span>
          <div className="grow"><b>Payment received{result ? `: ${money(result.amount, result.currency)}` : ''}</b>
            <div>Thank you. {org.name} has been notified.{result ? <> Reference <span className="mono">{result.order_id}</span>.</> : ''} Balance left: {money(Math.max(0, i.due), i.currency)}.</div></div>
          <button className="pv-btn" onClick={() => { setResult(null); setSp({}); }}>Done</button>
        </div>
      )}
      {back === 'pending' && (
        <div className="pv-banner info" role="status"><div className="grow"><b>Thanks, we’re confirming your payment</b>
          <div>{org.name} will update this invoice as soon as the payment is confirmed. You can close this page.</div></div>
          <button className="pv-btn" onClick={() => { setSp({}); reload(); }}>Back to invoice</button></div>
      )}
      {(back === 'failed' || back === 'cancelled') && !success && (
        <div className="pv-banner bad" role="alert"><div className="grow"><b>{back === 'cancelled' ? 'Payment cancelled' : 'Payment not completed'}</b>
          <div>{back === 'cancelled' ? 'The payment was cancelled. You have not been charged.' : 'The payment didn’t go through. Please try again or choose another option.'}</div></div></div>
      )}

      <article className="pv-doc">
        <header className="pv-head">
          <div>
            <div className="pv-title"><h1>Invoice</h1><span className={`pv-status ${status[0]}`}>{status[1]}</span></div>
            <div className="pv-num">{i.number}</div>
          </div>
          <div className="pv-actions">
            <a className="pv-btn" href={pdf} target="_blank" rel="noreferrer"><Icon name="eye" />View PDF</a>
            <a className="pv-btn" href={pdf} target="_blank" rel="noreferrer"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 20h14" /></svg>Download PDF</a>
          </div>
        </header>

        <section className="pv-parties">
          <div className="pv-party">
            <h4>From</h4>
            <b>{org.name}</b>
            {org.address && <p>{org.address}</p>}
            {org.email && <p>{org.email}</p>}
            {org.phone && <p>{org.phone}</p>}
            {org.gstin && <p>GSTIN: <span className="mono">{org.gstin}</span></p>}
          </div>
          <div className="pv-party">
            <h4>Bill to</h4>
            <b>{c.company || i.customer_name}</b>
            {c.company && <p>{i.customer_name}</p>}
            {custAddr.map((l, k) => <p key={k}>{l}</p>)}
            {(c.email || i.customer_email) && <p>{c.email || i.customer_email}</p>}
            {c.phone && <p>{c.phone}</p>}
            {c.tax_id && <p>Tax ID: <span className="mono">{c.tax_id}</span></p>}
          </div>
          <dl className="pv-meta">
            <dt>Invoice code</dt><dd className="mono">{i.number}</dd>
            {i.invoice_ref && <><dt>Invoice No.</dt><dd className="mono">{i.invoice_ref}</dd></>}
            {i.file_code && <><dt>File code</dt><dd className="mono">{i.file_code}</dd></>}
            <dt>Invoice date</dt><dd>{fd(i.issue_date)}</dd>
            {!paidInFull && dueDate && <><dt>Payment due</dt><dd>{fd(dueDate)}</dd></>}
            <dt>Currency</dt><dd>{i.currency}</dd>
          </dl>
        </section>

        <div className="pv-body">
          <div className="pv-main">
            <section>
              <h3 className="pv-h">Services</h3>
              <table className="pv-table pv-items">
                <thead><tr><th className="c-n">#</th><th>Description</th><th className="r c-q">Qty</th><th className="r c-q">Rate</th><th className="r">Amount</th></tr></thead>
                <tbody>{lines.map((l, k) => (
                  <tr key={k}>
                    <td className="c-n">{k + 1}</td>
                    <td>{l.description}<span className="pv-sm">{Number(l.qty)} × {money(l.rate, i.currency)}</span></td>
                    <td className="r c-q num">{Number(l.qty)}</td>
                    <td className="r c-q num">{money(l.rate, i.currency)}</td>
                    <td className="r num">{money(Number(l.qty) * Number(l.rate), i.currency)}</td>
                  </tr>))}
                </tbody>
              </table>
            </section>

            {rows.length > 1 && (
              <section>
                <h3 className="pv-h">Payment schedule</h3>
                <div className="pv-sched">
                  {rows.map((s) => (
                    <div className={`pv-srow ${s.rem > 0.005 ? '' : 'done'}`} key={s.id}>
                      <div className="pv-sinfo"><b>{s.label}</b>
                        <span>{s.rem > 0.005 ? <>Due {fd(s.due_date)}{s.status === 'overdue' && <> · <When due={s.due_date} /></>}</> : 'Paid'}{s.status === 'part' && ` · ${money(s.paid_amount, i.currency)} paid`}</span>
                        {s.rem > 0.005 && s.before && <span>Includes the earlier unpaid schedule{unpaid.indexOf(s) > 1 ? 's' : ''}</span>}
                      </div>
                      <span className="pv-samt num">{money(s.amount, i.currency)}</span>
                      <div className="pv-sact">
                        {s.rem <= 0.005 ? <InstPill s="paid" />
                          : canPay && !noGateway ? <button className="pv-btn pv-btn-pay sm" onClick={() => pay(`upto:${s.id}`)} disabled={busy}>{busyFor(`upto:${s.id}`) ? 'Opening…' : `Pay ${money(s.covers, i.currency)}`}</button>
                          : <InstPill s={s.status} />}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {payments.length > 0 && (
              <section>
                <h3 className="pv-h">Payments received</h3>
                <table className="pv-table pv-pays">
                  <thead><tr><th>Date</th><th>Method</th><th className="c-q">Reference</th><th className="r">Amount</th></tr></thead>
                  <tbody>{payments.map((p, k) => (
                    <tr key={k}><td>{fd(String(p.paid_at).slice(0, 10))}</td><td>{p.method}<span className="pv-sm mono">{p.tracking_id}</span></td>
                      <td className="c-q mono">{p.tracking_id || '—'}</td><td className="r num">{money(p.amount, i.currency)}</td></tr>))}
                  </tbody>
                </table>
              </section>
            )}

            {(i.notes || org.terms) && (
              <section className="pv-notes">
                {i.notes && <div><h4>Notes</h4><p>{i.notes}</p></div>}
                {org.terms && <div><h4>Terms</h4><p>{org.terms}</p></div>}
              </section>
            )}
          </div>

          <aside className="pv-side">
            <div className="pv-sum">
              <div className="pv-sline"><span>Subtotal</span><span className="num">{money(i.subtotal ?? i.total, i.currency)}</span></div>
              {Number(i.tax) > 0 && <div className="pv-sline"><span>Tax ({Number(i.tax_pct)}%)</span><span className="num">{money(i.tax, i.currency)}</span></div>}
              <div className="pv-sline strong"><span>Invoice total</span><span className="num">{money(i.total, i.currency)}</span></div>
              {Number(i.paid) > 0 && <div className="pv-sline"><span>Paid</span><span className="num">− {money(i.paid, i.currency)}</span></div>}
              <div className="pv-due"><span>{paidInFull ? 'Balance' : 'Balance due'}</span><b className="num">{money(Math.max(0, i.due), i.currency)}</b></div>
            </div>

            {paidInFull ? (
              <div className="pv-paid"><span className="pv-banner-ico">✓</span><div><b>Paid in full</b><div>Thank you. Nothing more is due on this invoice.</div></div></div>
            ) : canPay && (
              <div className="pv-pay">
                {!isDemo && gateways.length > 1 && (
                  <div className="pv-gws"><h4>Pay with</h4>
                    {gateways.map((g) => (
                      <label key={g.id} className={`pv-gw ${gw === g.id ? 'on' : ''}`}>
                        <input type="radio" name="gw" id={`gw-${g.id}`} checked={gw === g.id} onChange={() => setGw(g.id)} />
                        <GatewayMark provider={g.provider} size={28} />
                        <span className="grow"><b>{g.label}</b><span>{GUEST_LINE[g.provider] ?? PROVIDERS[g.provider]?.blurb.split('.')[0]}</span></span>
                      </label>
                    ))}
                  </div>
                )}
                {!isDemo && chosen?.charge_currency && chosen.charge_currency !== i.currency && (
                  <div className="pv-note">{PROVIDERS[chosen.provider]?.name ?? chosen.label} charges in {chosen.charge_currency}. The {i.currency} amount is converted to {chosen.charge_currency} at the current exchange rate when you click Pay, and you’ll see the exact {chosen.charge_currency} amount before you pay.</div>
                )}
                {err && <div className="pv-note bad">{err}</div>}
                {noGateway ? (
                  <div className="pv-note warn">Online payment isn’t available for {i.currency} invoices yet. Please contact {org.name}{org.email ? ` at ${org.email}` : ''} to arrange payment.</div>
                ) : next && (
                  <>
                    <div className="pv-next">{rows.length > 1 ? <><b>{next.label}</b> · due {fd(next.due_date)}</> : <>Due {fd(next.due_date)}</>}{next.status === 'overdue' && <> · <When due={next.due_date} /></>}</div>
                    <button className="pv-btn pv-btn-pay lg" onClick={() => pay(`upto:${next.id}`)} disabled={busy}>
                      <Icon name="lock" />{busy && mode === `upto:${next.id}` ? 'Opening secure payment…' : `Pay ${money(next.covers, i.currency)}`}
                    </button>
                  </>
                )}
                <p className="pv-secure"><Icon name="lock" />{isDemo ? 'Demo checkout: no card will be charged.' : `Processed securely by ${provName}. Your card details are never shared with ${org.name}.`}</p>
              </div>
            )}
          </aside>
        </div>
      </article>

      {amexCard && <AmexCardForm order={amexCard.order} amount={amexCard.amount} currency={amexCard.currency}
        invoiceAmount={amexCard.invoice_amount} invoiceCurrency={amexCard.invoice_currency} onClose={() => setAmexCard(null)} />}
      {demo !== null && (
        <Modal title="Demo checkout" onClose={() => setDemo(null)}
          footer={<><button className="btn danger" onClick={() => demoOutcome(false)}>Payment fails</button><button className="btn primary" onClick={() => demoOutcome(true)}>Payment succeeds</button></>}>
          <div className="alert info">This operator is in demo mode, so no card is charged. In live mode this step opens the gateway’s secure payment page.</div>
          <dl className="kv"><dt>Amount</dt><dd className="num">{money(demo, i.currency)}</dd><dt>Invoice</dt><dd>{i.number}</dd></dl>
        </Modal>
      )}
    </Shell>
  );
}

function Shell({ org, children }) {
  return (
    <div className="pv">
      <div className="pv-top">
        <div className="pv-wrap pv-topin">
          {org ? (org.logo_url ? <OrgLogo org={org} size={40} /> : <div className="pv-orgname"><OrgLogo org={org} /><b>{org.name}</b></div>) : <span />}
          <span className="pv-lockchip"><Icon name="lock" />Secure payment</span>
        </div>
      </div>
      <main className="pv-wrap pv-content">{children}</main>
      <footer className="pv-wrap pv-foot">{org && <span>{org.name}</span>}{!org?.white_label && <span>Powered by TravoCloud Payments</span>}</footer>
    </div>
  );
}
