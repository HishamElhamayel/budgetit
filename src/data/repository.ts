/**
 * The data access contract.
 *
 * Every screen talks to this interface and nothing else — no screen imports the
 * Supabase client directly. That boundary is what let the original SQLite
 * implementation be swapped for `supabase-repository.ts` without a single
 * screen changing, and what let `offline-repository.ts` wrap it to keep the app
 * working without a connection. Resist the urge to leak query builders or row shapes past this boundary.
 */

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
  RecurringExpense,
} from '@/db/types';

export interface ExpenseQuery {
  /** Inclusive `YYYY-MM-DD` bounds. */
  from?: string;
  to?: string;
  budgetId?: string;
  categoryId?: string;
  /** Case-insensitive substring match on the description. */
  search?: string;
  limit?: number;
}

export interface BudgetInput {
  name: string;
  limitMinor: number | null;
  cycle: BudgetCycle;
  /** 1–31, or null to follow the app-wide `periodStartDay`. Monthly only. */
  resetDay: number | null;
  colorSlot: number;
}

export interface CategoryInput {
  name: string;
  icon: string;
  colorSlot: number;
}

export interface ExpenseInput {
  budgetId: string;
  categoryId: string | null;
  amountMinor: number;
  description: string | null;
  spentOn: string;
}

/** An expense with the identity it was given when the user logged it. */
export interface NewExpense {
  id: string;
  createdAt: string;
  input: ExpenseInput;
}

export interface RecurringInput {
  budgetId: string;
  categoryId: string | null;
  amountMinor: number;
  description: string | null;
  cycle: BudgetCycle;
  /** The first day it is due. Its day of the month is the one it keeps. */
  nextOn: string;
}

export interface IncomeInput {
  /** Optional: income can arrive without belonging to a single pot. */
  budgetId: string | null;
  amountMinor: number;
  source: string | null;
  receivedOn: string;
}

export interface GoalInput {
  name: string;
  /** 1 to whatever, or null for "no finish line". */
  targetMinor: number | null;
  /** `YYYY-MM-DD`, or null for "no date in mind". */
  targetDay: string | null;
  icon: string;
  colorSlot: number;
}

export interface ContributionInput {
  goalId: string;
  amountMinor: number;
  /** `in` fills the goal from the pool; `out` gives the money back. */
  direction: ContributionDirection;
  note: string | null;
  movedOn: string;
}

/**
 * The editable half of a profile. Email and password are absent on purpose —
 * they live in `auth.users`, not in a table this repository can reach, and they
 * go through `useAuth` instead.
 */
export interface ProfileInput {
  /** Null clears it. Trimmed by the implementation; blank becomes null. */
  fullName: string | null;
  /** ISO 3166-1 alpha-2. Null clears it. */
  countryCode: string | null;
}

export interface IncomeQuery {
  from?: string;
  to?: string;
  budgetId?: string;
  /**
   * Case-insensitive substring match on the source — income's counterpart to
   * an expense's description, so one search box over the ledger can hit both.
   */
  search?: string;
  limit?: number;
}

export interface ContributionQuery {
  from?: string;
  to?: string;
  goalId?: string;
  /** Case-insensitive substring match on the note, the free-text field here. */
  search?: string;
  limit?: number;
}

export interface BalanceQuery {
  /** Inclusive `YYYY-MM-DD` bounds. */
  from: string;
  to: string;
}

/** What the daily reminder needs to write a body worth reading. */
export interface DaySummary {
  dayKey: string;
  expenseCount: number;
  totalMinor: number;
  /** The budget with the least headroom left in its current cycle, if any. */
  tightestBudget: { name: string; remainingMinor: number } | null;
}

export interface Repository {
  listBudgets(): Promise<Budget[]>;
  createBudget(input: BudgetInput): Promise<Budget>;
  updateBudget(id: string, input: Partial<BudgetInput>): Promise<void>;
  deleteBudget(id: string): Promise<void>;

  listCategories(): Promise<Category[]>;
  createCategory(input: CategoryInput): Promise<Category>;
  updateCategory(id: string, input: Partial<CategoryInput>): Promise<void>;
  deleteCategory(id: string): Promise<void>;

  getExpense(id: string): Promise<ExpenseDetail | null>;
  listExpenses(query: ExpenseQuery): Promise<ExpenseDetail[]>;
  /**
   * Store an expense. Safe to repeat: one already stored under this id is left
   * alone. Screens don't call this — they use `logExpense` from the store, which
   * returns at once and sends in the background.
   */
  createExpense(expense: NewExpense): Promise<void>;
  updateExpense(id: string, input: Partial<ExpenseInput>): Promise<void>;
  deleteExpense(id: string): Promise<void>;

  getIncome(id: string): Promise<IncomeDetail | null>;
  listIncomes(query: IncomeQuery): Promise<IncomeDetail[]>;
  createIncome(input: IncomeInput): Promise<Income>;
  updateIncome(id: string, input: Partial<IncomeInput>): Promise<void>;
  deleteIncome(id: string): Promise<void>;

