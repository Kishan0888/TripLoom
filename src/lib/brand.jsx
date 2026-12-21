import { createContext, useContext, useEffect, useState } from 'react';
import { supabase } from './supabase';

// Branded custom domains (licensed operators). When the app is opened on an organisation's own domain
// (e.g. payments.banyantours.com, pointed at our server with a CNAME), it shows only that organisation's name and logo,
// hides the TravoCloud website and goes straight to sign-in. On TravoCloud's own addresses nothing changes (brand is null).
const PLATFORM = /(^|\.)(travocloud\.[a-z.]+|triploom\.in|vercel\.app|hostingersite\.com)$|^(localhost|127\.0\.0\.1)$/;
const TEST_HOST = /(^|\.)(vercel\.app|hostingersite\.com)$|^(localhost|127\.0\.0\.1)$/;

// The custom domain this page is on, or null on TravoCloud's own addresses.
// On test copies only (Vercel, localhost), ?brand=payments.example.com previews that branding for this tab; ?brand=off clears it.
export function brandDomain() {
  const h = window.location.hostname.toLowerCase().replace(/^www\./, '');
  if (!PLATFORM.test(h)) return h;
  if (!TEST_HOST.test(h)) return null;
  try {
    const q = new URLSearchParams(window.location.search).get('brand');
    if (q === 'off') sessionStorage.removeItem('tc_brand');
    else if (q) sessionStorage.setItem('tc_brand', q.toLowerCase());
    return sessionStorage.getItem('tc_brand');
  } catch { return null; }
}

const BrandCtx = createContext({ domain: null, brand: null, loading: false });
export const useBrand = () => useContext(BrandCtx);

export function BrandProvider({ children }) {
  const [domain] = useState(brandDomain);
  const [state, setState] = useState({ brand: null, loading: !!domain });

  useEffect(() => {
    if (!domain) return;
    let live = true;
    supabase.rpc('get_domain_brand', { p_domain: domain }).then(({ data }) => {
      if (!live) return;
      setState({ brand: data || null, loading: false });
      if (data) {
        document.title = data.name;
        if (data.logo_url) {
          let link = document.querySelector('link[rel="icon"]');
          if (!link) { link = document.createElement('link'); link.rel = 'icon'; document.head.appendChild(link); }
          link.href = data.logo_url;
        }
      }
    });
    return () => { live = false; };
  }, [domain]);

  return <BrandCtx.Provider value={{ domain, ...state }}>{children}</BrandCtx.Provider>;
}

// The organisation's logo and name, used in place of the TravoCloud mark on a branded domain.
export function BrandMark({ brand, sub = 'Payments' }) {
  return (
    <div className="brandmark brandmark-org">
      {brand.logo_url
        ? <img src={brand.logo_url} alt="" style={{ height: 32, maxWidth: 120, objectFit: 'contain', borderRadius: 6, background: '#fff', padding: 2 }} />
        : null}
      <div><b>{brand.name}</b>{sub && <small>{sub}</small>}</div>
    </div>
  );
}

// Shown on a custom domain that isn't connected to an organisation (or whose organisation is suspended).
export function UnknownDomain({ domain }) {
  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 24, fontFamily: 'Figtree, system-ui, sans-serif', color: '#1a1d29' }}>
      <div style={{ maxWidth: 420, textAlign: 'center' }}>
        <h1 style={{ fontSize: 22, marginBottom: 8 }}>This address isn’t set up yet</h1>
        <p style={{ color: '#6b7187' }}>{domain} isn’t connected to a payments account. If you manage this domain, please contact your provider.</p>
      </div>
    </div>
  );
}
