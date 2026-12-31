-- Some banks name the account straight after the shop: "لدى <shop> من الحساب
-- الجاري 1234". That put part of an account number in the shop's name.
--
-- The only change to parse_purchase_text() is that phrase, in the list of places
-- where the merchant's name ends.
create or replace function public.parse_purchase_text(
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
    '(\.\s|\.$|,|;|\s-\s|\s\(|\s(on|using|with|via|from|for|dated?|avl|available|balance|bal|card|ref|is|has|was|your)\M|بتاريخ|\sمن\s+(ال)?(حساب|بطاق)|\sيوم|الرصيد|رصيد|بطاقة|\sفي\s*[0-9]|[0-9]{1,4}[-/][0-9]{1,2}[-/]).*$',
    '', 'i'
  );
  merchant := nullif(btrim(left(regexp_replace(merchant, '\s+', ' ', 'g'), 80), ' *#-:.'), '');

  -- "at 14:32" is a time, not a shop.
  if merchant ~ '^[0-9: ]+(am|pm|AM|PM)?$' then merchant := null; end if;
end;
$$;
