// TravoCloud Payments: one server function for every payment gateway.
//   POST /gateway/initiate            start a payment for an invoice (returns what the payment page should do next)
//   POST /gateway/verify/razorpay     confirm a Razorpay Checkout payment (signature check)
//   ANY  /gateway/return/<provider>   where the gateway sends the traveller back; verifies with the gateway, records, redirects
//   POST /gateway/webhook/<provider>  server-to-server confirmations (razorpay, custom)
//   POST /gateway/fail/razorpay       Razorpay Checkout reported a failed attempt; verified with Razorpay, then logged
// Order IDs sent to gateways are numeric (YYMMDD + running number) from public.server_next_order_id().
// Attempts that do not complete (declined, failed, cancelled) are written to public.payment_failures for the invoice.
// Credentials are read from public.gateway_accounts with the service role; browsers never see secrets.
// Each new successful payment and each newly logged failed/cancelled attempt is emailed to the guest (invoice creator in CC) by the mailer.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { createHash, createHmac, createCipheriv, createDecipheriv, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const db = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const FN = `${SUPABASE_URL}/functions/v1/gateway`;
const DEFAULT_APP = Deno.env.get("APP_URL") ?? "https://payments.triploom.in";

// Only send travellers back to our own app (production domain, Vercel previews, local dev),
// or to the organisation's own branded domain (orgDomain) when it has one.
function safeOrigin(o?: string | null, orgDomain?: string | null) {
  if (!o) return DEFAULT_APP;
  try {
    const u = new URL(o); const h = u.hostname;
    if (orgDomain && u.protocol === "https:" && h === orgDomain) return u.origin;
    if ((u.protocol === "https:" && (h === "payments.triploom.in" || h.endsWith(".triploom.in") || /(^|\.)travocloud\.[a-z.]+$/.test(h) || h.endsWith(".vercel.app") || h === "limegreen-gazelle-419088.hostingersite.com")) || h === "localhost" || h === "127.0.0.1") return u.origin;
  } catch { /* fall through */ }
  return DEFAULT_APP;
}
const hmacHex = (key: string, data: string) => createHmac("sha256", key).update(data).digest("hex");
const sha512 = (s: string) => createHash("sha512").update(s).digest("hex");
function eqHex(a: string, b: string) {
  try { const A = Buffer.from(a, "hex"), B = Buffer.from(b, "hex"); return A.length > 0 && A.length === B.length && timingSafeEqual(A, B); } catch { return false; }
}
const minor = (amt: number) => Math.round(amt * 100);
const basic = (u: string, p: string) => "Basic " + btoa(`${u}:${p}`);

