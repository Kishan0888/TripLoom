# Branded domains for licensed clients

A licensed client (e.g. Banyan Tours) uses TravoCloud Payments on **their own address**, e.g. `payments.banyantours.com`.
On that address the software shows only the client's name and logo: login page, workspace, payment page, invoice PDF and emails.
Everything still runs on the TravoCloud server and database. Nothing changes on travocloud.com or for any other organisation.

## How it works (Cloudflare for SaaS)

| Piece | What it does |
|---|---|
| Client's DNS | `payments.banyantours.com` → CNAME → `connect.travocloud.com` |
| Cloudflare for SaaS (travocloud.com zone) | Issues and renews the SSL certificate for each client domain added under **Custom Hostnames**. |
| Cloudflare Worker `travocloud-brand` ([`cloudflare/brand-worker.js`](../cloudflare/brand-worker.js)) | Fallback origin for client domains. Fetches the site from `https://travocloud.com` (Hostinger only answers for travocloud.com) and serves `brand.html` for app pages, so tabs and link previews say "Payments", never TravoCloud. |
| Admin console → organisation → **Branded domain** | Where you register the client's domain and switch on "Hide Powered by TravoCloud". Only platform admins can change this. |
| App | Sees which address it was opened on, loads that organisation's name and logo, skips the TravoCloud website and goes straight to sign-in. |
| Gateway and emails | Payment links in emails use the client's domain, and after paying customers return to it. Gateway return URLs registered with CCAvenue, AMEX etc. do **not** change. |

The free Supabase plan is enough, and the Worker runs on Cloudflare's free Workers plan (100,000 requests a day; only client-domain traffic counts).
Nothing changes on travocloud.com: it is served by Hostinger as today.

---

## 1. One-time Cloudflare setup (before the first client)

Requirement: the **travocloud.com** zone is active on Cloudflare, so its nameservers are Cloudflare's. Cloudflare for SaaS is enabled on that zone.

**1. Create the Worker**
1. Cloudflare dashboard → **Workers & Pages** → **Create** → **Create Worker** → name it `travocloud-brand` → **Deploy**.
2. Click **Edit code**, replace everything with the contents of `cloudflare/brand-worker.js`, then click **Deploy**.

**2. Fallback origin (where client traffic goes)**
1. Open the travocloud.com zone → **DNS** → **Add record**: Type `AAAA`, Name `connect`, IPv6 address `100::`, Proxy status **Proxied** (orange cloud), then save.
   (`100::` is Cloudflare's placeholder address: the Worker answers, so no server is needed behind it.)
2. **SSL/TLS** → **Custom Hostnames** → **Fallback Origin**: enter `connect.travocloud.com`, then **Add Fallback Origin**. Wait until it shows *Active*.

**3. Worker routes** (zone → **Workers Routes** → **Add route**)

| Route | Worker |
|---|---|
| `*/*` | `travocloud-brand` |
| `travocloud.com/*` | *None* (so the main site is never touched) |
| `www.travocloud.com/*` | *None* |

Cloudflare uses the most specific route, so travocloud.com keeps going straight to Hostinger and only client domains reach the Worker.
If you have other subdomains on this zone (e.g. `mail.`, `api.`), add a *None* route for each of them too.

**4. Check:** travocloud.com should look exactly as before.

---

## 2. For each new client (2–3 minutes)

1. **Client adds one DNS record** (send them the message below).
2. Cloudflare → travocloud.com zone → **SSL/TLS → Custom Hostnames → Add Custom Hostname**: enter `payments.theirdomain.com`, leave the defaults (TXT/HTTP validation, minimum TLS 1.2) and click **Add**.
   Once their CNAME is in place, both *Certificate status* and *Hostname status* turn **Active**. This usually takes a few minutes.
3. **TravoCloud Admin console → Organisations → the client → Branded domain**: enter `payments.theirdomain.com`, tick *Hide "Powered by TravoCloud"*, and click **Save branded domain**.
4. **Open https://payments.theirdomain.com.** You should see the client's logo on the sign-in page.
5. *(Optional, for "Forgot password" links)* Supabase dashboard → Authentication → URL Configuration → Redirect URLs → add
   `https://payments.theirdomain.com/**`. Without this step, reset links open on travocloud.com instead; the reset still works.

Do step 3 only **after** step 2 shows Active. Once the domain is saved, the client's payment links use it.

### Message to send the client

> Please add this DNS record in your domain's DNS settings (GoDaddy / Hostinger / Cloudflare etc.):
>
> | Type | Name / Host | Value / Points to | TTL |
> |---|---|---|---|
> | CNAME | `payments` | `connect.travocloud.com` | Automatic / 1 hour |
>
> If your domain is on Cloudflare, set the record to **DNS only** (grey cloud).
> Tell us once it's added. Your team will then sign in at **https://payments.yourdomain.com**.

---

## Alternative: your own VPS with Caddy

Use this only if the site is ever moved to a VPS instead of Hostinger web hosting. Caddy gets each client domain's certificate itself, and the `domain-check` function makes sure it only does so for registered domains.

**1. Install Caddy** (Ubuntu/Debian):

```bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy
```

**2. Put the site in one folder**, e.g. `/var/www/travocloud` (the contents of `dist`: `index.html`, `brand.html`, `assets/`).
This is the folder you update when you upload a new build.

**3. Replace `/etc/caddy/Caddyfile` with:**

```caddy
{
	email admin@travocloud.com
	on_demand_tls {
		ask https://ptnavmtxxfkyuuuexigk.supabase.co/functions/v1/domain-check
	}
}

# TravoCloud's own website and software
travocloud.com, www.travocloud.com {
	root * /var/www/travocloud
	encode gzip
	try_files {path} /index.html
	file_server
}

# Every licensed client's domain (payments.banyantours.com, ...): certificate issued on first visit,
# only if the domain is registered in the admin console.
https:// {
	tls {
		on_demand
	}
	root * /var/www/travocloud
	encode gzip
	try_files {path} /brand.html
	file_server
}
```

Change `admin@travocloud.com` to an address that should get Let's Encrypt notices, and the folder path if yours is different.

**4. Stop the old web server (if any) and start Caddy:**

```bash
sudo systemctl disable --now nginx apache2 2>/dev/null   # only if they were serving the site
sudo systemctl reload caddy || sudo systemctl restart caddy
```

**5. Check:** open https://travocloud.com. It should look exactly as before, with a valid padlock.

---

With Caddy, per-client steps are the same as above minus the Cloudflare *Custom Hostnames* step, and the client's CNAME points to `travocloud.com`.

---

## Testing on Vercel (before deploying to Hostinger)

Custom domains don't point at the Vercel copy, so the branding can be previewed with a link parameter:

```
https://<your-vercel-app>.vercel.app/login?brand=payments.banyantours.com
```

The tab then behaves as if it were on that domain (the domain must be registered in the admin console).
`?brand=off` switches the preview off. This preview only works on Vercel, localhost and the Hostinger test address; on travocloud.com it is ignored.

## Notes

- **Removing a client domain:** clear the field in Branded domain and save. That domain then shows "This address isn't set up yet", and no new certificates are issued for it.
- **Suspending an organisation** also stops its domain (same "not set up" page).
- **Behind the scenes:** the browser's developer tools still show the database address (`…supabase.co`), and the gateway passes through it for a moment when a customer returns from paying. Customers don't see either. Hiding them would need Supabase's paid custom-domain add-on.
- **Email sender:** the client's emails already go out from the client's own mailbox (Settings → Email), so connect their mailbox for a fully branded experience.
