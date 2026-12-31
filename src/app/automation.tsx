/**
 * Connecting the iPhone, so card purchases log themselves.
 *
 * Shortcuts can't be handed a finished automation — iOS only lets the user make
 * one — so this is a set of instructions, with everything that has to be typed
 * exactly offered as something to copy instead.
 */

import { useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { ThemedView } from '@/components/themed-view';
import { useToast } from '@/components/toast';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Chip } from '@/components/ui/chip';
import { MaxContentWidth, Radius, Spacing } from '@/constants/theme';
import { useData, useQuery } from '@/data/store';
import type { LoggingKey } from '@/db/types';
import { useTheme } from '@/hooks/use-theme';
import { confirmDestructive } from '@/lib/confirm';
import { formatDayLabel, formatTimeOfDay, toDayKey } from '@/lib/date';
import { LOG_PURCHASE_HEADERS, LOG_PURCHASE_URL } from '@/lib/supabase';

type Kind = 'message' | 'apple_pay';

/** iOS 27 moved automations inside shortcuts, so finding the trigger differs. */
type System = 'ios27' | 'older';

export default function AutomationScreen() {
  const { mutate } = useData();
  const { data: key, loading } = useQuery((repo) => repo.getLoggingKey(), []);
  // Held only here. The server keeps a hash, so this is the one chance to copy it.
  const [secret, setSecret] = useState<string | null>(null);
  const [kind, setKind] = useState<Kind>('message');
  const [system, setSystem] = useState<System>('ios27');
  const [busy, setBusy] = useState(false);

  async function createKey() {
    if (key) {
      const confirmed = await confirmDestructive(
        'Make a new key?',
        'The key in your shortcut will stop working until you replace it with the new one.',
        'Make a new key'
      );
      if (!confirmed) return;
    }
    setBusy(true);
    try {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      setSecret(await mutate((repo) => repo.createLoggingKey(zone)));
    } catch {
      // `mutate` has already said what went wrong.
    } finally {
      setBusy(false);
    }
  }

  async function turnOff() {
    const confirmed = await confirmDestructive(
      'Turn off automatic logging?',
      'Your shortcut will stop working. Everything already logged stays.',
      'Turn off'
    );
    if (!confirmed) return;
    try {
      await mutate((repo) => repo.deleteLoggingKey());
      setSecret(null);
    } catch {
      // As above.
    }
  }

  if (loading && key === undefined) return <ThemedView style={styles.root} />;

  return (
    <ThemedView style={styles.root}>
      <ScrollView contentContainerStyle={styles.content}>
        <ThemedText themeColor="textSecondary">
          Your iPhone can send each card purchase here as it happens. The first one from a new place
          waits for you to pick a category. After that, purchases from there log themselves.
        </ThemedText>

        {key && <Status loggingKey={key} />}

        {!key && !secret ? (
          <Button label="Set it up" onPress={() => void createKey()} busy={busy} />
        ) : (
          <>
            <Card title="1. Your key">
              {secret ? (
                <>
                  <ThemedText type="label" themeColor="textSecondary">
                    You&apos;ll paste this into the shortcut. It&apos;s only shown now, so finish
                    setting up before leaving this page. It can add purchases but can&apos;t read
                    anything.
                  </ThemedText>
                  <CopyRow name="secret" value={secret} />
                </>
              ) : (
                <>
                  <ThemedText type="label" themeColor="textSecondary">
                    Your key was shown once, when you made it. If you no longer have it, make a new
                    one.
                  </ThemedText>
                  <Button
                    label="Make a new key"
                    variant="secondary"
                    onPress={() => void createKey()}
                    busy={busy}
                  />
                </>
              )}
            </Card>

            <Card title="2. How purchases arrive">
              <View style={styles.wrap}>
                <Chip
                  label="Bank text messages"
                  selected={kind === 'message'}
                  onPress={() => setKind('message')}
                />
                <Chip
                  label="Apple Pay"
                  selected={kind === 'apple_pay'}
                  onPress={() => setKind('apple_pay')}
                />
              </View>
              <ThemedText type="label" themeColor="textSecondary">
                {kind === 'message'
                  ? 'Best if your bank texts you after every purchase. It covers online payments and the physical card too.'
                  : 'For cards in your iPhone’s Wallet. It only sees payments made with Apple Pay, and iOS sometimes misses one.'}{' '}
                You can set up both. A payment reported twice is only logged once.
              </ThemedText>
            </Card>

            <Card title="3. The automation">
              <View style={styles.wrap}>
                <Chip
                  label="iOS 27"
                  selected={system === 'ios27'}
                  onPress={() => setSystem('ios27')}
                />
                <Chip
                  label="iOS 26 or older"
                  selected={system === 'older'}
                  onPress={() => setSystem('older')}
                />
              </View>
              <ThemedText type="label" themeColor="textSecondary">
                Your version is in the Settings app, under General, then About.
              </ThemedText>
              {system === 'ios27' ? <TriggerSteps kind={kind} /> : <OlderTriggerSteps kind={kind} />}
              <Step number={4}>
                Add the action Get Contents of URL and paste this address in. Then tap its arrow to
                show more, and set Method to POST.
              </Step>
              <CopyRow name="URL" value={LOG_PURCHASE_URL} />
              <Step number={5}>Under Headers, add one:</Step>
              {Object.entries(LOG_PURCHASE_HEADERS).map(([name, value]) => (
                <CopyRow key={name} name={name} value={value} />
              ))}
              <Step number={6}>
                Set Request Body to JSON and add these as Text fields, with the names exactly as
                written:
              </Step>
              {secret ? (
                <CopyRow name="secret" value={secret} />
              ) : (
                <FieldRow name="secret" value="Your key from step 1" />
              )}
              <CopyRow name="kind" value={kind} />
              {kind === 'message' ? (
                <FieldRow name="message" value="Insert the variable Shortcut Input" />
              ) : (
                <>
                  <FieldRow
                    name="amount"
                    value="Insert Shortcut Input, then tap it and choose Amount"
                  />
                  <FieldRow
                    name="merchant"
                    value="Insert Shortcut Input, then tap it and choose Merchant"
                  />
                </>
              )}
              {system === 'ios27' ? (
                <>
                  <Step number={7}>
                    Tap the info button (ⓘ), then Privacy, and turn on Allow Running When Locked.
                  </Step>
                  <Step number={8}>
                    Run the shortcut once yourself. If iOS asks for permission, choose Always Allow.
                    This page should then say that it arrived empty, which means the connection
                    works.
                  </Step>
                  <Step number={9}>
                    After your next purchase, come back here to check that it arrived.
                  </Step>
                </>
              ) : (
                <Step number={7}>
                  Tap Done. After your next purchase, come back here to check that it arrived.
                </Step>
              )}
            </Card>

            <Card title="What gets sent">
              <ThemedText type="label" themeColor="textSecondary">
                {kind === 'message'
                  ? 'Only messages matching your rule leave the phone, and they go straight to your own budgetit database. Login codes, declined payments and money coming in are ignored and not stored. The text of a purchase is deleted once you’ve filed it.'
                  : 'The amount and the shop go straight to your own budgetit database. Nothing else about the payment is sent.'}
              </ThemedText>
            </Card>

            {key && (
              <Button
                label="Turn off automatic logging"
                variant="danger"
                onPress={() => void turnOff()}
              />
            )}
          </>
        )}
      </ScrollView>
    </ThemedView>
  );
}

