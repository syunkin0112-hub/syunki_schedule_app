const CACHE_NAME = 'yohaku-shell-v22';
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icon.svg', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png', '/src/styles.css', '/src/app.js', '/src/domain.js', '/src/repository.js', '/src/supabase.js'];
const SHELL_PATHS = new Set(SHELL);

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Bypass the browser HTTP cache when preparing the new offline shell.
    await cache.addAll(SHELL.map((path) => new Request(path, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith('yohaku-shell-') && key !== CACHE_NAME).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

async function networkWithFallback(request, fallbackKey) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(fallbackKey);
  if (!self.navigator.onLine && cached) return cached;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), cached ? 1200 : 8000);
  try {
    const response = await fetch(request, { cache: 'no-cache', signal: controller.signal });
    if (response.ok) {
      try { await cache.put(fallbackKey, response.clone()); } catch { /* Storage may be full. */ }
    }
    return response;
  } catch (error) {
    if (cached) return cached;
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode === 'navigate' && url.pathname === '/') {
    event.respondWith(networkWithFallback(request, '/index.html'));
    return;
  }
  if (!SHELL_PATHS.has(url.pathname)) return;
  if (url.pathname.startsWith('/src/') || url.pathname === '/index.html' || url.pathname === '/manifest.webmanifest') {
    event.respondWith(networkWithFallback(request, url.pathname));
    return;
  }
  // Icons rarely change and are refreshed when the next shell is installed.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    return (await cache.match(url.pathname)) || fetch(request);
  })());
});
