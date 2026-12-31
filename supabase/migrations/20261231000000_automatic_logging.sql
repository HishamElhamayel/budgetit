-- budgetit — purchases that log themselves, and expenses that repeat.
--
-- An iPhone Shortcuts automation posts each purchase to `log_purchase`, either
-- the bank's text message or the details of an Apple Pay payment. A purchase
-- from a merchant the user has filed before becomes an expense on the spot; one
-- we have never seen, or that looks wrong, waits in `captured_purchases` for a
-- single tap.
--
-- This is a database function rather than an Edge Function so that there is
-- nothing to deploy beyond this file: PostgREST already serves it at
-- /rest/v1/rpc/log_purchase.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

-- The credential that lives inside the user's shortcut. It can add a purchase
-- and do nothing else, which is why it exists: the alternative is pasting an
-- account session into a shortcut, where it could read everything.
--
-- Only the hash is kept. The key is shown once, when it is made, and a lost one
-- is replaced rather than recovered. A plain sha256 is enough because the key is
-- 244 random bits, not something a person chose.
create table public.logging_keys (
  user_id uuid primary key references auth.users (id) on delete cascade,
  key_hash text not null unique,
  -- "Today" has to be the user's today. The database runs in UTC, and a dinner
  -- paid for at 11pm in Cairo belongs to that evening, not to the next day.
  time_zone text not null default 'UTC',
  created_at timestamptz not null default now(),
  -- What the last call did, so someone setting the shortcut up can see whether
  -- it is reaching us and why a message was skipped.
  last_used_at timestamptz,
  last_result text
);

create table public.captured_purchases (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  source text not null check (source in ('message', 'apple_pay')),
  -- Null when nothing readable was found. The review screen asks for it.
  amount_minor bigint,
  merchant text,
  -- Null when the text named no currency, or named one ambiguously ("$").
  currency_code text,
  -- Kept only while the purchase waits for review, so the user can see what the
  -- app could not read. Cleared the moment it is filed or dismissed: a bank text
  -- carries a balance and card digits that nothing here needs afterwards.
  raw_text text,
  spent_on date not null,
  status text not null default 'pending' check (status in ('pending', 'filed', 'dismissed')),
  -- Why it needs a person: new_merchant, unreadable, other_currency, maybe_duplicate.
  reason text,
  auto_filed boolean not null default false,
  expense_id uuid references public.expenses (id) on delete set null,
  -- Hash of the input, for spotting the same message delivered twice.
  fingerprint text not null,
  -- Set once the *other* source has reported the same payment, so that two
  -- identical coffees each pair off with their own echo.
  echoed boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint captured_purchases_amount_range check (
    amount_minor is null or (amount_minor > 0 and amount_minor <= 1000000000000000)
  ),
  constraint captured_purchases_merchant_length check (char_length(merchant) <= 200),
  constraint captured_purchases_raw_length check (char_length(raw_text) <= 2000)
);

create index idx_captured_purchases_user
  on public.captured_purchases (user_id, status, created_at desc);
create index idx_captured_purchases_expense
  on public.captured_purchases (expense_id);

-- What was learned from the last time a merchant was filed.
create table public.merchant_rules (
  user_id uuid not null references auth.users (id) on delete cascade,
  -- The merchant with its branch numbers and punctuation taken off. See
  -- `merchant_key`.
  merchant text not null check (char_length(merchant) between 1 and 200),
  budget_id uuid not null,
  category_id uuid,
  updated_at timestamptz not null default now(),
  primary key (user_id, merchant),
  constraint merchant_rules_budget_id_fkey
    foreign key (budget_id, user_id) references public.budgets (id, user_id) on delete cascade,
  constraint merchant_rules_category_id_fkey
    foreign key (category_id, user_id) references public.categories (id, user_id) on delete cascade
);

