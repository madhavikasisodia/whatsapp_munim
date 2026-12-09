-- Run after 001_initial_schema.sql in the Supabase SQL editor.
-- All rows created here are rolled back when the script succeeds.
begin;

insert into public.contacts (owner_phone, canonical_name, normalized_name)
values ('db-test-fixture', 'Atomic Check', 'atomic check')
on conflict (owner_phone, normalized_name) do nothing;

do $$
declare
  test_contact_id uuid;
  result jsonb;
  current_balance bigint;
  test_confirmation_id uuid;
begin
  select id into test_contact_id
    from public.contacts
   where owner_phone = 'db-test-fixture'
     and normalized_name = 'atomic check';

  result := public.record_transaction(
    test_contact_id, 'db-test-fixture', 'borrow', 12000, 'atomic test', 'db-test:borrow', null
  );
  if (result->>'duplicate')::boolean then
    raise exception 'First write unexpectedly treated as a duplicate';
  end if;

  result := public.record_transaction(
    test_contact_id, 'db-test-fixture', 'borrow', 12000, 'atomic test', 'db-test:borrow', null
  );
  if not (result->>'duplicate')::boolean then
    raise exception 'Repeated message ID was not deduplicated';
  end if;

  perform public.record_transaction(
    test_contact_id, 'db-test-fixture', 'return', 2500, 'atomic test', 'db-test:return', null
  );

  select balance_paise into current_balance
    from public.get_contact_balances('db-test-fixture', array['Atomic Check']);
  if current_balance <> 9500 then
    raise exception 'Unexpected balance: expected 9500 paise, received %', current_balance;
  end if;

  begin
    perform public.record_transaction(
      test_contact_id, 'db-test-fixture', 'borrow', 12001, 'conflicting payload', 'db-test:borrow', null
    );
    raise exception 'A reused message ID with a different payload unexpectedly succeeded';
  exception when others then
    if sqlerrm <> 'IDEMPOTENCY_CONFLICT' then
      raise;
    end if;
  end;

  begin
    update public.transactions
       set reason = 'must not change'
     where whatsapp_message_id = 'db-test:borrow';
    raise exception 'An append-only transaction unexpectedly changed';
  exception when others then
    if sqlerrm <> 'TRANSACTIONS_ARE_APPEND_ONLY' then
      raise;
    end if;
  end;

  insert into public.whatsapp_messages (owner_phone, whatsapp_message_id, kind, status)
  values ('db-test-fixture', 'db-test:inbox', 'chat', 'processed');
  begin
    insert into public.whatsapp_messages (owner_phone, whatsapp_message_id, kind, status)
    values ('db-test-fixture', 'db-test:inbox', 'chat', 'processed');
    raise exception 'A duplicate inbox message ID unexpectedly succeeded';
  exception when unique_violation then
    null;
  end;

  insert into public.pending_confirmations (
    owner_phone, question, options, status, expires_at
  ) values (
    'db-test-fixture', 'Must remain rejected', '["yes","no"]'::jsonb, 'cancelled', now() + interval '1 hour'
  ) returning id into test_confirmation_id;

  begin
    perform public.record_transaction(
      test_contact_id, 'db-test-fixture', 'borrow', 100, 'cancelled check',
      'db-test:cancelled', test_confirmation_id
    );
    raise exception 'A cancelled confirmation unexpectedly permitted a write';
  exception when others then
    if sqlerrm <> 'CONFIRMATION_NOT_APPROVED' then
      raise;
    end if;
  end;
end;
$$;

rollback;