/** Steps 1 to 3 on iOS 27, where the trigger is added inside the shortcut. */
function TriggerSteps({ kind }: { kind: Kind }) {
  return (
    <>
      <Step number={1}>
        Open the Shortcuts app on your iPhone. Tap Library, then Automation, then the + button. If
        it asks you to describe a shortcut, tap Edit.
      </Step>
      {kind === 'message' ? (
        <Step number={2}>
          Tap Automation and choose Message, under Communication. The Messages app has a list of its
          own, but nothing in it can start a shortcut. Then tap Sender, change it to Message, and
          type a word your bank uses in every purchase text, like “purchase”, “spent” or “لدى”.
        </Step>
      ) : (
        <Step number={2}>
          Tap Automation and choose Transaction, then pick your cards. Leave any categories and
          merchants on Any.
        </Step>
      )}
      <Step number={3}>
        Tap the arrow beside it. Turn Automation on and Confirm Before Run off.
      </Step>
    </>
  );
}

/** The same three steps up to iOS 26, where automations have a tab. */
function OlderTriggerSteps({ kind }: { kind: Kind }) {
  return (
    <>
      <Step number={1}>
        Open the Shortcuts app on your iPhone, go to Automation, and tap the + button.
      </Step>
      {kind === 'message' ? (
        <Step number={2}>
          Choose Message. Under Message Contains, type a word your bank uses in every purchase text,
          like “purchase”, “spent” or “لدى”. You can leave Sender empty.
        </Step>
      ) : (
        <Step number={2}>
          Choose Transaction (some versions call it Wallet), and pick your cards. Leave the
          categories and merchants on Any.
        </Step>
      )}
      <Step number={3}>Choose Run Immediately, then Next, then New Blank Automation.</Step>
    </>
  );
}

