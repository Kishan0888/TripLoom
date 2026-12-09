import { Link } from 'react-router-dom';
import { useMeta } from '../SiteLayout';
import { ClosingBand, FAQ, WaButton } from './Home';
import { useDemo } from '../DemoForm';

const PLANS = [
  { n: 'Starter', price: 'Free', tag: 'For trying TravoCloud and small operators', users: '1 user · 1 currency',
    lead: 'Create invoices and payment links at no cost.',
    f: ['Up to 10 invoices', 'Payment links', 'Part-payment facility', '1 user', '1 currency', 'No payment gateway'] },
  { n: 'Premium', price: '₹14,999', per: '/month', tag: 'For growing tour operators', users: '4 users · 2 currencies', hot: true,
    lead: 'Collect payments online through your own gateways.',
    f: ['400 invoices', 'Payment links', '2 payment gateways', '2 currencies', '4 users', 'Part-payment facility'] },
  { n: 'Enterprise', price: '₹24,999', per: '/month', tag: 'For high-volume operators and DMCs', users: 'Unlimited users and currencies',
    lead: 'No limits, every gateway and live exchange rates.',
    f: ['Unlimited invoices', 'Payment links', '10+ payment gateways', 'Unlimited currencies', 'Unlimited users', 'Part-payment facility', 'Live currency exchange'] },
];
const ROWS = [
  ['Price', 'Free', '₹14,999/month', '₹24,999/month'],
  ['Invoices', 'Up to 10', '400', 'Unlimited'], ['Payment links', 1, 1, 1], ['Payment gateways', 0, '2', '10+'],
  ['Currencies', '1', '2', 'Unlimited'], ['Users', '1', '4', 'Unlimited'], ['Part-payment facility', 1, 1, 1], ['Live currency exchange', 0, 0, 1],
];

export default function Pricing() {
  useMeta('Pricing — Plans for every tour operator | TravoCloud', 'Starter (free), Premium (₹14,999/month) and Enterprise (₹24,999/month) plans for Indian tour operators and DMCs.');
  const openDemo = useDemo();
  return (
    <>
      <section className="band" style={{ paddingBottom: 40 }}>
        <div className="wrap">
          <div className="sec-head center" style={{ marginBottom: 40 }}>
            <span className="eyebrow">Pricing</span>
            <h1 style={{ fontSize: 'clamp(34px,5vw,56px)', lineHeight: 1.05, fontWeight: 700 }}>Simple plans that grow with your team.</h1>
            <p>Start free, then upgrade when you need payment gateways, more currencies and more users.</p>
          </div>
          <div className="plans three">
            {PLANS.map((p) => (
              <div className={`plan ${p.hot ? 'hot' : ''}`} key={p.n}>
                {p.hot && <span className="badge">Most popular</span>}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <h3 style={{ fontSize: 24 }}>{p.n}</h3>
                  <span className="tag">{p.tag}</span>
                </div>
                <div className="price">{p.price}{p.per && <small> {p.per}</small>}</div>
                <p className={p.hot ? 'muted' : ''} style={{ fontSize: 15, color: p.hot ? undefined : 'var(--ink-soft)' }}>{p.lead}</p>
                <b style={{ fontSize: 15 }}>{p.users}</b>
                <ul>{p.f.map((x) => <li key={x} className={/^No /.test(x) ? 'not' : undefined}>{x}</li>)}</ul>
                <button type="button" className={`b ${p.hot ? 'o' : 'line'}`} style={{ marginTop: 'auto' }} onClick={() => openDemo({ plan: p.n })}>{p.price === 'Free' ? 'Get started free' : 'Book a demo'}</button>
              </div>
            ))}
          </div>
          <p className="muted" style={{ textAlign: 'center', marginTop: 24, fontSize: 14.5 }}>Starter is free. No card needed. Prices exclude GST.</p>
        </div>
      </section>

      <section className="band" style={{ paddingTop: 40 }}>
        <div className="wrap">
          <div className="sec-head"><h2 style={{ fontSize: 'clamp(24px,3vw,32px)' }}>Compare plans</h2></div>
          <div className="mk-tw"><table className="cmp">
            <thead><tr><th>Feature</th>{PLANS.map((p) => <th key={p.n}>{p.n}</th>)}</tr></thead>
            <tbody>{ROWS.map(([f, ...v]) => <tr key={f}><td>{f}</td>{v.map((x, k) => <td key={k}>{x === 1 ? <span className="yes" aria-label="Included">✓</span> : x === 0 ? <span className="no" aria-label="Not included">—</span> : <span style={{ fontSize: 14 }}>{x}</span>}</td>)}</tr>)}</tbody>
          </table></div>
          <div className="grid3" style={{ marginTop: 28 }}>
            <div className="card"><h3>Extra users</h3><p>Add people to any plan as your team grows.</p></div>
            <div className="card"><h3>Extra AI credits</h3><p>Top up when your team uses AI heavily.</p></div>
            <div className="card"><h3>Messaging costs</h3><p>WhatsApp and email sending costs are billed by Meta and your email tool at their rates.</p></div>
          </div>
          <div className="card" style={{ marginTop: 20, flexDirection: 'row', alignItems: 'center', gap: 18, flexWrap: 'wrap', background: 'var(--ink)', color: 'var(--on-ink)', borderColor: 'var(--ink)' }}>
            <div style={{ flex: 1, minWidth: 240 }}><h3>Only need payments?</h3><p style={{ color: 'var(--on-ink-2)' }}>TravoCloud Payments is available on its own for operators who just want invoices, payment links and reconciliation.</p></div>
            <Link className="b o" to="/payments">See TravoCloud Payments</Link>
          </div>
        </div>
      </section>

      <section className="band" style={{ background: 'var(--paper-2)' }}>
        <div className="wrap" style={{ display: 'grid', gap: 36 }}>
          <div className="sec-head" style={{ marginBottom: 0 }}><h2>Pricing FAQ</h2></div>
          <FAQ items={[
            ['How much does TravoCloud cost?', 'Starter is free. Premium is ₹14,999 per month and Enterprise is ₹24,999 per month, plus GST.'],
            ['Is there a free plan?', 'Yes. Starter is free with up to 10 invoices, payment links and part-payments for 1 user in 1 currency. No card needed.'],
            ['Can I change plans later?', 'Yes, upgrade or downgrade anytime; the difference is adjusted on your next bill.'],
            ['How do I pay?', 'UPI, cards, net banking or bank transfer. GST invoice provided.'],
            ['What happens to my data if I cancel?', 'You can export your clients, files and invoices before closing the account.'],
          ]} />
        </div>
      </section>
      <ClosingBand title="Not sure which plan fits?">
        <button type="button" className="b o" onClick={() => openDemo()}>Book a demo</button><WaButton label="Chat on WhatsApp" />
      </ClosingBand>
    </>
  );
}
