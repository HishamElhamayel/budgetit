/**
 * Opens budgetit without a connection.
 *
 * Only the app itself is kept here: one page, its script, its fonts and icons.
 * Data is the app's own business (src/data/offline-repository.ts), so requests
 * to the database are never touched.
 */

const CACHE = 'budgetit-1';
const SHELL = '/';
/** How long a slow network gets before the saved page is used instead. */
const PATIENCE_MS = 3000;
const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', (event) => {
  event.waitUntil(saveShell().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  if (request.mode === 'navigate' && url.origin === self.location.origin) {
    event.respondWith(openPage(event));
  } else if (
    FONT_HOSTS.includes(url.hostname) ||
    // Named after a hash of their contents, so a saved copy can't be out of date.
    (url.origin === self.location.origin && /^\/(_expo\/static|assets)\//.test(url.pathname))
  ) {
    event.respondWith(fromCache(request));
  }
});

async function openPage(event) {
  const online = fetch(event.request);
  // After each page that loads, in case it came from a newer deployment.
  event.waitUntil(online.then((response) => response.ok && saveShell()).catch(() => {}));

  const patience = new Promise((resolve) => setTimeout(resolve, PATIENCE_MS));
  const response = await Promise.race([online.catch(() => undefined), patience]);
  if (response) return response;
  // The saved page is Home's, and it works for any address: the app reads the
  // URL once it is running.
  return (await caches.match(SHELL)) ?? online;
}

async function fromCache(request) {
  const saved = await caches.match(request);
  if (saved) return saved;
  const response = await fetch(request);
  if (response.ok) {
    const cache = await caches.open(CACHE);
    await cache.put(request, response.clone());
  }
  return response;
}

/**
 * Save the page and everything it links to. The page goes in last, so the saved
 * one always has its script beside it.
 */
async function saveShell() {
  const response = await fetch(SHELL, { cache: 'no-cache' });
  if (!response.ok) throw new Error(`Could not load the app: ${response.status}`);
  const html = await response.clone().text();
  const cache = await caches.open(CACHE);

  const saved = await cache.match(SHELL);
  if (saved && (await saved.text()) === html) return;

  const linked = [...new Set(html.match(/\/_expo\/static\/[^"'\s]+/g) ?? [])];
  await cache.addAll(linked);
  await cache.put(SHELL, response);

  for (const request of await cache.keys()) {
    const { origin, pathname } = new URL(request.url);
    if (
      origin === self.location.origin &&
      pathname.startsWith('/_expo/static/') &&
      !linked.includes(pathname)
    ) {
      await cache.delete(request);
    }
  }
}
