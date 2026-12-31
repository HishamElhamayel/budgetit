/**
 * A repository that keeps working without a connection.
 *
 * Wraps the real one and does two things to its reads:
 *
 * - **Remembers the last answer.** When the server can't be reached, the same
 *   question gets the same answer as last time instead of an error.
 * - **Counts what hasn't been sent.** Expenses still in the outbox are added to
 *   every list and total, so the figures move the moment something is logged.
 *
 * Only a failure to *reach* the server falls back. If the server answers with an
 * error, that error still surfaces.
 */

import type { Outbox, PendingExpense } from '@/data/outbox';
import type {
  BalanceQuery,
  ContributionQuery,
  ExpenseQuery,
  IncomeQuery,
  Repository,
} from '@/data/repository';
import type { Budget, BudgetProgress, Category, ExpenseDetail } from '@/db/types';
import { knownOffline, OfflineError } from '@/lib/connection';
import { kv } from '@/lib/kv';

/** Reads whose last answer is worth keeping. */
const REMEMBERED = new Set<keyof Repository>([
  'listBudgets',
  'listCategories',
  'listGoals',
  'getPreferences',
  'getProfile',
  'listExpenses',
  'listIncomes',
  'listContributions',
  'listBalances',
  'monthFlow',
  'categoryTotals',
  'budgetProgress',
  'goalProgress',
  'entryHistory',
  'pendingPurchases',
  'listRecurring',
]);

type LedgerQuery = ExpenseQuery & IncomeQuery & ContributionQuery & Partial<BalanceQuery>;
type LedgerRead = 'listExpenses' | 'listIncomes' | 'listContributions' | 'listBalances';

/** The lists Activity is made of: which field is the day, and which is searched. */
const LEDGER: Record<LedgerRead, { day: string; text?: string }> = {
  listExpenses: { day: 'spentOn', text: 'description' },
  listIncomes: { day: 'receivedOn', text: 'source' },
  listContributions: { day: 'movedOn', text: 'note' },
  listBalances: { day: 'setOn' },
};

/** How long a read may take before the last answer is shown in its place. */
const PATIENCE_MS = 6_000;

const MAX_ENTRIES = 60;
const MAX_LENGTH = 200_000;

export class AnswerCache {
  private readonly prefix: string;

  constructor(userId: string) {
    this.prefix = `budgetit:cache:${userId}:`;
  }

  get<T>(method: string, args: unknown[]): T | undefined {
    const stored = kv.get(this.prefix + slot(method, args));
    return stored ? (JSON.parse(stored) as T) : undefined;
  }

  set(method: string, args: unknown[], value: unknown): void {
    const text = JSON.stringify(value);
    if (text === undefined || text.length > MAX_LENGTH) return;

    const key = slot(method, args);
    const index = this.index().filter((entry) => entry !== key);
    index.push(key);
    while (index.length > MAX_ENTRIES) kv.remove(this.prefix + index.shift());
    if (kv.set(this.prefix + key, text)) kv.set(`${this.prefix}index`, JSON.stringify(index));
  }

  /** The most recent answer to any version of this question. */
  latest<T>(method: string): T | undefined {
    const key = this.index().findLast((entry) => entry.startsWith(`${method}:`));
    const stored = key ? kv.get(this.prefix + key) : null;
    return stored ? (JSON.parse(stored) as T) : undefined;
  }

  /** Every question of this kind with a remembered answer, newest first. */
  asked(method: string): unknown[][] {
    const prefix = `${method}:`;
    return this.index()
      .filter((entry) => entry.startsWith(prefix))
      .map((entry) => JSON.parse(entry.slice(prefix.length)) as unknown[])
      .reverse();
  }

  clear(): void {
    for (const key of this.index()) kv.remove(this.prefix + key);
    kv.remove(`${this.prefix}index`);
  }

  private index(): string[] {
    const stored = kv.get(`${this.prefix}index`);
    return stored ? (JSON.parse(stored) as string[]) : [];
  }
}

function slot(method: string, args: unknown[]): string {
  return `${method}:${JSON.stringify(args)}`;
}

/**
 * Fails every call at once while there is certainly no network, rather than
 * after however long the request takes to work that out for itself.
 */
export function whileConnected(base: Repository): Repository {
  return new Proxy(base, {
    get(target, property) {
      const method = target[property as keyof Repository] as (...args: unknown[]) => unknown;
      if (typeof method !== 'function') return method;
      return async (...args: unknown[]) => {
        if (knownOffline()) {
          throw new OfflineError("You're offline. Try again once you're connected.");
        }
        return method.apply(target, args);
      };
    },
  });
}

