// TravoCloud: keeps public.fx_rates (currency -> INR) up to date automatically, so nobody types exchange rates.
// Called every hour by the database scheduler (pg_cron + pg_net, see migration 20261228060000). Safe to call any time:
// it does nothing if the rates were refreshed in the last 10 minutes.
// These rates are only used to estimate the INR value of foreign-currency payments (fee estimate, monthly chart).
// The amount a customer is actually charged by American Express in INR uses the gateway's own live rate at the moment of payment.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });

Deno.serve(async () => {
  try {
    const { data: rows, error } = await db.from("fx_rates").select("currency, updated_at");
    if (error) return json({ ok: false, error: error.message }, 500);
    const list = (rows ?? []).filter((r) => r.currency !== "INR");
    if (list.some((r) => Date.now() - new Date(r.updated_at).getTime() < 10 * 60 * 1000)) return json({ ok: true, skipped: "refreshed less than 10 minutes ago" });
    // market rates against INR (one request for every currency)
    const r = await fetch("https://open.er-api.com/v6/latest/INR", { signal: AbortSignal.timeout(10000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.result !== "success") return json({ ok: false, error: "rate source unavailable" }, 502);
    const now = new Date().toISOString();
    const up = list.filter((x) => Number(j.rates?.[x.currency]) > 0)
      .map((x) => ({ currency: x.currency, rate_to_inr: Math.round((1 / Number(j.rates[x.currency])) * 1e4) / 1e4, updated_at: now }));
    if (up.length) {
      const { error: e } = await db.from("fx_rates").upsert(up);
      if (e) return json({ ok: false, error: e.message }, 500);
    }
    return json({ ok: true, updated: up.length, as_of: j.time_last_update_utc ?? null });
  } catch (e) {
    return json({ ok: false, error: String((e as Error)?.message ?? e) }, 500);
  }
});
