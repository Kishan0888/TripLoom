import { useState } from 'react';
import { Modal, Field } from './ui';
import { GATEWAY_FN } from '../lib/gateways';
import { money } from '../lib/format';

// American Express Direct API: the guest types the card here. It is sent once to TravoCloud's gateway function, which passes it
// straight into the American Express session and keeps nothing. The fields are cleared as soon as they are sent.
// Then the card issuer's checks run: a hidden device check (3-D Secure method), then the SafeKey challenge page if the issuer asks.

const post = async (body) => {
  const r = await fetch(`${GATEWAY_FN}/card/amex`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return r.json().catch(() => ({ error: 'No response from the payment server. Please try again.' }));
};
const browserInfo = () => ({ colorDepth: window.screen?.colorDepth, language: navigator.language, screenHeight: window.screen?.height,
  screenWidth: window.screen?.width, timeZone: new Date().getTimezoneOffset() });

// AMEX returns small HTML snippets (a form that posts to the card issuer). Some include their own submit script, some don't.
const withAutoSubmit = (html) => (/<script/i.test(html) ? html
  : `${html}<script>(function(){var f=document.forms[0];if(!f)return;if(f.target&&!document.getElementsByName(f.target).length)f.removeAttribute('target');f.submit();})();</script>`);

// The issuer's device check runs in a hidden frame; continue when it has loaded (at most 10 seconds, per the 3-D Secure rules).
function runMethod(html) {
  return new Promise((resolve) => {
    if (!html) return resolve();
    const f = document.createElement('iframe');
    f.style.cssText = 'position:absolute;width:1px;height:1px;border:0;left:-9999px';
    f.setAttribute('aria-hidden', 'true');
    let loads = 0;
    const done = () => { clearTimeout(t); setTimeout(() => { f.remove(); resolve(); }, 300); };
    const t = setTimeout(done, 10000);
    f.onload = () => { loads += 1; if (loads >= 2) done(); }; // 1st load = our snippet, 2nd = the issuer's response
    document.body.appendChild(f);
    f.srcdoc = withAutoSubmit(html);
    setTimeout(() => { if (loads < 2) done(); }, 4000);
  });
}

// The SafeKey challenge takes over the page; the issuer returns the guest to TravoCloud, which confirms the payment.
function showChallenge(html) {
  document.open();
  document.write(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Verifying your card</title>
<style>html,body{margin:0;height:100%;font-family:system-ui,sans-serif}iframe{border:0;width:100%;min-height:100vh}</style></head><body>${withAutoSubmit(html)}</body></html>`);
  document.close();
}

const MONTHS = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'));
const YEARS = Array.from({ length: 16 }, (_, i) => String(new Date().getFullYear() + i));

export default function AmexCardForm({ order, amount, currency, invoiceAmount, invoiceCurrency, onClose }) {
  const [c, setC] = useState({ number: '', month: '', year: '', cvv: '' });
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState(null);
  const fmt = (v) => v.replace(/\D/g, '').slice(0, 19).replace(/(\d{4})(?=\d)/g, '$1 ');

  async function submit(e) {
    e?.preventDefault();
    const card = { number: c.number.replace(/\s/g, ''), month: c.month, year: c.year, cvv: c.cvv };
    if (!/^\d{13,19}$/.test(card.number)) return setErr('Please enter the full card number.');
    if (!card.month || !card.year) return setErr('Please choose the expiry month and year.');
    if (!/^\d{3,4}$/.test(card.cvv)) return setErr('Please enter the 3 or 4 digit security code (CVV).');
    setErr(null); setBusy('Checking your card…');
    const browser = browserInfo();
    const r1 = await post({ order, card, browser });
    setC({ number: '', month: '', year: '', cvv: '' }); // never kept in the page
    if (r1.error) { setBusy(null); return setErr(r1.error); }
    setBusy('Verifying with your card issuer…');
    await runMethod(r1.html);
    const r2 = await post({ order, step: 'authenticate', browser });
    if (r2.error) { setBusy(null); return setErr(r2.error); }
    if (r2.url) { window.location.href = r2.url; return; }
    showChallenge(r2.html);
  }

  return (
    <Modal title="Pay by card" sub="American Express" onClose={busy ? () => {} : onClose}
      footer={<><button className="btn ghost" onClick={onClose} disabled={!!busy}>Cancel</button>
        <button className="btn primary" onClick={submit} disabled={!!busy}>{busy ? 'Please wait…' : `Pay ${money(amount, currency)}`}</button></>}>
      <form onSubmit={submit} autoComplete="on">
        {invoiceCurrency && invoiceCurrency !== currency && (
          <div className="alert info" style={{ marginBottom: 12 }}>{money(invoiceAmount, invoiceCurrency)} is charged as {money(amount, currency)} at the current exchange rate.</div>)}
        <div className="fgrid">
          <Field label="Card number" id="cc-number" span><input className="in mono" id="cc-number" name="cardnumber" inputMode="numeric" autoComplete="cc-number"
            placeholder="0000 0000 0000 0000" value={c.number} onChange={(e) => setC({ ...c, number: fmt(e.target.value) })} disabled={!!busy} /></Field>
          <Field label="Expiry month" id="cc-month"><select className="in" id="cc-month" autoComplete="cc-exp-month" value={c.month} onChange={(e) => setC({ ...c, month: e.target.value })} disabled={!!busy}>
            <option value="">MM</option>{MONTHS.map((m) => <option key={m}>{m}</option>)}</select></Field>
          <Field label="Expiry year" id="cc-year"><select className="in" id="cc-year" autoComplete="cc-exp-year" value={c.year} onChange={(e) => setC({ ...c, year: e.target.value })} disabled={!!busy}>
            <option value="">YYYY</option>{YEARS.map((y) => <option key={y}>{y}</option>)}</select></Field>
          <Field label="Security code (CVV)" id="cc-cvv"><input className="in mono" id="cc-cvv" name="cvc" type="password" inputMode="numeric" autoComplete="cc-csc" maxLength={4}
            placeholder="4 digits on Amex" value={c.cvv} onChange={(e) => setC({ ...c, cvv: e.target.value.replace(/\D/g, '').slice(0, 4) })} disabled={!!busy} /></Field>
        </div>
        <button type="submit" hidden />
      </form>
      {busy && <div className="alert info" style={{ marginTop: 12 }}>{busy}</div>}
      {err && <div className="alert bad" style={{ marginTop: 12 }}>{err}</div>}
      <p className="muted" style={{ fontSize: 12, marginTop: 12 }}>Your card details go straight to American Express over a secure connection and are not stored. Your bank may ask you to confirm the payment (SafeKey).</p>
    </Modal>
  );
}
