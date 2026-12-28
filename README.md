# TravoCloud Payments

Multi-organisation payment collection for tour operators: invoices with instalment schedules, CCAvenue payment links in multiple currencies, and bank-credit reconciliation. Hosted at **payments.triploom.in**.

## Three interfaces

| Who | Where | What they do |
|---|---|---|
| Platform admin (TravoCloud) | `/admin` | Onboard organisations, add their users, suspend/reactivate, maintain reference FX rates |
| Operator team | `/o/<workspace>` e.g. `/o/himalayan-trails` | Dashboard, invoices, customers, payments, reconciliation, catalogue, settings |
| Traveller | `/p/<token>` | Public payment page: pay the next instalment or the full balance |

Each organisation's data is isolated by row-level security in Postgres: a user can only ever read or write rows of organisations they belong to. The platform admin sees the organisation list and totals, not the operators' invoices.

Roles inside an organisation: **Owner** (everything incl. gateway keys and team), **Accounts** (invoices, payments, reconciliation, catalogue), **Sales** (invoices and customers).

## Stack

- Frontend: React + Vite (this repo), deploy on Vercel
- Backend: Supabase project `triploom-payments` (ref `ptnavmtxxfkyuuuexigk`, Mumbai region)
  - Postgres tables, views (`invoice_summary`, `instalment_status`, `payment_details`) and RPCs (`create_invoice`, `get_public_invoice`, `demo_pay`, `list_gateways`, `save_gateway`, `delete_gateway`, `record_manual_payment`, `admin_org_overview`, `my_context`)
  - Edge function `admin-onboard`: create organisation + owner login, add members, suspend
  - Edge function `gateway`: starts payments and confirms them for Razorpay, CCAvenue, PayU, Cashfree, PayPal, Stripe and custom gateways
- Gateway credentials live in `gateway_accounts`, which has no browser access at all; only edge functions read it.

To pull the schema and functions into this repo with the Supabase CLI:
```
supabase link --project-ref ptnavmtxxfkyuuuexigk
supabase db pull
supabase functions download admin-onboard
supabase functions download gateway
```

## Run locally

```
npm install
cp .env.example .env     # already filled with the project URL and publishable key
npm run dev
```

## Deploy to payments.triploom.in

1. Push this folder to a GitHub repo and import it in Vercel (framework: Vite). `vercel.json` already routes all paths to the app.
2. Add environment variables `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (values in `.env.example`).
3. In Vercel → Domains, add `payments.triploom.in`, then add the CNAME record it shows at your DNS provider.
4. In Supabase → Authentication → URL configuration, set Site URL to `https://payments.triploom.in`.
5. In Supabase → Edge Functions → Secrets, add `APP_URL=https://payments.triploom.in` (where gateways send travellers back).
6. In Supabase → Authentication → Providers → Email, turn off "Allow new users to sign up" (accounts are created by the admin console), and turn on leaked-password protection.

## Payment gateways (per organisation)

Owners connect one or more gateways in **Settings → Payment gateway**. Each invoice's payment page offers every enabled gateway that accepts its currency.

| Gateway | What the owner enters | How payment is confirmed |
|---|---|---|
| Razorpay | Key ID, Key secret, Webhook secret (optional) | Checkout signature check + payment fetch; webhook `payment.captured` as backup |
| CCAvenue | Merchant ID, Access code, Working key | Encrypted response decrypted with the working key |
| PayU | Merchant key, Merchant salt | Reverse SHA-512 hash check |
| Cashfree | App ID, Secret key | Order status fetched from Cashfree (`PAID`) |
| PayPal | Client ID, Client secret | Order captured on return (`COMPLETED`) |
| Stripe | Secret key | Checkout Session fetched (`payment_status = paid`) |
| American Express | Gateway host (India: `gateway.americanexpress.co.in`), Merchant ID, API password from Merchant Manager → Admin → Integration Settings (same for Hosted and Direct API accounts) | Hosted Checkout (Mastercard Gateway platform, API v70, as in the AMEX India kit): Authorize, then the order is retrieved; captured only when 3-D Secure ECI is `05` (PARes/VERes `Y`), otherwise the authorisation is voided and the attempt logged as declined. Capture must return `APPROVED` / `CAPTURED` / `SUCCESS` |
| ICICI Bank (Eazypay) | Merchant ID, Sub-merchant ID, Paymode, AES key | AES-encrypted request; response signature (`RS`, SHA-512) checked, `Response Code = E000` and amount must match. ICICI must register the return URL `…/gateway/return/icici` |
| Custom | Payment page URL with placeholders | Signed webhook (`X-TravoCloud-Signature`, HMAC-SHA256) or "Record payment" on the invoice |

