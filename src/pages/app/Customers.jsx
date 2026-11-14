import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { supabase, must } from '../../lib/supabase';
import { useLoad } from '../../lib/session';
import { useOrg } from '../../components/OrgLayout';
import { Loading, ErrorBox, Icon, Modal, Field, Empty, useToast } from '../../components/ui';
import { money, initials, CURRENCIES } from '../../lib/format';
import { loadGeo, findCountry } from '../../lib/geo';

export default function Customers() {
  const { org, base } = useOrg();
  const nav = useNavigate();
  const toast = useToast();
  const [edit, setEdit] = useState(null);
  const [q, setQ] = useState('');
  const { data, loading, error, reload } = useLoad(async () => {
    const [cs, inv] = await Promise.all([
      supabase.from('customers').select('*').eq('org_id', org.id).order('name'),
      supabase.from('invoice_summary').select('customer_id,currency,due,status').eq('org_id', org.id).neq('status', 'draft'),
    ]);
    return { cs: must(cs), inv: must(inv) };
  }, [org.id]);
  if (loading && !data) return <Loading />;
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  const rows = data.cs.filter((c) => !q || `${c.name} ${c.email} ${c.company || ''} ${c.country}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <>
      <div className="pagehead"><div><h1>Customers</h1><p className="sub">Travellers and agents you invoice.</p></div>
        <div className="actions"><button className="btn primary" onClick={() => setEdit({})}><Icon name="plus" />Add customer</button></div></div>
      <section className="card">
        <div className="toolbar"><input className="in sm search" style={{ marginLeft: 0 }} type="search" placeholder="Search customers" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        {rows.length === 0 ? <Empty>{data.cs.length ? 'No customers match.' : 'No customers yet. Add your first traveller or agent.'}</Empty> : (
          <div className="tw"><table className="t"><thead><tr><th>Customer</th><th>Country</th><th>Currency</th><th className="right">Invoices</th><th className="right">Outstanding</th><th /></tr></thead><tbody>
            {rows.map((c) => {
              const its = data.inv.filter((i) => i.customer_id === c.id && i.status === 'sent');
              const by = {}; its.forEach((i) => { if (Number(i.due) > 0.005) by[i.currency] = (by[i.currency] || 0) + Number(i.due); });
              const out = Object.entries(by).map(([k, v]) => money(v, k)).join(', ');
              return (
                <tr key={c.id}>
                  <td><div style={{ display: 'flex', gap: 10, alignItems: 'center' }}><span className="avatar" style={{ background: 'var(--brand-soft)', color: 'var(--brand)' }}>{initials(c.name)}</span><div><b>{c.name}</b><span className="l2">{[c.email, c.company].filter(Boolean).join(' · ')}</span></div></div></td>
                  <td>{c.country || '—'}</td><td className="mono">{c.currency}</td><td className="right num">{its.length}</td>
                  <td className="right num">{out || <span className="muted">—</span>}</td>
                  <td className="right" style={{ whiteSpace: 'nowrap' }}><button className="btn sm ghost" onClick={() => setEdit(c)}>Edit</button> <button className="btn sm" onClick={() => nav(`${base}/invoices?customer=${c.id}`)}>Invoices</button></td>
                </tr>
              );
            })}
          </tbody></table></div>
        )}
      </section>
      {edit && <CustomerModal customer={edit.id ? edit : null} onClose={() => setEdit(null)} onSaved={(c) => { setEdit(null); toast(edit.id ? 'Customer updated' : `${c.name} added`); reload(); }} />}
    </>
  );
}

export const GUEST_FIELDS = ['name', 'email', 'company', 'phone', 'address_line1', 'address_line2', 'city', 'state', 'country', 'zip', 'tax_id'];

// Add or edit a guest. Email is unique within the organisation. Country and state are picked from lists.
export function CustomerModal({ customer, initial, onClose, onSaved }) {
  const { org } = useOrg();
  const [f, setF] = useState(customer || { name: '', email: '', company: '', phone: '', address_line1: '', address_line2: '', city: '', state: '', country: '', zip: '', tax_id: '', currency: 'USD', ...(initial || {}) });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [geo, setGeo] = useState(null);
  useEffect(() => { let live = true; loadGeo().then((g) => live && setGeo(g)).catch(() => {}); return () => { live = false; }; }, []);
  const country = findCountry(geo, f.country);
  const regions = country?.regions || [];
  async function save() {
    const e = [];
    if (!/^\S+@\S+\.\S+$/.test((f.email || '').trim())) e.push('Enter a valid email.');
    if (!f.name?.trim()) e.push('Enter the guest’s name.');
    if (e.length) { setErr(e.join(' ')); return; }
    setBusy(true);
    const t = (v) => (v && String(v).trim()) || null;
    const row = { name: f.name.trim(), email: f.email.trim(), company: t(f.company), phone: t(f.phone), address_line1: t(f.address_line1), address_line2: t(f.address_line2),
      city: t(f.city), state: t(f.state), country: t(country?.name || f.country), zip: t(f.zip), tax_id: t(f.tax_id), currency: f.currency };
    const res = customer
      ? await supabase.from('customers').update(row).eq('id', customer.id).select().single()
      : await supabase.from('customers').insert({ ...row, org_id: org.id }).select().single();
    if (res.error) { setErr(res.error.code === '23505' ? `A guest with the email ${row.email} already exists. Search for it instead.` : res.error.message); setBusy(false); return; }
    onSaved(res.data);
  }
  const s = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const countryOpts = geo ? geo.list.map((c) => c.name) : [];
  if (f.country && !country && !countryOpts.includes(f.country)) countryOpts.unshift(f.country);
  return (
    <Modal wide title={customer ? 'Edit guest' : 'Add guest'} onClose={onClose}
      footer={<><button className="btn ghost" onClick={onClose}>Cancel</button><button className="btn primary" onClick={save} disabled={busy}>{busy ? 'Saving…' : customer ? 'Save' : 'Add guest'}</button></>}>
      <div className="fgrid">
        <Field label="Email" id="nc-email" hint="Unique for each guest"><input className="in" id="nc-email" type="email" autoComplete="off" value={f.email} onChange={s('email')} /></Field>
        <Field label="Name" id="nc-name"><input className="in" id="nc-name" value={f.name} onChange={s('name')} /></Field>
        <Field label="Company name (optional)" id="nc-company"><input className="in" id="nc-company" value={f.company || ''} onChange={s('company')} /></Field>
        <Field label="Phone number" id="nc-phone"><input className="in" id="nc-phone" type="tel" value={f.phone || ''} onChange={s('phone')} /></Field>
        <Field label="Address line 1" id="nc-a1" span><input className="in" id="nc-a1" value={f.address_line1 || ''} onChange={s('address_line1')} /></Field>
        <Field label="Address line 2 (optional)" id="nc-a2" span><input className="in" id="nc-a2" value={f.address_line2 || ''} onChange={s('address_line2')} /></Field>
        <Field label="Country" id="nc-country"><select className="in" id="nc-country" value={country?.name || f.country || ''} disabled={!geo} onChange={(e) => setF({ ...f, country: e.target.value, state: '' })}>
          <option value="">{geo ? 'Choose a country' : 'Loading…'}</option>{countryOpts.map((c) => <option key={c} value={c}>{c}</option>)}</select></Field>
        <Field label="State / region" id="nc-state">{regions.length > 0
          ? <select className="in" id="nc-state" value={f.state || ''} onChange={s('state')}><option value="">Choose a state</option>
              {f.state && !regions.includes(f.state) && <option value={f.state}>{f.state}</option>}{regions.map((r) => <option key={r} value={r}>{r}</option>)}</select>
          : <input className="in" id="nc-state" value={f.state || ''} onChange={s('state')} placeholder={f.country ? '' : 'Choose a country first'} />}</Field>
        <Field label="City" id="nc-city"><input className="in" id="nc-city" value={f.city || ''} onChange={s('city')} /></Field>
        <Field label="ZIP / postal code" id="nc-zip"><input className="in" id="nc-zip" value={f.zip || ''} onChange={s('zip')} /></Field>
        <Field label="Tax / VAT ID (optional)" id="nc-tax"><input className="in mono" id="nc-tax" value={f.tax_id || ''} onChange={s('tax_id')} /></Field>
        <Field label="Default currency" id="nc-cur"><select className="in" id="nc-cur" value={f.currency} onChange={s('currency')}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select></Field>
      </div>
      {err && <div className="alert bad">{err}</div>}
    </Modal>
  );
}
