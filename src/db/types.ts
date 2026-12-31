/**
 * Domain types.
 *
 * Two conventions here exist to make the eventual move to Supabase a data copy
 * rather than a rewrite:
 *
 * - **Ids are client-generated UUIDs**, not autoincrementing integers, so rows
 *   created offline never collide with rows created on another device.
 * - **Money is an integer count of minor units** (cents), never a float. SQLite
 *   REAL and JS numbers both drift on decimal arithmetic; a sum of 100 expenses
 *   should not land on 249.99999999997.
 *
 * Dates come in two flavours and the distinction matters:
 * - `spentOn` is a local calendar day (`YYYY-MM-DD`). It is the day the user
 *   says they spent the money, and it must not shift when they fly to Tokyo.
 * - `createdAt` / `updatedAt` / `deletedAt` are UTC ISO-8601 instants, used for
 *   sync ordering.
 */

export type BudgetCycle = 'weekly' | 'monthly';

/** Fields every syncable row carries. */
export interface SyncFields {
  /** Null until the user signs in; Supabase RLS will key off this. */
  userId: string | null;
  createdAt: string;
  updatedAt: string;
  /** Soft-delete tombstone. Non-null rows are filtered out of every read. */
  deletedAt: string | null;
}

/** An envelope: a pot of money with an optional limit and a reset cycle. */
export interface Budget extends SyncFields {
  id: string;
  name: string;
  /** Minor units. Null means "track spending here, but don't cap it". */
  limitMinor: number | null;
  cycle: BudgetCycle;
  /**
   * Day of the month a `monthly` cycle restarts on, 1–31. Ignored by `weekly`.
   *
   * Null means "follow {@link Preferences.periodStartDay}" rather than "the
   * 1st", so moving payday is one edit in settings instead of one per budget.
   * A budget that genuinely differs — rent, due on the 1st whatever the salary
   * does — pins its own day and stops tracking the app-wide one.
   */
  resetDay: number | null;
  /** Palette slot index, resolved to a hex per colour scheme at render time. */
  colorSlot: number;
  sortOrder: number;
}

/** What the money was spent on, independent of which envelope paid for it. */
export interface Category extends SyncFields {
  id: string;
  name: string;
  /** SF Symbol / Material Symbol name. */
  icon: string;
  colorSlot: number;
  sortOrder: number;
}

export interface Expense extends SyncFields {
  id: string;
  budgetId: string;
  /** Nullable: an expense can be logged before the user decides on a category. */
  categoryId: string | null;
  amountMinor: number;
  description: string | null;
  /** Local calendar day, `YYYY-MM-DD`. */
  spentOn: string;
}

/**
 * Money coming in.
 *
 * Deliberately *not* wired into budget limits: a budget's limit is a cap the
 * user chose, and income is a record of what arrived. Tagging an income with a
 * budget answers "which pot did this paycheck fill" without silently turning
 * the limit into a derived allocation.
 */
export interface Income extends SyncFields {
  id: string;
  /** Optional — income doesn't have to belong to any single pot. */
  budgetId: string | null;
  amountMinor: number;
  /** Where it came from: "Salary", "Refund", "Side project". */
  source: string | null;
  /** Local calendar day, `YYYY-MM-DD`. */
  receivedOn: string;
}

export interface IncomeDetail extends Income {
  budgetName: string | null;
  budgetColorSlot: number | null;
}

/**
 * Something the user is saving up for.
 *
 * The mirror image of a {@link Budget}: an envelope money goes *into* rather
 * than one it comes out of. Money moved into a goal leaves the spendable pool
 * without being spent, which is the distinction the whole feature exists to
 * keep — a car fund is not an expense, and a budget called "Savings" with
 * expenses logged against it says it is.
 *
 * Unlike a budget it carries an icon. A budget is an abstraction the user
 * invented ("Personal"); a goal is a thing, and a thing has a picture.
 */
export interface Goal extends SyncFields {
  id: string;
  name: string;
  /**
   * Minor units. Null means "save towards this, but there's no finish line" —
   * the reserve pot with no natural number attached. Offered for the same
   * reason {@link Budget.limitMinor} is optional: a target invented to satisfy
   * a required field is one the progress bar then lies about.
   */
  targetMinor: number | null;
  /** Local calendar day the user wants it by, `YYYY-MM-DD`, or null. */
  targetDay: string | null;
  /** SF Symbol / Material Symbol key, as on {@link Category.icon}. */
  icon: string;
  colorSlot: number;
  sortOrder: number;
}

