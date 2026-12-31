import { useCallback } from 'react';

import { useToast } from '@/components/toast';
import type { ExpenseInput } from '@/data/repository';
import { useData } from '@/data/store';
import { formatMoney } from '@/lib/money';

/** Log an expense and say so, with an Undo. Everything that logs goes through here. */
export function useLogExpense(): (input: ExpenseInput) => string {
  const { logExpense, undoExpense, budgets, categories, preferences } = useData();
  const showToast = useToast();
  const currencyCode = preferences.currencyCode;

  return useCallback(
    (input) => {
      const id = logExpense(input);
      const name =
        input.description ??
        categories.find((entry) => entry.id === input.categoryId)?.name ??
        'Expense';
      const budget = budgets.find((entry) => entry.id === input.budgetId)?.name;
      showToast({
        message: `${name}, ${formatMoney(input.amountMinor, currencyCode)} logged${
          budget ? ` to ${budget}` : ''
        }`,
        action: { label: 'Undo', onPress: () => undoExpense(id) },
      });
      return id;
    },
    [logExpense, undoExpense, budgets, categories, currencyCode, showToast]
  );
}
