/**
 * Everything that couldn't be filed without the user.
 *
 * Mostly purchases from a shop seen for the first time: one tap says what it
 * was, and the next one from there files itself. Expenses the server refused are
 * here too, and below them the ones that did file themselves, so a wrong guess
 * can be found and corrected in the same place.
 */

import { useRouter } from 'expo-router';
import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { useToast } from '@/components/toast';
import { Card } from '@/components/ui/card';
import { Chip } from '@/components/ui/chip';
import { slotColor } from '@/constants/palette';
import { FieldText, MaxContentWidth, Radius, Spacing, Type } from '@/constants/theme';
import { useData, useQuery } from '@/data/store';
import { newId } from '@/db/ids';
import type { CapturedPurchase, HistoryEntry } from '@/db/types';
import { useScheme } from '@/hooks/use-scheme';
import { useTheme } from '@/hooks/use-theme';
import { formatDayLabel } from '@/lib/date';
import { formatMoney, minorToInput, parseAmountToMinor } from '@/lib/money';
import { budgetForCategory } from '@/lib/suggestions';

export default function ReviewScreen() {
  const router = useRouter();
  const { preferences, categories, unsent, retryUnsent, discardUnsent } = useData();
  const { data: purchases, loading } = useQuery((repo) => repo.pendingPurchases(), []);
  const { data: history = [] } = useQuery((repo) => repo.entryHistory(), []);
  const { data: autoFiled = [] } = useQuery((repo) => repo.autoFiledExpenses(10), []);
  // Hidden the moment they're dealt with, rather than when the server confirms,
  // so a run of them can be tapped through without waiting on each.
  const [done, setDone] = useState<string[]>([]);

  const refused = unsent.filter((expense) => expense.error);
  const waiting = (purchases ?? []).filter((purchase) => !done.includes(purchase.id));
  const currencyCode = preferences.currencyCode;

  return (
    <ThemedView style={styles.root}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {refused.map((expense) => (
          <Card key={expense.id}>
            <ThemedText type="heading">
              {expense.input.description ??
                categories.find((entry) => entry.id === expense.input.categoryId)?.name ??
                'Expense'}
              , {formatMoney(expense.input.amountMinor, currencyCode)}
            </ThemedText>
            <ThemedText type="label" themeColor="textSecondary">
              This expense couldn&apos;t be saved. {expense.error}
            </ThemedText>
            <View style={styles.wrap}>
              <Chip label="Edit" onPress={() => router.push(`/expense/${expense.id}`)} />
              <Chip label="Try again" onPress={() => retryUnsent(expense.id)} />
              <Chip label="Discard" onPress={() => discardUnsent(expense.id)} />
            </View>
          </Card>
        ))}

        {waiting.map((purchase) => (
          <PurchaseCard
            key={purchase.id}
            purchase={purchase}
            history={history}
            onDone={(isDone) =>
              setDone((current) =>
                isDone
                  ? [...current, purchase.id]
                  : current.filter((entry) => entry !== purchase.id)
              )
            }
          />
        ))}

        {waiting.length === 0 && refused.length === 0 && (
          <ThemedText themeColor="textSecondary" style={styles.empty}>
            {loading && !purchases
              ? 'Loading…'
              : 'Nothing to review. Purchases from new places will wait here.'}
          </ThemedText>
        )}

        {autoFiled.length > 0 && (
          <Card title="Filed for you">
            {autoFiled.map((expense) => (
              <Pressable
                key={expense.id}
                accessibilityRole="button"
                onPress={() => router.push(`/expense/${expense.id}`)}
                style={({ pressed }) => [styles.row, pressed && styles.pressed]}>
                <View style={styles.rowText}>
                  <ThemedText numberOfLines={1}>{expense.description ?? 'Purchase'}</ThemedText>
                  <ThemedText type="label" themeColor="textSecondary" numberOfLines={1}>
                    {[formatDayLabel(expense.spentOn), expense.budgetName, expense.categoryName]
                      .filter(Boolean)
                      .join(' · ')}
                  </ThemedText>
                </View>
                <ThemedText tabular>{formatMoney(expense.amountMinor, currencyCode)}</ThemedText>
              </Pressable>
            ))}
            <ThemedText type="label" themeColor="textSecondary">
              Tap one to correct it. The next purchase from there will follow.
            </ThemedText>
          </Card>
        )}
      </ScrollView>
    </ThemedView>
  );
}

