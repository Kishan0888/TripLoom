// TravoCloud: Cloudflare Worker for licensed clients' branded domains (Cloudflare for SaaS custom hostnames).
//
// A client points payments.theirdomain.com (CNAME) at connect.travocloud.com. Cloudflare issues the SSL certificate
// and sends the request here. This Worker fetches the page from the real site, https://travocloud.com, because
// Hostinger only answers for travocloud.com. App pages get brand.html (the same app with a neutral "Payments" title, so
// browser tabs and WhatsApp/email link previews never say TravoCloud); files (scripts, styles, images) are passed through.
// The app itself sees the client's domain in the address bar and shows that organisation's name and logo.
//
// travocloud.com and www.travocloud.com do NOT go through this Worker (they have their own routes with no Worker).

const ORIGIN = 'https://travocloud.com';
const PLATFORM = /(^|\.)travocloud\.com$/i;

export default {
  async fetch(request) {
    const url = new URL(request.url);
    // Safety net: if TravoCloud's own address ever reaches the Worker, pass it through untouched.
    if (PLATFORM.test(url.hostname)) return fetch(request);
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });

    // A path with a file extension (/assets/index-abc.js, /favicon.ico) is a file; anything else is an app page.
    const isFile = /\.[a-z0-9]{1,8}$/i.test(url.pathname);
    const target = new URL(isFile ? url.pathname + url.search : '/brand.html', ORIGIN);

    const headers = new Headers();
    for (const h of ['accept', 'accept-encoding', 'accept-language', 'user-agent', 'if-none-match', 'if-modified-since']) {
      const v = request.headers.get(h);
      if (v) headers.set(h, v);
    }
    const res = await fetch(target.toString(), { method: request.method, headers, redirect: 'follow' });

    // App pages must always be fresh (new deployments); files keep the origin's caching.
    const out = new Response(res.body, res);
    if (!isFile) {
      out.headers.set('cache-control', 'no-cache');
      out.headers.set('content-type', 'text/html; charset=utf-8');
    }
    out.headers.set('x-robots-tag', 'noindex'); // client domains are private software, not for search engines
    return out;
  },
};
