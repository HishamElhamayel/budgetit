/**
 * Supabase implementation of {@link Repository}.
 *
 * Swap-in replacement for the SQLite one: same interface, so no screen changed.
 * Three things are worth knowing before editing it.
 *
 * **Reads don't filter by user.** Row level security already restricts every
 * table to `auth.uid()`, and adding `.eq('user_id', userId)` on top would be a
 * second copy of the rule that can drift from the first. Writes *do* carry the
 * id, because a row has to be stamped with an owner to satisfy the policy's
 * `with check`.
 *
 * **Aggregates are computed here, not in Postgres.** PostgREST has no GROUP BY,
 * so the choices are a hand-written RPC per rollup or summing the rows in JS.
 * This takes the second, matching the deliberate brute force in `store.tsx`:
 * a year of daily logging is a few thousand rows, and one round trip that
 * over-fetches beats six that each need their filter logic kept in sync with
 * `expenseFilter`. If profiling ever says otherwise, these are the functions to
 * move server-side — the interface won't change.
 *
 * The exception is `monthFlow`, whose opening balance spans all history rather
 * than one bounded month. That is the one range big enough to meet PostgREST's
 * row cap, where over-fetching stops being merely wasteful and starts being
 * wrong, so it sums in Postgres via the `month_flow` RPC.
 *
 * **Soft deletes stay soft.** Every read filters `deleted_at IS NULL`, and
 * `delete*` writes a tombstone, so another device can learn a row went away
 * rather than silently resurrecting it.
 */

import type { PostgrestError, SupabaseClient } from '@supabase/supabase-js';

import type {
  BudgetInput,
  CategoryInput,
  ContributionInput,
  ContributionQuery,
  DaySummary,
  ExpenseInput,
  ExpenseQuery,
  GoalInput,
  IncomeInput,
  IncomeQuery,
  NewExpense,
  ProfileInput,
  RecurringInput,
  Repository,
} from '@/data/repository';
import { DefaultGoalIcon } from '@/constants/icons';
import { newId, nowIso } from '@/db/ids';
import type {
  BalanceStatement,
  Budget,
  BudgetCycle,
  BudgetProgress,
  CapturedPurchase,
  Category,
  CategoryTotal,
  ContributionDetail,
  ContributionDirection,
  ExpenseDetail,
  Goal,
  GoalContribution,
  GoalProgress,
  HistoryEntry,
  Income,
  IncomeDetail,
  LoggingKey,
  MonthFlow,
  Preferences,
  Profile,
  PurchaseReason,
  RecurringExpense,
} from '@/db/types';
import { OfflineError } from '@/lib/connection';
import { clampPeriodStartDay, cycleRange, daysBetween, DefaultPeriodStartDay, today } from '@/lib/date';

const DEFAULT_PREFERENCES: Preferences = {
  reminderEnabled: false,
  reminderMinuteOfDay: 20 * 60, // 8:00pm — after most spending, before bed.
  onboardingCompletedAt: null,
  currencyCode: 'USD',
  periodStartDay: DefaultPeriodStartDay,
};

/** Default cap on list reads, matching the SQLite repository. */
const DEFAULT_LIMIT = 500;

/** How far back guesses look. Months of daily logging, in one small read. */
const HISTORY_LIMIT = 300;

// ---------------------------------------------------------------------------
// Row shapes
// ---------------------------------------------------------------------------

/** An embedded budget, as returned by the `budget:budgets(...)` select. */
interface BudgetEmbed {
  name: string;
  color_slot: number;
}

interface CategoryEmbed {
  name: string;
  icon: string;
  color_slot: number;
}