All gateway calls go through the `gateway` edge function (`supabase/functions/gateway/index.ts`). Secrets live in `gateway_accounts`, which has no browser access.

Payment mode: **Demo** completes payments without charging (for demos); **Live** uses the connected gateways. Test vs Live is set per gateway.

Order IDs sent to every gateway are numeric: `YYMMDD` + a running number, e.g. `261114000125` (`server_next_order_id()`). Older orders keep their earlier `TL…` IDs.

The payment link opens the invoice with a pay button per unpaid schedule. A later schedule's button also covers any unpaid schedules before it, because payments are applied to schedules in order (`'upto:<schedule id>'`, worked out by `private.amount_for_mode`).

Team members with Owner or Accounts roles can also **record a payment** on an invoice for money received outside the link (bank transfer, cash, cheque).

## Logos

Owners upload a logo in Settings → Company (platform admins can do it from the organisation page). It appears on the invoice, the payment page and the workspace sidebar. Files are stored in the public `org-logos` storage bucket.

## Not built yet (next phase)

- Outgoing email: invoice emails, reminders before/after due dates (needs a transactional email provider; "Send reminder" currently logs to the activity timeline)
- Settlement report import for automatic reconciliation
- Webhooks for Stripe, PayPal, Cashfree and PayU (today they confirm on return; Razorpay and custom already have webhooks)
- Editing a sent invoice, refunds, PDF invoices

## Failed payment attempts

The invoice page shows a **Transaction log** with every attempt: successful payments, declined/failed/cancelled attempts with the gateway's reason, and attempts where the payment page was opened but no result came back. Declined, failed and cancelled attempts are logged per invoice in `payment_failures` (readable by the organisation's team) and shown under **Failed payment attempts** on the invoice page, with a line in its activity timeline. Sources: CCAvenue, PayU and Cashfree responses; PayPal and Stripe returns and cancels; Razorpay Checkout failures (confirmed with the Razorpay API) and the `payment.failed` webhook; custom-gateway webhooks with a non-success status; gateway errors that stop a payment from starting; and declined demo payments. The custom webhook accepts `X-TravoCloud-Signature` (the older `X-TripLoom-Signature` header still works).

## Emails from the organisation's own mailbox

Owners connect their company mailbox in **Settings → Email** (SMTP). The `mailer` edge function (`supabase/functions/mailer`) then emails:
- the invoice with its payment link and PDF link, on **Create & send**, **Send invoice** (drafts) and **Quick payment link**;
- a payment reminder for the next unpaid instalment, on **Send reminder** (invoice page and dashboard).
- a payment receipt, or a failed / cancelled payment notice, whenever the guest pays or tries to pay on the payment link (any gateway or demo checkout). The gateway function calls `mailer` (`payment_event`) with the new payment or failed-attempt id; the mailer only acts on events from the last 30 minutes and emails each one once (`email_log.ref_id`). Set-up errors before the payment page opens and payments recorded manually are not emailed.

- a cancellation notice when a sent invoice is cancelled (**Cancel invoice**), once per invoice.

The team member who created the invoice is copied (CC) on all of these. Drafts are never emailed (they are deleted, not cancelled), and nothing else is emailed for a cancelled invoice.

