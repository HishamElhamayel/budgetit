/**
 * The line that confirms something happened, with a way to take it back.
 *
 * Logging closes the sheet at once and never asks "are you sure", so this is
 * where a slip gets fixed. It is also where a failed save says so: every write
 * in the app reports here (see `mutate` in data/store.tsx).
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Animated, { FadeInDown, FadeInUp, FadeOut } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ThemedText } from '@/components/themed-text';
import { Radius, Spacing } from '@/constants/theme';
import { useIsWide } from '@/hooks/use-is-wide';
import { useTheme } from '@/hooks/use-theme';

export interface ToastOptions {
  message: string;
  action?: { label: string; onPress: () => void };
}

const DURATION_MS = 6000;
/** The header's back arrow, and enough around it to tap. */
const BACK_WIDTH = 44;

const ToastContext = createContext<((toast: ToastOptions) => void) | null>(null);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toast, setToast] = useState<(ToastOptions & { id: number }) | null>(null);

  // Each one replaces the last. Logging three things in a row should leave one
  // line about the third, not a stack to read.
  const show = useCallback((next: ToastOptions) => {
    setToast((current) => ({ ...next, id: (current?.id ?? 0) + 1 }));
  }, []);

  const id = toast?.id;
  useEffect(() => {
    if (id === undefined) return;
    const timer = setTimeout(() => setToast(null), DURATION_MS);
    return () => clearTimeout(timer);
  }, [id]);

  const value = useMemo(() => show, [show]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      {toast && <Toast key={toast.id} toast={toast} onDismiss={() => setToast(null)} />}
    </ToastContext.Provider>
  );
}

export function useToast() {
  const show = useContext(ToastContext);
  if (!show) throw new Error('useToast must be used inside <ToastProvider>');
  return show;
}

function Toast({ toast, onDismiss }: { toast: ToastOptions; onDismiss: () => void }) {
  const theme = useTheme();
  const wide = useIsWide();
  const insets = useSafeAreaInsets();

  return (
    <View
      // At the top on a phone. The bottom is where the keypad is, and the next
      // expense shouldn't have to wait for this to leave.
      style={[
        styles.anchor,
        // Short of the left edge too, where the way back out of a sheet is.
        wide ? { bottom: Spacing.four } : { top: insets.top + Spacing.one, left: BACK_WIDTH },
      ]}
      pointerEvents="box-none">
      <Animated.View
        entering={(wide ? FadeInDown : FadeInUp).duration(160)}
        exiting={FadeOut.duration(120)}
        accessibilityLiveRegion="polite"
        // Ink on paper, inverted, so it can't be mistaken for part of the page.
        style={[styles.toast, { backgroundColor: theme.text }]}>
        <ThemedText type="label" numberOfLines={2} style={[styles.message, { color: theme.background }]}>
          {toast.message}
        </ThemedText>
        {toast.action && (
          <Pressable
            accessibilityRole="button"
            hitSlop={8}
            onPress={() => {
              onDismiss();
              toast.action?.onPress();
            }}
            style={({ pressed }) => [styles.action, pressed && styles.pressed]}>
            <ThemedText type="label" style={[styles.actionLabel, { color: theme.background }]}>
              {toast.action.label}
            </ThemedText>
          </Pressable>
        )}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  anchor: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    paddingHorizontal: Spacing.three,
  },
  toast: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.three,
    maxWidth: 480,
    minHeight: 48,
    paddingLeft: Spacing.three,
    paddingRight: Spacing.two,
    borderRadius: Radius.control,
  },
  message: {
    flexShrink: 1,
    paddingVertical: Spacing.two,
    paddingRight: Spacing.two,
  },
  action: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: Spacing.two,
  },
  actionLabel: {
    fontWeight: '700',
    textDecorationLine: 'underline',
  },
  pressed: {
    opacity: 0.6,
  },
});
