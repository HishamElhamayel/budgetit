-- budgetit — let the user say what they actually have.
--
-- The balance is derived from everything ever logged, which is what makes a late
-- receipt correct every month after it. It is also why a few weeks of not
-- logging leaves it wrong for good, with no honest way to fix it: a made-up
-- income or expense would put the difference in the charts and the budgets.
--
-- So a balance can be *stated*. A row here means "on this day, at this moment, I
-- had this much", and the sum starts again from there.
--
-- **A statement, not a correction.** Storing the difference instead ("minus
-- 4,000") looks simpler and goes wrong as soon as a forgotten expense is added
-- to a day before it. The money counted in the user's hand was already without
-- that expense, so taking it off again would be taking it off twice.
--
-- Nothing in the past changes. Balances before the statement still come from
-- what was logged before it, and spending still counts towards its own budget
-- and month whichever side of the statement it is on.

create table public.balances (
  id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  amount_minor bigint not null,
  -- A local calendar day, as on `expenses.spent_on`. `created_at` orders it among
  -- that day's entries: lunch logged before it is already in the figure.
  set_on date not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,

  constraint balances_amount_range check (
    amount_minor >= 0 and amount_minor <= 1000000000000000
  )
);

create index balances_user_day_idx on public.balances (user_id, set_on, created_at)
  where deleted_at is null;

alter table public.balances enable row level security;
create policy "Users manage their own balances" on public.balances
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
grant select, insert, update, delete on public.balances to authenticated;

-- ---------------------------------------------------------------------------
-- The balance at a point in time
-- ---------------------------------------------------------------------------

-- What was available just before a moment on a day: the last balance stated by
-- then, plus everything since. `-infinity` as the moment means "as the day began".
--
-- `security invoker`, so the row policies limit it to the caller's own rows.
create function public.balance_before(until_day date, until_moment timestamptz)
returns bigint
language sql
stable
security invoker
set search_path = ''
as $$
  with stated as (
    select amount_minor, set_on, created_at
      from public.balances
     where deleted_at is null and (set_on, created_at) < (until_day, until_moment)
     order by set_on desc, created_at desc
     limit 1
  ),
  entries as (
    select received_on as day, created_at, amount_minor as effect
      from public.incomes where deleted_at is null
    union all
    select spent_on, created_at, -amount_minor
      from public.expenses where deleted_at is null
    union all
    select moved_on, created_at, case when direction = 'in' then -amount_minor else amount_minor end
      from public.goal_contributions where deleted_at is null
  )
  select (
    coalesce((select amount_minor from stated), 0)
    + coalesce((
        select sum(entry.effect)
          from entries as entry
         where (entry.day, entry.created_at) < (until_day, until_moment)
           and not exists (
             select 1 from stated
              where (entry.day, entry.created_at) <= (stated.set_on, stated.created_at)
           )
      ), 0)
  )::bigint;
$$;

-- `month_flow` learns about them. Dropped and recreated because its columns
-- change. In, out and saved are what they were; the opening balance starts from
-- the last statement, and `adjusted_minor` is whatever statements inside the
-- period moved the balance by, so that the figures still add up:
--
--   available = opening + in - out - saved + adjusted
--
-- The last statement's day and moment come back too, so the app can tell which
-- expenses it hasn't sent yet are already in the figure.
drop function public.month_flow(date, date);

create function public.month_flow(from_day date, to_day date)
returns table (
  opening_minor bigint,
  in_minor bigint,
  out_minor bigint,
  saved_minor bigint,
  adjusted_minor bigint,
  stated_on date,
  stated_at timestamptz
)
language sql
stable
security invoker
set search_path = ''
as $$
  with flow as (
    select
      public.balance_before(from_day, '-infinity') as opening,
      public.balance_before(to_day + 1, '-infinity') as closing,
      (select coalesce(sum(amount_minor), 0) from public.incomes
        where deleted_at is null and received_on between from_day and to_day)::bigint as income,
      (select coalesce(sum(amount_minor), 0) from public.expenses
        where deleted_at is null and spent_on between from_day and to_day)::bigint as spent,
      -- Net *into* goals: negative when more came back out than went in.
      (select coalesce(sum(case when direction = 'in' then amount_minor else -amount_minor end), 0)
         from public.goal_contributions
        where deleted_at is null and moved_on between from_day and to_day)::bigint as saved
  )
  select
    opening, income, spent, saved,
    closing - (opening + income - spent - saved),
    stated.set_on, stated.created_at
  from flow
  left join lateral (
    select set_on, created_at from public.balances
     where deleted_at is null and set_on <= to_day
     order by set_on desc, created_at desc
     limit 1
  ) as stated on true;
$$;

-- For Activity: each statement in a range, and how far it moved the balance.
create function public.list_balances(from_day date, to_day date)
returns table (
  id uuid,
  amount_minor bigint,
  change_minor bigint,
  set_on date,
  created_at timestamptz
)
language sql
stable
security invoker
set search_path = ''
as $$
  select b.id, b.amount_minor,
         b.amount_minor - public.balance_before(b.set_on, b.created_at),
         b.set_on, b.created_at
    from public.balances as b
   where b.deleted_at is null and b.set_on between from_day and to_day
   order by b.set_on desc, b.created_at desc;
$$;

revoke execute on function
  public.balance_before(date, timestamptz),
  public.month_flow(date, date),
  public.list_balances(date, date)
from public, anon;
grant execute on function
  public.balance_before(date, timestamptz),
  public.month_flow(date, date),
  public.list_balances(date, date)
to authenticated;

-- Same as before, plus the new table.
create or replace function public.reset_all_data()
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  caller uuid := (select auth.uid());
begin
  if caller is null then
    raise exception 'reset_all_data requires an authenticated user';
  end if;

  delete from public.balances where user_id = caller;
  delete from public.logging_keys where user_id = caller;
  delete from public.captured_purchases where user_id = caller;
  delete from public.merchant_rules where user_id = caller;
  delete from public.recurring_expenses where user_id = caller;
  delete from public.expenses where user_id = caller;
  delete from public.incomes where user_id = caller;
  delete from public.goal_contributions where user_id = caller;
  delete from public.budgets where user_id = caller;
  delete from public.goals where user_id = caller;
  delete from public.categories where user_id = caller;
  delete from public.preferences where user_id = caller;

  perform public.seed_default_categories(caller);
end;
$$;
