/**
 * The Supabase client.
 *
 * Session storage is the only part of this that needs thought. On native there
 * is no `localStorage`, so the session has to be handed somewhere durable or
 * the user is signed out every cold start; on web the browser's own one is
 * fine. `session-storage.ts` resolves that per platform.
 *
 * Note that this stores the refresh token in plain SQLite rather than the
 * device keychain, and in `localStorage` on web. That matches what the rest of
 * the app assumes (an unlocked device is a trusted device) and what Supabase's
 * own Expo guide does; moving to expo-secure-store means chunking around its
 * 2048-byte value limit, which is worth doing only if the threat model changes.
 *
 * What that argument depends on, and did not always get: a token lifted from
 * either place has to be worth less than the account. For a while it was worth
 * exactly the account — GoTrue was configured to accept a bare access token as
 * sufficient to change the email address and then the password, so anyone who
 * read this file's storage owned the account permanently. The prompts in
 * data/auth.tsx did not prevent that; they run in the app, and the attack does
 * not. Both settings are now on (see scripts/configure-auth-email.sh), so a
 * stolen token reads data and cannot keep itself.
 *
 * `[auth.sessions] inactivity_timeout` in supabase/config.toml is the other
 * half: it puts a ceiling on how long a lifted token stays valid, which
 * refresh-token rotation otherwise extends indefinitely.
 *
 * If either of those is ever turned off, this comment stops being true and
 * expo-secure-store stops being optional.
 */

import 'react-native-url-polyfill/auto';

import { createClient, processLock } from '@supabase/supabase-js';
import { AppState, Platform } from 'react-native';

import { whenOnline } from '@/lib/connection';
import { sessionStorage } from '@/lib/session-storage';

// Referenced as complete `process.env.EXPO_PUBLIC_*` expressions because Expo's
// babel transform does a literal find-and-replace at build time — destructuring
// `process.env` or building the key name dynamically yields undefined in a
// production bundle even when the variable is set.
const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
const supabaseKey =
  process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseKey) {
  // Thrown at import time on purpose. The alternative is a client that builds
  // fine and then fails on every query with an opaque network error, which is a
  // far worse first five minutes for anyone cloning this repo.
  throw new Error(
    'Missing Supabase credentials. Copy .env.example to .env.local and set ' +
      'EXPO_PUBLIC_SUPABASE_URL and EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY, then restart the dev server.'
  );
}

/**
 * Where supabase-js keeps the session. This is its own default name, spelled out
 * so that data/auth.tsx can read it — changing it would sign everybody out.
 */
export const SESSION_STORAGE_KEY = `sb-${new URL(supabaseUrl).hostname.split('.')[0]}-auth-token`;

/** Where the user's iPhone sends purchases. See the automatic_logging migration. */
export const LOG_PURCHASE_URL = `${supabaseUrl}/rest/v1/rpc/log_purchase`;
export const LOG_PURCHASE_HEADERS = { apikey: supabaseKey };

const REFRESH_ATTEMPTS = 5;

/**
 * Two corrections to how supabase-js behaves when a session expires offline.
 *
 * It gives up refreshing after half a minute and then refuses to try again for
 * another whole one, even if the network has come back. So a refresh waits for
 * the network instead of failing without it.
 *
 * And while it has no session it sends requests anyway, signed only with the
 * public key. The server refuses those, which looks like the user lost access.
 * Nothing in this app reads or writes data signed out, so they are stopped here
 * and treated like any other request that didn't get through.
 */
const appFetch: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);

  if (url.startsWith(`${supabaseUrl}/rest/v1/`)) {
    const authorization = new Headers(init?.headers).get('Authorization');
    if (authorization === `Bearer ${supabaseKey}`) throw new TypeError('Failed to fetch: no session');
    return fetch(input, init);
  }

  if (!url.includes('grant_type=refresh_token')) return fetch(input, init);
  for (let attempt = 1; ; attempt += 1) {
    await whenOnline();
    try {
      return await fetch(input, init);
    } catch (error) {
      // "Online" is often announced a moment before anything gets through.
      if (attempt >= REFRESH_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
};

export const supabase = createClient(supabaseUrl, supabaseKey, {
  global: { fetch: appFetch },
  auth: {
    // Undefined on web, where supabase-js falls back to `window.localStorage`.
    storage: sessionStorage,
    autoRefreshToken: true,
    persistSession: true,
    storageKey: SESSION_STORAGE_KEY,
    // There is no OAuth callback to parse out of a URL — email and password
    // only. Leaving this on would make the client inspect deep links it has no
    // business touching.
    detectSessionInUrl: false,
    // Serialises token refreshes across concurrent callers, so two screens
    // querying at once on a stale token don't both try to spend the refresh
    // token and race one of the two into a spurious sign-out.
    lock: processLock,
  },
});

// Refresh tokens only while the app is actually in front of the user. Left
// running in the background the timer fires against a suspended JS thread on
// iOS, which produces exactly the "signed out overnight" bug this avoids.
if (Platform.OS !== 'web') {
  AppState.addEventListener('change', (state) => {
    if (state === 'active') {
      void supabase.auth.startAutoRefresh();
    } else {
      void supabase.auth.stopAutoRefresh();
    }
  });
}
