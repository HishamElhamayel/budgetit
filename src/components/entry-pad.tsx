/**
 * The entry pad — the one element the whole app is built around.
 *
 * Two moves: type the amount, tap what it was for. The tap *is* the save. There
 * is no button to find afterwards and nothing to scroll past, because everything
 * else has an answer already: the date is today, and the budget is whichever one
 * that category is usually paid from. Those sit behind one line, for the times
 * they're wrong.
 *
 * The digits are the pad's own keys rather than the system keyboard. That one
 * slides up over the bottom half of the screen — where the categories are — and
 * in a browser it can't be opened without a tap on the field first.
 */

import { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';

import { BudgetDrain } from '@/components/expense-form';
import { ThemedText } from '@/components/themed-text';
import { Chip } from '@/components/ui/chip';
import DateTimePicker from '@/components/ui/date-time-picker';
import { GlyphDisc } from '@/components/ui/glyph';
import { currencyDigits } from '@/constants/currencies';
import { slotColor } from '@/constants/palette';
import { FieldText, Radius, Spacing, Type } from '@/constants/theme';
import type { ExpenseInput } from '@/data/repository';
import { useData, useQuery } from '@/data/store';
import { useIsWide } from '@/hooks/use-is-wide';
import { useScheme } from '@/hooks/use-scheme';
import { useTheme } from '@/hooks/use-theme';
import { addDays, formatDayLabel, fromDayKey, toDayKey, today } from '@/lib/date';
import { currencySymbol, formatMoney, parseAmountToMinor } from '@/lib/money';
import { budgetForCategory, frequentExpenses } from '@/lib/suggestions';

/** Longest amount the display can hold, and more than anyone will type. */
const MAX_LENGTH = 10;

export function EntryPad({
  day,
  budgetHint = null,
  autoFocus = false,
  onLog,
}: {
  /** Fix the date, and leave the choice of one out. */
  day?: string;
  /** A budget the user has already picked elsewhere on the screen. */
  budgetHint?: string | null;
  /** Put the cursor in the amount. Wide layout only; a phone has the keys. */
  autoFocus?: boolean;
  onLog: (input: ExpenseInput) => void;
}) {
  const wide = useIsWide();
  const theme = useTheme();
  const scheme = useScheme();
  const { budgets, categories, preferences } = useData();
  const { data: history = [] } = useQuery((repo) => repo.entryHistory(), []);

  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  // Null means "not chosen": today, and whatever the category implies. Kept that
  // way instead of filled in, so a pad left open overnight still means today.
  const [pickedDay, setPickedDay] = useState<string | null>(null);
  const [pickedBudget, setPickedBudget] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  const currencyCode = preferences.currencyCode;
  const decimals = Math.min(2, currencyDigits(currencyCode));
  const amountMinor = parseAmountToMinor(amount, currencyCode);
  const spentOn = day ?? pickedDay ?? today();
  const budgetIds = budgets.map((budget) => budget.id);
  const chosenBudget = budgets.find((budget) => budget.id === (pickedBudget ?? budgetHint)) ?? null;

  const repeats = frequentExpenses(
    history,
    today(),
    budgetIds,
    categories.map((category) => category.id)
  );

  function log(input: Omit<ExpenseInput, 'spentOn'>) {
    onLog({ ...input, spentOn });
    // Every field, date and budget included. The next expense starts from the
    // defaults, so correcting one can't quietly misfile the one after it.
    setAmount('');
    setNote('');
    setPickedDay(null);
    setPickedBudget(null);
    setExpanded(false);
  }

  function logTo(categoryId: string | null) {
    const budgetId = chosenBudget?.id ?? budgetForCategory(history, categoryId, budgetIds);
    if (amountMinor === null || budgetId === null) return;
    log({ budgetId, categoryId, amountMinor, description: note.trim() || null });
  }

  function press(key: string) {
    setAmount((current) => pressKey(current, key, decimals));
  }

  // A narrow browser window still has a real keyboard attached. Only while
  // nothing else is taking the typing.
  useEffect(() => {
    if (Platform.OS !== 'web' || wide) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const typing = document.activeElement?.matches('input, textarea, select');
      if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
      const key = event.key === ',' ? '.' : event.key;
      if (/^[0-9.]$/.test(key) || key === 'Backspace') {
        setAmount((current) => pressKey(current, key, decimals));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [wide, decimals]);

  const budgetName = (categoryId: string | null) =>
    budgets.find(
      (budget) => budget.id === (chosenBudget?.id ?? budgetForCategory(history, categoryId, budgetIds))
    )?.name;

  const summary = [
    day ? null : formatDayLabel(spentOn),
    chosenBudget?.name,
    note.trim() || null,
  ].filter(Boolean);

  const tiles = (
    <View style={styles.tiles}>
      {categories.map((category) => (
        <Tile
          key={category.id}
          name={category.name}
          caption={budgetName(category.id)}
          icon={category.icon}
          color={slotColor(category.colorSlot, scheme)}
          disabled={amountMinor === null}
          onPress={() => logTo(category.id)}
        />
      ))}
      <Tile
        name="No category"
        caption={budgetName(null)}
        icon="tag"
        color={theme.textMuted}
        disabled={amountMinor === null}
        onPress={() => logTo(null)}
      />
    </View>
  );

  return (
    <View style={[styles.root, !wide && styles.fill]}>
      <View style={styles.amountRow}>
        <ThemedText type="figure" themeColor="textMuted">
          {currencySymbol(currencyCode)}
        </ThemedText>
        {wide ? (
          <TextInput
            value={amount}
            onChangeText={setAmount}
            autoFocus={autoFocus}
            placeholder="0"
            placeholderTextColor={theme.textMuted}
            inputMode="decimal"
            maxLength={MAX_LENGTH + 3}
            accessibilityLabel="Amount"
            style={[styles.amount, styles.amountInput, { color: theme.text }]}
          />
        ) : (
          <ThemedText
            style={[styles.amount, { color: amount ? theme.text : theme.textMuted }]}
            numberOfLines={1}
            adjustsFontSizeToFit
            accessibilityLabel={`Amount, ${amount || '0'}`}
            accessibilityLiveRegion="polite">
            {amount || '0'}
          </ThemedText>
        )}
      </View>

      <Pressable
        onPress={() => setExpanded((open) => !open)}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={day ? 'Add a note or choose a budget' : 'Change the date, budget or note'}
        style={({ pressed }) => [styles.summary, wide && styles.start, pressed && styles.pressed]}>
        {summary.length > 0 && (
          <ThemedText
            type="label"
            themeColor="textSecondary"
            numberOfLines={1}
            style={styles.shrink}>
            {summary.join(' · ')}
          </ThemedText>
        )}
        <ThemedText type="label" themeColor="accentInk">
          {expanded ? 'Done' : day ? 'Note, budget' : 'Date, note, budget'}
        </ThemedText>
      </Pressable>

      {expanded && (
        <View style={styles.details}>
          <View style={[styles.noteWrap, { backgroundColor: wide ? theme.background : theme.backgroundElement }]}>
            <TextInput
              value={note}
              onChangeText={setNote}
              placeholder="What was it for?"
              placeholderTextColor={theme.textMuted}
              // Matches `expenses_description_length` in the input_bounds migration.
              maxLength={500}
              returnKeyType="done"
              onSubmitEditing={() => setExpanded(false)}
              accessibilityLabel="Note"
              style={[styles.note, { color: theme.text }]}
            />
          </View>
          {!day && (
            <View style={styles.wrap}>
              {[today(), addDays(today(), -1)].map((option) => (
                <Chip
                  key={option}
                  label={formatDayLabel(option)}
                  selected={spentOn === option}
                  onPress={() => setPickedDay(option === today() ? null : option)}
                />
              ))}
              {Platform.OS === 'android' ? (
                <Chip
                  label={formatDayLabel(addDays(today(), -2))}
                  selected={spentOn === addDays(today(), -2)}
                  onPress={() => setPickedDay(addDays(today(), -2))}
                />
              ) : (
                <DateTimePicker
                  value={fromDayKey(spentOn)}
                  mode="date"
                  maximumDate={new Date()}
                  display="compact"
                  themeVariant={scheme}
                  accentColor={theme.accent}
                  onValueChange={(_, date) => {
                    if (date) setPickedDay(toDayKey(date));
                  }}
                />
              )}
            </View>
          )}
          <View style={styles.wrap}>
            <Chip
              label="Usual budget"
              selected={chosenBudget === null}
              onPress={() => setPickedBudget(null)}
            />
            {budgets.map((budget) => (
              <Chip
                key={budget.id}
                label={budget.name}
                color={slotColor(budget.colorSlot, scheme)}
                selected={chosenBudget?.id === budget.id}
                onPress={() => setPickedBudget(budget.id)}
              />
            ))}
          </View>
        </View>
      )}

      {chosenBudget && <ChosenBudget budgetId={chosenBudget.id} pendingMinor={amountMinor ?? 0} />}

      {/* One line that is either a shortcut or the next instruction. It keeps its
          height, so the tiles don't move as the first digit lands. */}
      <View style={[styles.hint, wide && styles.hintStart]}>
        {amount === '' && repeats.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={[styles.repeats, wide && styles.start]}>
            {repeats.map((repeat) => {
              const category = categories.find((entry) => entry.id === repeat.categoryId);
              const name = repeat.description ?? category?.name ?? 'Expense';
              const money = formatMoney(repeat.amountMinor, currencyCode);
              return (
                <Chip
                  key={repeat.key}
                  label={`${name}  ${money}`}
                  icon={category?.icon}
                  color={category ? slotColor(category.colorSlot, scheme) : undefined}
                  accessibilityLabel={`Log ${name}, ${money}, again`}
                  onPress={() =>
                    log({
                      budgetId: chosenBudget?.id ?? repeat.budgetId,
                      categoryId: repeat.categoryId,
                      amountMinor: repeat.amountMinor,
                      description: repeat.description,
                    })
                  }
                />
              );
            })}
          </ScrollView>
        ) : (
          <ThemedText type="label" themeColor={amountMinor === null ? 'textMuted' : 'textSecondary'}>
            {amountMinor === null ? 'Type an amount' : 'Tap what it was for to save it'}
          </ThemedText>
        )}
      </View>

      {wide ? (
        tiles
      ) : (
        <>
          <ScrollView style={styles.fill} keyboardShouldPersistTaps="handled">
            {tiles}
          </ScrollView>
          <Keypad decimals={decimals} onPress={press} onClear={() => setAmount('')} />
        </>
      )}
    </View>
  );
}

/** What pressing a key does to the amount typed so far. */
function pressKey(current: string, key: string, decimals: number): string {
  if (key === 'Backspace') return current.slice(0, -1);
  if (key === '.') {
    if (decimals === 0 || current.includes('.')) return current;
    return `${current || '0'}.`;
  }
  if (current.length >= MAX_LENGTH) return current;
  const fraction = current.split('.')[1];
  if (fraction !== undefined && fraction.length >= decimals) return current;
  // A leading zero is replaced, not built on: "05" is nobody's price.
  return current === '0' ? key : current + key;
}

function ChosenBudget({ budgetId, pendingMinor }: { budgetId: string; pendingMinor: number }) {
  const { preferences } = useData();
  const { data: progress } = useQuery((repo) => repo.budgetProgress(today()), []);
  const entry = progress?.find((item) => item.budget.id === budgetId);
  if (!entry) return null;
  return (
    <BudgetDrain
      budget={entry.budget}
      spentMinor={entry.spentMinor}
      pendingMinor={pendingMinor}
      daysLeft={entry.daysLeft}
      currencyCode={preferences.currencyCode}
    />
  );
}

function Tile({
  name,
  caption,
  icon,
  color,
  disabled,
  onPress,
}: {
  name: string;
  /** The budget it will be paid from. Shown, because it was chosen for the user. */
  caption?: string;
  icon: string;
  color: string;
  disabled: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      accessibilityLabel={caption ? `Save as ${name}, from ${caption}` : `Save as ${name}`}
      style={({ pressed, focused }: { pressed: boolean; focused?: boolean }) => [
        styles.tile,
        { backgroundColor: theme.backgroundElement, borderColor: focused ? theme.text : theme.border },
        disabled && styles.dormant,
        pressed && { backgroundColor: theme.accentWash, borderColor: theme.accent },
      ]}>
      <GlyphDisc icon={icon} color={color} size={30} />
      <ThemedText type="label" numberOfLines={1}>
        {name}
      </ThemedText>
      {/* Always drawn, so tiles stay one height with or without a budget. */}
      <ThemedText type="micro" themeColor="textSecondary" numberOfLines={1}>
        {caption ?? ' '}
      </ThemedText>
    </Pressable>
  );
}

const KEYS = [
  ['1', '2', '3'],
  ['4', '5', '6'],
  ['7', '8', '9'],
  ['.', '0', 'Backspace'],
];

function Keypad({
  decimals,
  onPress,
  onClear,
}: {
  decimals: number;
  onPress: (key: string) => void;
  onClear: () => void;
}) {
  const theme = useTheme();
  // A screen reader activates a key without ever pressing it down, so the click
  // counts when no press came before it.
  const pressedDown = useRef(false);
  return (
    <View style={styles.keypad}>
      {KEYS.map((row) => (
        <View key={row[0]} style={styles.keyRow}>
          {row.map((key) => {
            // A currency with no small change gets a gap where the point would be.
            if (key === '.' && decimals === 0) return <View key={key} style={styles.key} />;
            return (
              <Pressable
                key={key}
                // On the way down: a pad that waits for the finger to lift drops
                // digits from anyone typing with two thumbs.
                onPressIn={() => {
                  pressedDown.current = true;
                  onPress(key);
                }}
                onPress={() => {
                  if (!pressedDown.current) onPress(key);
                  pressedDown.current = false;
                }}
                onLongPress={key === 'Backspace' ? onClear : undefined}
                accessibilityRole="button"
                accessibilityLabel={
                  key === 'Backspace' ? 'Delete' : key === '.' ? 'Decimal point' : key
                }
                style={({ pressed }) => [
                  styles.key,
                  { backgroundColor: pressed ? theme.backgroundSelected : theme.backgroundElement },
                ]}>
                <ThemedText style={styles.keyLabel}>{key === 'Backspace' ? '⌫' : key}</ThemedText>
              </Pressable>
            );
          })}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: Spacing.two,
  },
  fill: {
    flex: 1,
  },
  shrink: {
    flexShrink: 1,
  },
  amountRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'center',
    gap: Spacing.two,
  },
  amount: {
    ...Type.display,
    fontSize: 52,
    lineHeight: 60,
    letterSpacing: -1.5,
    flexShrink: 1,
    fontVariant: ['tabular-nums'],
  },
  amountInput: {
    flex: 1,
    minWidth: 0,
    padding: 0,
    outlineStyle: 'none',
  } as object,
  summary: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: Spacing.two,
    minHeight: 36,
  },
  start: {
    justifyContent: 'flex-start',
  },
  details: {
    gap: Spacing.two,
    paddingBottom: Spacing.two,
  },
  noteWrap: {
    borderRadius: Radius.control,
  },
  note: {
    ...FieldText,
    // On the input, so its focus ring goes around the whole field.
    borderRadius: Radius.control,
    paddingHorizontal: Spacing.three,
    paddingVertical: 13,
  },
  wrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: Spacing.two,
  },
  hint: {
    height: 40,
    justifyContent: 'center',
    alignItems: 'center',
  },
  hintStart: {
    alignItems: 'flex-start',
  },
  repeats: {
    flexGrow: 1,
    justifyContent: 'center',
    alignItems: 'center',
    gap: Spacing.two,
  },
  tiles: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.two,
  },
  tile: {
    // Three to a row at every phone width: a third, less its share of the gaps.
    flexGrow: 1,
    flexBasis: '30%',
    maxWidth: '31.8%',
    alignItems: 'center',
    gap: 2,
    paddingVertical: Spacing.two,
    paddingHorizontal: Spacing.one,
    borderRadius: Radius.control,
    borderWidth: 1,
  },
  dormant: {
    opacity: 0.55,
  },
  keypad: {
    gap: 6,
  },
  keyRow: {
    flexDirection: 'row',
    gap: 6,
  },
  key: {
    flex: 1,
    height: 50,
    borderRadius: Radius.control,
    alignItems: 'center',
    justifyContent: 'center',
    // Two quick taps are two digits, not a request to zoom the page.
    touchAction: 'manipulation',
    userSelect: 'none',
  } as object,
  keyLabel: {
    fontSize: 24,
    lineHeight: 30,
    fontWeight: '500',
  },
  pressed: {
    opacity: 0.6,
  },
});