// CCAvenue AES-128-CBC with md5(working key) and fixed IV 0..15, hex encoded
const IV = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
const ccKey = (wk: string) => createHash("md5").update(wk).digest();
const ccEncrypt = (t: string, wk: string) => { const c = createCipheriv("aes-128-cbc", ccKey(wk), IV); return c.update(t, "utf8", "hex") + c.final("hex"); };
const ccDecrypt = (h: string, wk: string) => { const d = createDecipheriv("aes-128-cbc", ccKey(wk), IV); return d.update(h, "hex", "utf8") + d.final("utf8"); };
// CCAvenue's redirect only carries a short message (e.g. "Transaction fail:Debit Failed"). For failed payments the Order Status API
// (orderStatusTracker) is asked for the bank's own response, as shown in the CCAvenue dashboard. Best-effort: never throws, 8 s limit.
async function ccStatus(live: boolean, accessCode: string, wk: string, trackingId: string | null, orderId: string) {
  try {
    const req = JSON.stringify(trackingId ? { reference_no: trackingId, order_no: orderId } : { order_no: orderId });
    const body = new URLSearchParams({ enc_request: ccEncrypt(req, wk), access_code: accessCode, command: "orderStatusTracker",
      request_type: "JSON", response_type: "JSON", version: "1.2" });
    const r = await fetch(`https://${live ? "api" : "apitest"}.ccavenue.com/apis/servlet/DoWebTrans`, { method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" }, body, signal: AbortSignal.timeout(8000) });
    const q = new URLSearchParams((await r.text()).trim());
    const enc = q.get("enc_response") ?? "";
    if (q.get("status") !== "0") return { api_error: enc.slice(0, 200) || `status ${q.get("status")}`, code: q.get("enc_error_code") };
    const j = JSON.parse(ccDecrypt(enc.replace(/\s/g, ""), wk));
    return j.Order_Status_Result ?? j.order_status_result ?? j;
  } catch (e) { return { api_error: String((e as Error)?.message ?? e).slice(0, 200) }; }
}
const ccClean = (v: unknown) => { const t = String(v ?? "").trim(); return t && !/^(null|na|n\/a|-)$/i.test(t) ? t : ""; };
// Builds the failure reason from the redirect message plus the bank response from the Order Status API (no repeats).
function ccReason(f: Record<string, string>, st: any) {
  const parts: string[] = [];
  const add = (label: string, v: unknown) => { const t = ccClean(v); if (t && !parts.some((p) => p.toLowerCase().includes(t.toLowerCase()))) parts.push(label + t); };
  add("", f.failure_message); add("", f.status_message);
  if (st && !st.api_error) { add("Bank response: ", st.order_bank_response); add("", st.error_desc); add("", st.order_status_reason); }
  const code = ccClean(f.response_code); if (code) parts.push(`Code ${code}`);
  return parts.join(" · ");
}

// ICICI Bank Eazypay: AES-128-ECB (PKCS#7 padding) with the 16-character key from ICICI, base64 encoded.
// The edge runtime has no ECB mode, so each block is encrypted on its own with AES-128-CBC and a zero IV, which is identical to ECB.
const ZERO_IV = Buffer.alloc(16);
function eazyEncrypt(t: string, key: string) {
  const k = Buffer.from(key, "utf8"), data = Buffer.from(t, "utf8");
  const pad = 16 - (data.length % 16), buf = Buffer.concat([data, Buffer.alloc(pad, pad)]);
  const out: Buffer[] = [];
  for (let i = 0; i < buf.length; i += 16) { const c = createCipheriv("aes-128-cbc", k, ZERO_IV); out.push(c.update(buf.subarray(i, i + 16)).subarray(0, 16)); c.final(); }
  return Buffer.concat(out).toString("base64");
}
const EAZY_FIELDS = ["ID", "Response Code", "Unique Ref Number", "Service Tax Amount", "Processing Fee Amount", "Total Amount", "Transaction Amount",
  "Transaction Date", "Interchange Value", "TDR", "Payment Mode", "SubMerchantId", "ReferenceNo", "TPS"];
const EAZY_CODES: Record<string, string> = {
  E005: "Unauthorized return URL (ask ICICI Bank to register the return URL)", E0031: "Mandatory fields from the merchant are empty",
  E0032: "Mandatory fields from the bank are empty", E0036: "Transaction amount is empty", E00322: "Reference number is blank",
  E00330: "Transaction amount does not match", E00332: "This reference was already used; please start the payment again",
};
const eazyMsg = (code: string) => EAZY_CODES[code] ?? (code ? `ICICI Bank response code ${code}` : "No response code from ICICI Bank");

// American Express Payment Gateway (Mastercard Gateway platform). Only the gateway's own hosts are allowed.
function mpgsHost(h: unknown) {
  const host = String(h ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
  if (!/(^|\.)(americanexpress\.com|americanexpress\.co\.in|gateway\.mastercard\.com)$/.test(host)) throw new Error("American Express: the gateway host is not valid. Use the host from your onboarding, e.g. gateway.americanexpress.co.in");
  return `https://${host}`;
}
// AMEX India documents Hosted Checkout on API version 70 (Authorize, then Capture).
const MPGS_V = "70";
// AMEX rule: capture only fully authenticated 3-D Secure (SafeKey) payments: ECI 05 (+ PARes Y / VERes Y for 3DS1, transactionStatus Y for 3DS2).
function amexSecure(o: any) {
  const txs: any[] = Array.isArray(o.transaction) ? o.transaction : [];
  const srcs = [o.authentication, ...txs.map((t) => t.authentication), ...txs.map((t) => t["3DSecure"])].filter(Boolean);
  const pick = (f: (a: any) => any) => { for (const a of srcs) { const v = f(a); if (v !== undefined && v !== null && v !== "") return String(v); } return null; };
  const eci = pick((a) => a.acsEci ?? a["3ds"]?.acsEci ?? a["3ds1"]?.acsEci ?? a["3ds2"]?.acsEci);
  const pares = pick((a) => a.paResStatus ?? a["3ds1"]?.paResStatus);
  const veres = pick((a) => a.veResEnrolled ?? a["3ds1"]?.veResEnrolled);
  const ds2 = pick((a) => a["3ds2"]?.transactionStatus);
  const ok = eci === "05" && (pares === null || pares === "Y") && (veres === null || veres === "Y") && (ds2 === null || ds2 === "Y");
  return { ok, eci, why: eci === null ? "the gateway returned no 3-D Secure result" : eci !== "05" ? `ECI ${eci} (only ECI 05 is accepted)` : "3-D Secure authentication was not completed" };
}

// American Express accepts INR only. For an invoice in another currency the amount is converted to INR at the moment the
// customer clicks Pay, and AMEX is charged in INR. The payment is still recorded against the invoice in its own currency.
// Rate source, in order:
//   TWELVEDATA_API_KEY set     -> Twelve Data live rate (updated every minute). If it can't be fetched the payment does not start:
//                                 it never falls back to an older rate.
//   EXCHANGE_RATE_API_KEY set  -> ExchangeRate-API keyed endpoint
//   neither                    -> ExchangeRate-API open endpoint (one rate per day)
async function inrRate(cur: string) {
  const td = Deno.env.get("TWELVEDATA_API_KEY");
  if (td) {
    const r = await fetch(`https://api.twelvedata.com/exchange_rate?symbol=${encodeURIComponent(`${cur}/INR`)}&apikey=${encodeURIComponent(td)}`, { signal: AbortSignal.timeout(8000) });
    const j = await r.json().catch(() => ({}));
    const rate = Number(j.rate);
    if (!r.ok || j.status === "error" || !(rate > 0)) throw new Error(`could not get the live ${cur} to INR exchange rate right now. Please try again in a minute or choose another payment option.`);
    return { rate, source: "twelvedata.com (live)", as_of: Number(j.timestamp) > 0 ? new Date(Number(j.timestamp) * 1000).toISOString() : new Date().toISOString() };
  }
  const key = Deno.env.get("EXCHANGE_RATE_API_KEY");
  const url = key ? `https://v6.exchangerate-api.com/v6/${encodeURIComponent(key)}/pair/${encodeURIComponent(cur)}/INR`
    : `https://open.er-api.com/v6/latest/${encodeURIComponent(cur)}`;
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  const j = await r.json().catch(() => ({}));
  const rate = Number(key ? j.conversion_rate : j.rates?.INR);
  if (!r.ok || j.result !== "success" || !(rate > 0)) throw new Error(`could not get today's ${cur} to INR exchange rate. Please try again or choose another payment option.`);
  return { rate, source: key ? "exchangerate-api.com" : "open.er-api.com", as_of: j.time_last_update_utc ?? null };
}

type Ctx = { order: any; acct: any; token: string; domain?: string | null };
async function loadOrder(orderId: string | null | undefined): Promise<Ctx | null> {
  if (!orderId) return null;
  const { data: order } = await db.from("gateway_orders").select("*").eq("order_id", orderId).maybeSingle();
  if (!order) return null;
  const [{ data: acct }, { data: inv }, { data: o }] = await Promise.all([
    db.from("gateway_accounts").select("*").eq("id", order.gateway_id).maybeSingle(),
    db.from("invoices").select("public_token").eq("id", order.invoice_id).single(),
    db.from("organizations").select("custom_domain").eq("id", order.org_id).maybeSingle(),
  ]);
  return { order, acct, token: inv?.public_token, domain: o?.custom_domain ?? null };
}
const backUrl = (ctx: Ctx, status: string) => `${safeOrigin(ctx.order.return_origin, ctx.domain)}/p/${ctx.token}?status=${status}`;
const back = (ctx: Ctx, status: string) => Response.redirect(backUrl(ctx, status), 303);
async function mark(ctx: Ctx, status: string, response: unknown) {
  await db.from("gateway_orders").update({ status, response }).eq("order_id", ctx.order.order_id);
}
// Asks the mailer to email the guest about a payment result. Never blocks or fails the payment flow.
function notifyGuest(ev: { payment_id?: string; failure_id?: string }, origin?: string | null) {
  const p = fetch(`${SUPABASE_URL}/functions/v1/mailer`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "payment_event", ...ev, origin: origin ?? null }) }).then((r) => r.text()).catch((e) => console.error("notifyGuest", e));
  try { (globalThis as any).EdgeRuntime?.waitUntil?.(p); } catch { /* the request still runs */ }
}
async function record(ctx: Ctx, amount: number, tracking: string | null, method: string, raw: unknown) {
  const { data: payId, error } = await db.rpc("server_record_gateway_payment", {
    p_invoice: ctx.order.invoice_id, p_amount: amount, p_order: ctx.order.order_id, p_tracking: tracking,
    p_method: method, p_raw: raw, p_gateway: ctx.order.provider, p_gateway_id: ctx.order.gateway_id,
  });
  if (error) throw new Error(error.message);
  if (payId) notifyGuest({ payment_id: String(payId) }, ctx.order.return_origin); // only the first time this payment is recorded
  return payId ? String(payId) : null;
}

// Writes a failed or cancelled attempt to the invoice's log. Never throws: logging must not block the traveller.
async function logFail(ctx: Ctx, status: "failed" | "cancelled", reason: string | null | undefined, method?: string | null, ref?: string | null, raw?: unknown, key?: string) {
  try {
    const { data: failId, error } = await db.rpc("server_log_payment_failure", {
      p_invoice: ctx.order.invoice_id, p_provider: ctx.order.provider, p_gateway_id: ctx.order.gateway_id ?? null, p_order: ctx.order.order_id,
      p_ref: ref ?? null, p_amount: ctx.order.amount ?? null, p_currency: ctx.order.currency ?? null, p_status: status,
      p_reason: reason ? String(reason).slice(0, 300) : null, p_method: method ?? null, p_raw: raw ?? null,
      p_key: key ?? `${ctx.order.provider}:${ctx.order.order_id}:${status}`,
    });
    if (error) console.error("logFail", error.message);
    else if (failId) notifyGuest({ failure_id: String(failId) }, ctx.order.return_origin); // only the first time this attempt is logged
  } catch (e) { console.error("logFail", e); }
}

