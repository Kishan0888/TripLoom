// TravoCloud: is this a client's branded domain? Used by the VPS web server (Caddy "on-demand TLS" ask URL) before it
// issues an SSL certificate for a new hostname, so certificates are only ever requested for domains an admin has registered.
//   GET /domain-check?domain=payments.example.com   -> 200 if an active organisation uses it, otherwise 404
// Public (no secrets returned); reads organizations with the service role.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

Deno.serve(async (req) => {
  const d = String(new URL(req.url).searchParams.get("domain") ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(d)) return new Response("invalid", { status: 400 });
  const { data, error } = await db.from("organizations").select("id").eq("custom_domain", d).eq("status", "active").maybeSingle();
  if (error) return new Response("error", { status: 500 });
  return new Response(data ? "ok" : "unknown", { status: data ? 200 : 404 });
});
