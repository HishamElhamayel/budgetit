/**
 * What the next expense will probably look like, judged from the last few
 * hundred. Pure functions over {@link HistoryEntry}, newest first.
 */

import type { HistoryEntry } from '@/db/types';
import { addDays } from '@/lib/date';

/** How many of a category's latest entries get a say in its budget. */
const VOTES = 10;
/** How far back a purchase still counts as a habit. */
const HABIT_DAYS = 60;
/** How far back catching up is offered. Beyond a week nobody remembers. */
const CATCH_UP_DAYS = 7;

/**
 * The budget a category is usually paid from.
 *
 * People know what they bought; which pot it came from is bookkeeping they'd
 * have to stop and think about. So the category picks the budget: the one most
 * of its recent entries used, with ties going to the latest. A category with no
 * history falls back to whatever was used last.
 */
export function budgetForCategory(
  history: HistoryEntry[],
  categoryId: string | null,
  budgetIds: string[]
): string | null {
  const live = history.filter((entry) => budgetIds.includes(entry.budgetId));
  const votes = new Map<string, number>();
  for (const entry of live.filter((item) => item.categoryId === categoryId).slice(0, VOTES)) {
    votes.set(entry.budgetId, (votes.get(entry.budgetId) ?? 0) + 1);
  }

  // Maps keep insertion order and the history is newest first, so a strict
  // comparison leaves ties with the most recent.
  let best: string | null = null;
  for (const [budgetId, count] of votes) {
    if (best === null || count > votes.get(best)!) best = budgetId;
  }
  return best ?? live[0]?.budgetId ?? budgetIds[0] ?? null;
}

export interface Repeat {
  key: string;
  amountMinor: number;
  description: string | null;
  categoryId: string | null;
  budgetId: string;
}

/**
 * Expenses logged at least twice lately for the same thing and the same amount,
 * most frequent first.
 */
export function frequentExpenses(
  history: HistoryEntry[],
  day: string,
  budgetIds: string[],
  categoryIds: string[],
  limit = 6
): Repeat[] {
  const since = addDays(day, -HABIT_DAYS);
  const found = new Map<string, Repeat & { count: number }>();

  for (const entry of history) {
    if (entry.spentOn < since || !budgetIds.includes(entry.budgetId)) continue;
    if (entry.categoryId && !categoryIds.includes(entry.categoryId)) continue;
    const description = entry.description?.trim() || null;
    // With neither a note nor a category there is nothing to call it.
    if (!description && !entry.categoryId) continue;

    const key = [description?.toLowerCase(), entry.categoryId, entry.amountMinor].join('|');
    const existing = found.get(key);
    if (existing) existing.count += 1;
    else {
      found.set(key, {
        key,
        amountMinor: entry.amountMinor,
        description,
        categoryId: entry.categoryId,
        budgetId: entry.budgetId,
        count: 1,
      });
    }
  }

  return [...found.values()]
    .filter((entry) => entry.count >= 2)
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}

/**
 * Recent days with nothing logged, oldest first.
 *
 * Today is left out because it isn't over. So is everything before the first
 * entry, or a new account would open with a week to account for.
 */
export function missedDays(
  history: HistoryEntry[],
  day: string,
  caughtUpThrough: string | null
): string[] {
  if (history.length === 0) return [];
  const logged = new Set(history.map((entry) => entry.spentOn));
  const first = history.reduce(
    (min, entry) => (entry.spentOn < min ? entry.spentOn : min),
    history[0].spentOn
  );

  const missed: string[] = [];
  for (let back = CATCH_UP_DAYS; back >= 1; back -= 1) {
    const candidate = addDays(day, -back);
    if (candidate <= first || logged.has(candidate)) continue;
    if (caughtUpThrough && candidate <= caughtUpThrough) continue;
    missed.push(candidate);
  }
  return missed;
}
