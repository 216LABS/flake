-- First-storm readiness (Nov 30, 2026). Additive only: new nullable or defaulted columns, and the contract guard
-- extended to cover them. Code that predates it never reads or writes them.

-- 246. A contract the customer agreed to on paper, by phone, by email or in person, recorded by the office.
alter table contract add column if not exists office_recorded boolean not null default false;
alter table contract add column if not exists office_method text;
alter table contract add column if not exists office_recorded_by uuid references auth.users on delete set null;
alter table contract add column if not exists office_recorded_at timestamptz;
alter table contract add column if not exists office_upload_path text;
alter table contract drop constraint if exists contract_office_method_check;
alter table contract add constraint contract_office_method_check check (office_method is null or office_method in ('paper', 'phone', 'email', 'in_person'));
create index if not exists contract_office_recorded_by on contract (office_recorded_by);

-- Only the server records an agreement, the same as a customer's own signature. The office's own connection still
-- can't accept a quote, or write who recorded one.
create or replace function private.contract_office_status() returns trigger
language plpgsql set search_path = public as $$
begin
  if current_user = 'authenticated' and new.status = 'accepted' and (tg_op = 'INSERT' or old.status is distinct from 'accepted') then
    raise exception 'Only the customer can accept a quote' using errcode = '42501';
  end if;
  if current_user = 'authenticated' and new.status = 'declined' and (tg_op = 'INSERT' or old.status is distinct from 'declined') then
    raise exception 'Only the customer can decline a quote' using errcode = '42501';
  end if;
  if current_user = 'authenticated' and tg_op = 'INSERT' and (new.accepted_at is not null or new.accepted_name is not null or new.accepted_ip is not null
      or new.pdf_path is not null or new.installments_billed <> 0 or new.quote_token_hash is not null or new.quote_token_enc is not null
      or new.declined_at is not null or new.decline_reason is not null
      or new.office_recorded or new.office_method is not null or new.office_recorded_by is not null or new.office_recorded_at is not null or new.office_upload_path is not null) then
    raise exception 'Only the server records acceptance, links and billing progress' using errcode = '42501';
  end if;
  if current_user = 'authenticated' and tg_op = 'UPDATE' and (new.office_recorded is distinct from old.office_recorded or new.office_method is distinct from old.office_method
      or new.office_recorded_by is distinct from old.office_recorded_by or new.office_recorded_at is distinct from old.office_recorded_at or new.office_upload_path is distinct from old.office_upload_path) then
    raise exception 'Only the server records an office agreement' using errcode = '42501';
  end if;
  if current_user = 'authenticated' and tg_op = 'UPDATE' and old.status in ('accepted', 'void', 'declined') and new.status is distinct from 'void' then
    raise exception 'A signed, declined or void contract can only be voided' using errcode = '42501';
  end if;
  return new;
end $$;

-- 248. A route link the office texted or copied from its own phone: when, and by whom. Not a message Flake sent.
alter table storm_run add column if not exists shared_by_hand_at timestamptz;
alter table storm_run add column if not exists shared_by_hand_by uuid references auth.users on delete set null;
create index if not exists storm_run_shared_by_hand_by on storm_run (shared_by_hand_by);

-- 249. A storm left running with no visits: "Keep it open" snoozes the nudge, and an automatic close says why.
alter table storm add column if not exists nudge_snoozed_until timestamptz;
alter table storm add column if not exists closed_note text;
