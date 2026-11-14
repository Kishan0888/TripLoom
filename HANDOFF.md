# TravoCloud Payments: handover for merging into the unified TravoCloud product

This package is the complete, working source of **TravoCloud Payments**, which is live at **travocloud.com**. It is meant to become the **Invoices & Payments module** of the unified TravoCloud product, which was built separately and does not yet have a full payment solution.

Read this file first, then `README.md`. Every file needed to rebuild the product from scratch is in this package. Secrets (keys and passwords) are not included.

---

## 1. What the product does

Multi-organisation payment collection for tour operators and DMCs:

- **Invoices** in INR, USD, EUR, GBP, AUD, AED, SGD and CAD, with line items, tax %, trip name, travel date and pax.
- **Instalment schedules**: split an invoice into deposit, balance or any number of parts by % and due date. The status of each part (open, part-paid, paid, overdue) is computed live.
- **One public payment link per invoice** (`/p/<token>`). The traveller pays the next instalment or the full balance. There is also a printable A4 invoice with a QR code at `/p/<token>/invoice`.
- **The operator's own payment gateways**: Razorpay, CCAvenue, PayU, ICICI Bank (Eazypay), American Express, Cashfree, PayPal, Stripe and Custom (any URL with placeholders plus a signed webhook). Each organisation can connect several. The payment page offers every enabled gateway that accepts the invoice's currency.
- **Payment mode per organisation**: *Demo* completes payments without charging (for sales demos). *Live* uses the connected gateways, and each gateway is set to Test or Live.
- **Failed and declined attempts** are logged under each invoice, with the reason from the gateway.
- **Manual payments**: the Owner or Accounts role records a bank transfer, cash or cheque against an invoice.
- **Reconciliation**: each payment has an expected bank-credit date (paid date + `settle_days`, default 3). The team records the UTR and credit date, and the payment shows as Awaiting, Late or Credited. Fees are computed per payment: gateway fee % + GST on the fee, converted to INR using the reference FX rates.
- **Emails from the organisation's own mailbox (SMTP)**: the invoice email goes out on *Create & send*, and reminders on *Send reminder*. Every send is logged.
- **Organisation logo** on invoices, the payment page, emails and the sidebar.
- **Roles**: Owner (everything, including gateway keys, SMTP and team), Accounts (invoices, payments, reconciliation, catalogue), Sales (invoices and customers).
- **Platform admin console** (`/admin`): onboard organisations and their owner login, add users, suspend or reactivate, maintain reference FX rates, view website demo requests and set up the TravoCloud mailbox that forwards them to sales@travocloud.com.
- **Marketing website** (`src/site/`): home, product, payments, pricing (Starter, Business, Enterprise with no prices, and a "Book a demo" popup), contact and legal pages. *The unified product probably has its own website. Treat this folder as optional reference material.*

## 2. What's in this package

```
HANDOFF.md                  ← this file
README.md                   ← product/ops notes (gateways, emails, failures, leads)
package.json, vite.config.js, index.html
.env.example                ← VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY (current live project; publishable key, safe in a browser)
public/.htaccess            ← SPA routing on Apache/LiteSpeed (Hostinger)
vercel.json                 ← SPA routing on Vercel
src/
  App.jsx                   ← all routes
  main.jsx
  styles.css                ← software UI styles (CSS variables, light + dark)
  lib/
    supabase.js             ← Supabase client, callFunction(name, body) for edge functions, must()
    session.jsx             ← SessionProvider: user, isAdmin, memberships (via RPC my_context); useLoad hook
    format.js               ← money/date formatting
    gateways.jsx            ← gateway catalogue: fields each provider needs, logos, client-side checkout launchers
    email.js                ← emailInvoice(invoiceId, kind) → mailer function
  components/               ← ui kit, OrgLayout (workspace shell), GatewaySettings, EmailSettings, LogoUpload, InvoiceDocument (A4)
  pages/
    Login.jsx, ChooseOrg.jsx
    admin/                  ← AdminLayout, AdminOrgs, AdminOrg, AdminFx, AdminLeads
    app/                    ← Dashboard, Invoices, InvoiceNew, InvoiceDetail, InvoicePrint, Customers, Payments, Reconciliation, Items, Settings
    public/                 ← Pay (traveller payment page), PayInvoice (printable invoice)
  site/                     ← marketing website (scoped under the .mk CSS class)
supabase/
  migrations/               ← 11 SQL files: run IN ORDER on an empty Supabase project to recreate the whole database
  functions/
    admin-onboard/          ← create organisation + owner login, add members, suspend/reactivate
    gateway/                ← start payments and confirm them with every gateway; logs failures
    mailer/                 ← invoice/reminder emails via the org's SMTP; test emails; website lead emails
```

