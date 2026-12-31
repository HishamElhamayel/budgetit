/**
 * An expense that logs itself. `/recurring/new` creates; `/recurring/<uuid>`
 * edits. `/recurring/new?from=<expense>` starts from one already logged.
 *
 * The date asked for is the *next* one rather than a day of the month, because
 * that is also the answer to "has this month's been counted yet".
 */

import { useLocalSearchParams, useNavigation } from 'expo-router';
import { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, TextInput, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Button } from '@/components/ui/button';
import { Chip } from '@/components/ui/chip';
import DateTimePicker from '@/components/ui/date-time-picker';
import { slotColor } from '@/constants/palette';
import { FieldText, MaxContentWidth, Radius, Spacing } from '@/constants/theme';
import type { RecurringInput } from '@/data/repository';
import { useData, useQuery } from '@/data/store';
import type { BudgetCycle } from '@/db/types';
import { useDismiss } from '@/hooks/use-dismiss';
import { useScheme } from '@/hooks/use-scheme';
import { useTheme } from '@/hooks/use-theme';
import { confirmDestructive } from '@/lib/confirm';
import { addDays, endOfMonth, fromDayKey, toDayKey, today } from '@/lib/date';
import { minorToInput, parseAmountToMinor } from '@/lib/money';

export default function RecurringScreen() {
  const { id, from } = useLocalSearchParams<{ id: string; from?: string }>();
  const navigation = useNavigation();
  const isNew = id === 'new';

  useEffect(() => {
    navigation.setOptions({ title: isNew ? 'New recurring expense' : 'Recurring expense' });
  }, [navigation, isNew]);

  // Undefined while loading, null when there is nothing to start from.
  const { data: start, loading } = useQuery(async (repo): Promise<RecurringInput | null> => {
    if (!isNew) return (await repo.listRecurring()).find((entry) => entry.id === id) ?? null;
    const expense = from ? await repo.getExpense(from) : null;
    return expense && { ...expense, cycle: 'monthly', nextOn: nextMonth(expense.spentOn) };
  }, [id, from, isNew]);

  if (loading && start === undefined) return <ThemedView style={styles.root} />;
  if (!isNew && !start) {
    return (
      <ThemedView style={styles.root}>
        <ThemedText style={styles.missing}>This recurring expense no longer exists.</ThemedText>
      </ThemedView>
    );
  }
  return <RecurringForm id={isNew ? null : id} start={start ?? null} />;
}

