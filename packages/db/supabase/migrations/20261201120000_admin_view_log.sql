-- 250. Which platform admin opened which tab of which company, and when. Written by the server only; no row-level
-- data from the company is kept here. Companies themselves never see it.
create table if not exists admin_view_log (
  id bigserial primary key,
  admin_email text not null,
  tenant_id uuid not null references tenant on delete cascade,
  tab text not null,
  viewed_at timestamptz not null default now()
);
create index if not exists admin_view_log_tenant on admin_view_log (tenant_id, viewed_at desc);
alter table admin_view_log enable row level security;
revoke all on admin_view_log from anon, authenticated;
