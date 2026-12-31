/** Log one expense. Opens from the orange button on every tab. */

import { useRouter } from 'expo-router';
import { Pressable, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { EntryPad } from '@/components/entry-pad';
import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useDismiss } from '@/hooks/use-dismiss';
import { useIsWide } from '@/hooks/use-is-wide';
import { useLogExpense } from '@/hooks/use-log-expense';

export default function AddScreen() {
  const router = useRouter();
  const wide = useIsWide();
  const dismiss = useDismiss();
  const logExpense = useLogExpense();

  return (
    <ThemedView style={wide ? undefined : styles.fill}>
      <SafeAreaView edges={['bottom']} style={wide ? undefined : styles.fill}>
        <View style={[styles.content, !wide && styles.fill]}>
          <EntryPad
            autoFocus
            onLog={(input) => {
              logExpense(input);
              dismiss();
            }}
          />
          <Pressable
            accessibilityRole="button"
            onPress={() => router.replace('/create')}
            style={({ pressed }) => [styles.other, pressed && styles.pressed]}>
            <ThemedText type="label" themeColor="textSecondary">
              Add income, a budget, a goal or a category
            </ThemedText>
          </Pressable>
        </View>
      </SafeAreaView>
    </ThemedView>
  );
}

const styles = StyleSheet.create({
  fill: {
    flex: 1,
  },
  content: {
    padding: Spacing.three,
    paddingBottom: Spacing.one,
    alignSelf: 'center',
    width: '100%',
    maxWidth: MaxContentWidth,
  },
  other: {
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: {
    opacity: 0.6,
  },
});
