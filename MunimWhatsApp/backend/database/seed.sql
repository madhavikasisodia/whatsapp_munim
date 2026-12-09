-- Idempotent sample ledger for local/development use. It uses its own owner namespace.
insert into public.contacts (owner_phone, canonical_name, normalized_name)
values
  ('seed-fixture', 'Naman', 'naman'),
  ('seed-fixture', 'Raman', 'raman'),
  ('seed-fixture', 'Priya', 'priya'),
  ('seed-fixture', 'Vikram', 'vikram')
on conflict (owner_phone, normalized_name) do nothing;

select public.record_transaction(
  (select id from public.contacts where owner_phone = 'seed-fixture' and normalized_name = 'naman'),
  'seed-fixture', 'borrow', 10000, 'Sample loan', 'seed:naman:borrow:1', null
);
select public.record_transaction(
  (select id from public.contacts where owner_phone = 'seed-fixture' and normalized_name = 'naman'),
  'seed-fixture', 'return', 2000, 'Sample repayment', 'seed:naman:return:1', null
);
select public.record_transaction(
  (select id from public.contacts where owner_phone = 'seed-fixture' and normalized_name = 'raman'),
  'seed-fixture', 'borrow', 5000, 'Sample loan', 'seed:raman:borrow:1', null
);
select public.record_transaction(
  (select id from public.contacts where owner_phone = 'seed-fixture' and normalized_name = 'raman'),
  'seed-fixture', 'return', 1500, 'Sample repayment', 'seed:raman:return:1', null
);
select public.record_transaction(
  (select id from public.contacts where owner_phone = 'seed-fixture' and normalized_name = 'priya'),
  'seed-fixture', 'borrow', 3000, 'Sample loan', 'seed:priya:borrow:1', null
);
select public.record_transaction(
  (select id from public.contacts where owner_phone = 'seed-fixture' and normalized_name = 'vikram'),
  'seed-fixture', 'return', 500, 'Sample repayment', 'seed:vikram:return:1', null
);

do $$
declare
  balances jsonb;
begin
  select jsonb_object_agg(canonical_name, balance_paise::text)
    into balances
    from public.get_contact_balances('seed-fixture', null);

  if balances <> '{"Naman":"8000","Raman":"3500","Priya":"3000","Vikram":"-500"}'::jsonb then
    raise exception 'Seed balance verification failed: %', balances;
  end if;
end;
$$;
