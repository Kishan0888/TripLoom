// Countries and their states/regions for address dropdowns (country-region-data, MIT). Loaded on first use.
let cache = null;
export function loadGeo() {
  if (!cache) {
    cache = import('country-region-data/data.json').then((m) => {
      const list = (m.default || m).map((c) => ({ name: c.countryName, code: c.countryShortCode, regions: (c.regions || []).map((r) => r.name) }));
      return { list, byName: Object.fromEntries(list.map((c) => [c.name.toLowerCase(), c])) };
    });
  }
  return cache;
}
// Older records may hold a short or alternative country name; match the common ones.
const ALIASES = { usa: 'United States', us: 'United States', 'united states of america': 'United States', uk: 'United Kingdom', 'great britain': 'United Kingdom',
  england: 'United Kingdom', uae: 'United Arab Emirates', russia: 'Russian Federation' };
export function findCountry(geo, name) {
  if (!geo || !name) return null;
  const k = String(name).trim().toLowerCase();
  return geo.byName[k] || geo.byName[(ALIASES[k] || '').toLowerCase()] || null;
}
