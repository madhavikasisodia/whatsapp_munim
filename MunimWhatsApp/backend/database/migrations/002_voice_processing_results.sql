alter table public.voice_notes
  add column if not exists correlation_id uuid,
  add column if not exists server_b_status text,
  add column if not exists server_b_result jsonb,
  add column if not exists result_received_at timestamptz,
  add column if not exists reply_status text not null default 'pending';

create unique index if not exists voice_notes_correlation_id_idx
  on public.voice_notes (correlation_id) where correlation_id is not null;
create index if not exists voice_notes_server_b_status_idx
  on public.voice_notes (server_b_status);

alter table public.voice_notes
  drop constraint if exists voice_notes_reply_status_check;
alter table public.voice_notes
  add constraint voice_notes_reply_status_check
  check (reply_status in ('pending', 'sending', 'sent', 'failed', 'not_sent'));

alter table public.whatsapp_messages
  add column if not exists sender_number text,
  add column if not exists message_timestamp timestamptz;
