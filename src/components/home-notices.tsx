/**
 * What Home needs from the user, if anything: purchases to categorise, days to
 * fill in, expenses that haven't reached the server. Draws nothing when there is
 * nothing to do, which should be most of the time.
 */

import { useRouter } from 'expo-router';
import { Pressable, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { Radius, Spacing } from '@/constants/theme';
import { useData, useQuery } from '@/data/store';
import { useCaughtUp } from '@/hooks/use-caught-up';
import { useTheme } from '@/hooks/use-theme';
import { addDays, today } from '@/lib/date';
import { beenAway, missedDays } from '@/lib/suggestions';

export function HomeNotices() {
  const router = useRouter();
  const { offline, unsent } = useData();
  const { through, markCaughtUp } = useCaughtUp();
  const { data: purchases = [] } = useQuery((repo) => repo.pendingPurchases(), []);
  const { data: history = [] } = useQuery((repo) => repo.entryHistory(), []);

  const refused = unsent.filter((expense) => expense.error).length;
  const waiting = unsent.length - refused;
  const toReview = purchases.length + refused;
  const away = beenAway(history, today(), through);
  const missed = missedDays(history, today(), through);

  return (
    <>
      {offline && (
        <Notice
          title="You're offline"
          detail={
            waiting > 0
              ? `${count(waiting, 'expense')} saved on this device, to send when you're back.`
              : 'Showing what was last loaded. You can still log expenses.'
          }
        />
      )}

      {toReview > 0 && (
        <Notice
          title={`${count(toReview, 'purchase')} to review`}
          detail={
            refused === toReview
              ? "They couldn't be saved. Open to see why."
              : 'Pick a category for each, and the next one files itself.'
          }
          action="Review"
          onPress={() => router.push('/review')}
        />
      )}

      {/* Instead of catching up, not as well: nobody can fill in a month. */}
      {away && (
        <Notice
          title="It's been a while"
          detail="Enter what you have now and carry on from there."
          action="Set balance"
          onPress={() => router.push('/balance')}
          onDismiss={() => markCaughtUp(addDays(today(), -1))}
          dismissLabel="Dismiss, the balance is right"
        />
      )}

      {/* One quiet day is just a quiet day. */}
      {!away && missed.length >= 2 && (
        <Notice
          title={`Nothing logged on ${missed.length} of the last 7 days`}
          detail="Fill them in together, one day after another."
          action="Catch up"
          onPress={() => router.push('/catch-up')}
          onDismiss={() => markCaughtUp(addDays(today(), -1))}
        />
      )}
    </>
  );
}

function count(amount: number, noun: string): string {
  return `${amount} ${noun}${amount === 1 ? '' : 's'}`;
}

function Notice({
  title,
  detail,
  action,
  onPress,
  onDismiss,
  dismissLabel = 'Dismiss, nothing was spent',
}: {
  title: string;
  detail: string;
  action?: string;
  onPress?: () => void;
  onDismiss?: () => void;
  dismissLabel?: string;
}) {
  const theme = useTheme();
  return (
    <View
      style={[
        styles.notice,
        { backgroundColor: theme.backgroundElement, borderColor: theme.border },
      ]}>
      <View style={styles.text}>
        <ThemedText style={styles.title}>{title}</ThemedText>
        <ThemedText type="label" themeColor="textSecondary">
          {detail}
        </ThemedText>
      </View>
      {onDismiss && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={dismissLabel}
          onPress={onDismiss}
          style={({ pressed }) => [styles.button, pressed && styles.pressed]}>
          <ThemedText type="label" themeColor="textSecondary">
            Skip
          </ThemedText>
        </Pressable>
      )}
      {action && (
        <Pressable
          accessibilityRole="button"
          onPress={onPress}
          style={({ pressed }) => [
            styles.button,
            { backgroundColor: theme.accentWash },
            pressed && styles.pressed,
          ]}>
          <ThemedText type="label" themeColor="accentInk" style={styles.title}>
            {action}
          </ThemedText>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  notice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    paddingVertical: Spacing.three,
    paddingHorizontal: Spacing.three,
    borderRadius: Radius.card,
    borderWidth: StyleSheet.hairlineWidth,
  },
  text: {
    flex: 1,
    minWidth: 0,
    gap: Spacing.half,
  },
  title: {
    fontWeight: '600',
  },
  button: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: Spacing.two + Spacing.one,
    borderRadius: Radius.control,
  },
  pressed: {
    opacity: 0.6,
  },
});