Every attempt is written to `email_log` and to the invoice's activity. SMTP passwords live in `smtp_configs`, which has no browser access.
Supabase blocks outgoing ports 25 and 587, so mailboxes connect on **465 (SSL)** or **2525**. Gmail/Google Workspace (app password), Zoho, Hostinger, GoDaddy and Brevo work; Microsoft 365 (587 only) does not.

## Website demo requests

The website's demo form and the pricing-page popup save to `demo_requests` and call `mailer` (`notify_lead`) to email the request to **sales@travocloud.com** through TravoCloud's own mailbox. Set that mailbox up in the admin console under **Website leads**, where every request is also listed.

## Branded domains (licensed clients)

A licensed organisation can use the software on its own domain (e.g. `payments.banyantours.com`, a CNAME to `connect.travocloud.com`, served through Cloudflare for SaaS and the Worker in `cloudflare/brand-worker.js`), showing only its own name and logo. Platform admins set it in Admin console → organisation → **Branded domain** (`organizations.custom_domain`, `white_label`; owners cannot change these). The app picks the branding from the address it is opened on (`src/lib/brand.jsx`, `get_domain_brand`); the gateway and mailer send customers and payment links to that domain; the `domain-check` function is only used if the site ever moves to a VPS with Caddy; the build also writes `dist/brand.html` (neutral page title) for client domains. Nothing changes for organisations without a custom domain. Setup and per-client steps: [docs/BRANDED-DOMAINS.md](docs/BRANDED-DOMAINS.md).

## American Express on non-INR invoices

American Express charges in INR only. An enabled AMEX gateway that accepts INR is also offered on invoices in other currencies (`get_public_invoice` marks it with `charge_currency: 'INR'`, and the payment page says the amount is converted). When the customer clicks Pay, the `gateway` function gets the rate: from Twelve Data (updated every minute) when the `TWELVEDATA_API_KEY` secret is set, refusing to start the payment rather than using an older rate if it can't be fetched; otherwise from ExchangeRate-API (`open.er-api.com`, one rate per day, or the keyed API if `EXCHANGE_RATE_API_KEY` is set). It then charges AMEX the INR amount, and records the payment against the invoice in its own currency. The rate and INR amount are kept in `gateway_orders.response.fx` and `payments.raw.fx`, and the payment's `fx_rate` / `inr_amount` / `fee_inr` / `net_inr` follow the amount actually charged. In Reconciliation such a payment settles in INR (`payment_details.settle_currency`). If the rate can't be fetched, the payment doesn't start and the attempt is logged. INR invoices and all other gateways are unchanged.

## Reconciliation currency

Bank credits are entered in the currency the guest paid in (`bank_credits.currency`, set automatically from the payment). The expected credit is `payment_details.net_amount`: the amount paid less the gateway fee, in that currency. Credits logged before this change were entered in INR and keep `currency = 'INR'`. The Payments page still shows INR equivalents for reporting.

Reconciliation lives on the **Payments Received** page (the separate Reconciliation page was removed; `/reconciliation` redirects to `payments?f=pending`). Filters: All, Marked paid (recorded by the team), Paid · pending reconciliation, Paid · reconciled. Each pending row has a *Mark reconciled* button that logs the bank credit.

When a non-INR invoice is paid in INR outside the payment link (e.g. a USD invoice settled by INR bank transfer), *Record payment* → *Received in: INR* calls `record_manual_payment_inr(invoice, amount_cleared, paid_on, method, reference, received_inr)`. The payment clears the invoice in its own currency but is reconciled in INR (`raw.fx.charged_currency = 'INR'`). `record_manual_payment` is unchanged.

## Exchange rates

- **AMEX on a non-INR invoice:** charged in INR at the live Twelve Data rate at the moment the customer clicks Pay (`inrRate` in the gateway function).
- **Reference rates (`public.fx_rates`):** used only to estimate the INR value of foreign-currency payments (gateway fee estimate, monthly chart). No longer entered by hand: the `fx-refresh` function updates them from live market rates (open.er-api.com) every hour, scheduled by `pg_cron` (job `fx-refresh-hourly`, minute 7). The admin "Reference FX rates" page was removed (`/admin/fx` redirects to `/admin`).

