/**
 * The browser half of `kv.ts`, over `localStorage`.
 *
 * Every call is guarded: storage is missing during static rendering, and can
 * throw in a private window or when it is full.
 */

export const kv = {
  get(key: string): string | null {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  /** False when the value could not be stored. */
  set(key: string, value: string): boolean {
    try {
      window.localStorage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  },
  remove(key: string): void {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // Nothing was stored, so there is nothing to remove.
    }
  },
  /** Hear about writes made by another tab. */
  onExternalChange(listener: (key: string | null) => void): () => void {
    if (typeof window === 'undefined') return () => {};
    const handle = (event: StorageEvent) => listener(event.key);
    window.addEventListener('storage', handle);
    return () => window.removeEventListener('storage', handle);
  },
};