## 3. Architecture

- **Frontend**: React 18.3.1 + Vite 5.4.8 single-page app, react-router-dom 6.26.2, @supabase/supabase-js 2.45.4, qrcode-generator 1.4.4. No UI framework, just plain CSS with design tokens.
- **Backend**: Supabase (Postgres, Auth, Storage, Edge Functions on Deno). The current live project is `triploom-payments`, ref `ptnavmtxxfkyuuuexigk`, region ap-south-1 (Mumbai).
- **Hosting**: Hostinger (travocloud.com) from the GitHub repo zip. Vercel also works.
- **Security model**:
  - Every table has row-level security.
  - Helper functions live in a `private` schema that isn't exposed over the API: `private.is_platform_admin()`, `private.is_member(org)`, `private.has_role(org, roles[])`.
  - A user can only read or write rows of organisations they belong to, and only while the organisation is `active`.
  - Gateway credentials (`gateway_accounts.secret_config`), SMTP passwords (`smtp_configs`, `platform_mail`) and legacy `gateway_configs` have **no browser policies at all**. Browsers see masked data through security-definer RPCs. Only the edge functions read secrets, using the service role.
  - Payments are **never written by the browser**. They come only from the `gateway` function (`server_record_gateway_payment`, service role only), `demo_pay` (Demo mode only) and `record_manual_payment` (Owner or Accounts only).

## 4. Database (see `supabase/migrations/`)