## American Express: Hosted Checkout or Direct API

Each AMEX gateway has an **Integration type** (Settings → Payment gateways → American Express):

- **Hosted Checkout** (default; accounts saved before 24 Dec 2026 have none set and stay on it): the guest enters the card on AMEX's own page (`INITIATE_CHECKOUT`). Used by Banyan Tours.
- **Direct API** (for merchant IDs AMEX enabled for the Web Services API only, e.g. Shakti Tours): the guest enters the card in a form on the payment page (`src/components/AmexCardForm.jsx`).
  1. `initiate` creates an AMEX session (Create Session) and returns `type: amex_card`.
  2. `POST /gateway/card/amex` with the card: the card goes straight into the AMEX session (Update Session) and is held only in memory for that request; then `INITIATE_AUTHENTICATION` (session id only). The browser runs the issuer's device check (hidden frame).
  3. `POST /gateway/card/amex` `{step: "authenticate"}`: `AUTHENTICATE_PAYER` (session id + browser details); the browser shows the SafeKey challenge page.
  4. The issuer returns the guest to `/gateway/return/amex?o=…&d=1`: only `AUTHENTICATION_SUCCESSFUL` is authorised (`AUTHORIZE` with the session id), then the same checks as Hosted Checkout run: ECI 05 or void, capture, record.
  - Card number, expiry and CVV are never written to the database or logs and never returned; the form clears them as soon as they are sent. AMEX's session expires on its own.
  - Limits: 3 card attempts per payment, 10 per invoice per hour, payment expires after 30 minutes.
  - Taking card details through your own server brings PCI DSS obligations; confirm them with AMEX before going live.

## Invoice code, Invoice No. and File Code

- **Invoice code** (`invoices.number`): generated automatically for every organisation as `INV-YYMMDD-NNNNN` (IST date + a random 5-digit number, unique across all organisations; `private.assign_invoice_number`). Invoices created before 23 Dec 2026 keep their old `PREFIX/FY/NNNN` numbers. The organisation's prefix and financial-year settings are no longer used for numbering.
- **Invoice No.** (`invoices.invoice_ref`, up to 40 characters) and **File Code** (`invoices.file_code`, up to 80) are typed by the person creating the invoice (optional), can be changed on edit (logged in the activity), are searchable in the invoice list, and print on the invoice page, payment page and PDF.

## Invoice PDF on emails and date format

Every email to the guest (invoice, reminder, cancellation, payment received, payment failed) attaches `Invoice-<number>.pdf`, built by `supabase/functions/mailer/pdf.ts` with the latest payments. If the PDF can't be built the email still goes. Dates in the app, emails and PDF are shown as DD-MM-YYYY.

## Guests and schedules

- Guests (customers) are unique by email within an organisation (`customers_org_email_key`). The new-invoice screen searches guests by email and offers to add a new one, with company, address, city, state, country, ZIP and tax/VAT ID. Country and state are dropdowns (`country-region-data`).
- A payment schedule can be set by **percentage** or by **amount** (`instalments.amount`); new invoices start with one "Schedule #1" for 100%.
- Invoice statuses shown: Draft, Unpaid, Partially paid, Paid, Cancelled. Overdue is shown on the due date.

## Editing invoices

Invoices can be edited from the invoice page (**Edit**), via `update_invoice(p_invoice, p)`. The invoice number and payment link stay the same, and the change is written to the activity timeline (e.g. "currency GBP → USD").
- Drafts: any team member. Sent invoices: owner or accounts. Paid in full or cancelled: not editable.
- Once a payment has been received, the guest and currency are locked and the new total can't be below the amount paid.
- Blocked for 20 minutes after a payment is started on the invoice, so an in-flight payment isn't affected.