/**
 * One movement of money between the spendable pool and a goal.
 *
 * `direction` is carried explicitly rather than as the sign of `amountMinor`,
 * for the reason `MonthFlow` already does it that way: a zero-amount row still
 * has to land in the right bucket, and a non-negative amount stays enforceable
 * as a database constraint rather than as a rule only the client remembers.
 *
 * It is named from the *goal's* point of view — `in` fills the goal and empties
 * the pool — because that is the direction the user is thinking in when they
 * tap "Add money".
 */
export interface GoalContribution extends SyncFields {
  id: string;
  goalId: string;
  amountMinor: number;
  direction: ContributionDirection;
  /** Free text: "bonus", "changed my mind". Searched in Activity. */
  note: string | null;
  /** Local calendar day, `YYYY-MM-DD`. */
  movedOn: string;
}

export type ContributionDirection = 'in' | 'out';

/** A contribution joined with the display fields of its goal. */
export interface ContributionDetail extends GoalContribution {
  goalName: string;
  goalIcon: string;
  goalColorSlot: number;
}

/**
 * How far along a goal is, as of a given day.
 *
 * Cumulative rather than per-period — a goal's progress is the whole history of
 * what went into it — but still asked *as of* a day, so stepping Home's window
 * back shows what the goal held then rather than what it holds now.
 */
export interface GoalProgress {
  goal: Goal;
  /** Net of every contribution up to the day asked for. Never negative. */
  savedMinor: number;
  /** `targetMinor - savedMinor`, or null when the goal has no target. */
  remainingMinor: number | null;
  /** Days from the day asked for to `targetDay`. Negative once overdue. */
  daysLeft: number | null;
}

/**
 * Money in vs money out over a period, and the balance carried into it.
 *
 * `netMinor` answers "did this month pay for itself"; `availableMinor` answers
 * "how much do I actually have". They differ by whatever was left over from
 * every month before this one, which does not evaporate at midnight on the 1st.
 *
 * `openingMinor` is derived from the whole history on every read rather than
 * snapshotted at the month boundary, because expenses can be logged into a
 * month that has already closed — a receipt entered late has to correct every
 * month after it, not just the one it belongs to.
 */
export interface MonthFlow {
  inMinor: number;
  outMinor: number;
  netMinor: number;
  /**
   * Net moved into savings goals during the period. Negative when more came
   * back out than went in, which is what buying the thing looks like.
   *
   * Deliberately its own figure rather than folded into `outMinor`: a month
   * where money went into the car fund and the same amount went on rent has
   * exactly one number the user should feel bad about.
   */
  savedMinor: number;
  /**
   * Everything earned before the period less everything spent before it.
   * Negative when past months were overspent — a deficit rolls forward for the
   * same reason a surplus does.
   */
  openingMinor: number;
  /**
   * How far the balance was moved by the user stating what they really have —
   * see {@link BalanceStatement}. Zero in a period where they never did.
   */
  adjustedMinor: number;
  /** The last statement by the end of the period, which entries before it are part of. */
  statedOn: string | null;
  statedAt: string | null;
  /**
   * `openingMinor + inMinor - outMinor - savedMinor + adjustedMinor`. The running balance, and
   * specifically the *spendable* one — money sitting in a goal is money the
   * user has decided they do not have.
   */
  availableMinor: number;
}

/**
 * The user saying "this is what I have", after which the balance counts from
 * there. Neither income nor spending, so it appears in no total but the balance.
 */
export interface BalanceStatement {
  id: string;
  amountMinor: number;
  /** What it did to the balance: the amount, less what the app had it at. */
  changeMinor: number;
  /** Local calendar day, `YYYY-MM-DD`. */
  setOn: string;
  createdAt: string;
}

/** An expense joined with the display fields of its budget and category. */
export interface ExpenseDetail extends Expense {
  budgetName: string;
  budgetColorSlot: number;
  categoryName: string | null;
  categoryIcon: string | null;
  categoryColorSlot: number | null;
}

