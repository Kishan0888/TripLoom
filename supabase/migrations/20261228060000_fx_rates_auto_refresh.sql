-- Reference FX rates are no longer typed in by an admin: the fx-refresh function updates public.fx_rates from live market
-- rates every hour. (They are only used to estimate the INR value of foreign-currency payments; AMEX INR charges use the
-- gateway's live rate at the moment of payment.)
create extension if not exists pg_net;
create extension if not exists pg_cron;
select cron.schedule('fx-refresh-hourly', '7 * * * *',
  $$ select net.http_post(url := 'https://ptnavmtxxfkyuuuexigk.supabase.co/functions/v1/fx-refresh',
       headers := '{"Content-Type":"application/json"}'::jsonb, body := '{}'::jsonb) $$);
