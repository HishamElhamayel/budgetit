-- Run with `supabase test db`. Rolled back, so it leaves nothing behind.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

insert into auth.users (id, email, instance_id, aud, role) values
  ('00000000-0000-4000-8000-0000000000c1', 'c1@test.local', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated'),
  ('00000000-0000-4000-8000-0000000000c2', 'c2@test.local', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated');
insert into budgets (id, user_id, name) values
  ('10000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000c1', 'Living');
insert into goals (id, user_id, name) values
  ('40000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000c1', 'Car');

create function pg_temp.act_as(who text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', who, 'role', 'authenticated')::text, true);
$$;
create function pg_temp.spend(amount bigint, day date, at timestamptz) returns void language sql as $$
  insert into public.expenses (id, user_id, budget_id, amount_minor, spent_on, created_at)
  values (gen_random_uuid(), '00000000-0000-4000-8000-0000000000c1', '10000000-0000-4000-8000-0000000000c1', amount, day, at);
$$;
create function pg_temp.state(amount bigint, day date, at timestamptz) returns uuid language sql as $$
  insert into public.balances (id, user_id, amount_minor, set_on, created_at)
  values (gen_random_uuid(), '00000000-0000-4000-8000-0000000000c1', amount, day, at) returning id;
$$;
create function pg_temp.available(from_day date, to_day date) returns bigint language sql as $$
  select opening_minor + in_minor - out_minor - saved_minor + adjusted_minor from public.month_flow(from_day, to_day);
$$;

select pg_temp.act_as('00000000-0000-4000-8000-0000000000c1');
set local role authenticated;

-- January: 1000 in, 200 out, 100 set aside. Nothing stated yet.
insert into incomes (id, user_id, amount_minor, received_on, created_at) values
  (gen_random_uuid(), '00000000-0000-4000-8000-0000000000c1', 100000, '2026-01-01', '2026-01-01 08:00Z');
select pg_temp.spend(20000, '2026-01-10', '2026-01-10 08:00Z');
insert into goal_contributions (id, user_id, goal_id, amount_minor, direction, moved_on, created_at) values
  (gen_random_uuid(), '00000000-0000-4000-8000-0000000000c1', '40000000-0000-4000-8000-0000000000c1', 10000, 'in', '2026-01-11', '2026-01-11 08:00Z');
select results_eq($$select opening_minor, in_minor, out_minor, saved_minor, adjusted_minor, stated_on from month_flow('2026-01-01', '2026-01-31')$$,
  $$values (0::bigint, 100000::bigint, 20000::bigint, 10000::bigint, 0::bigint, null::date)$$, 'unchanged without a statement');
select is((select opening_minor from month_flow('2026-02-01', '2026-02-28')), 70000::bigint, 'carried over as before');

-- Back in March after not logging. There is really 250.
select pg_temp.spend(3000, '2026-03-20', '2026-03-20 08:00Z');
create temp table made as select pg_temp.state(25000, '2026-03-20', '2026-03-20 12:00Z') as id;
select is(pg_temp.available('2026-03-01', '2026-03-31'), 25000::bigint, 'the balance is what was stated');
select is((select adjusted_minor from month_flow('2026-03-01', '2026-03-31')), -42000::bigint, 'and the gap is accounted for');
select is((select out_minor from month_flow('2026-03-01', '2026-03-31')), 3000::bigint, 'without becoming spending');
select is((select change_minor from list_balances('2026-03-01', '2026-03-31')), -42000::bigint, 'Activity says the same');

select pg_temp.spend(1000, '2026-03-20', '2026-03-20 15:00Z');
select is(pg_temp.available('2026-03-01', '2026-03-31'), 24000::bigint, 'later the same day counts');
select pg_temp.spend(5000, '2026-02-10', '2026-03-21 08:00Z');
select pg_temp.spend(700, '2026-03-19', '2026-03-21 08:00Z');
select is(pg_temp.available('2026-03-01', '2026-03-31'), 24000::bigint, 'a forgotten one from before does not');
select is(pg_temp.available('2026-02-01', '2026-02-28'), 65000::bigint, 'though it does change its own month');
select is((select out_minor from month_flow('2026-03-01', '2026-03-31')), 4700::bigint, 'and counts as spent in it');
select is((select opening_minor from month_flow('2026-04-01', '2026-04-30')), 24000::bigint, 'April carries on from there');
select is((select stated_on from month_flow('2026-04-01', '2026-04-30')), '2026-03-20'::date, 'and knows since when');

-- Again, twice in one day: the later one holds.
select pg_temp.state(90000, '2026-04-05', '2026-04-05 09:00Z');
select pg_temp.state(0, '2026-04-05', '2026-04-05 10:00Z');
select is(pg_temp.available('2026-04-01', '2026-04-30'), 0::bigint, 'zero is a balance, and the last one wins');
select is((select sum(change_minor) from list_balances('2026-04-01', '2026-04-30')), -24000::numeric, 'the changes add up');
select throws_ok($$select pg_temp.state(-1, '2026-04-06', now())$$, '23514', null, 'but less than nothing is not');

-- Undo.
update balances set deleted_at = now();
select is(pg_temp.available('2026-03-01', '2026-03-31'), 60300::bigint, 'undone, it is worked out from everything again');

-- Someone else.
select pg_temp.state(500, '2026-05-01', '2026-05-01 09:00Z');
select pg_temp.act_as('00000000-0000-4000-8000-0000000000c2');
select is(pg_temp.available('2026-05-01', '2026-05-31'), 0::bigint, 'nobody else''s balance moves');
select is((select count(*) from balances), 0::bigint, 'or shows');
select throws_ok($$select pg_temp.state(1, '2026-05-01', now())$$, '42501', null, 'or can be set by them');

select pg_temp.act_as('00000000-0000-4000-8000-0000000000c1');
select lives_ok('select reset_all_data()', 'reset works');
select is((select count(*) from balances), 0::bigint, 'and clears these');
reset role;
set local role anon;
select throws_ok($$select * from month_flow('2026-01-01', '2026-01-31')$$, '42501', null, 'signed out reads nothing');
reset role;

select * from finish();
rollback;