function RecurringForm({ id, start }: { id: string | null; start: RecurringInput | null }) {
  const theme = useTheme();
  const scheme = useScheme();
  const dismiss = useDismiss();
  const { budgets, categories, preferences, mutate } = useData();

  const [amount, setAmount] = useState(
    start ? minorToInput(start.amountMinor, preferences.currencyCode) : ''
  );
  const [description, setDescription] = useState(start?.description ?? '');
  const [budgetId, setBudgetId] = useState(start?.budgetId ?? budgets[0]?.id ?? null);
  const [categoryId, setCategoryId] = useState(start?.categoryId ?? null);
  const [cycle, setCycle] = useState<BudgetCycle>(start?.cycle ?? 'monthly');
  const [nextOn, setNextOn] = useState(start?.nextOn ?? today());
  const [busy, setBusy] = useState(false);

  const amountMinor = parseAmountToMinor(amount, preferences.currencyCode);

  async function save() {
    if (amountMinor === null || budgetId === null) return;
    const input: RecurringInput = {
      budgetId,
      categoryId,
      amountMinor,
      description: description.trim() || null,
      cycle,
      nextOn,
    };
    setBusy(true);
    try {
      await mutate(async (repo) => {
        if (id) await repo.updateRecurring(id, input);
        else await repo.createRecurring(input);
        // One due today should be in today's figures, not tomorrow's.
        await repo.postDueRecurring(today());
      });
      dismiss();
    } catch {
      // `mutate` has already said what went wrong.
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!id) return;
    const confirmed = await confirmDestructive(
      'Stop this recurring expense?',
      'Nothing more will be logged for it. What it already logged stays.',
      'Stop'
    );
    if (!confirmed) return;
    try {
      await mutate((repo) => repo.deleteRecurring(id));
      dismiss();
    } catch {
      // As above.
    }
  }

  return (
    <ThemedView style={styles.root}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Field label={`Amount (${preferences.currencyCode})`}>
          <TextInput
            value={amount}
            onChangeText={setAmount}
            placeholder="0.00"
            placeholderTextColor={theme.textMuted}
            keyboardType="decimal-pad"
            inputMode="decimal"
            autoFocus={start === null}
            accessibilityLabel="Amount"
            style={[
              styles.input,
              styles.amount,
              { backgroundColor: theme.backgroundElement, color: theme.text },
            ]}
          />
        </Field>

        <Field label="What is it?">
          <TextInput
            value={description}
            onChangeText={setDescription}
            placeholder="Rent, Netflix, gym…"
            placeholderTextColor={theme.textMuted}
            maxLength={500}
            accessibilityLabel="Description"
            style={[styles.input, { backgroundColor: theme.backgroundElement, color: theme.text }]}
          />
        </Field>

        <Field label="Repeats">
          <View style={styles.wrap}>
            <Chip
              label="Every month"
              selected={cycle === 'monthly'}
              onPress={() => setCycle('monthly')}
            />
            <Chip
              label="Every week"
              selected={cycle === 'weekly'}
              onPress={() => setCycle('weekly')}
            />
          </View>
        </Field>

        <Field label="Next due">
          <View style={styles.wrap}>
            <DateTimePicker
              value={fromDayKey(nextOn)}
              mode="date"
              display="compact"
              themeVariant={scheme}
              accentColor={theme.accent}
              onValueChange={(_, date) => {
                if (date) setNextOn(toDayKey(date));
              }}
            />
          </View>
          <ThemedText type="label" themeColor="textSecondary">
            {nextOn < today()
              ? 'Every one due since then will be logged when you save.'
              : 'Logged the first time you open budgetit on or after that day.'}
          </ThemedText>
        </Field>

        <Field label="Category">
          <View style={styles.wrap}>
            {categories.map((category) => (
              <Chip
                key={category.id}
                label={category.name}
                icon={category.icon}
                color={slotColor(category.colorSlot, scheme)}
                selected={categoryId === category.id}
                onPress={() => setCategoryId(categoryId === category.id ? null : category.id)}
              />
            ))}
          </View>
        </Field>

        <Field label="Budget">
          <View style={styles.wrap}>
            {budgets.map((budget) => (
              <Chip
                key={budget.id}
                label={budget.name}
                color={slotColor(budget.colorSlot, scheme)}
                selected={budgetId === budget.id}
                onPress={() => setBudgetId(budget.id)}
              />
            ))}
          </View>
        </Field>

        <Button
          label={id ? 'Save changes' : 'Add recurring expense'}
          onPress={() => void save()}
          disabled={amountMinor === null || budgetId === null}
          busy={busy}
        />
        {id && <Button label="Stop repeating" variant="danger" onPress={() => void remove()} />}
      </ScrollView>
    </ThemedView>
  );
}

/** The same day next month, or its last day when it is shorter. */
function nextMonth(day: string): string {
  const firstOfNext = addDays(endOfMonth(day), 1);
  const same = `${firstOfNext.slice(0, 8)}${day.slice(8)}`;
  const last = endOfMonth(firstOfNext);
  return same > last ? last : same;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <View style={styles.field}>
      <ThemedText type="label" themeColor="textSecondary">
        {label}
      </ThemedText>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  content: {
    padding: Spacing.three,
    paddingBottom: Spacing.six,
    gap: Spacing.four,
    alignSelf: 'center',
    width: '100%',
    maxWidth: MaxContentWidth,
  },
  field: {
    gap: Spacing.two,
  },
  wrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: Spacing.two,
  },
  input: {
    ...FieldText,
    borderRadius: Radius.control,
    paddingHorizontal: Spacing.three,
    paddingVertical: 14,
  },
  amount: {
    fontSize: 24,
    lineHeight: 30,
    fontWeight: '700',
  },
  missing: {
    padding: Spacing.four,
  },
});