/* ======================= start a payment ======================= */
async function initiate(req: Request) {
  const { token, mode, gateway_id, origin } = await req.json();
  const { data: inv } = await db.from("invoice_summary").select("*").eq("public_token", token).eq("status", "sent").maybeSingle();
  if (!inv) return json({ error: "This payment link is not valid." }, 404);
  const { data: org } = await db.from("organizations").select("*").eq("id", inv.org_id).single();
  if (org.status !== "active") return json({ error: "This payment link is not active." }, 400);
  if (org.payment_mode === "demo") return json({ demo: true });
  const { data: acct } = await db.from("gateway_accounts").select("*").eq("id", gateway_id).eq("org_id", inv.org_id).eq("enabled", true).maybeSingle();
  // AMEX on a non-INR invoice: charged in INR after conversion (only if that AMEX account accepts INR)
  const fxToInr = !!acct && acct.provider === "amex" && !acct.currencies.includes(inv.currency) && acct.currencies.includes("INR");
  if (!acct || (!acct.currencies.includes(inv.currency) && !fxToInr)) return json({ error: "This payment option isn’t available for this invoice." }, 400);
  // 'full' = whole balance, 'upto:<schedule id>' = that schedule plus any unpaid ones before it, otherwise the next schedule
  const { data: modeAmt, error: modeErr } = await db.rpc("server_amount_for_mode", { p_invoice: inv.id, p_mode: String(mode ?? "next") });
  if (modeErr) return json({ error: modeErr.message }, 400);
  const amount = Math.round(Number(modeAmt) * 100) / 100;
  if (!(amount > 0)) return json({ error: "Nothing is due for this schedule." }, 400);

  const { data: nextId, error: idErr } = await db.rpc("server_next_order_id");
  if (idErr || !nextId) return json({ error: "Could not start the payment. Please try again." }, 500);
  const orderId = String(nextId);
  const ret = `${FN}/return/${acct.provider}?o=${orderId}`;
  const appBack = `${safeOrigin(origin, org.custom_domain)}/p/${token}`;
  const pub = acct.public_config || {}, sec = acct.secret_config || {};
  const live = acct.environment === "live";
  const { data: cust } = await db.from("customers").select("name,email,phone").eq("id", inv.customer_id).single();
  const desc = `${org.name} · ${inv.number}`.slice(0, 120);
  await db.from("gateway_orders").insert({ order_id: orderId, org_id: inv.org_id, invoice_id: inv.id, amount, currency: inv.currency, provider: acct.provider, gateway_id: acct.id, return_origin: safeOrigin(origin, org.custom_domain) });
  const setRef = (ref: string) => db.from("gateway_orders").update({ gateway_ref: ref }).eq("order_id", orderId);
  const startCtx = { order: { order_id: orderId, invoice_id: inv.id, provider: acct.provider, gateway_id: acct.id, amount, currency: inv.currency } } as Ctx;
  const startFail = async (msg: string, raw: unknown) => {
    await db.from("gateway_orders").update({ status: "failed", response: raw }).eq("order_id", orderId);
    await logFail(startCtx, "failed", `Payment could not start. ${msg}`, null, null, raw, `${acct.provider}:${orderId}:start`);
    return json({ error: msg }, 400);
  };

  switch (acct.provider) {
    case "ccavenue": {
      const p = new URLSearchParams({ merchant_id: pub.merchant_id, order_id: orderId, currency: inv.currency, amount: amount.toFixed(2),
        redirect_url: ret, cancel_url: ret, language: "EN", billing_name: cust.name ?? "", billing_email: cust.email ?? "", billing_tel: cust.phone ?? "", merchant_param1: inv.number });
      return json({ type: "form", action: `https://${live ? "secure" : "test"}.ccavenue.com/transaction/transaction.do?command=initiateTransaction`,
        fields: { encRequest: ccEncrypt(p.toString(), sec.working_key), access_code: pub.access_code } });
    }
    case "razorpay": {
      const r = await fetch("https://api.razorpay.com/v1/orders", { method: "POST", headers: { Authorization: basic(pub.key_id, sec.key_secret), "Content-Type": "application/json" },
        body: JSON.stringify({ amount: minor(amount), currency: inv.currency, receipt: orderId, notes: { tl_order: orderId, invoice: inv.number } }) });
      const j = await r.json();
      if (!r.ok) return await startFail(`Razorpay: ${j.error?.description ?? "could not create the order"}`, j);
      await setRef(j.id);
      return json({ type: "razorpay", key_id: pub.key_id, rzp_order_id: j.id, amount: j.amount, currency: j.currency, name: org.name, description: inv.number,
        image: org.logo_url ?? undefined, prefill: { name: cust.name, email: cust.email, contact: cust.phone ?? "" }, order: orderId });
    }
    case "payu": {
      const firstname = (cust.name || "Customer").split(" ")[0], amt = amount.toFixed(2), productinfo = inv.number;
      const hash = sha512([pub.merchant_key, orderId, amt, productinfo, firstname, cust.email, orderId, "", "", "", "", "", "", "", "", "", sec.salt].join("|"));
      return json({ type: "form", action: live ? "https://secure.payu.in/_payment" : "https://test.payu.in/_payment",
        fields: { key: pub.merchant_key, txnid: orderId, amount: amt, productinfo, firstname, email: cust.email, phone: (cust.phone ?? "").replace(/\D/g, "").slice(-10) || "9999999999",
          surl: ret, furl: ret, udf1: orderId, hash } });
    }
    case "cashfree": {
      const base = live ? "https://api.cashfree.com/pg" : "https://sandbox.cashfree.com/pg";
      const phone = (cust.phone ?? "").replace(/\D/g, "").slice(-10);
      const r = await fetch(`${base}/orders`, { method: "POST",
        headers: { "x-client-id": pub.app_id, "x-client-secret": sec.secret_key, "x-api-version": "2023-08-01", "Content-Type": "application/json" },
        body: JSON.stringify({ order_id: orderId, order_amount: Number(amount.toFixed(2)), order_currency: inv.currency, order_note: inv.number,
          customer_details: { customer_id: String(inv.customer_id).replace(/-/g, "").slice(0, 40), customer_name: cust.name, customer_email: cust.email, customer_phone: phone.length === 10 ? phone : "9999999999" },
          order_meta: { return_url: ret } }) });
      const j = await r.json();
      if (!r.ok) return await startFail(`Cashfree: ${j.message ?? "could not create the order"}`, j);
      await setRef(j.cf_order_id ? String(j.cf_order_id) : orderId);
      return json({ type: "cashfree", mode: live ? "production" : "sandbox", payment_session_id: j.payment_session_id });
    }
    case "paypal": {
      const base = live ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com";
      const t = await fetch(`${base}/v1/oauth2/token`, { method: "POST", headers: { Authorization: basic(pub.client_id, sec.client_secret), "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" });
      const tj = await t.json();
      if (!t.ok) return await startFail("PayPal: the client ID or secret was rejected.", tj);
      const r = await fetch(`${base}/v2/checkout/orders`, { method: "POST", headers: { Authorization: `Bearer ${tj.access_token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ intent: "CAPTURE",
          purchase_units: [{ reference_id: orderId, invoice_id: orderId, description: desc, amount: { currency_code: inv.currency, value: amount.toFixed(2) } }],
          application_context: { brand_name: org.name.slice(0, 120), user_action: "PAY_NOW", shipping_preference: "NO_SHIPPING", return_url: ret, cancel_url: `${ret}&cancel=1` } }) });
      const j = await r.json();
      if (!r.ok) return await startFail(`PayPal: ${j.details?.[0]?.description ?? j.message ?? "could not create the order"}`, j);
      await setRef(j.id);
      const link = (j.links || []).find((l: any) => l.rel === "approve" || l.rel === "payer-action");
      return json({ type: "redirect", url: link.href });
    }
    case "stripe": {
      const b = new URLSearchParams();
      b.set("mode", "payment"); b.set("client_reference_id", orderId); b.set("customer_email", cust.email);
      b.set("success_url", `${ret}&session_id={CHECKOUT_SESSION_ID}`); b.set("cancel_url", `${ret}&cancel=1`);
      b.set("line_items[0][quantity]", "1"); b.set("line_items[0][price_data][currency]", inv.currency.toLowerCase());
      b.set("line_items[0][price_data][unit_amount]", String(minor(amount))); b.set("line_items[0][price_data][product_data][name]", desc);
      b.set("metadata[tl_order]", orderId); b.set("payment_intent_data[metadata][tl_order]", orderId);
      const r = await fetch("https://api.stripe.com/v1/checkout/sessions", { method: "POST", headers: { Authorization: `Bearer ${sec.secret_key}`, "Content-Type": "application/x-www-form-urlencoded" }, body: b });
      const j = await r.json();
      if (!r.ok) return await startFail(`Stripe: ${j.error?.message ?? "could not start checkout"}`, j);
      await setRef(j.id);
      return json({ type: "redirect", url: j.url });
    }
    case "amex": {
      let host: string;
      try { host = mpgsHost(pub.host); } catch (e) { return await startFail(String((e as Error).message), null); }
      let fx: Record<string, unknown> | null = null, chargeAmt = amount, chargeCur = inv.currency;
      if (fxToInr) {
        try {
          const q = await inrRate(inv.currency);
          chargeAmt = Math.round(amount * q.rate * 100) / 100; chargeCur = "INR";
          fx = { invoice_amount: amount, invoice_currency: inv.currency, rate: q.rate, charged_amount: chargeAmt, charged_currency: "INR", source: q.source, as_of: q.as_of };
        } catch (e) { return await startFail(`American Express: ${(e as Error).message}`, null); }
      }
      if (pub.integration === "direct") {
        // Direct API (card form on the payment page): an AMEX session is created now and the card goes into it from card/amex.
        const s = await fetch(`${host}/api/rest/version/${MPGS_V}/merchant/${encodeURIComponent(pub.merchant_id)}/session`, { method: "POST",
          headers: { Authorization: basic(`merchant.${pub.merchant_id}`, sec.api_password), "Content-Type": "application/json" },
          body: JSON.stringify({ session: { authenticationLimit: 25 } }) });
        const sj = await s.json().catch(() => ({}));
        if (!s.ok || sj.result === "ERROR" || !sj.session?.id) return await startFail(`American Express: ${sj.error?.explanation ?? sj.error?.cause ?? "could not start the payment"}`, sj);
        await db.from("gateway_orders").update({ gateway_ref: sj.session.id,
          response: { direct: { amount: chargeAmt, currency: chargeCur, tries: 0 }, ...(fx ? { fx } : {}) } }).eq("order_id", orderId);
        return json({ type: "amex_card", order: orderId, amount: chargeAmt, currency: chargeCur, invoice_amount: amount, invoice_currency: inv.currency });
      }
      const r = await fetch(`${host}/api/rest/version/${MPGS_V}/merchant/${encodeURIComponent(pub.merchant_id)}/session`, { method: "POST",
        headers: { Authorization: basic(`merchant.${pub.merchant_id}`, sec.api_password), "Content-Type": "application/json" },
        body: JSON.stringify({ apiOperation: "INITIATE_CHECKOUT",
          interaction: { operation: "AUTHORIZE", returnUrl: ret, cancelUrl: `${ret}&cancel=1`, merchant: { name: org.name.slice(0, 40) } },
          order: { id: orderId, amount: chargeAmt.toFixed(2), currency: chargeCur, description: desc } }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.result === "ERROR" || !j.session?.id) return await startFail(`American Express: ${j.error?.explanation ?? j.error?.cause ?? "could not start checkout"}`, j);
      await db.from("gateway_orders").update({ gateway_ref: j.session.id, response: { successIndicator: j.successIndicator ?? null, ...(fx ? { fx } : {}) } }).eq("order_id", orderId);
      return json({ type: "mpgs", host, session_id: j.session.id });
    }
    case "icici": {
      const key = String(sec.aes_key ?? "");
      if (Buffer.from(key, "utf8").length !== 16) return await startFail("ICICI Bank: the AES key must be 16 characters.", null);
      const base = live ? "https://eazypay.icicibank.com/EazyPG" : "https://eazypayuat.icicibank.com/EazyPG";
      const amt = amount.toFixed(2), sub = String(pub.sub_merchant_id ?? "").trim(), paymode = String(pub.paymode || "9").trim();
      const enc = (v: string) => encodeURIComponent(eazyEncrypt(v, key));
      const q = [`merchantid=${encodeURIComponent(String(pub.merchant_id ?? "").trim())}`, `mandatory%20fields=${enc(`${orderId}|${sub}|${amt}`)}`, "optional%20fields=",
        `returnurl=${enc(`${FN}/return/icici`)}`, `Reference%20No=${enc(orderId)}`, `submerchantid=${enc(sub)}`, `transaction%20amount=${enc(amt)}`, `paymode=${enc(paymode)}`].join("&");
      return json({ type: "redirect", url: `${base}?${q}` });
    }
    case "custom": {
      const vals: Record<string, string> = { amount: amount.toFixed(2), currency: inv.currency, reference: orderId, invoice: inv.number,
        email: cust.email ?? "", name: cust.name ?? "", return_url: `${appBack}?status=pending` };
      const url = String(pub.payment_url || "").replace(/\{(\w+)\}/g, (m, k) => (k in vals ? encodeURIComponent(vals[k]) : m));
      if (!/^https:\/\//.test(url)) return json({ error: "This payment option is not set up correctly. Please contact the operator." }, 400);
      return json({ type: "redirect", url });
    }
  }
  return json({ error: "Unsupported gateway" }, 400);
}

/* ======================= Razorpay Checkout confirmation ======================= */
async function verifyRazorpay(req: Request) {
  const b = await req.json();
  const ctx = await loadOrder(b.order);
  if (!ctx || ctx.order.provider !== "razorpay" || ctx.order.gateway_ref !== b.razorpay_order_id) return json({ error: "Unknown order" }, 400);
  const pub = ctx.acct.public_config, sec = ctx.acct.secret_config;
  if (!eqHex(hmacHex(sec.key_secret, `${b.razorpay_order_id}|${b.razorpay_payment_id}`), String(b.razorpay_signature))) {
    await mark(ctx, "failed", { reason: "signature mismatch" });
    await logFail(ctx, "failed", "The payment response could not be verified (signature mismatch)", null, String(b.razorpay_payment_id ?? ""), null, `rzp:${b.razorpay_payment_id}:verify`);
    return json({ error: "We couldn’t verify this payment. You have not been charged twice; please contact the operator." }, 400);
  }
  const auth = basic(pub.key_id, sec.key_secret);
  let pay = await (await fetch(`https://api.razorpay.com/v1/payments/${b.razorpay_payment_id}`, { headers: { Authorization: auth } })).json();
  if (pay.status === "authorized") {
    pay = await (await fetch(`https://api.razorpay.com/v1/payments/${pay.id}/capture`, { method: "POST", headers: { Authorization: auth, "Content-Type": "application/json" }, body: JSON.stringify({ amount: pay.amount, currency: pay.currency }) })).json();
  }
  if (pay.status !== "captured") {
    await mark(ctx, "failed", pay);
    await logFail(ctx, "failed", pay.error_description || pay.error_reason || `Payment status: ${pay.status ?? "unknown"}`, rzpMethod(pay), pay.id ?? null, pay, `rzp:${pay.id ?? b.razorpay_payment_id}`);
    return json({ error: "The payment was not completed." }, 400);
  }
  await record(ctx, pay.amount / 100, pay.id, rzpMethod(pay), pay);
  return json({ ok: true, redirect: backUrl(ctx, "success") });
}
async function failRazorpay(req: Request) {
  const b = await req.json();
  const ctx = await loadOrder(b.order);
  if (!ctx || ctx.order.provider !== "razorpay" || !b.payment_id) return json({ ok: true });
  const pub = ctx.acct?.public_config || {}, sec = ctx.acct?.secret_config || {};
  const r = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(String(b.payment_id))}`, { headers: { Authorization: basic(pub.key_id, sec.key_secret) } });
  const pay = await r.json();
  if (!r.ok || pay.order_id !== ctx.order.gateway_ref || pay.status !== "failed") return json({ ok: true });
  await logFail(ctx, "failed", pay.error_description || pay.error_reason || "Payment failed", rzpMethod(pay), pay.id, pay, `rzp:${pay.id}`);
  return json({ ok: true });
}
function rzpMethod(p: any) {
  if (p.method === "card") return `${p.card?.network ?? "Card"} ••${p.card?.last4 ?? ""}`.trim();
  if (p.method === "upi") return `UPI${p.vpa ? " · " + p.vpa : ""}`;
  if (p.method === "netbanking") return `Net banking${p.bank ? " · " + p.bank : ""}`;
  if (p.method === "wallet") return `Wallet${p.wallet ? " · " + p.wallet : ""}`;
  return p.method ?? "Razorpay";
}

/* ======================= traveller returns from the gateway ======================= */
async function handleReturn(provider: string, req: Request, url: URL) {
  let form: Record<string, string> = {};
  if (req.method === "POST" && (req.headers.get("content-type") || "").includes("form")) {
    form = Object.fromEntries(Array.from((await req.formData()).entries()).map(([k, v]) => [k, String(v)]));
  }
  if (!Object.keys(form).length && provider === "icici") form = Object.fromEntries(url.searchParams.entries());
  const ctx = await loadOrder(url.searchParams.get("o") || form.orderNo || form.txnid || form.ReferenceNo || form["Reference No"]);
  if (!ctx || ctx.order.provider !== provider) return Response.redirect(DEFAULT_APP, 303);
  if (ctx.order.status === "paid") return back(ctx, "success");
  const pub = ctx.acct?.public_config || {}, sec = ctx.acct?.secret_config || {};
  const live = ctx.acct?.environment === "live";
  if (url.searchParams.get("cancel")) {
    let status: "failed" | "cancelled" = "cancelled", reason = "The customer cancelled on the payment page", ref: string | null = null, raw: unknown = null;
    if (provider === "stripe" && ctx.order.gateway_ref) {
      try {
        const s = await (await fetch(`https://api.stripe.com/v1/checkout/sessions/${ctx.order.gateway_ref}?expand[]=payment_intent`, { headers: { Authorization: `Bearer ${sec.secret_key}` } })).json();
        const e = s.payment_intent?.last_payment_error;
        if (e) { status = "failed"; reason = e.message || e.decline_code || e.code; ref = s.payment_intent.id; raw = e; }
      } catch { /* keep as cancelled */ }
    }
    await mark(ctx, "cancelled", raw);
    await logFail(ctx, status, reason, null, ref, raw, `${provider}:${ctx.order.order_id}:cancel`);
    return back(ctx, status === "failed" ? "failed" : "cancelled");
  }

  switch (provider) {
    case "ccavenue": {
      let f: Record<string, string>;
      try { f = Object.fromEntries(new URLSearchParams(ccDecrypt(form.encResp ?? "", sec.working_key))); }
      catch {
        await mark(ctx, "invalid", form);
        await logFail(ctx, "failed", "The gateway response could not be verified", null, null, null, `ccavenue:${ctx.order.order_id}:invalid`);
        return back(ctx, "failed");
      }
      await mark(ctx, (f.order_status ?? "failure").toLowerCase(), f);
      if (f.order_status === "Success" && f.order_id === ctx.order.order_id) {
        await record(ctx, Number(f.amount ?? ctx.order.amount), f.tracking_id ?? null, [f.card_name, f.payment_mode].filter(Boolean).join(" · ") || "CCAvenue", f);
        return back(ctx, "success");
      }
      const aborted = f.order_status === "Aborted";
      const st = aborted ? null : await ccStatus(live, pub.access_code, sec.working_key, ccClean(f.tracking_id) || null, ctx.order.order_id);
      await logFail(ctx, aborted ? "cancelled" : "failed",
        ccReason(f, st) || (aborted ? "The customer cancelled on the payment page" : `Payment status: ${f.order_status ?? "unknown"}`),
        [f.card_name, f.payment_mode].filter(Boolean).join(" · ") || null, f.tracking_id || null, st ? { ...f, status_api: st } : f, `ccavenue:${ctx.order.order_id}`);
      return back(ctx, f.order_status === "Aborted" ? "cancelled" : "failed");
    }
    case "payu": {
      const f = form;
      const parts = [sec.salt, f.status, "", "", "", "", "", f.udf5 ?? "", f.udf4 ?? "", f.udf3 ?? "", f.udf2 ?? "", f.udf1 ?? "", f.email, f.firstname, f.productinfo, f.amount, f.txnid, pub.merchant_key];
      const expected = sha512((f.additionalCharges ? f.additionalCharges + "|" : "") + parts.join("|"));
      if (!eqHex(expected, f.hash ?? "") || f.txnid !== ctx.order.order_id) {
        await mark(ctx, "invalid", f);
        await logFail(ctx, "failed", "The gateway response could not be verified", null, null, null, `payu:${ctx.order.order_id}:invalid`);
        return back(ctx, "failed");
      }
      await mark(ctx, f.status, f);
      if (f.status === "success") { await record(ctx, Number(f.amount), f.mihpayid ?? null, [f.mode, f.bankcode].filter(Boolean).join(" · ") || "PayU", f); return back(ctx, "success"); }
      const payuMsg = [f.error_Message, f.field9].find((x) => x && !/^(no error|e000)$/i.test(String(x).trim()));
      await logFail(ctx, f.unmappedstatus === "userCancelled" ? "cancelled" : "failed",
        payuMsg || (f.unmappedstatus === "userCancelled" ? "The customer cancelled on the payment page" : `Payment status: ${f.unmappedstatus || f.status || "unknown"}`),
        [f.mode, f.bankcode].filter(Boolean).join(" · ") || null, f.mihpayid || null, f, `payu:${f.mihpayid || ctx.order.order_id}`);
      return back(ctx, f.unmappedstatus === "userCancelled" ? "cancelled" : "failed");
    }
    case "cashfree": {
      const base = live ? "https://api.cashfree.com/pg" : "https://sandbox.cashfree.com/pg";
      const h = { "x-client-id": pub.app_id, "x-client-secret": sec.secret_key, "x-api-version": "2023-08-01" };
      const o = await (await fetch(`${base}/orders/${ctx.order.order_id}`, { headers: h })).json();
      if (o.order_status !== "PAID") {
        await mark(ctx, String(o.order_status ?? "failed").toLowerCase(), o);
        let p: any = null;
        try {
          const ps = await (await fetch(`${base}/orders/${ctx.order.order_id}/payments`, { headers: h })).json();
          if (Array.isArray(ps)) p = ps.filter((x: any) => x.payment_status !== "SUCCESS").sort((a: any, b: any) => String(b.payment_time ?? "").localeCompare(String(a.payment_time ?? "")))[0] ?? null;
        } catch { /* no attempt details */ }
        const dropped = !p || ["USER_DROPPED", "CANCELLED", "VOID"].includes(p.payment_status);
        const status = dropped ? "cancelled" : "failed";
        await logFail(ctx, status, p ? (p.payment_message || p.error_details?.error_description || `Payment status: ${p.payment_status}`) : "The customer left the payment page without paying",
          p?.payment_group ? `Cashfree · ${p.payment_group}` : null, p?.cf_payment_id ? String(p.cf_payment_id) : null, { order: o, payment: p },
          `cashfree:${p?.cf_payment_id ?? ctx.order.order_id}`);
        return back(ctx, status);
      }
      const ps = await (await fetch(`${base}/orders/${ctx.order.order_id}/payments`, { headers: h })).json();
      const p = Array.isArray(ps) ? ps.find((x: any) => x.payment_status === "SUCCESS") : null;
      await record(ctx, Number(o.order_amount), p?.cf_payment_id ? String(p.cf_payment_id) : null, p?.payment_group ? `Cashfree · ${p.payment_group}` : "Cashfree", { order: o, payment: p });
      return back(ctx, "success");
    }
    case "paypal": {
      const base = live ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com";
      const tj = await (await fetch(`${base}/v1/oauth2/token`, { method: "POST", headers: { Authorization: basic(pub.client_id, sec.client_secret), "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=client_credentials" })).json();
      const auth = { Authorization: `Bearer ${tj.access_token}`, "Content-Type": "application/json" };
      let j = await (await fetch(`${base}/v2/checkout/orders/${ctx.order.gateway_ref}/capture`, { method: "POST", headers: auth, body: "{}" })).json();
      if (j.status !== "COMPLETED") j = await (await fetch(`${base}/v2/checkout/orders/${ctx.order.gateway_ref}`, { headers: auth })).json();
      const cap = j.purchase_units?.[0]?.payments?.captures?.[0];
      if (j.status !== "COMPLETED" || !cap) {
        await mark(ctx, "failed", j);
        await logFail(ctx, "failed", j.details?.[0]?.description || j.details?.[0]?.issue || j.message || `Order status: ${j.status ?? "unknown"}`, "PayPal", ctx.order.gateway_ref, j);
        return back(ctx, "failed");
      }
      await record(ctx, Number(cap.amount.value), cap.id, "PayPal", j);
      return back(ctx, "success");
    }
    case "stripe": {
      const s = await (await fetch(`https://api.stripe.com/v1/checkout/sessions/${ctx.order.gateway_ref}`, { headers: { Authorization: `Bearer ${sec.secret_key}` } })).json();
      if (s.payment_status !== "paid") {
        await mark(ctx, "failed", s);
        await logFail(ctx, "failed", `Payment not completed (status: ${s.payment_status ?? "unknown"})`, "Stripe", s.payment_intent ?? null, s);
        return back(ctx, "failed");
      }
      await record(ctx, s.amount_total / 100, s.payment_intent ?? s.id, "Card · Stripe", s);
      return back(ctx, "success");
    }
    case "amex": {
      // Authorize -> check 3-D Secure (ECI 05) -> Capture; anything else is voided and logged as declined.
      const host = mpgsHost(pub.host);
      const auth = { Authorization: basic(`merchant.${pub.merchant_id}`, sec.api_password), "Content-Type": "application/json" };
      const orderUrl = `${host}/api/rest/version/${MPGS_V}/merchant/${encodeURIComponent(pub.merchant_id)}/order/${encodeURIComponent(ctx.order.order_id)}`;
      if (pub.integration === "direct" && ctx.order.response?.direct) {
        const stop = await amexDirectAuthorize(ctx, auth, orderUrl);
        if (stop) return stop;
      }
      const r = await fetch(orderUrl, { headers: auth });
      const o = await r.json().catch(() => ({}));
      const txs: any[] = Array.isArray(o.transaction) ? o.transaction : [];
      const card = o.sourceOfFunds?.provided?.card;
      const method = card ? `${card.brand ?? "Card"} \u2022\u2022${String(card.number ?? "").slice(-4)}`.trim() : "American Express";
      const last = txs[txs.length - 1];
      // converted order (invoice in another currency, charged in INR): record the invoice-currency amount, keep the INR details
      const fx = ctx.order.response?.fx ?? (o.currency && ctx.order.currency && o.currency !== ctx.order.currency && Number(o.amount) > 0
        ? { rate: Math.round((Number(o.amount) / Number(ctx.order.amount)) * 1e6) / 1e6, charged_amount: Number(o.amount), charged_currency: o.currency,
            invoice_amount: Number(ctx.order.amount), invoice_currency: ctx.order.currency, source: "gateway order" } : null);
      const recordAmex = async (captured: number, ref: string | null, raw: any) => {
        if (!fx) return void await record(ctx, captured, ref, method, raw);
        const payId = await record(ctx, Number(ctx.order.amount), ref, `${method} · charged INR ${captured.toFixed(2)} @ ${fx.rate}`, { ...raw, fx: { ...fx, captured_amount: captured } });
        if (payId) { // the payment's INR figures follow the amount actually charged
          const { data: p } = await db.from("payments").select("inr_amount, fee_inr").eq("id", payId).single();
          const pct = p && Number(p.inr_amount) > 0 ? Number(p.fee_inr) / Number(p.inr_amount) : 0;
          const fee = Math.round(captured * pct * 100) / 100;
          await db.from("payments").update({ fx_rate: fx.rate, inr_amount: captured, fee_inr: fee, net_inr: Math.round((captured - fee) * 100) / 100 }).eq("id", payId);
        }
      };
      const reasonOf = (t: any) => t?.response?.acquirerMessage?.trim() || t?.response?.gatewayCode || o.error?.explanation || `Order status: ${o.status ?? "unknown"}`;
      if (r.ok && o.result === "SUCCESS" && Number(o.totalCapturedAmount ?? 0) > 0) { // already captured (e.g. a repeated return)
        await mark(ctx, "paid", o);
        const cap = txs.filter((t) => t.transaction?.type === "CAPTURE").pop() ?? last;
        await recordAmex(Number(o.totalCapturedAmount), cap?.transaction?.receipt || cap?.transaction?.id || null, o);
        return back(ctx, "success");
      }
      const authTx = txs.filter((t) => t.transaction?.type === "AUTHORIZATION" && t.result === "SUCCESS" && t.response?.gatewayCode === "APPROVED").pop();
      if (!r.ok || !authTx) {
        await mark(ctx, "failed", o);
        await logFail(ctx, "failed", reasonOf(last), card ? method : null, last?.transaction?.receipt || null, o, `amex:${ctx.order.order_id}:${last?.transaction?.id ?? "x"}`);
        return back(ctx, "failed");
      }
      const amt = Number(o.totalAuthorizedAmount ?? authTx.transaction?.amount ?? ctx.order.amount);
      const secure = amexSecure(o);
      if (!secure.ok) {
        const v = await fetch(`${orderUrl}/transaction/void-1`, { method: "PUT", headers: auth,
          body: JSON.stringify({ apiOperation: "VOID", transaction: { targetTransactionId: authTx.transaction.id } }) });
        const vj = await v.json().catch(() => ({}));
        await mark(ctx, "declined", { order: o, void: vj });
        await logFail(ctx, "failed", `Declined: card not fully authenticated, ${secure.why}. The authorisation was ${vj.result === "SUCCESS" ? "voided" : "NOT voided, please void it in Merchant Manager"}.`,
          method, authTx.transaction?.receipt || null, { order: o, void: vj }, `amex:${ctx.order.order_id}:eci`);
        return back(ctx, "failed");
      }
      const c = await fetch(`${orderUrl}/transaction/capture-1`, { method: "PUT", headers: auth,
        body: JSON.stringify({ apiOperation: "CAPTURE", transaction: { amount: amt.toFixed(2), currency: o.currency ?? ctx.order.currency } }) });
      const cj = await c.json().catch(() => ({}));
      if (c.ok && cj.result === "SUCCESS" && cj.response?.gatewayCode === "APPROVED" && cj.order?.status === "CAPTURED") {
        await mark(ctx, "paid", { order: o, capture: cj });
        await recordAmex(Number(cj.order?.totalCapturedAmount ?? amt), cj.transaction?.receipt || authTx.transaction?.receipt || cj.transaction?.id || null, { order: o, capture: cj });
        return back(ctx, "success");
      }
      await mark(ctx, "capture_failed", { order: o, capture: cj });
      await logFail(ctx, "failed", `Authorised but the capture failed: ${cj.response?.acquirerMessage?.trim() || cj.response?.gatewayCode || cj.error?.explanation || "no response"}. Check Merchant Manager before following up.`,
        method, authTx.transaction?.receipt || null, { order: o, capture: cj }, `amex:${ctx.order.order_id}:capture`);
      return back(ctx, "failed");
    }
    case "icici": {
      const g = (k: string) => String(form[k] ?? form[k.replace(/ /g, "_")] ?? "");
      const key = String(sec.aes_key ?? "");
      const code = g("Response Code");
      const signed = eqHex(sha512([...EAZY_FIELDS.map(g), key].join("|")), g("RS").toLowerCase());
      if (!signed || g("ReferenceNo") !== ctx.order.order_id) {
        await mark(ctx, "invalid", form);
        await logFail(ctx, "failed", "The gateway response could not be verified", null, null, null, `icici:${ctx.order.order_id}:invalid`);
        return back(ctx, "failed");
      }
      const ref = g("Unique Ref Number") || null, mode = g("Payment Mode") ? `ICICI Bank · ${g("Payment Mode")}` : "ICICI Bank";
      if (code === "E000") {
        const paid = Number(g("Transaction Amount") || ctx.order.amount);
        if (Math.abs(paid - Number(ctx.order.amount)) > 0.01) {
          await mark(ctx, "amount_mismatch", form);
          await logFail(ctx, "failed", `Amount mismatch: ICICI Bank reported ${paid}, expected ${ctx.order.amount}. Check the ICICI dashboard before following up.`, mode, ref, form, `icici:${ctx.order.order_id}:amount`);
          return back(ctx, "failed");
        }
        await mark(ctx, "success", form);
        await record(ctx, paid, ref, mode, form);
        return back(ctx, "success");
      }
      await mark(ctx, "failed", form);
      await logFail(ctx, "failed", eazyMsg(code), g("Payment Mode") || null, ref, form, `icici:${ctx.order.order_id}:${code || "none"}`);
      return back(ctx, "failed");
    }
    case "custom":
      return back(ctx, "pending");
  }
  return back(ctx, "failed");
}

/* ======================= American Express Direct API (card form on the payment page) ======================= */
// For AMEX accounts set to "Direct API" (merchants AMEX enabled for the Web Services API, without Hosted Checkout).
// Card details: the browser sends them once to card/amex, which puts them straight into the AMEX session (Update Session)
// and holds them only in memory for that one request. They are never written to the database, never logged and never
// returned. Every later step (3-D Secure, Authorize, Capture) uses only the AMEX session id; the session expires at AMEX.
const AMEX_DS_FAIL: Record<string, string> = {
  AUTHENTICATION_FAILED: "the card could not be verified (SafeKey / 3-D Secure failed)",
  AUTHENTICATION_REJECTED: "the card issuer rejected the verification",
  AUTHENTICATION_ATTEMPTED: "the card verification was not completed",
  AUTHENTICATION_NOT_SUPPORTED: "this card can't be verified with SafeKey / 3-D Secure",
  AUTHENTICATION_UNAVAILABLE: "card verification is unavailable for this card right now",
  AUTHENTICATION_NOT_IN_EFFECT: "this card can't be verified with SafeKey / 3-D Secure",
  AUTHENTICATION_PENDING: "the verification step was not completed",
};
const luhn = (n: string) => {
  let s = 0;
  for (let i = 0; i < n.length; i++) { let d = Number(n[n.length - 1 - i]); if (i % 2) { d *= 2; if (d > 9) d -= 9; } s += d; }
  return s % 10 === 0;
};
function amexDevice(req: Request, b: any) {
  const n = (v: unknown, lo: number, hi: number) => { const x = Math.round(Number(v)); return Number.isFinite(x) && x >= lo && x <= hi ? x : undefined; };
  const br = b?.browser ?? {};
  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim();
  return {
    browser: "MOZILLA",
    browserDetails: {
      "3DSecureChallengeWindowSize": "FULL_SCREEN", acceptHeaders: (req.headers.get("accept") || "text/html").slice(0, 200),
      colorDepth: n(br.colorDepth, 1, 64) ?? 24, javaEnabled: false, language: String(br.language || "en-IN").slice(0, 8),
      screenHeight: n(br.screenHeight, 1, 20000) ?? 800, screenWidth: n(br.screenWidth, 1, 20000) ?? 1280, timeZone: n(br.timeZone, -900, 900) ?? -330,
    },
    ...(/^[0-9a-f.:]{3,45}$/i.test(ip) ? { ipAddress: ip } : {}),
  };
}
const redirectHtml = (j: any) => String(j?.authentication?.redirect?.html ?? j?.authentication?.redirectHtml ?? "");

async function amexCard(req: Request) {
  const b = await req.json().catch(() => ({}));
  const ctx = await loadOrder(String(b?.order ?? ""));
  const pub = ctx?.acct?.public_config || {}, sec = ctx?.acct?.secret_config || {};
  const d = ctx?.order?.response?.direct;
  if (!ctx || ctx.order.provider !== "amex" || pub.integration !== "direct" || !d || !ctx.order.gateway_ref) return json({ error: "This payment can't continue. Please start again." }, 400);
  if (ctx.order.status !== "initiated") return json({ error: "This payment has already been completed or closed. Please start again." }, 400);
  if (Date.now() - new Date(ctx.order.created_at).getTime() > 30 * 60 * 1000) return json({ error: "This payment has expired. Please start again." }, 400);
  const host = mpgsHost(pub.host);
  const auth = { Authorization: basic(`merchant.${pub.merchant_id}`, sec.api_password), "Content-Type": "application/json" };
  const base = `${host}/api/rest/version/${MPGS_V}/merchant/${encodeURIComponent(pub.merchant_id)}`;
  const session = { id: ctx.order.gateway_ref };
  const saveDirect = (patch: Record<string, unknown>) =>
    db.from("gateway_orders").update({ response: { ...ctx.order.response, direct: { ...d, ...patch } } }).eq("order_id", ctx.order.order_id);
  const amexFail = async (msg: string, raw: unknown, key: string) => {
    await logFail(ctx, "failed", msg, "American Express", null, raw, `amex:${ctx.order.order_id}:${key}`);
    return json({ error: msg });
  };

  if (b?.step === "authenticate") {
    // after the card issuer's device check: ask AMEX for the SafeKey challenge (or a frictionless result)
    if (!d.tx || !d.ready) return json({ error: "Please enter your card details again." }, 400);
    const r = await fetch(`${base}/order/${encodeURIComponent(ctx.order.order_id)}/transaction/${encodeURIComponent(d.tx)}`, {
      method: "PUT", headers: auth,
      body: JSON.stringify({ apiOperation: "AUTHENTICATE_PAYER", session, order: { amount: Number(d.amount).toFixed(2), currency: d.currency },
        authentication: { redirectResponseUrl: `${FN}/return/amex?o=${ctx.order.order_id}&d=1` }, device: amexDevice(req, b) }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.result === "ERROR" || j.response?.gatewayRecommendation === "DO_NOT_PROCEED") {
      return await amexFail(`Declined: ${j.error?.explanation ?? AMEX_DS_FAIL[j.transaction?.authenticationStatus] ?? "the card could not be verified"}.`,
        { error: j.error ?? null, response: j.response ?? null, status: j.transaction?.authenticationStatus ?? null }, `auth${d.tries}`);
    }
    const html = redirectHtml(j);
    if (!html && j.transaction?.authenticationStatus === "AUTHENTICATION_SUCCESSFUL") return json({ step: "done", url: `${FN}/return/amex?o=${ctx.order.order_id}&d=1` });
    if (!html) return await amexFail("Declined: the card issuer did not start the verification step.", { response: j.response ?? null, status: j.transaction?.authenticationStatus ?? null }, `auth${d.tries}`);
    return json({ step: "challenge", html });
  }

  // card details -> AMEX session -> Initiate Authentication
  const tries = Number(d.tries ?? 0);
  if (tries >= 3) return json({ error: "Too many attempts for this payment. Please close this window and start again." }, 429);
  const { data: recent } = await db.from("gateway_orders").select("response").eq("invoice_id", ctx.order.invoice_id).eq("provider", "amex")
    .gte("created_at", new Date(Date.now() - 60 * 60 * 1000).toISOString());
  if ((recent ?? []).reduce((a: number, o: any) => a + Number(o.response?.direct?.tries ?? 0), 0) >= 10) {
    return json({ error: "Too many card attempts on this invoice in the last hour. Please try again later." }, 429);
  }
  const number = String(b?.card?.number ?? "").replace(/[\s-]/g, "");
  const month = Number(b?.card?.month), yy = Number(String(b?.card?.year ?? "").slice(-2)), cvv = String(b?.card?.cvv ?? "").trim();
  const now = new Date(), curYY = now.getUTCFullYear() % 100, curM = now.getUTCMonth() + 1;
  if (!/^\d{13,19}$/.test(number) || !luhn(number)) return json({ error: "Please check the card number." }, 400);
  if (!(month >= 1 && month <= 12) || !(yy >= 0 && yy <= 99) || yy < curYY || (yy === curYY && month < curM)) return json({ error: "Please check the expiry date." }, 400);
  if (!/^\d{3,4}$/.test(cvv)) return json({ error: "Please check the CVV / security code." }, 400);
  const tx = `3ds-${tries + 1}`;
  await saveDirect({ tries: tries + 1, tx, ready: false });
  const u = await fetch(`${base}/session/${encodeURIComponent(session.id)}`, {
    method: "PUT", headers: auth,
    body: JSON.stringify({
      sourceOfFunds: { type: "CARD", provided: { card: { number, expiry: { month: String(month).padStart(2, "0"), year: String(yy).padStart(2, "0") }, securityCode: cvv } } },
      order: { id: ctx.order.order_id, amount: Number(d.amount).toFixed(2), currency: d.currency },
      authentication: { acceptVersions: "3DS1,3DS2", channel: "PAYER_BROWSER", purpose: "PAYMENT_TRANSACTION" },
    }),
  });
  const uj = await u.json().catch(() => ({}));
  if (!u.ok || uj.result === "ERROR") return await amexFail(`Declined: ${uj.error?.explanation ?? "the card details were not accepted"}.`, { error: uj.error ?? null }, `card${tries + 1}`);
  const r = await fetch(`${base}/order/${encodeURIComponent(ctx.order.order_id)}/transaction/${encodeURIComponent(tx)}`, {
    method: "PUT", headers: auth,
    body: JSON.stringify({ apiOperation: "INITIATE_AUTHENTICATION", session, order: { currency: d.currency },
      authentication: { acceptVersions: "3DS1,3DS2", channel: "PAYER_BROWSER", purpose: "PAYMENT_TRANSACTION" } }),
  });
  const j = await r.json().catch(() => ({}));
  const st = j.transaction?.authenticationStatus ?? j.order?.authenticationStatus;
  if (!r.ok || j.result === "ERROR" || j.response?.gatewayRecommendation === "DO_NOT_PROCEED" || (st && st !== "AUTHENTICATION_AVAILABLE")) {
    return await amexFail(`Declined: ${j.error?.explanation ?? AMEX_DS_FAIL[st] ?? "the card can't be used for this payment"}.`,
      { error: j.error ?? null, response: j.response ?? null, status: st ?? null }, `init${tries + 1}`);
  }
  await saveDirect({ tries: tries + 1, tx, ready: true });
  return json({ step: "method", html: redirectHtml(j) });
}

// Return from the SafeKey step (card issuer -> redirectResponseUrl). Authorises only a successfully authenticated payment.
// Returns a Response to stop (declined), or null to let the usual AMEX checks run (ECI 05, then capture or void, then record).
async function amexDirectAuthorize(ctx: Ctx, auth: Record<string, string>, orderUrl: string): Promise<Response | null> {
  const d = ctx.order.response.direct;
  const o = await (await fetch(orderUrl, { headers: auth })).json().catch(() => ({}));
  const txs: any[] = Array.isArray(o.transaction) ? o.transaction : [];
  if (txs.some((t) => t.transaction?.type === "AUTHORIZATION")) return null; // already authorised (the result was posted twice)
  const a = txs.filter((t) => t.transaction?.type === "AUTHENTICATION" && (!d.tx || t.transaction?.id === d.tx)).pop();
  const st = a?.transaction?.authenticationStatus ?? o.authenticationStatus ?? null;
  if (st !== "AUTHENTICATION_SUCCESSFUL") {
    await mark(ctx, "declined", { ...ctx.order.response, authentication: { status: st, recommendation: a?.response?.gatewayRecommendation ?? null } });
    await logFail(ctx, "failed", `Declined: ${AMEX_DS_FAIL[st] ?? "the card verification was not completed"}.`, "American Express", null,
      { status: st, response: a?.response ?? null }, `amex:${ctx.order.order_id}:3ds`);
    return back(ctx, "failed");
  }
  const r = await fetch(`${orderUrl}/transaction/authz-${Number(d.tries ?? 1)}`, {
    method: "PUT", headers: auth,
    body: JSON.stringify({ apiOperation: "AUTHORIZE", session: { id: ctx.order.gateway_ref }, sourceOfFunds: { type: "CARD" },
      authentication: { transactionId: d.tx }, order: { amount: Number(d.amount).toFixed(2), currency: d.currency, reference: ctx.order.order_id },
      transaction: { reference: ctx.order.order_id } }),
  });
  await r.json().catch(() => ({})); // the order is read back next and judged from the gateway's own record
  return null;
}

/* ======================= server-to-server webhooks ======================= */
async function handleWebhook(provider: string, req: Request) {
  const raw = await req.text();
  if (provider === "razorpay") {
    const evt = JSON.parse(raw);
    const pay = evt.payload?.payment?.entity;
    if (!pay?.order_id || !["payment.captured", "order.paid", "payment.failed"].includes(evt.event)) return json({ ok: true });
    const { data: order } = await db.from("gateway_orders").select("order_id").eq("gateway_ref", pay.order_id).maybeSingle();
    const ctx = await loadOrder(order?.order_id);
    if (!ctx) return json({ ok: true });
    const secret = ctx.acct?.secret_config?.webhook_secret;
    if (!secret || !eqHex(hmacHex(secret, raw), req.headers.get("x-razorpay-signature") ?? "")) return json({ error: "Invalid signature" }, 401);
    if (evt.event === "payment.failed") {
      await logFail(ctx, "failed", pay.error_description || pay.error_reason || "Payment failed", rzpMethod(pay), pay.id, pay, `rzp:${pay.id}`);
      return json({ ok: true });
    }
    if (pay.status === "captured") await record(ctx, pay.amount / 100, pay.id, rzpMethod(pay), pay);
    return json({ ok: true });
  }
  if (provider === "custom") {
    const b = JSON.parse(raw);
    const ctx = await loadOrder(b.reference);
    if (!ctx || ctx.order.provider !== "custom") return json({ error: "Unknown reference" }, 404);
    const secret = ctx.acct?.secret_config?.webhook_secret;
    if (!secret || !eqHex(hmacHex(secret, raw), req.headers.get("x-travocloud-signature") ?? req.headers.get("x-triploom-signature") ?? "")) return json({ error: "Invalid signature" }, 401);
    if (String(b.status).toLowerCase() === "success") {
      await record(ctx, Number(b.amount ?? ctx.order.amount), b.transaction_id ?? null, b.method ?? ctx.acct.label, b);
    } else {
      const st = String(b.status ?? "failed").toLowerCase();
      await mark(ctx, st, b);
      const cancelled = ["cancelled", "canceled", "aborted", "user_cancelled"].includes(st);
      await logFail(ctx, cancelled ? "cancelled" : "failed", b.message || b.reason || b.error || `Payment status: ${b.status ?? "unknown"}`,
        b.method ?? ctx.acct?.label ?? null, b.transaction_id ?? null, b, `custom:${b.transaction_id ?? ctx.order.order_id}:${st}`);
    }
    return json({ ok: true });
  }
  return json({ error: "Not found" }, 404);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = new URL(req.url);
  const parts = url.pathname.split("/").filter(Boolean);
  const [action, provider] = parts.slice(parts.indexOf("gateway") + 1);
  try {
    if (action === "initiate" && req.method === "POST") return await initiate(req);
    if (action === "verify" && provider === "razorpay") return await verifyRazorpay(req);
    if (action === "fail" && provider === "razorpay" && req.method === "POST") return await failRazorpay(req);
    if (action === "return") return await handleReturn(provider, req, url);
    if (action === "webhook" && req.method === "POST") return await handleWebhook(provider, req);
    if (action === "card" && provider === "amex" && req.method === "POST") return await amexCard(req);
    return json({ error: "Not found" }, 404);
  } catch (err) {
    console.error(action, provider, err);
    if (action === "return") {
      const ctx = await loadOrder(url.searchParams.get("o")).catch(() => null);
      if (ctx) {
        await logFail(ctx, "failed", "The payment result could not be confirmed with the gateway. Check the gateway dashboard before following up.", null, null, { error: String((err as Error)?.message ?? err) }, `${ctx.order.provider}:${ctx.order.order_id}:error`);
        return back(ctx, "failed");
      }
    }
    return json({ error: String((err as Error).message ?? err) }, 500);
  }
});
