-- Run with `supabase test db`. Everything happens inside one transaction that is
-- rolled back, so it leaves nothing behind.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

-- ---------------------------------------------------------------------------
-- Reading amounts
-- ---------------------------------------------------------------------------
select is(parse_amount('1,234.50'), 123450::bigint, 'comma groups, dot decimal');
select is(parse_amount('1.234,50'), 123450::bigint, 'dot groups, comma decimal');
select is(parse_amount('12,50'), 1250::bigint, 'comma decimal');
select is(parse_amount('1,234'), 123400::bigint, 'comma group alone');
select is(parse_amount('$4.5'), 450::bigint, 'one decimal, with a mark');
select is(parse_amount('٤٥٫٧٥ ج.م'), 4575::bigint, 'Arabic digits');
select is(parse_amount('10.500', 'KWD'), 1050::bigint, 'three-decimal dinar');
select is(parse_amount('0.00'), null, 'zero is not an amount');
select is(parse_amount(''), null, 'nor is nothing');

-- ---------------------------------------------------------------------------
-- Reading messages
-- ---------------------------------------------------------------------------
create temp table samples (message text, amount bigint, currency text, merchant text);
insert into samples values
  ('Your card ending 1234 was charged EGP 345.50 at CARREFOUR MAADI on 12/03/2026. Available balance EGP 12,000.00', 34550, 'EGP', 'CARREFOUR MAADI'),
  ('Purchase of SAR 56.00 at STARBUCKS #4432 using card *9911. Avl bal: SAR 900', 5600, 'SAR', 'STARBUCKS #4432'),
  ('POS Purchase' || chr(10) || 'Amount: AED 1,250.00' || chr(10) || 'Merchant: IKEA DUBAI' || chr(10) || 'Date: 2026-03-12', 125000, 'AED', 'IKEA DUBAI'),
  ('Available balance USD 500.00. You spent USD 12.99 at NETFLIX.COM', 1299, 'USD', 'NETFLIX.COM'),
  ('You paid £8.20 at Pret A Manger, London', 820, 'GBP', 'Pret A Manger'),
  ('Card 1234: LE 34 spent at Koshary Abou Tarek with your debit card', 3400, 'EGP', 'Koshary Abou Tarek'),
  ('$15.75 was charged at Trader Joe''s on 3/12', 1575, null, 'Trader Joe''s'),
  ('شراء بمبلغ 75.50 ريال لدى بنده بتاريخ 12/03/2026 الرصيد 1000 ريال', 7550, 'SAR', 'بنده'),
  ('تم خصم مبلغ ٢٥٠ جنيه من بطاقتك عند كارفور يوم 12/03', 25000, 'EGP', 'كارفور'),
  ('خصم QAR 27.50' || chr(10) || 'من البطاقة الائتمانية **1234 ' || chr(10) || 'لدى BURGER PLACE DOHA ' || chr(10) || 'الرصيد: QAR 1,000.00' || chr(10) || 'للإستفسار 12345678' || chr(10) || '01/02/26 19:53', 2750, 'QAR', 'BURGER PLACE DOHA'),
  ('تم خصم QAR 41.00' || chr(10) || 'من بطاقة ***1 لدى PRINT SHOP DOH من الحساب الجاري 123456***01' || chr(10) || 'الرصيد الجديد: 2,000.00 QAR' || chr(10) || 'في حال الشك في العملية يرجى الاتصال 12345678', 4100, 'QAR', 'PRINT SHOP DOH'),
  -- The credit card's, with the direction marks a phone may keep.
  (chr(8207) || 'خصم ' || chr(8234) || 'QAR' || chr(8236) || ' 27.50' || chr(10) || 'لدى ' || chr(8206) || 'BURGER PLACE DOHA' || chr(8206) || chr(10) || 'الرصيد: ' || chr(8234) || 'QAR 1,000.00' || chr(8236), 2750, 'QAR', 'BURGER PLACE DOHA'),
  ('Your transaction at 14:32 for EUR 10,00 is complete', 1000, 'EUR', null),
  ('Thanks for shopping with us', null, null, null);
select is(p.amount_minor, s.amount, 'amount: ' || left(replace(s.message, chr(10), ' '), 50))
  from samples s, lateral parse_purchase_text(s.message) p;
