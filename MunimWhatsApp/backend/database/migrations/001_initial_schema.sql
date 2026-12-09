create extension if not exists pgcrypto;

create table if not exists public.contacts (
  id uuid primary key default gen_random_uuid(),
  owner_phone text not null,
  canonical_name text not null,
  normalized_name text not null,
  whatsapp_number text,
  created_at timestamptz not null default now(),
  unique (owner_phone, normalized_name)
);
create index if not exists contacts_normalized_name_idx on public.contacts (normalized_name);
create index if not exists contacts_created_at_idx on public.contacts (created_at desc);

create table if not exists public.pending_confirmations (
  id uuid primary key default gen_random_uuid(),
  owner_phone text not null,
  request_id text,
  question text not null,
  options jsonb not null,
  status text not null check (status in ('pending', 'confirmed', 'cancelled', 'expired', 'failed')),
  selected_option text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create unique index if not exists pending_confirmations_one_pending_owner
  on public.pending_confirmations (owner_phone) where status = 'pending';
create index if not exists pending_confirmations_created_at_idx
  on public.pending_confirmations (created_at desc);
create index if not exists pending_confirmations_expires_at_idx
  on public.pending_confirmations (expires_at) where status = 'pending';

create table if not exists public.transactions (
  id uuid primary key default gen_random_uuid(),
  owner_phone text not null,
  contact_id uuid not null references public.contacts(id) on delete restrict,
  kind text not null check (kind in ('borrow', 'return')),
  amount_paise bigint not null check (amount_paise > 0),
  reason text,
  whatsapp_message_id text unique,
  confirmation_id uuid references public.pending_confirmations(id) on delete restrict,
  created_at timestamptz not null default now()
);
create index if not exists transactions_owner_created_idx on public.transactions (owner_phone, created_at desc);
create index if not exists transactions_contact_created_idx on public.transactions (contact_id, created_at desc);
create index if not exists transactions_created_at_idx on public.transactions (created_at desc);
create unique index if not exists transactions_confirmation_once_idx
  on public.transactions (confirmation_id) where confirmation_id is not null;

create table if not exists public.voice_notes (
  id uuid primary key default gen_random_uuid(),
  owner_phone text not null,
  whatsapp_message_id text not null unique,
  sender_number text not null,
  message_timestamp timestamptz not null,
  mime_type text not null,
  audio_path text not null,
  status text not null check (status in ('stored', 'forwarded', 'forward_failed')),
  error_message text,
  created_at timestamptz not null default now()
);
create index if not exists voice_notes_created_at_idx on public.voice_notes (created_at desc);

create table if not exists public.whatsapp_messages (
  id uuid primary key default gen_random_uuid(),
  owner_phone text not null,
  whatsapp_message_id text not null unique,
  kind text not null,
  status text not null check (status in ('processing', 'processed', 'ignored', 'failed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists whatsapp_messages_created_at_idx on public.whatsapp_messages (created_at desc);

create or replace function public.record_transaction(
  p_contact_id uuid,
  p_owner_phone text,
  p_kind text,
  p_amount_paise bigint,
  p_reason text default null,
  p_whatsapp_message_id text default null,
  p_confirmation_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  inserted_row public.transactions%rowtype;
begin
  if p_kind not in ('borrow', 'return') or p_amount_paise <= 0 then
    raise exception 'INVALID_TRANSACTION';
  end if;

  if not exists (
    select 1
      from public.contacts c
     where c.id = p_contact_id
       and c.owner_phone = p_owner_phone
  ) then
    raise exception 'CONTACT_NOT_FOUND';
  end if;

  if p_confirmation_id is not null and not exists (
    select 1
      from public.pending_confirmations c
     where c.id = p_confirmation_id
       and c.owner_phone = p_owner_phone
       and c.status = 'confirmed'
       and c.expires_at >= now()
  ) then
    raise exception 'CONFIRMATION_NOT_APPROVED';
  end if;

  insert into public.transactions (
    owner_phone, contact_id, kind, amount_paise, reason, whatsapp_message_id, confirmation_id
  ) values (
    p_owner_phone, p_contact_id, p_kind, p_amount_paise, p_reason, p_whatsapp_message_id, p_confirmation_id
  )
  on conflict (whatsapp_message_id) do nothing
  returning * into inserted_row;

  if inserted_row.id is null then
    select * into inserted_row
      from public.transactions
     where whatsapp_message_id = p_whatsapp_message_id;
    if inserted_row.owner_phone <> p_owner_phone
       or inserted_row.contact_id <> p_contact_id
       or inserted_row.kind <> p_kind
       or inserted_row.amount_paise <> p_amount_paise then
      raise exception 'IDEMPOTENCY_CONFLICT';
    end if;
    return to_jsonb(inserted_row) || jsonb_build_object('duplicate', true);
  end if;

  return to_jsonb(inserted_row) || jsonb_build_object('duplicate', false);
end;
$$;

revoke all on function public.record_transaction(uuid, text, text, bigint, text, text, uuid) from public;
grant execute on function public.record_transaction(uuid, text, text, bigint, text, text, uuid) to service_role;

create or replace function public.prevent_transaction_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception 'TRANSACTIONS_ARE_APPEND_ONLY';
end;
$$;

drop trigger if exists transactions_append_only on public.transactions;
create trigger transactions_append_only
  before update or delete on public.transactions
  for each row execute function public.prevent_transaction_mutation();
drop trigger if exists transactions_no_truncate on public.transactions;
create trigger transactions_no_truncate
  before truncate on public.transactions
  for each statement execute function public.prevent_transaction_mutation();

create or replace function public.get_contact_balances(
  p_owner_phone text,
  p_names text[] default null
)
returns table (canonical_name text, balance_paise bigint)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select c.canonical_name,
         coalesce(sum(case when t.kind = 'borrow' then t.amount_paise else -t.amount_paise end), 0)::bigint
    from public.contacts c
    left join public.transactions t on t.contact_id = c.id and t.owner_phone = c.owner_phone
   where c.owner_phone = p_owner_phone
     and (p_names is null or c.canonical_name = any(p_names))
   group by c.id, c.canonical_name
   order by c.canonical_name;
$$;

revoke all on function public.get_contact_balances(text, text[]) from public;
grant execute on function public.get_contact_balances(text, text[]) to service_role;

revoke all on table public.contacts, public.transactions, public.voice_notes,
  public.pending_confirmations, public.whatsapp_messages from anon, authenticated;
grant select, insert on table public.contacts to service_role;
grant select, insert on table public.transactions to service_role;
grant select, insert, update on table public.voice_notes to service_role;
grant select, insert, update on table public.pending_confirmations to service_role;
grant select, insert, update on table public.whatsapp_messages to service_role;
