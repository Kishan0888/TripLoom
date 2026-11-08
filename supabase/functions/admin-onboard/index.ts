import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

function tempPassword() {
  const a = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  const b = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(b, (x) => a[x % a.length]).join("") + "!7";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(url, service, { auth: { persistSession: false } });
    const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: u } = await admin.auth.getUser(jwt);
    const caller = u?.user;
    if (!caller) return json({ error: "Please sign in again." }, 401);

    const { data: pa } = await admin.from("platform_admins").select("user_id").eq("user_id", caller.id).maybeSingle();
    const isAdmin = !!pa;
    const body = await req.json();

    async function ensureUser(email: string, name: string) {
      const existing = await admin.rpc("server_find_user", { p_email: email });
      if (existing.data) return { id: existing.data as string, password: null as string | null };
      const password = tempPassword();
      const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { full_name: name } });
      if (error) throw new Error(error.message);
      return { id: data.user.id, password };
    }

    if (body.action === "create_org") {
      if (!isAdmin) return json({ error: "Only platform admins can onboard organisations." }, 403);
      const { name, slug, email, phone, gstin, address, invoice_prefix, owner_name, owner_email } = body;
      if (!name || !slug || !owner_email || !owner_name) return json({ error: "Name, slug, owner name and owner email are required." }, 400);
      const { data: org, error: e1 } = await admin.from("organizations").insert({
        name, slug: String(slug).toLowerCase(), email: email || owner_email, phone, gstin, address,
        invoice_prefix: (invoice_prefix || "INV").toUpperCase(), terms: "Instalments are payable by the due dates shown.",
      }).select().single();
      if (e1) return json({ error: e1.message.includes("duplicate") ? "That workspace address is already taken." : e1.message }, 400);
      await admin.from("gateway_configs").insert({ org_id: org.id, environment: "demo" });
      let owner;
      try { owner = await ensureUser(owner_email, owner_name); }
      catch (err) { await admin.from("organizations").delete().eq("id", org.id); return json({ error: String((err as Error).message) }, 400); }
      await admin.from("org_members").insert({ org_id: org.id, user_id: owner.id, role: "owner", full_name: owner_name, email: owner_email });
      await admin.from("activity").insert({ org_id: org.id, text: `Organisation onboarded by platform admin`, actor: caller.id });
      return json({ org, owner: { email: owner_email, temp_password: owner.password } });
    }

    if (body.action === "add_member") {
      const { org_id, email, name, role } = body;
      if (!org_id || !email || !name) return json({ error: "Name and email are required." }, 400);
      if (!["owner", "accounts", "sales"].includes(role)) return json({ error: "Choose a valid role." }, 400);
      if (!isAdmin) {
        const { data: m } = await admin.from("org_members").select("role").eq("org_id", org_id).eq("user_id", caller.id).maybeSingle();
        if (m?.role !== "owner") return json({ error: "Only the organisation owner can add team members." }, 403);
      }
      const user = await ensureUser(email, name);
      const { error } = await admin.from("org_members").upsert({ org_id, user_id: user.id, role, full_name: name, email }, { onConflict: "org_id,user_id" });
      if (error) return json({ error: error.message }, 400);
      return json({ member: { email, temp_password: user.password } });
    }

    if (body.action === "set_status") {
      if (!isAdmin) return json({ error: "Only platform admins can change organisation status." }, 403);
      const { error } = await admin.from("organizations").update({ status: body.status }).eq("id", body.org_id);
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (err) {
    return json({ error: String((err as Error).message ?? err) }, 500);
  }
});
