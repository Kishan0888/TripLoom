import { useState, useEffect } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { supabase, callFunction } from '../../lib/supabase';
import { useLoad } from '../../lib/session';
import { Loading, Icon, Modal, When, InstPill } from '../../components/ui';
import { OrgLogo } from '../../components/LogoUpload';
import { money, fd, r2 } from '../../lib/format';
import { GATEWAY_FN, GatewayMark, PROVIDERS, loadScript } from '../../lib/gateways';
import AmexCardForm from '../../components/AmexCardForm';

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

  const back = sp.get('status');
  if (loading && !data) return <div className="co" style={{ justifyContent: 'center' }}><Loading label="Loading your invoice" /></div>;
  if (!data) return <Shell><div className="cobody" style={{ textAlign: 'center' }}><h2>This payment link isn’t active</h2><p className="sub">It may have been cancelled or replaced. Please contact the tour operator who sent it.</p></div></Shell>;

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
  return (
    <Shell org={org}>
      {success ? (
        <div className="cobody" style={{ textAlign: 'center', alignItems: 'center' }}>
          <div style={{ width: 56, height: 56, borderRadius: '50%', background: 'var(--good-soft)', color: 'var(--good)', display: 'grid', placeItems: 'center', fontSize: 26, fontWeight: 700 }}>✓</div>
          <h2 style={{ fontSize: 22 }}>Payment received</h2>
          <p className="sub">{result ? `${money(result.amount, result.currency)} paid. ` : ''}Thank you. {org.name} has been notified.</p>
          <dl className="kv" style={{ textAlign: 'left', width: '100%', background: 'var(--surface-2)', padding: 14, borderRadius: 10 }}>
            {result && <><dt>Reference</dt><dd className="mono">{result.order_id}</dd></>}
            <dt>Invoice</dt><dd>{i.number}</dd><dt>Balance left</dt><dd>{money(Math.max(0, i.due), i.currency)}</dd>
          </dl>
          <div style={{ display: 'flex', gap: 8 }}><a className="btn" href={`/p/${token}/invoice?print=1`} target="_blank" rel="noreferrer">Download invoice (PDF)</a><button className="btn primary" onClick={() => { setResult(null); setSp({}); }}>Done</button></div>
        </div>
      ) : back === 'pending' ? (
        <div className="cobody" style={{ textAlign: 'center' }}>
          <h2 style={{ fontSize: 22 }}>Thanks, we’re confirming your payment</h2>
          <p className="sub">{org.name} will update this invoice as soon as the payment is confirmed. You can close this page.</p>
          <button className="btn" style={{ alignSelf: 'center' }} onClick={() => { setSp({}); reload(); }}>Back to invoice</button>
        </div>
      ) : Number(i.due) <= 0.005 ? (
        <div className="cobody" style={{ textAlign: 'center' }}><h2 style={{ fontSize: 22 }}>This invoice is paid in full</h2><p className="sub">Thank you. Nothing more is due on {i.number}.</p>
          <a className="btn" style={{ alignSelf: 'center' }} href={`/p/${token}/invoice?print=1`} target="_blank" rel="noreferrer">Download invoice (PDF)</a></div>
      ) : (
        <div className="cobody">
          {(back === 'failed' || back === 'cancelled') && <div className="alert bad">{back === 'cancelled' ? 'The payment was cancelled. You have not been charged.' : 'The payment didn’t go through. Please try again or choose another option.'}</div>}
          <div className="pinv-head">
            <div><span className="eyebrow">Invoice</span><h2 className="mono" style={{ fontSize: 19, marginTop: 4 }}>{i.number}</h2>
              <p className="sub" style={{ fontSize: 13 }}>Issued {fd(i.issue_date)}{i.trip ? ` · ${i.trip}` : ''}</p></div>
            <div className="pinv-bill"><span className="eyebrow">Bill to</span><b>{i.customer_name}</b>{data.customer?.company && <span>{data.customer.company}</span>}</div>
          </div>
          <div className="tw"><table className="t pinv-lines"><thead><tr><th>Description</th><th className="right">Amount</th></tr></thead>
            <tbody>{lines.map((l, k) => <tr key={k}><td>{l.description}{Number(l.qty) !== 1 && <span className="l2">{Number(l.qty)} × {money(l.rate, i.currency)}</span>}</td><td className="right num">{money(Number(l.qty) * Number(l.rate), i.currency)}</td></tr>)}</tbody>
            <tfoot>
              {Number(i.tax) > 0 && <tr><td className="right">Tax ({Number(i.tax_pct)}%)</td><td className="right num">{money(i.tax, i.currency)}</td></tr>}
              <tr><td className="right">Invoice total</td><td className="right num">{money(i.total, i.currency)}</td></tr>
              {Number(i.paid) > 0 && <tr><td className="right">Paid so far</td><td className="right num">{money(i.paid, i.currency)}</td></tr>}
              <tr className="pinv-due"><td className="right">Balance due</td><td className="right num">{money(i.due, i.currency)}</td></tr>
            </tfoot></table></div>
          {i.notes && <p className="sub" style={{ fontSize: 13 }}>{i.notes}</p>}

          {!isDemo && gateways.length > 1 && (
            <div><span className="eyebrow">Pay with</span>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
                {gateways.map((g) => (
                  <label key={g.id} className={`opt ${gw === g.id ? 'on' : ''}`}>
                    <input type="radio" name="gw" id={`gw-${g.id}`} checked={gw === g.id} onChange={() => setGw(g.id)} />
                    <GatewayMark provider={g.provider} size={30} />
                    <div className="grow"><b>{g.label}</b><div className="muted" style={{ fontSize: 12.5 }}>{PROVIDERS[g.provider]?.blurb.split('.')[0]}</div></div>
                  </label>
                ))}
              </div>
            </div>
          )}

          {!isDemo && chosen?.charge_currency && chosen.charge_currency !== i.currency && (
            <div className="alert info">{PROVIDERS[chosen.provider]?.name ?? chosen.label} charges in {chosen.charge_currency}. The {i.currency} amount is converted to {chosen.charge_currency} at the current exchange rate when you click Pay, and you’ll see the exact {chosen.charge_currency} amount on the next page before you pay.</div>
          )}
          {err && <div className="alert bad">{err}</div>}
          {noGateway ? (
            <div className="alert warn">Online payment isn’t available for {i.currency} invoices yet. Please contact {org.name}{org.email ? ` at ${org.email}` : ''} to arrange payment.</div>
          ) : rows.length === 1 || unpaid.length === 1 ? (
            <div className="pinv-one">
              {rows.length > 1 && <div className="pinv-sched-note"><b>{unpaid[0].label}</b> · due {fd(unpaid[0].due_date)}{unpaid[0].status === 'overdue' && <> · <When due={unpaid[0].due_date} /></>}</div>}
              {rows.length === 1 && <div className="pinv-sched-note">Due {fd(unpaid[0].due_date)}{unpaid[0].status === 'overdue' && <> · <When due={unpaid[0].due_date} /></>}</div>}
              <button className="btn primary paybtn" onClick={() => pay(`upto:${unpaid[0].id}`)} disabled={busy}><Icon name="lock" />{busy ? 'Opening secure payment…' : `Pay ${money(unpaid[0].covers, i.currency)} securely`}</button>
            </div>
          ) : (
            <div><span className="eyebrow">Payment schedule</span>
              <div className="pinv-sched">
                {rows.map((s) => (
                  <div className={`pinv-row ${s.rem > 0.005 ? '' : 'done'}`} key={s.id}>
                    <div className="grow"><b>{s.label}</b>
                      <div className="muted" style={{ fontSize: 12.5 }}>{s.rem > 0.005 ? <>Due {fd(s.due_date)}{s.status === 'overdue' && <> · <When due={s.due_date} /></>}</> : 'Paid'}{s.status === 'part' && ` · ${money(s.paid_amount, i.currency)} paid`}</div>
                      {s.rem > 0.005 && s.before && <div className="muted" style={{ fontSize: 12 }}>Includes the earlier unpaid schedule{unpaid.indexOf(s) > 1 ? 's' : ''}</div>}
                    </div>
                    <span className="num" style={{ fontWeight: 600 }}>{money(s.amount, i.currency)}</span>
                    {s.rem > 0.005
                      ? <button className="btn primary sm" onClick={() => pay(`upto:${s.id}`)} disabled={busy}>{busyFor(`upto:${s.id}`) ? 'Opening…' : `Pay ${money(s.covers, i.currency)}`}</button>
                      : <InstPill s="paid" />}
                  </div>
                ))}
              </div>
            </div>
          )}
          <a className="link" style={{ alignSelf: 'flex-start' }} href={`/p/${token}/invoice?print=1`} target="_blank" rel="noreferrer">Download invoice (PDF)</a>
          <p className="muted" style={{ fontSize: 12, textAlign: 'center' }}>
            {isDemo ? 'Demo checkout: no card will be charged.' : `Processed securely by ${chosen ? PROVIDERS[chosen.provider]?.name ?? chosen.label : 'the payment provider'}. Your card details are never shared with ${org.name}.`}
          </p>
        </div>
      )}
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
    <div className="co" style={{ paddingTop: 32 }}>
      <div className="cocard">
        {org && (
          <div className="cohead" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
            {org.logo_url ? <OrgLogo org={org} size={44} /> : <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}><OrgLogo org={org} /><b style={{ fontSize: 15 }}>{org.name}</b></div>}
            <div className="muted" style={{ fontSize: 12.5, textAlign: 'right' }}>{org.email}{org.phone && <div>{org.phone}</div>}</div>
          </div>
        )}
        {children}
      </div>
      <div className="cofoot"><span>Secure payments</span>{!org?.white_label && <span>Powered by TravoCloud Payments</span>}</div>
    </div>
  );
}
