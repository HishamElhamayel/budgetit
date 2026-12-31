/**
 * Say what you actually have.
 *
 * The balance is worked out from everything logged, so it is only as good as
 * the logging. After a gap nobody is going to reconstruct a month of purchases;
 * they know what is in the account, and that is the only number needed to carry
 * on. Past entries are left alone — see the set_balance migration for how.
 */

import { useState } from 'react';
import { ScrollView, StyleSheet, TextInput, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { useToast } from '@/components/toast';
import { Button } from '@/components/ui/button';
import { FieldText, MaxContentWidth, Radius, Spacing } from '@/constants/theme';
import { useData, useQuery } from '@/data/store';
import { useCaughtUp } from '@/hooks/use-caught-up';
import { useDismiss } from '@/hooks/use-dismiss';
import { useTheme } from '@/hooks/use-theme';
import { addDays, periodRange, today } from '@/lib/date';
import { formatMoney, parseAmountToMinor } from '@/lib/money';

export default function BalanceScreen() {
  const theme = useTheme();
  const dismiss = useDismiss();
  const showToast = useToast();
  const { preferences, mutate } = useData();
  const { markCaughtUp } = useCaughtUp();
  const { currencyCode, periodStartDay } = preferences;

  const [amount, setAmount] = useState('');
  const [saving, setSaving] = useState(false);

  // The same window as Home, so the figure quoted here is the one just tapped.
  const { start, end } = periodRange(today(), periodStartDay);
  const { data: flow } = useQuery((repo) => repo.monthFlow(start, end), [start, end]);
  const { data: goals } = useQuery((repo) => repo.goalProgress(today()), []);
  const setAside = (goals ?? []).reduce((total, goal) => total + goal.savedMinor, 0);

  // Everywhere else zero is a slip. Here it is an answer.
  const amountMinor = /^[0٠۰]+([.,٫][0٠۰]*)?$/.test(amount.trim())
    ? 0
    : parseAmountToMinor(amount, currencyCode);

  async function save() {
    if (amountMinor === null || saving) return;
    setSaving(true);
    try {
      const id = await mutate((repo) => repo.setBalance(amountMinor, today()));
      // The days before this no longer need filling in for the balance's sake.
      markCaughtUp(addDays(today(), -1));
      showToast({
        message: `Balance set to ${formatMoney(amountMinor, currencyCode)}`,
        action: {
          label: 'Undo',
          onPress: () => void mutate((repo) => repo.deleteBalance(id)).catch(() => {}),
        },
      });
      dismiss();
    } catch {
      // `mutate` has said why. The amount stays, to try again with.
      setSaving(false);
    }
  }

  return (
    <ThemedView style={styles.root}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.field}>
          <ThemedText type="heading">How much do you have to spend right now?</ThemedText>
          <TextInput
            value={amount}
            onChangeText={setAmount}
            placeholder="0"
            placeholderTextColor={theme.textMuted}
            inputMode="decimal"
            autoFocus
            maxLength={16}
            onSubmitEditing={() => void save()}
            accessibilityLabel={`What you have, in ${currencyCode}`}
            style={[styles.input, { color: theme.text, backgroundColor: theme.backgroundElement }]}
          />
          {flow && (
            <ThemedText type="label" themeColor="textSecondary">
              budgetit has you at {formatMoney(flow.availableMinor, currencyCode)}.
            </ThemedText>
          )}
          {setAside > 0 && (
            <ThemedText type="label" themeColor="textSecondary">
              Leave out the {formatMoney(setAside, currencyCode)} you&apos;ve set aside for goals.
            </ThemedText>
          )}
        </View>

        <ThemedText type="label" themeColor="textSecondary">
          Your balance carries on from this amount. Everything you logged before stays in Activity,
          and the difference isn&apos;t counted as income or spending.
        </ThemedText>

        <Button
          label="Set balance"
          onPress={() => void save()}
          disabled={amountMinor === null || saving}
        />
      </ScrollView>
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  content: {
    padding: Spacing.three,
    gap: Spacing.four,
    alignSelf: 'center',
    width: '100%',
    maxWidth: MaxContentWidth,
  },
  field: {
    gap: Spacing.two,
  },
  input: {
    ...FieldText,
    fontSize: 24,
    // Must override the shared 20px line height, or descenders are clipped.
    lineHeight: 30,
    fontWeight: '700',
    letterSpacing: 0,
    fontVariant: ['tabular-nums'],
    paddingVertical: 14,
    paddingHorizontal: Spacing.three,
    borderRadius: Radius.control,
  },
});
