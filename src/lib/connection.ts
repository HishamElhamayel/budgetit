/**
 * Telling "the server said no" apart from "we never reached the server".
 *
 * Only the second is worth waiting out. A rejected write would be rejected
 * again, and a rejected read should be reported rather than papered over with
 * yesterday's answer.
 */

import { AppState, Platform } from 'react-native';

export class OfflineError extends Error {}

/** Whether the browser is certain there is no network. Native can't tell. */
export function knownOffline(): boolean {
  return Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.onLine === false;
}

/** Resolves now, or as soon as the browser says the network is back. */
export function whenOnline(): Promise<void> {
  if (!knownOffline()) return Promise.resolve();
  return new Promise((resolve) => {
    window.addEventListener('online', () => resolve(), { once: true });
  });
}

/** Run when the app comes back in front of the user, or the network returns. */
export function onReturn(listener: () => void): () => void {
  if (Platform.OS === 'web') {
    if (typeof document === 'undefined') return () => {};
    const handle = () => {
      if (document.visibilityState === 'visible') listener();
    };
    document.addEventListener('visibilitychange', handle);
    window.addEventListener('online', handle);
    return () => {
      document.removeEventListener('visibilitychange', handle);
      window.removeEventListener('online', handle);
    };
  }

  const subscription = AppState.addEventListener('change', (state) => {
    if (state === 'active') listener();
  });
  return () => subscription.remove();
}