select is(p.currency_code, s.currency, 'currency: ' || left(replace(s.message, chr(10), ' '), 50))
  from samples s, lateral parse_purchase_text(s.message) p;
select is(p.merchant, s.merchant, 'merchant: ' || left(replace(s.message, chr(10), ' '), 50))
  from samples s, lateral parse_purchase_text(s.message) p;

select is(merchant_key('STARBUCKS #4432, CAIRO'), 'starbucks cairo', 'branch numbers go');
select is(merchant_key('كارفور 12'), 'كارفور', 'Arabic names survive');
select is(merchant_key('#123'), null, 'nothing left means no key');

-- ---------------------------------------------------------------------------
-- Two people
-- ---------------------------------------------------------------------------
insert into auth.users (id, email, instance_id, aud, role) values
  ('00000000-0000-4000-8000-00000000000a', 'a@test.local', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-00000000000b', 'b@test.local', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated');
insert into budgets (id, user_id, name) values
  ('10000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-00000000000a', 'Living'),
  ('10000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-00000000000a', 'Personal'),
  ('10000000-0000-4000-8000-00000000000b', '00000000-0000-4000-8000-00000000000b', 'Other');
insert into categories (id, user_id, name) values
  ('20000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-00000000000a', 'Coffee');
insert into preferences values ('00000000-0000-4000-8000-00000000000a', 'currencyCode', 'EGP');

create temp table keys (secret text);
grant all on keys to authenticated, anon;

-- What the superuser sees of the first account. Everyone else goes through RLS,
-- but these counts would otherwise include whatever is already in the database.
create temp view purchases_a as select * from captured_purchases
  where user_id = '00000000-0000-4000-8000-00000000000a';
create temp view expenses_a as select * from expenses
  where user_id = '00000000-0000-4000-8000-00000000000a';