function Status({ loggingKey }: { loggingKey: LoggingKey }) {
  if (!loggingKey.lastUsedAt) {
    return (
      <Card title="Waiting for the first purchase">
        <ThemedText type="label" themeColor="textSecondary">
          Nothing has arrived from your phone yet.
        </ThemedText>
      </Card>
    );
  }
  const at = new Date(loggingKey.lastUsedAt);
  return (
    <Card title="Connected">
      <ThemedText type="label" themeColor="textSecondary">
        Last heard from your phone: {formatDayLabel(toDayKey(at))},{' '}
        {formatTimeOfDay(at.getHours() * 60 + at.getMinutes())}.{' '}
        {RESULTS[loggingKey.lastResult ?? ''] ?? ''}
      </ThemedText>
    </Card>
  );
}

/** What each answer from `log_purchase` means, in the user's terms. */
const RESULTS: Record<string, string> = {
  filed: 'That purchase was logged.',
  needs_review: 'That purchase is waiting for you to review it.',
  duplicate: 'It was a purchase already received, so it was skipped.',
  ignored_code: 'It looked like a login code, so it was skipped.',
  ignored_declined: 'It was a declined payment, so it was skipped.',
  ignored_incoming: 'It was money coming in, so it was skipped.',
  empty:
    'It arrived empty. If you ran the shortcut yourself, that’s expected and the connection works. If it was a real purchase, check that Shortcut Input is inserted as a variable, not typed as words.',
  too_many: 'More than 200 arrived in a day, so it was skipped.',
};

function Step({ number, children }: { number: number; children: React.ReactNode }) {
  return (
    <View style={styles.step}>
      <ThemedText themeColor="textMuted" style={styles.stepNumber} tabular>
        {number}
      </ThemedText>
      <ThemedText style={styles.fill}>{children}</ThemedText>
    </View>
  );
}

/** A field whose value is picked on the phone rather than pasted. */
function FieldRow({ name, value }: { name: string; value: string }) {
  const theme = useTheme();
  return (
    <View style={[styles.copyRow, { backgroundColor: theme.background }]}>
      <View style={styles.fill}>
        <ThemedText type="label" selectable>
          {name}
        </ThemedText>
        <ThemedText type="label" themeColor="textSecondary">
          {value}
        </ThemedText>
      </View>
    </View>
  );
}

function CopyRow({ name, value }: { name: string; value: string }) {
  const theme = useTheme();
  const showToast = useToast();

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      showToast({ message: `Copied ${name}` });
    } catch {
      showToast({ message: 'Couldn’t copy. Press and hold the text to select it.' });
    }
  }

  return (
    <View style={[styles.copyRow, { backgroundColor: theme.background }]}>
      <View style={styles.fill}>
        <ThemedText type="label" selectable>
          {name}
        </ThemedText>
        <ThemedText type="label" themeColor="textSecondary" selectable numberOfLines={2}>
          {value}
        </ThemedText>
      </View>
      {Platform.OS === 'web' && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Copy ${name}`}
          onPress={() => void copy()}
          style={({ pressed }) => [styles.copy, pressed && styles.pressed]}>
          <ThemedText type="label" themeColor="accentInk">
            Copy
          </ThemedText>
        </Pressable>
      )}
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
    gap: Spacing.three,
    alignSelf: 'center',
    width: '100%',
    maxWidth: MaxContentWidth,
  },
  fill: {
    flex: 1,
    minWidth: 0,
  },
  wrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.two,
  },
  step: {
    flexDirection: 'row',
    gap: Spacing.three,
  },
  stepNumber: {
    width: 14,
  },
  copyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.two,
    paddingLeft: Spacing.three,
    paddingVertical: Spacing.two,
    minHeight: 56,
    borderRadius: Radius.control,
  },
  copy: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: Spacing.three,
  },
  pressed: {
    opacity: 0.6,
  },
});
