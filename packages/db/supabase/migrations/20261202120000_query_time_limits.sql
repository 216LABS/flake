-- Issue 255: a backstop so no query or open transaction can hold a connection for minutes.
-- The app already sets a 15 s limit inside every office transaction (withUser). This covers everything else that
-- connects without its own setting: job handlers, driver links, cron routes, scripts.
-- Database level, so a role that sets its own limit (Supabase's anon and authenticated do) keeps it.
-- A migration that needs longer starts with `set statement_timeout = 0;` (it applies to that session only).
do $limits$
begin
  execute format('alter database %I set statement_timeout = %L', current_database(), '60s');
  execute format('alter database %I set idle_in_transaction_session_timeout = %L', current_database(), '120s');
end
$limits$;
