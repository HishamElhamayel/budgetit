/**
 * Small synchronous storage for things that must survive a reload but don't
 * belong in the database: expenses waiting to be sent, and the last answers the
 * server gave.
 *
 * Synchronous on purpose. An expense has to be on disk before the sheet closes,
 * or closing the tab a moment later loses it.
 *
 * Split per platform for the reason given in `session-storage.ts`.
 */

import Storage from 'expo-sqlite/kv-store';

export const kv = {
  get: (key: string): string | null => Storage.getItemSync(key),
  /** False when the value could not be stored. */
  set: (key: string, value: string): boolean => {
    Storage.setItemSync(key, value);
    return true;
  },
  remove: (key: string): void => {
    Storage.removeItemSync(key);
  },
  /** Hear about writes made elsewhere. Native has a single process, so never. */
  onExternalChange: (_listener: (key: string | null) => void): (() => void) => () => {},
};
