/**
 * Fill in the days that were missed, one after another.
 *
 * Falling a few days behind is where people give up on a tracker: every entry
 * means opening the form again and changing the date again. Here the pad stays
 * open and the day stays put until the user says that day is finished.
 */

import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { EntryPad } from '@/components/entry-pad';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { Button } from '@/components/ui/button';
import { Chip } from '@/components/ui/chip';
import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useData, useQuery } from '@/data/store';
import { useCaughtUp } from '@/hooks/use-caught-up';
import { useDismiss } from '@/hooks/use-dismiss';
import { useIsWide } from '@/hooks/use-is-wide';
import { useLogExpense } from '@/hooks/use-log-expense';
import { addDays, fromDayKey, today } from '@/lib/date';
import { formatMoney } from '@/lib/money';
import { missedDays } from '@/lib/suggestions';

export default function CatchUpScreen() {
  const { data: history } = useQuery((repo) => repo.entryHistory(), []);
  const { through } = useCaughtUp();
  // Decided once, when the history arrives. Worked out live, a day would drop
  // off the list the moment its first expense was logged.
  const [days, setDays] = useState<string[] | null>(null);
  if (history && days === null) {
    const missed = missedDays(history, today(), through);
    setDays(missed.length > 0 ? missed : [addDays(today(), -1)]);
  }

  return days ? <CatchUp days={days} /> : <ThemedView style={styles.fill} />;
}

function CatchUp({ days }: { days: string[] }) {
  const wide = useIsWide();
  const dismiss = useDismiss();
  const logExpense = useLogExpense();
  const { preferences } = useData();
  const { markCaughtUp } = useCaughtUp();
  const [index, setIndex] = useState(0);
  const day = days[index];

  const { data: logged = [] } = useQuery(
    (repo) => repo.listExpenses({ from: day, to: day }),
    [day]
  );
  const total = logged.reduce((sum, expense) => sum + expense.amountMinor, 0);
  const isLast = index === days.length - 1;

  function next() {
    if (!isLast) {
      setIndex(index + 1);
      return;
    }
    markCaughtUp(addDays(today(), -1));
    dismiss();
  }

  return (
    <ThemedView style={wide ? undefined : styles.fill}>
      <SafeAreaView edges={['bottom']} style={wide ? undefined : styles.fill}>
        <View style={[styles.content, !wide && styles.fill]}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.days}
            contentContainerStyle={styles.dayRow}>
            {days.map((entry, position) => (
              <Chip
                key={entry}
                label={dayName(entry)}
                selected={position === index}
                onPress={() => setIndex(position)}
              />
            ))}
          </ScrollView>

          <EntryPad key={day} day={day} autoFocus onLog={logExpense} />

          <View style={styles.footer}>
            <ThemedText type="label" themeColor="textSecondary" style={styles.count}>
              {logged.length === 0
                ? 'Nothing logged yet'
                : `${logged.length} logged, ${formatMoney(total, preferences.currencyCode)}`}
            </ThemedText>
            <Button
              label={
                isLast
                  ? 'Finish'
                  : logged.length === 0
                    ? `Nothing on ${dayName(day)}`
                    : `On to ${dayName(days[index + 1])}`
              }
              variant="secondary"
              onPress={next}
              style={styles.next}
            />
          </View>
          {!isLast && (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                markCaughtUp(addDays(today(), -1));
                dismiss();
              }}
              style={({ pressed }) => [styles.skip, pressed && styles.pressed]}>
              <ThemedText type="label" themeColor="textSecondary">
                Skip the rest
              </ThemedText>
            </Pressable>
          )}
        </View>
      </SafeAreaView>
    </ThemedView>
  );
}

/** Never more than a week back, so the weekday is enough to place it. */
function dayName(day: string): string {
  if (day === addDays(today(), -1)) return 'Yesterday';
  return fromDayKey(day).toLocaleDateString(undefined, { weekday: 'long' });
}

const styles = StyleSheet.create({
  fill: {
    flex: 1,
  },
  content: {
    padding: Spacing.three,
    paddingBottom: Spacing.one,
    gap: Spacing.two,
    alignSelf: 'center',
    width: '100%',
    maxWidth: MaxContentWidth,
  },
  days: {
    flexGrow: 0,
  },
  dayRow: {
    gap: Spacing.two,
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
  },
  count: {
    flex: 1,
  },
  next: {
    height: 44,
  },
  skip: {
    minHeight: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: {
    opacity: 0.6,
  },
});