/**
 * One line in the ledger — money out, money in, or money set aside.
 *
 * A tagged union rather than a common base type, because the three arms
 * genuinely differ in ways a list has to care about: an expense always belongs
 * to a budget and may name a category, income does neither, a contribution
 * belongs to a goal and to nothing else, and their day fields are `spentOn`,
 * `receivedOn` and `movedOn`. Flattening those into shared nullable columns
 * would let a row render as an expense with no budget, which is a state the
 * database cannot produce. Narrowing on `kind` keeps that impossible.
 *
 * Contributions belong here even though nothing was spent. The ledger answers
 * "what happened to my money", and money leaving the spendable pool for a goal
 * is half that answer — without a row for it, Home's "Left" drops by £200 with
 * nothing anywhere to say why.
 */
export type ActivityEntry =
  | ({ kind: 'expense' } & ExpenseDetail)
  | ({ kind: 'income' } & IncomeDetail)
  | ({ kind: 'contribution' } & ContributionDetail)
  | ({ kind: 'balance' } & BalanceStatement);

/** One slice of the "where did it go" donut. */
export interface CategoryTotal {
  categoryId: string | null;
  name: string;
  icon: string | null;
  /** Null for the uncategorised bucket, which renders in muted ink. */
  colorSlot: number | null;
  totalMinor: number;
}

/** One row of the budget progress bars: spend against limit for a cycle. */
export interface BudgetProgress {
  budget: Budget;
  spentMinor: number;
  /** Inclusive start / end of the budget's current cycle, `YYYY-MM-DD`. */
  cycleStart: string;
  cycleEnd: string;
  daysLeft: number;
}

/**
 * Who the account belongs to.
 *
 * Deliberately not a {@link SyncFields} row: there is exactly one per account,
 * it is keyed on the user rather than on a generated id, and it cannot be
 * deleted while the account exists — so a tombstone would never be anything but
 * null. Both fields are nullable because an account can predate ever being
 * asked (see the backfill in the profiles migration).
 */
export interface Profile {
  userId: string;
  fullName: string | null;
  /** ISO 3166-1 alpha-2, as listed in constants/countries.ts. */
  countryCode: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Key/value app settings. Kept out of the sync tables deliberately. */
export interface Preferences {
  reminderEnabled: boolean;
  /** Minutes past local midnight, e.g. 20 * 60 + 30 for 8:30pm. */
  reminderMinuteOfDay: number;
  onboardingCompletedAt: string | null;
  currencyCode: string;
  /**
   * Day of the month every budget period starts on, 1–31. 1 is the calendar
   * month; 25 is "my salary lands on the 25th, so that is when the month
   * starts as far as my money is concerned".
   *
   * App-wide rather than per-budget because the ledger views — Home's in/out
   * card and the Activity list — have no budget to take a period from, and a
   * "left this period" that meant a different span on each screen would be
   * worse than no setting at all.
   */
  periodStartDay: number;
}

/** Why an automatically captured purchase is waiting for the user. */
export type PurchaseReason = 'new_merchant' | 'unreadable' | 'other_currency' | 'maybe_duplicate';

/**
 * A purchase the phone reported that hasn't become an expense yet.
 *
 * Written by the `log_purchase` function, never by the app — see the
 * automatic_logging migration.
 */
export interface CapturedPurchase {
  id: string;
  /** Null when no amount could be read. The user supplies it. */
  amountMinor: number | null;
  merchant: string | null;
  /** The currency the message named, or null if it named none. */
  currencyCode: string | null;
  /** The original message, kept only while it waits. */
  rawText: string | null;
  spentOn: string;
  reason: PurchaseReason | null;
  createdAt: string;
}

/** The state of the user's shortcut key. The key itself is never readable. */
export interface LoggingKey {
  createdAt: string;
  lastUsedAt: string | null;
  /** What `log_purchase` answered last, e.g. `filed` or `ignored_code`. */
  lastResult: string | null;
}

/** An expense that logs itself on a schedule. */
export interface RecurringExpense {
  id: string;
  budgetId: string;
  categoryId: string | null;
  amountMinor: number;
  description: string | null;
  cycle: BudgetCycle;
  /** `YYYY-MM-DD` it is next due. */
  nextOn: string;
}

/** The bare facts of a past expense, for working out what the next one will be. */
export interface HistoryEntry {
  id: string;
  budgetId: string;
  categoryId: string | null;
  amountMinor: number;
  description: string | null;
  spentOn: string;
  createdAt: string;
}
