export const CURRENCIES = ['INR', 'USD', 'EUR', 'GBP', 'AUD', 'AED', 'SGD', 'CAD'];
const SYM = { INR: '₹', USD: '$', EUR: '€', GBP: '£', AUD: 'A$', AED: 'AED ', SGD: 'S$', CAD: 'C$' };

export function money(v, cur) {
  const loc = cur === 'INR' ? 'en-IN' : 'en-US';
  return (SYM[cur] ?? `${cur} `) + (Number(v) || 0).toLocaleString(loc, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
export const inr0 = (v) => '₹' + Math.round(Number(v) || 0).toLocaleString('en-IN');
export const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
// Totals kept in their own currencies, e.g. "$10.00 + ₹310" (never converted). INR first.
export function sumByCurrency(rows, val, cur) {
  const t = {}; rows.forEach((x) => { const c = cur(x); t[c] = (t[c] || 0) + (Number(val(x)) || 0); });
  const ks = Object.keys(t).sort((a, b) => (a === 'INR' ? -1 : b === 'INR' ? 1 : a.localeCompare(b)));
  return ks.length ? ks.map((c) => (c === 'INR' ? inr0(t[c]) : money(t[c], c))).join(' + ') : inr0(0);
}
// What a payment brought in, in the currency it was received in (an AMEX payment converted to INR counts in INR).
export const receivedCur = (p) => (p.raw?.fx?.charged_currency || p.currency);
export const receivedAmt = (p) => (p.raw?.fx?.charged_currency && p.raw.fx.charged_currency !== p.currency ? Number(p.raw.fx.charged_amount) : Number(p.amount));

// Dates are handled as YYYY-MM-DD strings in India time.
export function today() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}
export function addDays(s, n) {
  const d = new Date(s + 'T00:00:00'); d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export const diffDays = (a, b) => Math.round((new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / 864e5);
// Dates are shown in full as DD-MM-YYYY (e.g. 29-11-2026). Non-breaking hyphens keep a date on one line in narrow columns.
const ddmmyyyy = (s) => { const [y, m, d] = String(s).slice(0, 10).split('-'); return y && m && d ? `${d}\u2011${m}\u2011${y}` : String(s); };
export function fd(s) {
  if (!s) return '—';
  return ddmmyyyy(s);
}
export function fds(s) {
  if (!s) return '—';
  return ddmmyyyy(s);
}
export const istDate = (ts) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(ts));
export const istTime = (ts) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }).format(new Date(ts));
export const initials = (n = '') => n.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

export const ST_LBL = { draft: 'Draft', sent: 'Unpaid', partial: 'Partially paid', paid: 'Paid', overdue: 'Overdue', cancelled: 'Cancelled' };
// Invoice status shown to people: Draft / Unpaid / Partially paid / Paid / Cancelled. Overdue is shown on the due date, not as a status.
export const invStatus = (i) => (i.display_status === 'overdue' ? (Number(i.paid) > 0.005 ? 'partial' : 'sent') : i.display_status);
export const INST_LBL = { paid: 'Paid', part: 'Part paid', overdue: 'Overdue', open: 'Upcoming' };
export const SETTLE_LBL = { credited: 'Bank credited', awaiting: 'Awaiting credit', late: 'Credit late' };
export const ROLE_LBL = { owner: 'Owner', accounts: 'Accounts', sales: 'Sales' };

// An organisation with its own domain gets payment links on that domain; everyone else on the current address (unchanged).
export const payLink = (token, org) => `${org?.custom_domain ? `https://${org.custom_domain}` : window.location.origin}/p/${token}`;