  listGoals(): Promise<Goal[]>;
  createGoal(input: GoalInput): Promise<Goal>;
  updateGoal(id: string, input: Partial<GoalInput>): Promise<void>;
  /**
   * Tombstone a goal *and* every contribution to it, releasing the money back
   * into the spendable pool.
   *
   * The opposite of {@link Repository.deleteBudget}, which keeps its expenses.
   * That money is gone and the history has to stand; money in a goal is only
   * earmarked, and withdrawing the earmark is the entire meaning of deleting
   * one. Leaving the contributions behind would strand the money — the pool
   * would stay short with nothing on any screen left to explain it.
   */
  deleteGoal(id: string): Promise<void>;

  getContribution(id: string): Promise<ContributionDetail | null>;
  listContributions(query: ContributionQuery): Promise<ContributionDetail[]>;
  createContribution(input: ContributionInput): Promise<GoalContribution>;
  updateContribution(id: string, input: Partial<ContributionInput>): Promise<void>;
  deleteContribution(id: string): Promise<void>;

  /**
   * Every goal with what it holds as of `onDay`, in the goals' own order.
   *
   * Takes a day so Home's window stepper reaches it too: stepping back to July
   * should show what the car fund held in July, not what it holds now.
   */
  goalProgress(onDay: string): Promise<GoalProgress[]>;

  /**
   * Money in, money out, money set aside, and the difference over an inclusive
   * day range — plus the balance carried in from everything before `from`.
   */
  monthFlow(from: string, to: string): Promise<MonthFlow>;

  /**
   * State what is available to spend right now. The balance counts from here on;
   * everything already logged stays as it is. Resolves to the statement's id.
   */
  setBalance(amountMinor: number, onDay: string): Promise<string>;
  listBalances(query: BalanceQuery): Promise<BalanceStatement[]>;
  /** Undo a statement: the balance goes back to being worked out without it. */
  deleteBalance(id: string): Promise<void>;

  /** Spend by category for the donut, largest first. */
  categoryTotals(query: ExpenseQuery): Promise<CategoryTotal[]>;
  /** Spend against limit for each budget's current cycle. */
  budgetProgress(onDay: string): Promise<BudgetProgress[]>;
  /** Total spend per day across a range, for the trend line. Sparse. */
  dailyTotals(query: ExpenseQuery): Promise<{ dayKey: string; totalMinor: number }[]>;

  /**
   * The last few hundred expenses in the order they were logged, newest first.
   * Everything the app guesses on the user's behalf is worked out from these —
   * see src/lib/suggestions.ts.
   */
  entryHistory(): Promise<HistoryEntry[]>;

  /** Purchases the phone reported that still need a category, newest first. */
  pendingPurchases(): Promise<CapturedPurchase[]>;
  /** Expenses that were filed without being asked about, newest first. */
  autoFiledExpenses(limit: number): Promise<ExpenseDetail[]>;
  /** Turn a waiting purchase into an expense and remember how it was filed. */
  filePurchase(purchaseId: string, expenseId: string, input: ExpenseInput): Promise<void>;
  /** Undo {@link Repository.filePurchase}. */
  unfilePurchase(purchaseId: string): Promise<void>;
  dismissPurchase(purchaseId: string): Promise<void>;
  /** Undo {@link Repository.dismissPurchase}. */
  restorePurchase(purchaseId: string): Promise<void>;

  getLoggingKey(): Promise<LoggingKey | null>;
  /** Make a key, replacing any existing one. The only time it can be read. */
  createLoggingKey(timeZone: string): Promise<string>;
  deleteLoggingKey(): Promise<void>;

  listRecurring(): Promise<RecurringExpense[]>;
  createRecurring(input: RecurringInput): Promise<void>;
  updateRecurring(id: string, input: RecurringInput): Promise<void>;
  deleteRecurring(id: string): Promise<void>;
  /** Log every recurring expense due by this day. Resolves to how many. */
  postDueRecurring(day: string): Promise<number>;

  daySummary(dayKey: string): Promise<DaySummary>;

  /**
   * The signed-in user's profile. Never null: a row is created by a trigger at
   * signup, and this recreates one if it is somehow missing, so callers get a
   * profile with empty fields rather than having to handle its absence.
   */
  getProfile(): Promise<Profile>;
  updateProfile(patch: Partial<ProfileInput>): Promise<void>;

  getPreferences(): Promise<Preferences>;
  setPreferences(patch: Partial<Preferences>): Promise<void>;

  /**
   * Wipe everything and return to a first-run state, seeded categories and all.
   *
   * Rows are hard-deleted rather than tombstoned: a reset means "this data
   * never happened", and soft-deleting would push a pile of tombstones to
   * Supabase on first sync and resurrect nothing useful.
   */
  resetAllData(): Promise<void>;
}
