# Branded domains for licensed clients

A licensed client (e.g. Banyan Tours) uses TravoCloud Payments on **their own address**, e.g. `payments.banyantours.com`.
On that address the software shows only the client's name and logo: login page, workspace, payment page, invoice PDF and emails.
Everything still runs on the TravoCloud server and database. Nothing changes on travocloud.com or for any other organisation.

## How it works

| Piece | What it does |
|---|---|
| Client's DNS | `payments.banyantours.com` → CNAME → `travocloud.com` |
| VPS web server (Caddy) | Accepts any registered client domain and gets its SSL certificate automatically (Let's Encrypt, "on-demand TLS"). Before issuing a certificate it asks `domain-check`, so certificates are only issued for domains you registered. Client domains get `brand.html` (the same app with a neutral "Payments" tab title, so link previews never say TravoCloud). |
| Admin console → organisation → **Branded domain** | Where you register the client's domain and switch on "Hide Powered by TravoCloud". Only platform admins can change this. |
| App | Sees which address it was opened on, loads that organisation's name and logo, skips the TravoCloud website and goes straight to sign-in. |
| Gateway and emails | Payment links in emails use the client's domain; after paying, customers return to the client's domain. Gateway return URLs registered with CCAvenue, AMEX etc. do **not** change. |

Supabase free plan is enough: nothing here needs a paid add-on.

---

## 1. One-time VPS setup (do this once, before the first client)

The app is a static folder (the `dist` build). These steps serve it with **Caddy**, which handles SSL for every client domain by itself.

> If your VPS already runs nginx, Apache, CloudPanel or a Hostinger panel on ports 80/443, Caddy replaces it for this site.
> Take a snapshot/backup of the VPS first. If you'd rather keep your current web server, send me what's running
> (`sudo ss -ltnp | grep -E ':80|:443'`) and I'll adapt these steps.

**1. Install Caddy** (Ubuntu/Debian):

```bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy
```

**2. Put the site in one folder**, e.g. `/var/www/travocloud` (the contents of `dist`: `index.html`, `brand.html`, `assets/`).
This is the same folder you already update when you upload a new build.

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

From now on, uploading a new build works as it does today: replace the files in the folder. No Caddy restart is needed.

---

## 2. For each new client (2 minutes)

1. **Client adds one DNS record** (send them the message below).
2. **Wait until it resolves.** Check with `nslookup payments.theirdomain.com` or https://dnschecker.org. It should show travocloud.com / your VPS IP. This usually takes 5–30 minutes, and occasionally a few hours.
3. **Admin console → Organisations → the client → Branded domain**: enter `payments.theirdomain.com`, tick *Hide "Powered by TravoCloud"*, and click **Save branded domain**.
4. **Open https://payments.theirdomain.com.** The first visit takes a few seconds while the SSL certificate is issued. You should see the client's logo on the sign-in page.
5. *(Optional, for "Forgot password" links)* Supabase dashboard → Authentication → URL Configuration → Redirect URLs → add
   `https://payments.theirdomain.com/**`. Without this step, password-reset links open on travocloud.com instead; the reset still works.

Do step 3 only **after** the CNAME works. Once the domain is saved, the client's payment links use it.

### Message to send the client

> Please add this DNS record in your domain's DNS settings (GoDaddy / Hostinger / Cloudflare etc.):
>
> | Type | Name / Host | Value / Points to | TTL |
> |---|---|---|---|
> | CNAME | `payments` | `travocloud.com` | Automatic / 1 hour |
>
> If you use Cloudflare, set the record to **DNS only** (grey cloud), not proxied.
> Tell us once it's added. Your team will then sign in at **https://payments.yourdomain.com**.

---

## Testing on Vercel (before uploading to the VPS)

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
