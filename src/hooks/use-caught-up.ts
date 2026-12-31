import { useCallback, useSyncExternalStore } from 'react';

import { useAuth } from '@/data/auth';
import { kv } from '@/lib/kv';

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * The last day the user has said is dealt with, so days they really did spend
 * nothing on stop being asked about.
 *
 * Kept on the device rather than in the account: it silences a prompt, and the
 * worst a second device can do is ask once more.
 */
export function useCaughtUp() {
  const { user } = useAuth();
  const key = `budgetit:caught-up:${user?.id ?? ''}`;
  const through = useSyncExternalStore(
    subscribe,
    () => kv.get(key),
    () => null
  );

  const markCaughtUp = useCallback(
    (day: string) => {
      kv.set(key, day);
      for (const listener of listeners) listener();
    },
    [key]
  );

  return { through, markCaughtUp };
}