create table public.recurring_expenses (
  id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  budget_id uuid not null,
  category_id uuid,
  amount_minor bigint not null,
  description text,
  cycle text not null default 'monthly' check (cycle in ('weekly', 'monthly')),
  -- The day of the month it was set up for. Kept apart from `next_on` because a
  -- bill on the 31st lands on 28 February, and has to find its way back to the
  -- 31st in March.
  anchor_day integer not null check (anchor_day between 1 and 31),
  next_on date not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint recurring_expenses_amount_range check (
    amount_minor > 0 and amount_minor <= 1000000000000000
  ),
  constraint recurring_expenses_description_length check (char_length(description) <= 500),
  constraint recurring_expenses_budget_id_fkey
    foreign key (budget_id, user_id) references public.budgets (id, user_id),
  constraint recurring_expenses_category_id_fkey
    foreign key (category_id, user_id) references public.categories (id, user_id)
);

create index idx_recurring_expenses_user on public.recurring_expenses (user_id, next_on);

-- ---------------------------------------------------------------------------
-- Row level security and grants
-- ---------------------------------------------------------------------------

alter table public.logging_keys enable row level security;
alter table public.captured_purchases enable row level security;
alter table public.merchant_rules enable row level security;
alter table public.recurring_expenses enable row level security;

create policy "Users see and revoke their own logging key"
  on public.logging_keys for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "Users read and write their own captured purchases"
  on public.captured_purchases for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "Users read and write their own merchant rules"
  on public.merchant_rules for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy "Users read and write their own recurring expenses"
  on public.recurring_expenses for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

-- Revoked first, because on a project where new tables are exposed by default
-- these would otherwise start out granted to everybody.
revoke all on public.logging_keys, public.captured_purchases,
  public.merchant_rules, public.recurring_expenses from anon, authenticated;

-- Everything but the hash, and no insert: keys are made by `create_logging_key`.
grant select (user_id, time_zone, created_at, last_used_at, last_result), delete
  on public.logging_keys to authenticated;
grant select, insert, update, delete on public.captured_purchases to authenticated;
grant select, insert, update, delete on public.merchant_rules to authenticated;
grant select, insert, update, delete on public.recurring_expenses to authenticated;

-- ---------------------------------------------------------------------------
-- Reading a purchase out of text
-- ---------------------------------------------------------------------------

-- Arabic-Indic and Persian digits, and the Arabic separators, to ASCII. Also
-- turns the non-breaking spaces currency formatters emit into plain ones.
create function public.plain_digits(input text)
returns text
language sql
immutable
set search_path = ''
as $$
  select translate(
    input,
    '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹٫٬' || chr(160) || chr(8239)
      -- Invisible direction marks, which Arabic texts put around Latin names and
      -- numbers. Nothing stands for these below, so translate() removes them.
      || chr(8206) || chr(8207) || chr(1564)
      || chr(8234) || chr(8235) || chr(8236) || chr(8237) || chr(8238)
      || chr(8294) || chr(8295) || chr(8296) || chr(8297) || chr(8203) || chr(65279),
    '01234567890123456789.,  '
  );
$$;

-- "1,234.50", "1.234,50", "12,50" and "45" to minor units. Null if unreadable.
--
-- The scale is always hundredths, whatever the currency — see src/lib/money.ts.
create function public.parse_amount(input text, currency text default null)
returns bigint
language plpgsql
immutable
set search_path = ''
as $$
declare
  digits text := regexp_replace(public.plain_digits(coalesce(input, '')), '[^0-9.,]', '', 'g');
  whole text;
  fraction text := '';
  tail text;
  amount numeric;