export function withOffline(
  base: Repository,
  outbox: Outbox,
  cache: AnswerCache,
  onReach: (reached: boolean) => void
): Repository {
  async function remember<T>(method: keyof Repository, args: unknown[]): Promise<T> {
    const call = base[method] as (...values: unknown[]) => Promise<T>;
    const saved = () => cache.get<T>(method, args) ?? standIn<T>(method, args);
    const answer = call(...args).then((value) => {
      // Kept even if it arrives after the wait below has given up on it.
      cache.set(method, args, value);
      return value;
    });

    try {
      const value = await (saved() === undefined ? answer : orGiveUp(answer));
      onReach(true);
      return value;
    } catch (error) {
      if (!(error instanceof OfflineError)) throw error;
      onReach(false);
      const known = saved();
      if (known === undefined) throw error;
      return known;
    }
  }

  /** An answer worked out from a different question's, when that is exact. */
  function standIn<T>(method: keyof Repository, args: unknown[]): T | undefined {
    if (method in LEDGER) return fromWiderList(method as LedgerRead, args[0] as LedgerQuery) as T;
    // Progress is asked for by day, so yesterday's answer sits under another key.
    if (method === 'goalProgress') return cache.latest<T>(method);
    if (method !== 'budgetProgress') return undefined;
    const day = args[0] as string;
    const latest = cache.latest<BudgetProgress[]>(method);
    const covers = latest?.every((entry) => entry.cycleStart <= day && day <= entry.cycleEnd);
    return covers ? (latest as T) : undefined;
  }

  /** One day, budget or category, picked out of a whole month already held. */
  function fromWiderList(method: LedgerRead, query: LedgerQuery): object[] | undefined {
    const { from, to } = query;
    if (!from || !to) return undefined;
    const wider = cache.asked(method).find(([asked]) => {
      const { from: start, to: end, ...narrowing } = asked as LedgerQuery;
      return !!start && !!end && start <= from && to <= end && Object.keys(narrowing).length === 0;
    });
    if (!wider) return undefined;

    const { day, text } = LEDGER[method];
    const search = query.search?.trim().toLowerCase();
    return cache
      .get<Record<string, string | null>[]>(method, wider)
      ?.filter(
        (row) =>
          row[day]! >= from &&
          row[day]! <= to &&
          (!query.budgetId || row.budgetId === query.budgetId) &&
          (!query.categoryId || row.categoryId === query.categoryId) &&
          (!query.goalId || row.goalId === query.goalId) &&
          (!search || !!(text && row[text]?.toLowerCase().includes(search)))
      )
      .slice(0, query.limit);
  }

  function detail(expense: PendingExpense): ExpenseDetail {
    const budgets = cache.get<Budget[]>('listBudgets', []) ?? [];
    const categories = cache.get<Category[]>('listCategories', []) ?? [];
    const budget = budgets.find((entry) => entry.id === expense.input.budgetId);
    const category = categories.find((entry) => entry.id === expense.input.categoryId);
    return {
      ...expense.input,
      id: expense.id,
      userId: null,
      createdAt: expense.createdAt,
      updatedAt: expense.createdAt,
      deletedAt: null,
      budgetName: budget?.name ?? '',
      budgetColorSlot: budget?.colorSlot ?? 0,
      categoryName: category?.name ?? null,
      categoryIcon: category?.icon ?? null,
      categoryColorSlot: category?.colorSlot ?? null,
    };
  }

  const overrides: Partial<Repository> = {
    async listExpenses(query) {
      const rows = await remember<ExpenseDetail[]>('listExpenses', [query]);
      const known = new Set(rows.map((row) => row.id));
      const waiting = outbox
        .pending()
        .filter((expense) => !known.has(expense.id) && matches(expense, query))
        .map(detail);
      return [...rows.filter((row) => !outbox.isDeleted(row.id)), ...waiting].sort(
        (a, b) => b.spentOn.localeCompare(a.spentOn) || b.createdAt.localeCompare(a.createdAt)
      );
    },

    async getExpense(id) {
      const waiting = outbox.pending().find((expense) => expense.id === id);
      return waiting ? detail(waiting) : base.getExpense(id);
    },

    async updateExpense(id, input) {
      if (outbox.update(id, input)) return;
      await outbox.settled();
      await base.updateExpense(id, input);
    },

    async deleteExpense(id) {
      if (outbox.pending().some((expense) => expense.id === id)) outbox.remove(id);
      else await base.deleteExpense(id);
    },

    async entryHistory() {
      const rows = await remember<Awaited<ReturnType<Repository['entryHistory']>>>(
        'entryHistory',
        []
      );
      const known = new Set(rows.map((row) => row.id));
      const waiting = outbox
        .pending()
        .filter((expense) => !known.has(expense.id))
        .map((expense) => ({ id: expense.id, createdAt: expense.createdAt, ...expense.input }))
        .reverse();
      return [...waiting, ...rows.filter((row) => !outbox.isDeleted(row.id))];
    },

    async categoryTotals(query) {
      const totals = (
        await remember<Awaited<ReturnType<Repository['categoryTotals']>>>('categoryTotals', [query])
      ).map((entry) => ({ ...entry }));

      for (const expense of outbox.pending()) {
        if (!matches(expense, query)) continue;
        const bucket = totals.find((entry) => entry.categoryId === expense.input.categoryId);
        if (bucket) {
          bucket.totalMinor += expense.input.amountMinor;
          continue;
        }
        const shown = detail(expense);
        totals.push({
          categoryId: shown.categoryId,
          name: shown.categoryName ?? 'Uncategorised',
          icon: shown.categoryIcon,
          colorSlot: shown.categoryColorSlot,
          totalMinor: shown.amountMinor,
        });
      }
      return totals.sort((a, b) => b.totalMinor - a.totalMinor);
    },

    async budgetProgress(onDay) {
      const progress = await remember<BudgetProgress[]>('budgetProgress', [onDay]);
      return progress.map((entry) => ({
        ...entry,
        spentMinor:
          entry.spentMinor +
          sum(
            (expense) =>
              expense.input.budgetId === entry.budget.id &&
              expense.input.spentOn >= entry.cycleStart &&
              expense.input.spentOn <= entry.cycleEnd
          ),
      }));
    },

    async monthFlow(from, to) {
      const flow = await remember<Awaited<ReturnType<Repository['monthFlow']>>>('monthFlow', [
        from,
        to,
      ]);
      const within = sum(({ input }) => input.spentOn >= from && input.spentOn <= to);
      // Logged before the user stated their balance, so already part of it.
      const { statedOn, statedAt } = flow;
      const counted = ({ createdAt, input }: PendingExpense) =>
        !!statedOn &&
        !!statedAt &&
        (input.spentOn < statedOn ||
          (input.spentOn === statedOn && Date.parse(createdAt) <= Date.parse(statedAt)));

      const openingMinor =
        flow.openingMinor - sum((expense) => expense.input.spentOn < from && !counted(expense));
      const outMinor = flow.outMinor + within;
      const availableMinor =
        flow.availableMinor -
        sum((expense) => expense.input.spentOn <= to && !counted(expense));
      return {
        ...flow,
        openingMinor,
        outMinor,
        netMinor: flow.netMinor - within,
        availableMinor,
        adjustedMinor:
          availableMinor - (openingMinor + flow.inMinor - outMinor - flow.savedMinor),
      };
    },

    async resetAllData() {
      await base.resetAllData();
      outbox.clear();
      cache.clear();
    },
  };

  function sum(include: (expense: PendingExpense) => boolean): number {
    return outbox
      .pending()
      .filter(include)
      .reduce((total, expense) => total + expense.input.amountMinor, 0);
  }

  return new Proxy(base, {
    get(target, property) {
      const method = property as keyof Repository;
      const override = overrides[method];
      if (override) return override;
      if (REMEMBERED.has(method)) return (...args: unknown[]) => remember(method, args);
      return target[method];
    },
  });
}

/** A weak signal can leave a request hanging far longer than anyone will wait. */
function orGiveUp<T>(answer: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new OfflineError('Timed out')), PATIENCE_MS);
    answer.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function matches({ input }: PendingExpense, query: ExpenseQuery): boolean {
  const search = query.search?.trim().toLowerCase();
  return (
    (!query.from || input.spentOn >= query.from) &&
    (!query.to || input.spentOn <= query.to) &&
    (!query.budgetId || input.budgetId === query.budgetId) &&
    (!query.categoryId || input.categoryId === query.categoryId) &&
    (!search || !!input.description?.toLowerCase().includes(search))
  );
}