| Table | Purpose |
|---|---|
| `organizations` | Tenant. Columns: `slug` (workspace URL `/o/<slug>`, `^[a-z0-9-]{2,40}$`), company details, `logo_url`, invoice prefix and FY and counter, `settle_days`, `fee_pct`, `fee_gst`, `reminder_days`, `terms`, `status` (active/suspended), `payment_mode` (demo/live) |
| `platform_admins` | TravoCloud staff (user ids) |
| `org_members` | user ↔ org with `role` owner/accounts/sales |
| `fx_rates` | Reference INR rate per currency (platform admin maintains) |
| `customers`, `items` | Per-org customers and catalogue of services |
| `invoices` | Status draft/sent/cancelled. Has a `public_token` (payment link) and a number assigned by trigger: `PREFIX/FY/0001` |
| `invoice_lines`, `instalments` | Children of the invoice. `org_id` is forced from the parent invoice by trigger |
| `payments` | Successful payments, with INR conversion, fee, net and `order_id` (unique, so the same payment can't be recorded twice) |
| `bank_credits` | One per payment: UTR, credit date, amount (reconciliation) |
| `activity` | Invoice/org timeline |
| `gateway_accounts` | Connected gateways per org (provider, label, test/live, public_config, **secret_config**, currencies, fee %, enabled, priority) |
| `gateway_orders` | Every payment attempt started through a gateway (order id, provider, gateway ref, return origin, status) |
| `payment_failures` | Declined, failed and cancelled attempts (deduplicated), shown under the invoice |
| `smtp_configs` | Per-org mailbox (port 465 or 2525 only) |
| `platform_mail` | TravoCloud's own mailbox for website leads (single row) |
| `email_log` | Every invoice/reminder/test email, sent or failed |
| `demo_requests` | Website demo/trial/pricing-popup requests (anyone can insert; only platform admins can read) |
| `gateway_configs` | **Legacy** single-CCAvenue config, replaced by `gateway_accounts`. Still written by `admin-onboard`. Safe to keep |

**Views** (they run with the caller's permissions, so RLS applies):
- `invoice_summary`: totals, paid, due, next instalment and display status.
- `instalment_status`: per-instalment amount, paid, remaining and status.
- `payment_details`: payments joined with invoice and customer, plus expected credit date and settlement status.

**RPCs the frontend calls**:
- `my_context`, `create_invoice(p jsonb)`, `record_manual_payment`
- `list_gateways`, `save_gateway`, `delete_gateway`, `get_custom_webhook_secret`
- `get_smtp`, `save_smtp`, `delete_smtp`
- `get_platform_mail`, `save_platform_mail`
- `admin_org_overview`
- Public (no login): `get_public_invoice(token)`, `demo_pay(token, mode, success)`

**Service-role only** (used by edge functions): `server_record_gateway_payment`, `server_log_payment_failure`, `server_find_user`, `server_record_payment`.

**Storage**: public bucket `org-logos`, one folder per org id. Only the Owner or a platform admin can write. Created by migration 6.

## 5. Edge functions (all deployed with **verify_jwt = false**; each checks the caller itself)

| Function | Actions / paths | Called from |
|---|---|---|
| `admin-onboard` | `create_org`, `add_member`, `set_status` | Admin console; owners adding team members in Settings |
| `gateway` | `POST /initiate`, `POST /verify/razorpay`, `POST /fail/razorpay`, `ANY /return/<provider>`, `POST /webhook/<provider>` (razorpay, custom) | Payment page; gateways redirect and call back here |
| `mailer` | `send_invoice`, `test_smtp`, `test_platform`, `notify_lead` | Invoice pages, Settings → Email, admin Website leads, website demo form |

Secrets the functions use: `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` (Supabase provides both automatically) and **`APP_URL`** (the site's base URL, e.g. `https://travocloud.com`, used when the caller's origin isn't trusted).

**Allowed site origins are hard-coded** in `safeOrigin()` in `gateway/index.ts` and `mailer/index.ts`. Right now they are travocloud.*, *.triploom.in, *.vercel.app, localhost and one temporary Hostinger address. **If the unified product runs on another domain, add it there and redeploy both functions.** If you don't, travellers return to `APP_URL` after paying, and email links point there too.

Gateway URLs that operators register in their gateway dashboards point at Supabase, not the website, so they survive a domain change:
- Return: `https://<project-ref>.supabase.co/functions/v1/gateway/return/<provider>`
- Webhook: `https://<project-ref>.supabase.co/functions/v1/gateway/webhook/razorpay` or `.../webhook/custom` (custom webhooks are signed with `X-TravoCloud-Signature`: HMAC-SHA256 of the raw body)

**Supabase blocks outgoing SMTP on ports 25 and 587**, so mailboxes must use 465 (SSL) or 2525. Gmail/Workspace (app password), Zoho, Hostinger and Brevo work. Microsoft 365 does not.

## 6. Routes

| Path | Who | Screen |
|---|---|---|
| `/login` | everyone | Sign in, forgot password |
| `/app` | signed in | Chooses a workspace, or redirects to `/admin` or the only workspace |
| `/admin`, `/admin/orgs/:id`, `/admin/fx`, `/admin/leads` | platform admin | Organisations, one organisation, FX rates, website leads + mailbox |
| `/o/:slug` (+ `invoices`, `invoices/new`, `invoices/:id`, `invoices/:id/print`, `customers`, `payments`, `reconciliation`, `items`, `settings`) | org members | The operator workspace |
| `/p/:token`, `/p/:token/invoice` | public | Traveller payment page; printable invoice |
| `/`, `/product`, `/payments`, `/pricing`, `/contact`, `/privacy`, `/terms`, `/refunds` | public | Marketing website |

## 7. How to merge it into the unified product (decide first, then build)

**Step 1: inspect the unified product before changing anything.** Find out:
- its stack;
- whether it uses Supabase, and which project;
- how it models tenants/companies, users and roles, customers/travellers, quotes/bookings and invoices;
- how it does auth.

Then pick one path:

**Path A: same Supabase project, one login (best result).** Use this if the unified product is React + Supabase.
1. Compare its tables with section 4. Expect clashes on `organizations`, `org_members`, `customers`, `items`, `invoices`, `payments` and `activity`.
2. Map the payment module onto the unified product's existing tenant, membership and customer tables. Don't create duplicates. Where the meaning differs, rename the payment tables (for example `pay_invoices`) or put them in their own schema, and update the views, RPCs, policies and function code to match.
3. Keep the security model exactly as described in section 3.
4. Bring the payment screens in as a module under the unified workspace shell and navigation:
   - `pages/app/*` and `pages/public/*`
   - `components/GatewaySettings`, `EmailSettings`, `InvoiceDocument` and `LogoUpload`
   - `lib/gateways.jsx`, `lib/email.js` and `lib/format.js`
5. Keep the public `/p/:token` routes reachable without login.
6. Link a confirmed booking or quote to "Create invoice", pre-filling the customer, trip, dates, pax and lines.

**Path B: keep Payments as its own app, linked from the unified product (fastest, lowest risk).** Run it as is on a subdomain such as `payments.travocloud.com`, with its own Supabase project. Link to it from the unified product's navigation. Logins stay separate unless both apps share the same Supabase Auth project.

**Path C: reuse the existing live project.** Point the unified product at Supabase project `ptnavmtxxfkyuuuexigk`. It already contains the live organisations, invoices and payments. Add the unified product's tables to it.

**Whichever path is chosen, keep this behaviour:**
- Instalment maths: the last instalment absorbs rounding, and payments are applied to instalments in order.
- Invoice numbering: `PREFIX/FY/0001` per org.
- Demo vs Live mode.
- Failure logging, with deduplication.
- Manual payments.
- Reconciliation dates (IST).
- Fee = amount × fee % × (1 + GST %), in INR.
- SMTP email on send/remind, with the 2-minute duplicate-send guard.
- Masking of secrets.
- Role rules.
- The A4 invoice print layout.

## 8. Setting up a new Supabase project from this package

1. Create the project (Mumbai region recommended).
2. Run every file in `supabase/migrations/` **in filename order** (SQL editor, `supabase db push`, or the Supabase MCP `apply_migration`).
   - They need the `pgcrypto` extension, which the first file enables. Functions call `extensions.gen_random_bytes`.
   - Migration 2 inserts starting FX rates.
3. Deploy `admin-onboard`, `gateway` and `mailer` from `supabase/functions/`, all with **verify_jwt off**. `mailer` has two files (`index.ts`, `emails.ts`).
4. Edge Function secrets: `APP_URL=https://<your domain>`.
5. Authentication:
   - Set the Site URL to your domain and add it to Redirect URLs.
   - Turn **off** public sign-ups (accounts are created by `admin-onboard`).
   - Turn on leaked-password protection.
6. Create the first platform admin:
   - Create a user in Authentication → Users.
   - Run `insert into public.platform_admins(user_id) values ('<that user id>');`
7. Frontend `.env`: `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (the project's publishable key). Then build with `npm install && npm run build`; the output is in `dist/`.
8. Hosting needs SPA fallback to `index.html`. `public/.htaccess` does this for Hostinger/Apache, and `vercel.json` for Vercel.
9. Update the `safeOrigin()` allow-lists (section 5) if the domain isn't travocloud.* and redeploy.

**Moving existing live data**: the current live data is in project `ptnavmtxxfkyuuuexigk`. That includes organisations, users, invoices, payments, gateway keys and SMTP settings. A new project starts empty. To carry the data over, use `pg_dump` / `pg_restore` of the `public` schema and `auth.users` (Supabase docs: "Migrating between projects"), or stay on the existing project (Path C). **Do not delete the old project until the move is confirmed.**

## 9. What is not in the package
- Secrets: the service role key, operators' gateway keys and SMTP passwords. They live in the database, never in code.
- The retired `ccavenue` edge function, which `gateway` replaced. The app no longer calls it.
- Not built yet: automatic settlement-report import, webhooks for Stripe/PayPal/Cashfree/PayU (these confirm on return today), editing a sent invoice, and refunds.

## 10. Test checklist after merging
1. A platform admin onboards an organisation, and the owner can sign in.
2. The owner uploads a logo, sets up Email (port 465) and sends a test, and adds an Accounts user.
3. Create an invoice with 2 instalments → Create & send → the email arrives, and its link opens `/p/<token>`.
4. Demo mode:
   - A declined payment appears under "Failed payment attempts".
   - A successful payment marks instalment 1 paid.
5. Record a manual payment for the balance. The invoice shows as Paid, and the printable A4 invoice shows both payments.
6. Reconciliation: the payment shows as Awaiting. Record the UTR and it changes to Credited.
7. Live mode with a gateway in Test mode (e.g. Razorpay test keys): pay, return to the site, and see the payment recorded. Cancel a payment and see it logged.
8. Signed in as a user of another organisation: none of the first organisation's data is visible.

## 11. Changes after feedback round 1 (Nov 2026)
Migration `20261114060000_feedback_round_1.sql`; front-end and `gateway`/`mailer` functions updated. See README "Guests and schedules".
- Guests: unique email per org, full billing details, country/state dropdowns; the new invoice no longer asks for trip, travel date or travellers.
- Schedules by % or amount; payment link shows the invoice with a pay button per schedule.
- Numeric gateway order IDs; transaction log per invoice; AMEX and ICICI Bank gateways; logo upload fix (storage read policy).