begin
  -- "LE. 45.00." leaves separators hanging off both ends.
  digits := btrim(digits, '.,');
  if digits = '' then return null; end if;

  -- The last separator is the decimal point when one or two digits follow it.
  -- Three digits after it is a thousands group, except in the dinars and rials
  -- that really are written with three.
  tail := substring(digits from '[.,]([0-9]+)$');
  if tail is not null and (
    length(tail) <= 2
    or (length(tail) = 3 and upper(currency) in ('KWD', 'BHD', 'OMR', 'JOD', 'TND', 'LYD', 'IQD'))
  ) then
    fraction := tail;
    whole := left(digits, length(digits) - length(tail) - 1);
  else
    whole := digits;
  end if;

  whole := regexp_replace(whole, '[.,]', '', 'g');
  if length(whole) > 13 then return null; end if;

  amount := (coalesce(nullif(whole, ''), '0') || '.' || coalesce(nullif(fraction, ''), '0'))::numeric;
  if amount <= 0 then return null; end if;
  return greatest(1, round(amount * 100))::bigint;
end;
$$;

-- The ISO code a currency mark stands for. "$" is deliberately absent: twenty
-- countries use it, and guessing would flag every purchase in nineteen of them.
create function public.currency_from_mark(mark text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when upper(btrim(mark, ' .')) ~ '^[A-Z]{3}$' then upper(btrim(mark, ' .'))
    when upper(replace(btrim(mark, ' .'), '.', '')) in ('LE', 'L E', 'E£') then 'EGP'
    when btrim(mark, ' .') in ('ج.م', 'جم', 'جنيه') then 'EGP'
    when upper(btrim(mark, ' .')) = 'SR' then 'SAR'
    when btrim(mark, ' .') in ('ر.س', 'رس', 'ريال') then 'SAR'
    when btrim(mark, ' .') in ('د.إ', 'درهم') then 'AED'
    when btrim(mark, ' .') in ('د.ك') then 'KWD'
    when mark like '%€%' then 'EUR'
    when mark like '%£%' then 'GBP'
    when mark like '%₹%' or upper(btrim(mark, ' .')) = 'RS' then 'INR'
    else null
  end;
$$;

-- Pull the amount, currency and merchant out of a bank's text message.
--
-- Every bank words these differently, so this looks for the two things they
-- share: an amount written next to a currency, and a merchant introduced by
-- "at" or its like. What it can't find comes back null, and the purchase goes to
-- review instead of being guessed at.
create function public.parse_purchase_text(
  message text,
  out amount_minor bigint,
  out currency_code text,
  out merchant text
)
language plpgsql
immutable
set search_path = ''
as $$
declare
  body text := public.plain_digits(message);
  -- A currency code or mark. The bare three-letter form is a list rather than
  -- [A-Z]{3}, or "THE 5" would be an amount in a currency called THE.
  mark constant text := '(?:EGP|SAR|AED|KWD|QAR|BHD|OMR|JOD|LBP|MAD|TND|DZD|LYD|IQD|TRY|USD|EUR|GBP|CAD|AUD|NZD|INR|PKR|CHF|JPY|CNY|SEK|NOK|DKK|PLN|ZAR|NGN|KES|SGD|HKD|MYR|THB|PHP|IDR|BRL|MXN|L\.?E\.?|SR|Rs\.?|E£|ج\.?م\.?|جنيه|ر\.?س\.?|ريال|د\.إ\.?|درهم|د\.ك\.?|[$€£₹])';
  number constant text := '[0-9][0-9.,]*';
  found text[];
  before text;
  position_of integer;
begin
  -- Each amount in turn, skipping the ones that are a balance or a limit. Those
  -- sit in the same message, right beside the number that matters.
  for found in
    select m from regexp_matches(
      body,
      -- Group 1 is the whole match, so it can be found again in the text.
      '((' || mark || ')\s*(' || number || ')|(' || number || ')\s*(' || mark || ')(?![[:alpha:]]))',
      'gi'
    ) as m
  loop
    position_of := strpos(body, found[1]);
    before := right(left(body, position_of - 1), 32);
    if before ~* '(balance|\mbal\M|available|\mavl\M|limit|رصيد|المتاح|المتبقي|الحد)[^0-9]*$' then
      continue;
    end if;
    currency_code := public.currency_from_mark(coalesce(found[2], found[5]));
    amount_minor := public.parse_amount(coalesce(found[3], found[4]), currency_code);
    exit when amount_minor is not null;
  end loop;

  -- "at STARBUCKS CAIRO on 12/03", "Merchant: UBER", "لدى كارفور". Everything
  -- after the introduction, cut where the message changes subject. Two steps
  -- because Postgres gives a whole pattern one greediness, so a single regex
  -- can't both start early and stop early.
  merchant := substring(
    body from '(?i)(?:\mmerchant\M\s*:?|\mat\M\s*:?|@|لدى|عند|من متجر|\sفي)\s*:?\s*([[:alnum:]][^\n\r]*)'
  );
  merchant := regexp_replace(
    coalesce(merchant, ''),
    '(\.\s|\.$|,|;|\s-\s|\s\(|\s(on|using|with|via|from|for|dated?|avl|available|balance|bal|card|ref|is|has|was|your)\M|بتاريخ|\sيوم|الرصيد|رصيد|بطاقة|\sفي\s*[0-9]|[0-9]{1,4}[-/][0-9]{1,2}[-/]).*$',
    '', 'i'
  );
  merchant := nullif(btrim(left(regexp_replace(merchant, '\s+', ' ', 'g'), 80), ' *#-:.'), '');

  -- "at 14:32" is a time, not a shop.
  if merchant ~ '^[0-9: ]+(am|pm|AM|PM)?$' then merchant := null; end if;
end;
$$;

-- "STARBUCKS #4432, CAIRO" and "Starbucks 118 Cairo" are the same shop.
create function public.merchant_key(merchant text)
returns text
language sql
immutable
set search_path = ''
as $$
  select nullif(
    btrim(regexp_replace(
      regexp_replace(lower(coalesce(merchant, '')), '[^[:alpha:]]+', ' ', 'g'),
      '\s+', ' ', 'g'
    )),
    ''
  );
$$;

-- ---------------------------------------------------------------------------
-- The key
-- ---------------------------------------------------------------------------

-- Make a key, replacing any there was. Definer, because the table refuses direct
-- inserts; it acts only on the caller's own row.
create function public.create_logging_key(zone text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller uuid := (select auth.uid());
  secret text := 'bk_' || replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
begin
  if caller is null then
    raise exception 'create_logging_key requires an authenticated user';
  end if;
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = zone) then
    zone := 'UTC';
  end if;

  insert into public.logging_keys (user_id, key_hash, time_zone)
  values (caller, encode(sha256(convert_to(secret, 'UTF8')), 'hex'), zone)
  on conflict (user_id) do update
    set key_hash = excluded.key_hash,
        time_zone = excluded.time_zone,
        created_at = now(),
        last_used_at = null,
        last_result = null;

  return secret;
end;
$$;

-- ---------------------------------------------------------------------------
-- Receiving a purchase
-- ---------------------------------------------------------------------------

-- Called by the shortcut, with no session: `secret` is the whole credential.
--
-- Definer, since the caller is `anon` and can see no table at all. Everything it
-- touches is scoped to the owner of the key, and what it returns is one word
-- about the message just sent, never anything already stored.
create function public.log_purchase(
  secret text,
  kind text,
  message text default null,
  amount text default null,
  merchant text default null
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  owner uuid;
  zone text;
  outcome text;
  body text := left(coalesce(message, ''), 2000);
  print text;
  found_amount bigint;
  found_currency text;
  found_merchant text;
  home_currency text;
  day date;
  why text;
  rule record;
  twin uuid;
  purchase uuid;
  expense uuid;
begin
  select key.user_id, key.time_zone into owner, zone
    from public.logging_keys as key
   where key.key_hash = encode(sha256(convert_to(coalesce(secret, ''), 'UTF8')), 'hex')
   -- Holds the row for the length of the call, so two deliveries arriving at
   -- once are handled one after the other and the duplicate checks can see.
     for update;

  if owner is null then
    raise exception 'That logging key is not valid. Make a new one in budgetit.'
      using errcode = '28000';
  end if;
  if kind is null or kind not in ('message', 'apple_pay') then
    raise exception 'kind must be message or apple_pay' using errcode = '22023';
  end if;

  <<work>>
  begin
    -- A lost key should not be able to fill the table.
    if (select count(*) from public.captured_purchases as p
         where p.user_id = owner and p.created_at > now() - interval '1 day') >= 200 then
      outcome := 'too_many';
      exit work;
    end if;

    if kind = 'message' then
      if btrim(body) = '' then
        outcome := 'empty';
        exit work;
      end if;
      -- A login code often names the amount and shop it is for. It is not the
      -- purchase, which gets a message of its own, and it must not be stored.
      if body ~* '(\motp\M|one[- ]?time|verification code|passcode|security code|رمز|كلمة المرور|كود)' then
        outcome := 'ignored_code';
        exit work;
      end if;
      if body ~* '(declined|rejected|unsuccessful|\mfailed\M|insufficient|not approved|مرفوض|رفض|لم تتم)' then
        outcome := 'ignored_declined';
        exit work;
      end if;
      if body ~* '(\mcredited\M|refund|revers(ed|al)|deposit|\msalary\M|received|cashback|استرداد|إيداع|ايداع|راتب|إضافة|اضافة)' then
        outcome := 'ignored_incoming';
        exit work;
      end if;

      select parsed.amount_minor, parsed.currency_code, parsed.merchant
        into found_amount, found_currency, found_merchant
        from public.parse_purchase_text(body) as parsed;
    else
      found_currency := public.currency_from_mark(
        regexp_replace(public.plain_digits(coalesce(amount, '')), '[0-9,]|\.(?=[0-9])', '', 'g')
      );
      found_amount := public.parse_amount(amount, found_currency);
      found_merchant := nullif(btrim(left(coalesce(merchant, ''), 200)), '');
      -- Shortcuts sometimes hands over nothing at all.
      if found_amount is null and found_merchant is null then
        outcome := 'empty';
        exit work;
      end if;
    end if;

    found_merchant := left(found_merchant, 200);
    print := encode(sha256(convert_to(
      kind || '|' || case when kind = 'message' then body
        else coalesce(amount, '') || '|' || coalesce(merchant, '') end,
      'UTF8')), 'hex');

    -- The same delivery twice. A bank text names its time or balance, so an
    -- identical one is a repeat; an identical tap could be a second coffee, so
    -- that window is only as long as a retry takes.
    if exists (
      select 1 from public.captured_purchases as p
       where p.user_id = owner and p.fingerprint = print
         and p.created_at > now() - case when kind = 'message'
               then interval '10 minutes' else interval '45 seconds' end
    ) then
      outcome := 'duplicate';
      exit work;
    end if;

    -- The same payment, reported by the other route. People can run both.
    if found_amount is not null then
      select p.id into twin
        from public.captured_purchases as p
       where p.user_id = owner and p.source <> kind and not p.echoed
         and p.amount_minor = found_amount
         and p.created_at > now() - interval '10 minutes'
       order by p.created_at
       limit 1;
      if twin is not null then
        update public.captured_purchases set echoed = true, updated_at = now() where id = twin;
        outcome := 'duplicate';
        exit work;
      end if;
    end if;

    day := (now() at time zone zone)::date;
    home_currency := coalesce(
      (select value from public.preferences where user_id = owner and key = 'currencyCode'), 'USD');

    if found_amount is null then
      why := 'unreadable';
    elsif found_currency is not null and found_currency <> home_currency then
      why := 'other_currency';
    elsif exists (
      -- Already typed in by hand, or posted by a recurring expense.
      select 1 from public.expenses as e
       where e.user_id = owner and e.deleted_at is null
         and e.spent_on = day and e.amount_minor = found_amount
         and not exists (select 1 from public.captured_purchases as p where p.expense_id = e.id)
    ) then
      why := 'maybe_duplicate';
    else
      select r.budget_id, r.category_id into rule
        from public.merchant_rules as r
        join public.budgets as b on b.id = r.budget_id and b.deleted_at is null
        left join public.categories as c on c.id = r.category_id
       where r.user_id = owner
         and r.merchant = public.merchant_key(found_merchant)
         and (r.category_id is null or c.deleted_at is null);
      if not found then why := 'new_merchant'; end if;
    end if;

    purchase := gen_random_uuid();
    if why is null then
      expense := gen_random_uuid();
      insert into public.expenses
        (id, user_id, budget_id, category_id, amount_minor, description, spent_on)
      values (expense, owner, rule.budget_id, rule.category_id, found_amount, found_merchant, day);
      outcome := 'filed';
    else
      outcome := 'needs_review';
    end if;

    insert into public.captured_purchases
      (id, user_id, source, amount_minor, merchant, currency_code, raw_text, spent_on,
       status, reason, auto_filed, expense_id, fingerprint)
    values
      (purchase, owner, kind, found_amount, found_merchant, found_currency,
       case when why is not null and kind = 'message' then body end, day,
       case when why is null then 'filed' else 'pending' end, why, why is null, expense, print);
  end work;

  update public.logging_keys
     set last_used_at = now(), last_result = outcome
   where user_id = owner;
  return outcome;
end;
$$;

-- ---------------------------------------------------------------------------
-- Reviewing
-- ---------------------------------------------------------------------------

-- Turn a waiting purchase into an expense, and remember the answer. One
-- transaction, so a dropped connection can't file it twice or lose the lesson.
create function public.file_purchase(
  purchase uuid,
  expense uuid,
  budget uuid,
  category uuid,
  amount_minor bigint,
  description text,
  spent_on date
)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  caller uuid := (select auth.uid());
  shop text;
begin
  update public.captured_purchases as p
     set status = 'filed', expense_id = null, raw_text = null, reason = null,
         amount_minor = file_purchase.amount_minor,
         merchant = coalesce(p.merchant, left(nullif(btrim(file_purchase.description), ''), 200)),
         updated_at = now()
   where p.id = purchase and p.user_id = caller and p.status = 'pending'
  returning public.merchant_key(p.merchant) into shop;
  -- Already filed, from another tab or by a double tap. Nothing left to do.
  if not found then return; end if;

  insert into public.expenses
    (id, user_id, budget_id, category_id, amount_minor, description, spent_on)
  values (expense, caller, budget, category, file_purchase.amount_minor,
          nullif(btrim(file_purchase.description), ''), file_purchase.spent_on);
  update public.captured_purchases set expense_id = expense where id = purchase;

  if shop is not null then
    insert into public.merchant_rules (user_id, merchant, budget_id, category_id)
    values (caller, shop, budget, category)
    on conflict (user_id, merchant) do update
      set budget_id = excluded.budget_id,
          category_id = excluded.category_id,
          updated_at = now();
  end if;
end;
$$;

-- Undo for the above. The rule goes too: it was learned from the tap being
-- taken back.
create function public.unfile_purchase(purchase uuid)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  filed uuid;
  shop text;
begin
  select p.expense_id, public.merchant_key(p.merchant) into filed, shop
    from public.captured_purchases as p
   where p.id = purchase and p.user_id = (select auth.uid()) and p.status = 'filed'
     for update;
  if not found then return; end if;

  update public.expenses set deleted_at = now(), updated_at = now() where id = filed;
  delete from public.merchant_rules
   where user_id = (select auth.uid()) and merchant = shop;
  update public.captured_purchases
     set status = 'pending', expense_id = null, auto_filed = false,
         reason = 'new_merchant', updated_at = now()
   where id = purchase;
end;
$$;

-- Correcting an expense corrects the merchant. Without this, fixing the category
-- on a purchase that filed itself would fix that one and get the next one wrong.
create function public.learn_from_edit()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if new.budget_id is distinct from old.budget_id
     or new.category_id is distinct from old.category_id then
    update public.merchant_rules as r
       set budget_id = new.budget_id, category_id = new.category_id, updated_at = now()
      from public.captured_purchases as p
     where p.expense_id = new.id
       and r.user_id = new.user_id
       and r.merchant = public.merchant_key(p.merchant);
  end if;
  return null;
end;
$$;

create trigger expenses_learn_from_edit
  after update of budget_id, category_id on public.expenses
  for each row execute function public.learn_from_edit();

-- ---------------------------------------------------------------------------
-- Recurring expenses
-- ---------------------------------------------------------------------------

-- Log everything that has come due. Called when the app opens, so there is no
-- scheduler to run: a bill nobody has looked at yet has nobody to mislead.
--
-- `local_day` is the device's date, for the reason `logging_keys.time_zone`
-- exists. It is held to within a day of the server's so that a phone with a
-- wrong clock can't log next year's rent.
create function public.post_due_recurring(local_day date)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  caller uuid := (select auth.uid());
  until date := least(local_day, current_date + 1);
  item record;
  due date;
  posted integer := 0;
  month_start date;
begin
  for item in
    select r.* from public.recurring_expenses as r
      join public.budgets as b on b.id = r.budget_id and b.deleted_at is null
     where r.user_id = caller and r.deleted_at is null and r.next_on <= until
     -- Two devices opening together: the second waits, then finds it done.
       for update of r
  loop
    due := item.next_on;
    while due <= until and posted < 200 loop
      insert into public.expenses
        (id, user_id, budget_id, category_id, amount_minor, description, spent_on)
      values (gen_random_uuid(), caller, item.budget_id, item.category_id,
              item.amount_minor, item.description, due);
      posted := posted + 1;

      if item.cycle = 'weekly' then
        due := due + 7;
      else
        month_start := (date_trunc('month', due) + interval '1 month')::date;
        due := least(
          month_start + (item.anchor_day - 1),
          (month_start + interval '1 month' - interval '1 day')::date
        );
      end if;
    end loop;

    update public.recurring_expenses
       set next_on = due, updated_at = now()
     where id = item.id;
  end loop;
  return posted;
end;
$$;

-- ---------------------------------------------------------------------------
-- Reset
-- ---------------------------------------------------------------------------

-- Same body as the savings_goals version, plus the tables above. The logging key
-- goes as well: a reset account shouldn't start filling up again on its own.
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

-- ---------------------------------------------------------------------------
-- Function grants
-- ---------------------------------------------------------------------------
--
-- Functions are executable by everyone unless told otherwise, so each is closed
-- first and opened only to the role that calls it. `log_purchase` is the one
-- thing a signed-out caller can reach.

revoke execute on function
  public.create_logging_key(text),
  public.log_purchase(text, text, text, text, text),
  public.file_purchase(uuid, uuid, uuid, uuid, bigint, text, date),
  public.unfile_purchase(uuid),
  public.post_due_recurring(date),
  public.learn_from_edit(),
  public.parse_purchase_text(text),
  public.parse_amount(text, text),
  public.currency_from_mark(text),
  public.plain_digits(text),
  public.merchant_key(text)
from public, anon, authenticated;

grant execute on function public.log_purchase(text, text, text, text, text) to anon, authenticated;
grant execute on function public.create_logging_key(text) to authenticated;
grant execute on function public.file_purchase(uuid, uuid, uuid, uuid, bigint, text, date) to authenticated;
grant execute on function public.unfile_purchase(uuid) to authenticated;
grant execute on function public.post_due_recurring(date) to authenticated;
-- Used by the invoker functions above, which run as the signed-in user.
grant execute on function public.merchant_key(text) to authenticated;