function PurchaseCard({
  purchase,
  history,
  onDone,
}: {
  purchase: CapturedPurchase;
  history: HistoryEntry[];
  onDone: (done: boolean) => void;
}) {
  const theme = useTheme();
  const scheme = useScheme();
  const showToast = useToast();
  const { budgets, categories, preferences, mutate } = useData();
  const currencyCode = preferences.currencyCode;
  const foreign = purchase.currencyCode !== null && purchase.currencyCode !== currencyCode;

  // The amount is only a field when it can't be trusted as it stands.
  const askAmount = purchase.amountMinor === null || foreign;
  const [amount, setAmount] = useState('');
  const [name, setName] = useState(purchase.merchant ?? '');
  const [pickedBudget, setPickedBudget] = useState<string | null>(null);

  const amountMinor = askAmount ? parseAmountToMinor(amount, currencyCode) : purchase.amountMinor;
  const budgetIds = budgets.map((budget) => budget.id);

  async function file(categoryId: string | null) {
    const budgetId = pickedBudget ?? budgetForCategory(history, categoryId, budgetIds);
    if (amountMinor === null || budgetId === null) return;
    onDone(true);
    try {
      await mutate((repo) =>
        repo.filePurchase(purchase.id, newId(), {
          budgetId,
          categoryId,
          amountMinor,
          description: name.trim() || null,
          spentOn: purchase.spentOn,
        })
      );
      showToast({
        message: `${name.trim() || 'Purchase'} logged to ${
          budgets.find((budget) => budget.id === budgetId)?.name
        }`,
        action: { label: 'Undo', onPress: () => void undo((repo) => repo.unfilePurchase(purchase.id)) },
      });
    } catch {
      onDone(false);
    }
  }

  async function dismiss() {
    onDone(true);
    try {
      await mutate((repo) => repo.dismissPurchase(purchase.id));
      showToast({
        message: 'Purchase ignored',
        action: { label: 'Undo', onPress: () => void undo((repo) => repo.restorePurchase(purchase.id)) },
      });
    } catch {
      onDone(false);
    }
  }

  async function undo(work: Parameters<typeof mutate<void>>[0]) {
    try {
      await mutate(work);
      onDone(false);
    } catch {
      // `mutate` has already said so.
    }
  }

  return (
    <Card>
      <View style={styles.head}>
        <View style={styles.rowText}>
          {purchase.merchant ? (
            <ThemedText type="heading" numberOfLines={2}>
              {purchase.merchant}
            </ThemedText>
          ) : (
            <TextInput
              value={name}
              onChangeText={setName}
              placeholder="Where was it?"
              placeholderTextColor={theme.textMuted}
              maxLength={200}
              accessibilityLabel="Where the purchase was made"
              style={[styles.input, { backgroundColor: theme.background, color: theme.text }]}
            />
          )}
          <ThemedText type="label" themeColor="textSecondary">
            {formatDayLabel(purchase.spentOn)}
          </ThemedText>
        </View>
        {askAmount ? (
          <TextInput
            value={amount}
            onChangeText={setAmount}
            placeholder={currencyCode}
            placeholderTextColor={theme.textMuted}
            inputMode="decimal"
            accessibilityLabel={`Amount in ${currencyCode}`}
            style={[
              styles.input,
              styles.amountInput,
              { backgroundColor: theme.background, color: theme.text },
            ]}
          />
        ) : (
          <ThemedText style={styles.amount} tabular>
            {formatMoney(purchase.amountMinor!, currencyCode)}
          </ThemedText>
        )}
      </View>

      {explain(purchase, currencyCode) && (
        <ThemedText type="label" themeColor="textSecondary">
          {explain(purchase, currencyCode)}
        </ThemedText>
      )}
      {purchase.rawText && (purchase.reason === 'unreadable' || !purchase.merchant) && (
        <ThemedText type="label" style={[styles.quote, { borderLeftColor: theme.border }]}>
          {purchase.rawText}
        </ThemedText>
      )}

      <View style={styles.wrap}>
        {categories.map((category) => (
          <Chip
            key={category.id}
            label={category.name}
            icon={category.icon}
            color={slotColor(category.colorSlot, scheme)}
            style={amountMinor === null && styles.dormant}
            accessibilityLabel={`Save as ${category.name}`}
            onPress={() => void file(category.id)}
          />
        ))}
        <Chip
          label="No category"
          style={amountMinor === null && styles.dormant}
          onPress={() => void file(null)}
        />
      </View>

      {budgets.length > 1 && (
        <View style={styles.field}>
          <ThemedText type="label" themeColor="textSecondary">
            Paid from
          </ThemedText>
          <View style={styles.wrap}>
            <Chip
              label="Usual budget"
              selected={pickedBudget === null}
              onPress={() => setPickedBudget(null)}
            />
            {budgets.map((budget) => (
              <Chip
                key={budget.id}
                label={budget.name}
                color={slotColor(budget.colorSlot, scheme)}
                selected={pickedBudget === budget.id}
                onPress={() => setPickedBudget(budget.id)}
              />
            ))}
          </View>
        </View>
      )}

      <Pressable
        accessibilityRole="button"
        onPress={() => void dismiss()}
        style={({ pressed }) => [styles.dismiss, pressed && styles.pressed]}>
        <ThemedText type="label" themeColor="textSecondary">
          Not an expense
        </ThemedText>
      </Pressable>
    </Card>
  );
}

/** Why this one stopped here. A new shop needs no explaining. */
function explain(purchase: CapturedPurchase, currencyCode: string): string | null {
  switch (purchase.reason) {
    case 'unreadable':
      return 'No amount could be read from this one. Type it in, then pick a category.';
    case 'other_currency':
      return `${purchase.currencyCode} ${minorToInput(purchase.amountMinor ?? 0, 'USD')}. Enter what it cost in ${currencyCode}, then pick a category.`;
    case 'maybe_duplicate':
      return 'You already have an expense for this amount on the same day.';
    default:
      return null;
  }
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  content: {
    padding: Spacing.three,
    paddingBottom: Spacing.six,
    gap: Spacing.three,
    alignSelf: 'center',
    width: '100%',
    maxWidth: MaxContentWidth,
  },
  empty: {
    textAlign: 'center',
    paddingVertical: Spacing.five,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: Spacing.three,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    minHeight: 48,
  },
  rowText: {
    flex: 1,
    minWidth: 0,
    gap: Spacing.half,
  },
  amount: {
    ...Type.figure,
  },
  input: {
    ...FieldText,
    borderRadius: Radius.control,
    paddingHorizontal: Spacing.three,
    paddingVertical: 12,
  },
  amountInput: {
    width: 120,
    textAlign: 'right',
  },
  quote: {
    borderLeftWidth: 2,
    paddingLeft: Spacing.three,
  },
  wrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.two,
  },
  field: {
    gap: Spacing.two,
  },
  dormant: {
    opacity: 0.5,
  },
  dismiss: {
    minHeight: 44,
    justifyContent: 'center',
    alignSelf: 'flex-start',
  },
  pressed: {
    opacity: 0.6,
  },
});