create function pg_temp.act_as(who text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', who, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.send(kind text, message text default null, amount text default null, merchant text default null)
returns text language sql as $$
  select log_purchase((select secret from keys), kind, message, amount, merchant);
$$;

select pg_temp.act_as('00000000-0000-4000-8000-00000000000a');
set local role authenticated;
insert into keys select create_logging_key('Africa/Cairo');
select throws_ok('select key_hash from logging_keys', '42501', null, 'the hash is not readable');
reset role;

-- ---------------------------------------------------------------------------
-- Receiving
-- ---------------------------------------------------------------------------
set local role anon;
select throws_ok($$select log_purchase('bk_wrong', 'message', 'EGP 5 at X')$$, '28000', null, 'a wrong key is refused');
select throws_ok('select * from captured_purchases', '42501', null, 'signed out reads nothing');
select throws_ok($$select create_logging_key('UTC')$$, '42501', null, 'signed out makes no key');
select is(pg_temp.send('message', 'Your OTP is 123456 for EGP 90 at NOON'), 'ignored_code', 'login codes are skipped');
select is(pg_temp.send('message', 'Purchase of EGP 90 at NOON was declined'), 'ignored_declined', 'declines are skipped');
select is(pg_temp.send('message', 'EGP 9000 salary credited'), 'ignored_incoming', 'income is skipped');
select is(pg_temp.send('apple_pay'), 'empty', 'an empty tap is skipped');
reset role;
select is((select count(*) from purchases_a), 0::bigint, 'none of those were stored');

set local role anon;
select is(pg_temp.send('message', 'EGP 45.00 spent at CILANTRO 118 on 12/03. Balance EGP 100'), 'needs_review', 'a new shop waits');
select is(pg_temp.send('message', 'EGP 45.00 spent at CILANTRO 118 on 12/03. Balance EGP 100'), 'duplicate', 'the same text twice');
select is(pg_temp.send('apple_pay', null, 'EGP 45.00', 'Cilantro'), 'duplicate', 'the same payment by the other route');
reset role;
select is((select reason from purchases_a), 'new_merchant', 'with the reason');

-- ---------------------------------------------------------------------------
-- Reviewing
-- ---------------------------------------------------------------------------
select pg_temp.act_as('00000000-0000-4000-8000-00000000000b');
set local role authenticated;
select is((select count(*) from captured_purchases), 0::bigint, 'someone else sees none of it');
reset role;

create function pg_temp.first_purchase() returns uuid language sql security definer as
  $$ select id from public.captured_purchases
     where user_id = '00000000-0000-4000-8000-00000000000a' order by created_at, id limit 1 $$;

select pg_temp.act_as('00000000-0000-4000-8000-00000000000a');
set local role authenticated;
select file_purchase(pg_temp.first_purchase(), '30000000-0000-4000-8000-000000000001',
  '10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 4500, 'Cilantro', current_date);
select file_purchase(pg_temp.first_purchase(), '30000000-0000-4000-8000-000000000002',
  '10000000-0000-4000-8000-000000000001', null, 4500, 'Cilantro', current_date);
select is((select count(*) from expenses), 1::bigint, 'filing twice logs once');
select is((select raw_text from captured_purchases), null, 'the bank text is gone once filed');
reset role;

set local role anon;
select is(pg_temp.send('message', 'EGP 60.00 spent at CILANTRO 204 on 13/03'), 'filed', 'a known shop files itself');
select is(pg_temp.send('message', 'USD 60.00 spent at CILANTRO 204 on 13/03'), 'needs_review', 'foreign money waits');
select is(pg_temp.send('apple_pay', null, '', 'Cilantro'), 'needs_review', 'a missing amount waits');
reset role;
select is((select category_id from expenses_a where amount_minor = 6000), '20000000-0000-4000-8000-000000000001'::uuid, 'under the same category');

-- Correcting the expense corrects the shop.
set local role authenticated;
update expenses set budget_id = '10000000-0000-4000-8000-000000000002' where amount_minor = 6000;
select is((select budget_id from merchant_rules), '10000000-0000-4000-8000-000000000002'::uuid, 'an edit teaches');
reset role;

-- Typed in by hand first.
insert into expenses (id, user_id, budget_id, amount_minor, spent_on) values
  (gen_random_uuid(), '00000000-0000-4000-8000-00000000000a', '10000000-0000-4000-8000-000000000001', 7700, (now() at time zone 'Africa/Cairo')::date);
set local role anon;
select is(pg_temp.send('message', 'EGP 77.00 spent at CILANTRO 1'), 'needs_review', 'one already typed in waits');
reset role;
select is((select reason from purchases_a where amount_minor = 7700), 'maybe_duplicate', 'and says so');

set local role authenticated;
select unfile_purchase((select id from captured_purchases where amount_minor = 4500));
select is((select status from captured_purchases where amount_minor = 4500), 'pending', 'undo puts it back');
select is((select count(*) from expenses where amount_minor = 4500 and deleted_at is null), 0::bigint, 'and takes the expense away');
select is((select count(*) from merchant_rules), 0::bigint, 'and forgets the lesson');

-- ---------------------------------------------------------------------------
-- Recurring
-- ---------------------------------------------------------------------------
insert into recurring_expenses (id, user_id, budget_id, amount_minor, description, cycle, anchor_day, next_on) values
  (gen_random_uuid(), '00000000-0000-4000-8000-00000000000a', '10000000-0000-4000-8000-000000000001', 100000, 'Rent', 'monthly', 31, '2024-01-31');
select throws_ok($$insert into recurring_expenses (id, user_id, budget_id, amount_minor, anchor_day, next_on) values
  (gen_random_uuid(), '00000000-0000-4000-8000-00000000000a', '10000000-0000-4000-8000-00000000000b', 1, 1, '2030-01-01')$$,
  '23503', null, 'not against someone else''s budget');
select is(post_due_recurring('2024-04-30'), 4, 'catches up on every one missed');
select is((select array_agg(spent_on order by spent_on) from expenses where description = 'Rent'),
  array['2024-01-31', '2024-02-29', '2024-03-31', '2024-04-30']::date[], 'the 31st survives short months');
select is(post_due_recurring('2024-04-30'), 0, 'and only once');
select is((select next_on from recurring_expenses), '2024-05-31'::date, 'ready for the next');

select lives_ok('select reset_all_data()', 'reset works');
select is((select count(*) from captured_purchases) + (select count(*) from recurring_expenses), 0::bigint, 'and clears these too');
reset role;

select * from finish();
rollback;