interface BudgetRow {
  id: string;
  user_id: string;
  name: string;
  limit_minor: number | string | null;
  cycle: string;
  /** Optional: absent entirely until the reset_day migration is applied. */
  reset_day?: number | null;
  color_slot: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface CategoryRow {
  id: string;
  user_id: string;
  name: string;
  icon: string;
  color_slot: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface ExpenseRow {
  id: string;
  user_id: string;
  budget_id: string;
  category_id: string | null;
  amount_minor: number | string;
  description: string | null;
  spent_on: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface ExpenseDetailRow extends ExpenseRow {
  budget: BudgetEmbed | null;
  category: CategoryEmbed | null;
}

interface IncomeRow {
  id: string;
  user_id: string;
  budget_id: string | null;
  amount_minor: number | string;
  source: string | null;
  received_on: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface IncomeDetailRow extends IncomeRow {
  budget: BudgetEmbed | null;
}

interface GoalRow {
  id: string;
  user_id: string;
  name: string;
  target_minor: number | string | null;
  target_day: string | null;
  icon: string;
  color_slot: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

/** An embedded goal, as returned by the `goal:goals(...)` select. */
interface GoalEmbed {
  name: string;
  icon: string;
  color_slot: number;
}

interface ContributionRow {
  id: string;
  user_id: string;
  goal_id: string;
  amount_minor: number | string;
  direction: string;
  note: string | null;
  moved_on: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface ContributionDetailRow extends ContributionRow {
  goal: GoalEmbed | null;
}

interface PurchaseRow {
  id: string;
  amount_minor: number | string | null;
  merchant: string | null;
  currency_code: string | null;
  raw_text: string | null;
  spent_on: string;
  reason: string | null;
  created_at: string;
}

interface RecurringRow {
  id: string;
  budget_id: string;
  category_id: string | null;
  amount_minor: number | string;
  description: string | null;
  cycle: string;
  next_on: string;
}

/** The one row returned by the `month_flow` RPC. */
interface BalanceRow {
  id: string;
  amount_minor: number | string;
  change_minor: number | string;
  set_on: string;
  created_at: string;
}

interface MonthFlowRow {
  adjusted_minor: number | string;
  stated_on: string | null;
  stated_at: string | null;
  opening_minor: number | string;
  in_minor: number | string;
  out_minor: number | string;
  /**
   * Optional: absent until the savings_goals migration replaces the function.
   * Coerced to 0 by {@link minor} rather than trusted, so a client running
   * ahead of its database reports "nothing set aside" instead of `NaN`.
   */
  saved_minor?: number | string;
}

interface ProfileRow {
  user_id: string;
  full_name: string | null;
  country_code: string | null;
  created_at: string;
  updated_at: string;
}

// Embeds are aliased so the mapped shape reads like the domain object rather
// than like a join. The relationship is unambiguous — one foreign key from each
// side — so PostgREST needs no explicit constraint hint.
const EXPENSE_DETAIL_SELECT =
  '*, budget:budgets(name, color_slot), category:categories(name, icon, color_slot)';

const INCOME_DETAIL_SELECT = '*, budget:budgets(name, color_slot)';

const CONTRIBUTION_DETAIL_SELECT = '*, goal:goals(name, icon, color_slot)';

// The donut needs the category's display fields alongside each amount, but none
// of the expense's own columns beyond the grouping key.
const CATEGORY_TOTAL_SELECT =
  'category_id, amount_minor, category:categories(name, icon, color_slot)';

/**
 * Money arrives as a JSON number from `bigint` columns on most deployments and
 * as a string on some, depending on how PostgREST is configured to protect
 * against precision loss. Coercing once here means the rest of the app never
 * has to care which.
 */
function minor(value: number | string | null | undefined): number {
  if (value === null || value === undefined) return 0;
  return typeof value === 'number' ? value : Number(value);
}

function nullableMinor(value: number | string | null | undefined): number | null {
  return value === null || value === undefined ? null : minor(value);
}

function toProfile(row: ProfileRow): Profile {
  return {
    userId: row.user_id,
    fullName: row.full_name,
    countryCode: row.country_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Free text on its way to a nullable column.
 *
 * A field the user emptied arrives as `''`, and storing that would make "has no
 * name" and "is called nothing" two different states that render identically.
 * Collapsing to null here means every reader can ask one question.
 */
function textOrNull(value: string | null): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function toBudget(row: BudgetRow): Budget {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    limitMinor: nullableMinor(row.limit_minor),
    cycle: row.cycle as BudgetCycle,
    // Coerced rather than passed through: a client running against a database
    // that hasn't had the reset_day migration applied gets rows with no such
    // key at all, and `undefined` slips past the `=== null` checks that decide
    // whether a budget follows the app-wide period.
    resetDay: row.reset_day ?? null,
    colorSlot: row.color_slot,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function toCategory(row: CategoryRow): Category {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    icon: row.icon,
    colorSlot: row.color_slot,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function toExpenseDetail(row: ExpenseDetailRow): ExpenseDetail {
  return {
    id: row.id,
    userId: row.user_id,
    budgetId: row.budget_id,
    categoryId: row.category_id,
    amountMinor: minor(row.amount_minor),
    description: row.description,
    spentOn: row.spent_on,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    // The budget is NOT NULL and foreign-keyed, so the embed is only ever
    // absent if the select was changed. Falling back beats crashing a list.
    budgetName: row.budget?.name ?? '',
    budgetColorSlot: row.budget?.color_slot ?? 0,
    categoryName: row.category?.name ?? null,
    categoryIcon: row.category?.icon ?? null,
    categoryColorSlot: row.category?.color_slot ?? null,
  };
}

function toIncomeDetail(row: IncomeDetailRow): IncomeDetail {
  return {
    id: row.id,
    userId: row.user_id,
    budgetId: row.budget_id,
    amountMinor: minor(row.amount_minor),
    source: row.source,
    receivedOn: row.received_on,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    budgetName: row.budget?.name ?? null,
    budgetColorSlot: row.budget?.color_slot ?? null,
  };
}

function toGoal(row: GoalRow): Goal {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    targetMinor: nullableMinor(row.target_minor),
    targetDay: row.target_day,
    icon: row.icon,
    colorSlot: row.color_slot,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function toContribution(row: ContributionRow): GoalContribution {
  return {
    id: row.id,
    userId: row.user_id,
    goalId: row.goal_id,
    amountMinor: minor(row.amount_minor),
    // Narrowed rather than validated: the column carries a check constraint, so
    // anything else came back from a database this build doesn't match.
    direction: row.direction as ContributionDirection,
    note: row.note,
    movedOn: row.moved_on,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function toContributionDetail(row: ContributionDetailRow): ContributionDetail {
  return {
    ...toContribution(row),
    // The goal is NOT NULL and foreign-keyed, so the embed is only ever absent
    // if the select was changed. Falling back beats crashing a list — the same
    // reasoning as `toExpenseDetail`.
    goalName: row.goal?.name ?? '',
    goalIcon: row.goal?.icon ?? DefaultGoalIcon,
    goalColorSlot: row.goal?.color_slot ?? 0,
  };
}

/**
 * Turn a PostgREST error into something worth showing a person.
 *
 * These messages reach the screen. `LoadErrorScreen` in src/app/_layout.tsx
 * renders `loadError.message` directly, which used to mean a user staring at
 * `new row for relation "budgets" violates check constraint
 * "budgets_name_length"` — a sentence naming a constraint, a relation and
 * nothing they can act on.
 *
 * The raw error is not discarded, it moves to `cause`, which is what the
 * `console.error` calls in store.tsx log. So the detail is still there for
 * whoever is debugging and gone from the place where it only confuses.
 *
 * The same shape as `describe` in data/auth.tsx, and for the same reason: only
 * the cases where the raw text is actively unhelpful get rewritten, and the
 * default stays deliberately vague rather than inventing a diagnosis.
 */
function describeDbError(error: PostgrestError): string {
  switch (error.code) {
    // A check constraint — a name or description past the length the column
    // holds, or an amount outside its range. See the input_bounds migration.
    case '23514':
      return 'That value is outside the range we can store. Try a shorter one.';
    case '23505':
      return 'That already exists.';
    // A foreign key: the budget or category being pointed at is gone, or
    // belongs to somebody else.
    case '23503':
      return "That refers to something that isn't there any more.";
    case '23502':
      return 'Something required was missing. Check the form and try again.';
    // RLS refused the row. Reachable in normal use when a session expires
    // mid-write, which is why it is worded as a session problem.
    case '42501':
      return 'You do not have access to that. Try signing in again.';
    case 'PGRST301':
      return 'Your session expired. Sign in again.';
    default:
      return 'Something went wrong reaching the server.';
  }
}

/**
 * Wrap a PostgREST error as a thrown one, with copy fit for a screen.
 *
 * Every throw site in this file goes through here so none of them can forget.
 */
function fail(error: PostgrestError): Error {
  // supabase-js reports a request that never arrived in the same shape as one
  // that was refused. The missing code is what gives it away.
  if (!error.code && /fetch|network|load failed|timed? ?out|abort/i.test(error.message)) {
    return new OfflineError("Couldn't reach the server. Check your connection.", { cause: error });
  }
  return new Error(describeDbError(error), { cause: error });
}

/**
 * Unwrap a PostgREST response, turning its error channel into a thrown one.
 *
 * `useQuery` already catches and logs, and every mutation path has a form
 * around it, so a rejected promise lands somewhere useful. Returning
 * `{ data, error }` all the way up would push that branch into every screen.
 */
function unwrap<T>(result: { data: T | null; error: PostgrestError | null }): T {
  if (result.error) throw fail(result.error);
  // A non-error response with no data only happens on `maybeSingle`, whose
  // callers here handle null themselves before reaching this.
  return result.data as T;
}

/**
 * Escape the wildcards in a `like` pattern so a search means what was typed.
 *
 * `%` and `_` are pattern syntax, so searching for "50%" currently matches
 * anything starting "50" and a search of "%_%_%_%" is a request for a lot of
 * backtracking over the caller's own rows. Neither is an injection — supabase-js
 * puts this value through URLSearchParams, which percent-encodes the characters
 * that would be needed to break out of the filter expression — they are just
 * wrong answers, and a needlessly expensive way to get them.
 *
 * Backslash first, or the escapes get escaped.
 */
function likeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function recurringColumns(input: RecurringInput) {
  return {
    budget_id: input.budgetId,
    category_id: input.categoryId,
    amount_minor: input.amountMinor,
    description: input.description,
    cycle: input.cycle,
    anchor_day: Number(input.nextOn.slice(8)),
    next_on: input.nextOn,
  };
}

export function createSupabaseRepository(client: SupabaseClient, userId: string): Repository {
  /**
   * Start an expense read with the shared filters already applied.
   *
   * Kept as one function for the same reason the SQLite version was: the list,
   * the donut and the trend line must agree on what counts as "in range", and
   * three copies of that is three chances to disagree.
   *
   * `select` is typed as plain `string` rather than a literal on purpose.
   * supabase-js parses select strings at the type level to derive the row
   * shape, and running an embedded select like EXPENSE_DETAIL_SELECT back
   * through that parser here tips it into "type instantiation is excessively
   * deep". Callers state the shape they expect with `.returns<T>()`, which is
   * where the row types above earn their keep.
   */
  function expenseQuery(select: string, query: ExpenseQuery) {
    let builder = client.from('expenses').select(select).is('deleted_at', null);

    if (query.from) builder = builder.gte('spent_on', query.from);
    if (query.to) builder = builder.lte('spent_on', query.to);
    if (query.budgetId) builder = builder.eq('budget_id', query.budgetId);
    if (query.categoryId) builder = builder.eq('category_id', query.categoryId);

    const search = query.search?.trim();
    if (search) builder = builder.ilike('description', `%${likeLiteral(search)}%`);

    return builder;
  }

  /** Next free `sort_order`, the equivalent of `MAX(sort_order) + 1`. */
  async function nextSortOrder(table: 'budgets' | 'categories' | 'goals'): Promise<number> {
    const { data, error } = await client
      .from(table)
      .select('sort_order')
      .is('deleted_at', null)
      .order('sort_order', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) throw fail(error);
    return data ? data.sort_order + 1 : 0;
  }

  /** Strip undefined keys from a patch and stamp `updated_at`. */
  function patch(columns: Record<string, unknown>): Record<string, unknown> {
    const defined = Object.entries(columns).filter(([, value]) => value !== undefined);
    return { ...Object.fromEntries(defined), updated_at: nowIso() };
  }

  async function softDelete(
    table:
      | 'balances'
      | 'budgets'
      | 'categories'
      | 'expenses'
      | 'incomes'
      | 'goal_contributions'
      | 'recurring_expenses',
    id: string
  ): Promise<void> {
    const timestamp = nowIso();
    const { error } = await client
      .from(table)
      .update({ deleted_at: timestamp, updated_at: timestamp })
      .eq('id', id);
    if (error) throw fail(error);
  }

  async function listBudgets(): Promise<Budget[]> {
    const rows = unwrap(
      await client
        .from('budgets')
        .select('*')
        .is('deleted_at', null)
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: true })
        .returns<BudgetRow[]>()
    );
    return rows.map(toBudget);
  }

  async function getPreferences(): Promise<Preferences> {
    const rows = unwrap(
      await client.from('preferences').select('key, value').returns<{ key: string; value: string }[]>()
    );
    const stored = Object.fromEntries(rows.map((row) => [row.key, row.value]));

    return {
      reminderEnabled: stored.reminderEnabled
        ? stored.reminderEnabled === 'true'
        : DEFAULT_PREFERENCES.reminderEnabled,
      reminderMinuteOfDay: stored.reminderMinuteOfDay
        ? Number(stored.reminderMinuteOfDay)
        : DEFAULT_PREFERENCES.reminderMinuteOfDay,
      // Stored as '' when cleared, so `||` rather than `??`.
      onboardingCompletedAt: stored.onboardingCompletedAt || null,
      currencyCode: stored.currencyCode ?? DEFAULT_PREFERENCES.currencyCode,
      // Clamped rather than trusted: this is a free-text value column, and a
      // junk or out-of-range day would silently shift every period boundary in
      // the app rather than fail anywhere the user could see it.
      periodStartDay: clampPeriodStartDay(
        stored.periodStartDay ? Number(stored.periodStartDay) : DEFAULT_PREFERENCES.periodStartDay
      ),
    };
  }

  async function budgetProgress(onDay: string): Promise<BudgetProgress[]> {
    // Preferences come along because a budget with a null `resetDay` follows
    // the app-wide period start. Fetched alongside the budgets rather than
    // after them, so resolving the fallback costs no extra round trip.
    const [budgets, preferences] = await Promise.all([listBudgets(), getPreferences()]);
    if (budgets.length === 0) return [];

    // Each budget has its own cycle, so each has its own range. Rather than one
    // request per budget — which is what the SQLite version did, cheaply, over
    // a local file — fetch the union of every range once and split it up here.
    // Over a network that is the difference between one round trip and N.
    const ranges = budgets.map((budget) =>
      cycleRange(onDay, budget.cycle, budget.resetDay ?? preferences.periodStartDay)
    );
    const from = ranges.reduce((min, range) => (range.start < min ? range.start : min), ranges[0].start);
    const to = ranges.reduce((max, range) => (range.end > max ? range.end : max), ranges[0].end);

    const rows = unwrap(
      await client
        .from('expenses')
        .select('budget_id, amount_minor, spent_on')
        .is('deleted_at', null)
        .gte('spent_on', from)
        .lte('spent_on', to)
        .returns<Pick<ExpenseRow, 'budget_id' | 'amount_minor' | 'spent_on'>[]>()
    );

    return budgets.map((budget, index) => {
      const { start, end } = ranges[index];
      const spentMinor = rows.reduce(
        (sum, row) =>
          row.budget_id === budget.id && row.spent_on >= start && row.spent_on <= end
            ? sum + minor(row.amount_minor)
            : sum,
        0
      );

      return {
        budget,
        spentMinor,
        cycleStart: start,
        cycleEnd: end,
        daysLeft: Math.max(0, daysBetween(onDay, end)),
      };
    });
  }

  async function listGoals(): Promise<Goal[]> {
    const rows = unwrap(
      await client
        .from('goals')
        .select('*')
        .is('deleted_at', null)
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: true })
        .returns<GoalRow[]>()
    );
    return rows.map(toGoal);
  }

  /**
   * Start a contribution read with the shared filters applied — the goals'
   * equivalent of `expenseQuery`, and there for the same reason: the ledger
   * window and a single goal's running total must agree on what counts as in
   * range.
   */
  function contributionQuery(select: string, query: ContributionQuery) {
    let builder = client.from('goal_contributions').select(select).is('deleted_at', null);

    if (query.from) builder = builder.gte('moved_on', query.from);
    if (query.to) builder = builder.lte('moved_on', query.to);
    if (query.goalId) builder = builder.eq('goal_id', query.goalId);

    const search = query.search?.trim();
    if (search) builder = builder.ilike('note', `%${likeLiteral(search)}%`);

    return builder;
  }

  async function goalProgress(onDay: string): Promise<GoalProgress[]> {
    const goals = await listGoals();
    if (goals.length === 0) return [];

    // Every contribution up to the day asked for, in one read, split up here —
    // the same shape as `budgetProgress` and for the same reason: one round
    // trip beats one per goal over a network.
    //
    // Unbounded below on purpose. A goal's progress is cumulative, so there is
    // no "from" to clip at, which does put this read on the same road to
    // PostgREST's row cap that pushed `monthFlow` into an RPC. It is a much
    // longer road — a contribution is a deliberate act, so these are tens of
    // rows a year where expenses are thousands — and this one degrades
    // honestly if it is ever reached, which is the difference that decides it:
    // a truncated page here understates a goal visibly, next to a target the
    // user knows.
    const rows = unwrap(
      await client
        .from('goal_contributions')
        .select('goal_id, amount_minor, direction')
        .is('deleted_at', null)
        .lte('moved_on', onDay)
        .returns<Pick<ContributionRow, 'goal_id' | 'amount_minor' | 'direction'>[]>()
    );

    return goals.map((goal) => {
      const savedMinor = rows.reduce(
        (sum, row) =>
          row.goal_id === goal.id
            ? sum + (row.direction === 'in' ? minor(row.amount_minor) : -minor(row.amount_minor))
            : sum,
        0
      );

      return {
        goal,
        // Floored at zero. Withdrawing more than a goal holds is arithmetic the
        // database permits and no screen can draw — a negative bar has nowhere
        // to go — and the pool has already been credited correctly either way.
        savedMinor: Math.max(0, savedMinor),
        remainingMinor:
          goal.targetMinor === null ? null : Math.max(0, goal.targetMinor - savedMinor),
        daysLeft: goal.targetDay === null ? null : daysBetween(onDay, goal.targetDay),
      };
    });
  }

  return {
    listBudgets,
    budgetProgress,
    listGoals,
    goalProgress,

    async createBudget(input: BudgetInput) {
      const timestamp = nowIso();
      const row = {
        id: newId(),
        user_id: userId,
        name: input.name,
        limit_minor: input.limitMinor,
        cycle: input.cycle,
        reset_day: input.resetDay,
        color_slot: input.colorSlot,
        sort_order: await nextSortOrder('budgets'),
        created_at: timestamp,
        updated_at: timestamp,
      };

      // `.select().single()` returns the row Postgres actually stored, so any
      // column default or check constraint is reflected in what callers get
      // back rather than in what we optimistically assumed.
      const created = unwrap(
        await client.from('budgets').insert(row).select('*').single<BudgetRow>()
      );
      return toBudget(created);
    },

    async updateBudget(id, input) {
      const { error } = await client
        .from('budgets')
        .update(
          patch({
            name: input.name,
            limit_minor: input.limitMinor,
            cycle: input.cycle,
            reset_day: input.resetDay,
            color_slot: input.colorSlot,
          })
        )
        .eq('id', id);
      if (error) throw fail(error);
    },

    async deleteBudget(id) {
      // Expenses keep pointing at the tombstoned budget rather than cascading —
      // deleting an envelope should not silently erase the spending history
      // recorded against it. The embed in the detail selects has no
      // `deleted_at` filter for exactly this reason.
      await softDelete('budgets', id);
    },

    async listCategories() {
      const rows = unwrap(
        await client
          .from('categories')
          .select('*')
          .is('deleted_at', null)
          .order('sort_order', { ascending: true })
          .order('created_at', { ascending: true })
          .returns<CategoryRow[]>()
      );
      return rows.map(toCategory);
    },

    async createCategory(input: CategoryInput) {
      const timestamp = nowIso();
      const row = {
        id: newId(),
        user_id: userId,
        name: input.name,
        icon: input.icon,
        color_slot: input.colorSlot,
        sort_order: await nextSortOrder('categories'),
        created_at: timestamp,
        updated_at: timestamp,
      };

      const created = unwrap(
        await client.from('categories').insert(row).select('*').single<CategoryRow>()
      );
      return toCategory(created);
    },

    async updateCategory(id, input) {
      const { error } = await client
        .from('categories')
        .update(patch({ name: input.name, icon: input.icon, color_slot: input.colorSlot }))
        .eq('id', id);
      if (error) throw fail(error);
    },

    async deleteCategory(id) {
      await softDelete('categories', id);
    },

    async getExpense(id) {
      const { data, error } = await client
        .from('expenses')
        .select(EXPENSE_DETAIL_SELECT)
        .eq('id', id)
        .is('deleted_at', null)
        .maybeSingle<ExpenseDetailRow>();

      if (error) throw fail(error);
      return data ? toExpenseDetail(data) : null;
    },

    async listExpenses(query) {
      const rows = unwrap(
        await expenseQuery(EXPENSE_DETAIL_SELECT, query)
          .order('spent_on', { ascending: false })
          .order('created_at', { ascending: false })
          .limit(query.limit ?? DEFAULT_LIMIT)
          .returns<ExpenseDetailRow[]>()
      );
      return rows.map(toExpenseDetail);
    },

    async createExpense({ id, createdAt, input }: NewExpense) {
      const { error } = await client.from('expenses').upsert(
        {
          id,
          user_id: userId,
          budget_id: input.budgetId,
          category_id: input.categoryId,
          amount_minor: input.amountMinor,
          description: input.description,
          spent_on: input.spentOn,
          created_at: createdAt,
          updated_at: createdAt,
        },
        // A retry after a lost reply finds its own row and leaves it be, rather
        // than failing on it or overwriting an edit made since.
        { onConflict: 'id', ignoreDuplicates: true }
      );
      if (error) throw fail(error);
    },

    async updateExpense(id, input) {
      const { error } = await client
        .from('expenses')
        .update(
          patch({
            budget_id: input.budgetId,
            category_id: input.categoryId,
            amount_minor: input.amountMinor,
            description: input.description,
            spent_on: input.spentOn,
          })
        )
        .eq('id', id);
      if (error) throw fail(error);
    },

    async deleteExpense(id) {
      await softDelete('expenses', id);
    },

    async getIncome(id) {
      const { data, error } = await client
        .from('incomes')
        .select(INCOME_DETAIL_SELECT)
        .eq('id', id)
        .is('deleted_at', null)
        .maybeSingle<IncomeDetailRow>();

      if (error) throw fail(error);
      return data ? toIncomeDetail(data) : null;
    },

    async listIncomes(query: IncomeQuery) {
      let builder = client.from('incomes').select(INCOME_DETAIL_SELECT).is('deleted_at', null);
      if (query.from) builder = builder.gte('received_on', query.from);
      if (query.to) builder = builder.lte('received_on', query.to);
      if (query.budgetId) builder = builder.eq('budget_id', query.budgetId);

      const search = query.search?.trim();
      if (search) builder = builder.ilike('source', `%${likeLiteral(search)}%`);

      const rows = unwrap(
        await builder
          .order('received_on', { ascending: false })
          .order('created_at', { ascending: false })
          .limit(query.limit ?? DEFAULT_LIMIT)
          .returns<IncomeDetailRow[]>()
      );
      return rows.map(toIncomeDetail);
    },

    async createIncome(input: IncomeInput) {
      const timestamp = nowIso();
      const row = {
        id: newId(),
        user_id: userId,
        budget_id: input.budgetId,
        amount_minor: input.amountMinor,
        source: input.source,
        received_on: input.receivedOn,
        created_at: timestamp,
        updated_at: timestamp,
      };

      const created = unwrap(
        await client.from('incomes').insert(row).select('*').single<IncomeRow>()
      );

      const income: Income = {
        id: created.id,
        userId: created.user_id,
        budgetId: created.budget_id,
        amountMinor: minor(created.amount_minor),
        source: created.source,
        receivedOn: created.received_on,
        createdAt: created.created_at,
        updatedAt: created.updated_at,
        deletedAt: created.deleted_at,
      };
      return income;
    },

    async updateIncome(id, input) {
      const { error } = await client
        .from('incomes')
        .update(
          patch({
            budget_id: input.budgetId,
            amount_minor: input.amountMinor,
            source: input.source,
            received_on: input.receivedOn,
          })
        )
        .eq('id', id);
      if (error) throw fail(error);
    },

    async deleteIncome(id) {
      await softDelete('incomes', id);
    },

    async createGoal(input: GoalInput) {
      const timestamp = nowIso();
      const row = {
        id: newId(),
        user_id: userId,
        name: input.name,
        target_minor: input.targetMinor,
        target_day: input.targetDay,
        icon: input.icon,
        color_slot: input.colorSlot,
        sort_order: await nextSortOrder('goals'),
        created_at: timestamp,
        updated_at: timestamp,
      };

      const created = unwrap(await client.from('goals').insert(row).select('*').single<GoalRow>());
      return toGoal(created);
    },

    async updateGoal(id, input) {
      const { error } = await client
        .from('goals')
        .update(
          patch({
            name: input.name,
            target_minor: input.targetMinor,
            target_day: input.targetDay,
            icon: input.icon,
            color_slot: input.colorSlot,
          })
        )
        .eq('id', id);
      if (error) throw fail(error);
    },

    async deleteGoal(id) {
      // A single RPC, not a soft delete, because two tables have to be
      // tombstoned together: the goal and every contribution to it. Done from
      // here it would be two round trips, and a failure between them would
      // leave the money set aside for a goal that no longer exists — short in
      // the pool, with nothing on screen to attribute it to. See `delete_goal`
      // in the savings_goals migration for why the money comes back at all.
      const { error } = await client.rpc('delete_goal', { goal: id });
      if (error) throw fail(error);
    },

    async getContribution(id) {
      const { data, error } = await client
        .from('goal_contributions')
        .select(CONTRIBUTION_DETAIL_SELECT)
        .eq('id', id)
        .is('deleted_at', null)
        .maybeSingle<ContributionDetailRow>();

      if (error) throw fail(error);
      return data ? toContributionDetail(data) : null;
    },

    async listContributions(query) {
      const rows = unwrap(
        await contributionQuery(CONTRIBUTION_DETAIL_SELECT, query)
          .order('moved_on', { ascending: false })
          .order('created_at', { ascending: false })
          .limit(query.limit ?? DEFAULT_LIMIT)
          .returns<ContributionDetailRow[]>()
      );
      return rows.map(toContributionDetail);
    },

    async createContribution(input: ContributionInput) {
      const timestamp = nowIso();
      const row = {
        id: newId(),
        user_id: userId,
        goal_id: input.goalId,
        amount_minor: input.amountMinor,
        direction: input.direction,
        note: input.note,
        moved_on: input.movedOn,
        created_at: timestamp,
        updated_at: timestamp,
      };

      const created = unwrap(
        await client.from('goal_contributions').insert(row).select('*').single<ContributionRow>()
      );
      return toContribution(created);
    },

    async updateContribution(id, input) {
      const { error } = await client
        .from('goal_contributions')
        .update(
          patch({
            goal_id: input.goalId,
            amount_minor: input.amountMinor,
            direction: input.direction,
            note: input.note,
            moved_on: input.movedOn,
          })
        )
        .eq('id', id);
      if (error) throw fail(error);
    },

    async deleteContribution(id) {
      await softDelete('goal_contributions', id);
    },

    async monthFlow(from, to): Promise<MonthFlow> {
      // The one rollup that is *not* summed here, against the rule at the top of
      // this file. The opening balance spans all history rather than one month,
      // so fetching its rows to reduce them is the query that eventually meets
      // PostgREST's row cap — and a truncated response would not throw, it would
      // report a plausible wrong balance. See the `month_flow` migration.
      const row = unwrap(
        await client.rpc('month_flow', { from_day: from, to_day: to }).single<MonthFlowRow>()
      );

      const openingMinor = minor(row.opening_minor);
      const inMinor = minor(row.in_minor);
      const outMinor = minor(row.out_minor);
      const savedMinor = minor(row.saved_minor);
      const adjustedMinor = minor(row.adjusted_minor);

      return {
        inMinor,
        outMinor,
        // Savings stay out of `net`, which answers "did this period pay for
        // itself". Money moved into a goal is still the user's; counting it as
        // a shortfall would report a bad month for saving one.
        netMinor: inMinor - outMinor,
        savedMinor,
        openingMinor,
        // Savings *are* subtracted here, because this one answers "how much can
        // I spend" — and money in the car fund is money the user has already
        // decided they cannot.
        availableMinor: openingMinor + inMinor - outMinor - savedMinor + adjustedMinor,
        adjustedMinor,
        statedOn: row.stated_on,
        statedAt: row.stated_at,
      };
    },

    async setBalance(amountMinor, onDay) {
      const id = newId();
      const timestamp = nowIso();
      const { error } = await client.from('balances').insert({
        id,
        user_id: userId,
        amount_minor: amountMinor,
        set_on: onDay,
        // This device's clock, as on an expense, because the two are compared.
        created_at: timestamp,
        updated_at: timestamp,
      });
      if (error) throw fail(error);
      return id;
    },

    async listBalances({ from, to }): Promise<BalanceStatement[]> {
      const rows = unwrap(
        await client
          .rpc('list_balances', { from_day: from, to_day: to })
          .returns<BalanceRow[]>()
      ) as BalanceRow[];
      return rows.map((row) => ({
        id: row.id,
        amountMinor: minor(row.amount_minor),
        changeMinor: minor(row.change_minor),
        setOn: row.set_on,
        createdAt: row.created_at,
      }));
    },

    async deleteBalance(id) {
      await softDelete('balances', id);
    },

    async categoryTotals(query) {
      const rows = unwrap(
        await expenseQuery(CATEGORY_TOTAL_SELECT, query).returns<
          Pick<ExpenseDetailRow, 'category_id' | 'amount_minor' | 'category'>[]
        >()
      );

      // Keyed by category id, with a sentinel for the uncategorised bucket
      // because `null` is not a usable Map key alongside real ids.
      const buckets = new Map<string, CategoryTotal>();

      for (const row of rows) {
        const key = row.category_id ?? ' uncategorised';
        const existing = buckets.get(key);

        if (existing) {
          existing.totalMinor += minor(row.amount_minor);
          continue;
        }

        buckets.set(key, {
          categoryId: row.category_id,
          name: row.category?.name ?? 'Uncategorised',
          icon: row.category?.icon ?? null,
          // Null for the uncategorised bucket, which renders in muted ink.
          colorSlot: row.category_id ? (row.category?.color_slot ?? null) : null,
          totalMinor: minor(row.amount_minor),
        });
      }

      return [...buckets.values()].sort((a, b) => b.totalMinor - a.totalMinor);
    },

    async dailyTotals(query) {
      const rows = unwrap(
        await expenseQuery('spent_on, amount_minor', query).returns<
          Pick<ExpenseRow, 'spent_on' | 'amount_minor'>[]
        >()
      );

      const byDay = new Map<string, number>();
      for (const row of rows) {
        byDay.set(row.spent_on, (byDay.get(row.spent_on) ?? 0) + minor(row.amount_minor));
      }

      // Sparse and ascending, the same contract the trend line already expects.
      return [...byDay.entries()]
        .map(([dayKey, totalMinor]) => ({ dayKey, totalMinor }))
        .sort((a, b) => a.dayKey.localeCompare(b.dayKey));
    },

    async entryHistory(): Promise<HistoryEntry[]> {
      const rows = unwrap(
        await client
          .from('expenses')
          .select('id, budget_id, category_id, amount_minor, description, spent_on, created_at')
          .is('deleted_at', null)
          .order('created_at', { ascending: false })
          .limit(HISTORY_LIMIT)
          .returns<ExpenseRow[]>()
      );
      return rows.map((row) => ({
        id: row.id,
        budgetId: row.budget_id,
        categoryId: row.category_id,
        amountMinor: minor(row.amount_minor),
        description: row.description,
        spentOn: row.spent_on,
        createdAt: row.created_at,
      }));
    },

    async pendingPurchases(): Promise<CapturedPurchase[]> {
      const rows = unwrap(
        await client
          .from('captured_purchases')
          .select('id, amount_minor, merchant, currency_code, raw_text, spent_on, reason, created_at')
          .eq('status', 'pending')
          .order('created_at', { ascending: false })
          .limit(DEFAULT_LIMIT)
          .returns<PurchaseRow[]>()
      );
      return rows.map((row) => ({
        id: row.id,
        amountMinor: nullableMinor(row.amount_minor),
        merchant: row.merchant,
        currencyCode: row.currency_code,
        rawText: row.raw_text,
        spentOn: row.spent_on,
        reason: row.reason as PurchaseReason | null,
        createdAt: row.created_at,
      }));
    },

    async autoFiledExpenses(limit) {
      const rows = unwrap(
        await client
          .from('captured_purchases')
          .select(`expense:expenses!inner(${EXPENSE_DETAIL_SELECT})`)
          .eq('auto_filed', true)
          .is('expense.deleted_at', null)
          .order('created_at', { ascending: false })
          .limit(limit)
          .returns<{ expense: ExpenseDetailRow }[]>()
      );
      return rows.map((row) => toExpenseDetail(row.expense));
    },

    async filePurchase(purchaseId, expenseId, input: ExpenseInput) {
      const { error } = await client.rpc('file_purchase', {
        purchase: purchaseId,
        expense: expenseId,
        budget: input.budgetId,
        category: input.categoryId,
        amount_minor: input.amountMinor,
        description: input.description,
        spent_on: input.spentOn,
      });
      if (error) throw fail(error);
    },

    async unfilePurchase(purchaseId) {
      const { error } = await client.rpc('unfile_purchase', { purchase: purchaseId });
      if (error) throw fail(error);
    },

    async dismissPurchase(purchaseId) {
      const { error } = await client
        .from('captured_purchases')
        .update(patch({ status: 'dismissed' }))
        .eq('id', purchaseId);
      if (error) throw fail(error);
    },

    async restorePurchase(purchaseId) {
      const { error } = await client
        .from('captured_purchases')
        .update(patch({ status: 'pending' }))
        .eq('id', purchaseId)
        .eq('status', 'dismissed');
      if (error) throw fail(error);
    },

    async getLoggingKey(): Promise<LoggingKey | null> {
      const { data, error } = await client
        .from('logging_keys')
        .select('created_at, last_used_at, last_result')
        .maybeSingle<{
          created_at: string;
          last_used_at: string | null;
          last_result: string | null;
        }>();
      if (error) throw fail(error);
      return data
        ? { createdAt: data.created_at, lastUsedAt: data.last_used_at, lastResult: data.last_result }
        : null;
    },

    async createLoggingKey(timeZone) {
      return unwrap<string>(await client.rpc('create_logging_key', { zone: timeZone }));
    },

    async deleteLoggingKey() {
      const { error } = await client.from('logging_keys').delete().eq('user_id', userId);
      if (error) throw fail(error);
    },

    async listRecurring(): Promise<RecurringExpense[]> {
      const rows = unwrap(
        await client
          .from('recurring_expenses')
          .select('id, budget_id, category_id, amount_minor, description, cycle, next_on')
          .is('deleted_at', null)
          .order('next_on', { ascending: true })
          .returns<RecurringRow[]>()
      );
      return rows.map((row) => ({
        id: row.id,
        budgetId: row.budget_id,
        categoryId: row.category_id,
        amountMinor: minor(row.amount_minor),
        description: row.description,
        cycle: row.cycle as BudgetCycle,
        nextOn: row.next_on,
      }));
    },

    async createRecurring(input) {
      const { error } = await client
        .from('recurring_expenses')
        .insert({ id: newId(), user_id: userId, ...recurringColumns(input) });
      if (error) throw fail(error);
    },

    async updateRecurring(id, input) {
      const { error } = await client
        .from('recurring_expenses')
        .update(patch(recurringColumns(input)))
        .eq('id', id);
      if (error) throw fail(error);
    },

    async deleteRecurring(id) {
      await softDelete('recurring_expenses', id);
    },

    async postDueRecurring(day) {
      return unwrap<number>(await client.rpc('post_due_recurring', { local_day: day }));
    },

    async daySummary(dayKey): Promise<DaySummary> {
      const [expenses, progress] = await Promise.all([
        client
          .from('expenses')
          .select('amount_minor')
          .is('deleted_at', null)
          .eq('spent_on', dayKey)
          .returns<{ amount_minor: number | string }[]>(),
        budgetProgress(dayKey),
      ]);

      const rows = unwrap(expenses);
      const capped = progress.filter((entry) => entry.budget.limitMinor !== null);

      const tightest = capped.reduce<BudgetProgress | null>((worst, entry) => {
        if (!worst) return entry;
        const remaining = entry.budget.limitMinor! - entry.spentMinor;
        const worstRemaining = worst.budget.limitMinor! - worst.spentMinor;
        return remaining < worstRemaining ? entry : worst;
      }, null);

      return {
        dayKey,
        expenseCount: rows.length,
        totalMinor: rows.reduce((sum, row) => sum + minor(row.amount_minor), 0),
        tightestBudget: tightest
          ? {
              name: tightest.budget.name,
              remainingMinor: tightest.budget.limitMinor! - tightest.spentMinor,
            }
          : null,
      };
    },

    async getProfile(): Promise<Profile> {
      // No `.eq('user_id', ...)`, for the reason at the top of this file: RLS
      // already limits the table to one visible row, and `maybeSingle` would
      // complain loudly if that ever stopped being true.
      const { data, error } = await client.from('profiles').select('*').maybeSingle<ProfileRow>();
      if (error) throw fail(error);
      if (data) return toProfile(data);

      // The signup trigger creates this row, so getting here means it didn't
      // run — an account made before the profiles migration and somehow missed
      // by its backfill, or one created straight through the admin API.
      // Repairing it is cheaper for everyone than making every caller handle a
      // null profile it will otherwise never see.
      const created = unwrap(
        await client.from('profiles').insert({ user_id: userId }).select('*').single<ProfileRow>()
      );
      return toProfile(created);
    },

    async updateProfile(input: Partial<ProfileInput>) {
      const { error } = await client
        .from('profiles')
        .update(
          patch({
            // `undefined` means "not in this patch" and must survive as such;
            // only a value that is actually present gets normalised.
            full_name: input.fullName === undefined ? undefined : textOrNull(input.fullName),
            country_code:
              input.countryCode === undefined
                ? undefined
                : textOrNull(input.countryCode)?.toUpperCase() ?? null,
          })
        )
        .eq('user_id', userId);
      if (error) throw fail(error);
    },

    getPreferences,

    async setPreferences(update) {
      const rows = Object.entries(update)
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => ({
          user_id: userId,
          key,
          value: value === null ? '' : String(value),
        }));

      if (rows.length === 0) return;

      // One upsert for the whole patch rather than a request per key. The
      // conflict target is the composite primary key, so an existing key is
      // overwritten and a new one inserted without a read first.
      const { error } = await client
        .from('preferences')
        .upsert(rows, { onConflict: 'user_id,key' });
      if (error) throw fail(error);
    },

    async resetAllData() {
      // A single RPC, so the wipe and the reseed share a transaction. Doing it
      // client-side would be six round trips with no way to roll back a failure
      // halfway through. See `reset_all_data` in the initial migration.
      const { error } = await client.rpc('reset_all_data');
      if (error) throw fail(error);
    },
  };
}

export { DEFAULT_PREFERENCES, today };
