/* LinkBridge Monitor offline service worker.
   Generated at build time from src/sw.template.js by the Vite plugin in
   vite.config.js, which injects a cache version derived from the build's
   asset contents (__BUILD_VERSION__). Every deploy therefore gets a new
   cache, and old caches are deleted on activate.

   Strategy:
   - Navigations and index.html: network-first, falling back to cache
     offline. A fresh index.html is only stored together with the hashed
     assets it references (they are precached before the response is
     returned), and assets no longer referenced are pruned, so the shell
     never points at uncached assets offline and deploys take effect on
     the next online visit instead of being stuck behind a stale shell.
   - Immutable hashed assets (/assets/...): cache-first.
   - Other same-origin GETs: network-first, cache fallback.
   - Cross-origin traffic (PeerJS signaling, TURN/STUN helpers, etc.) is
     never intercepted, so live camera/viewer features behave as before. */
const VERSION = "__BUILD_VERSION__";
const CACHE = `linkbridge-monitor-${VERSION}`;
const CORE = ["./", "./index.html", "./manifest.json", "./logo.png"];

function referencedUrls(html) {
  const urls = new Set();
  for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    try {
      const url = new URL(match[1], self.registration.scope);
      if (url.origin === self.location.origin) urls.add(url.href);
    } catch {}
  }
  return urls;
}

async function precacheShell(cache) {
  await cache.addAll(CORE).catch(() => {});
  try {
    const res = await fetch("./index.html", { cache: "no-cache" });
    if (!res.ok) return;
    const html = await res.clone().text();
    await cache.put("./index.html", res);
    await Promise.all(
      [...referencedUrls(html)].map((u) => cache.add(u).catch(() => {}))
    );
  } catch {}
}

/** Delete cached entries the active index.html no longer references. */
async function pruneCache(cache) {
  try {
    const shell = await cache.match("./index.html");
    if (!shell) return;
    const keep = referencedUrls(await shell.clone().text());
    for (const core of CORE) {
      keep.add(new URL(core, self.registration.scope).href);
    }
    const requests = await cache.keys();
    await Promise.all(
      requests
        .filter((req) => !keep.has(req.url))
        .map((req) => cache.delete(req).catch(() => {}))
    );
  } catch {}
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await precacheShell(cache);
      await pruneCache(cache);
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith("linkbridge-monitor-") && k !== CACHE)
          .map((k) => caches.delete(k))
      );
      const cache = await caches.open(CACHE);
      await pruneCache(cache);
      await self.clients.claim();
    })()
  );
});

function isShellRequest(request, url) {
  return (
    request.mode === "navigate" ||
    url.pathname.endsWith("/index.html") ||
    url.pathname === new URL(self.registration.scope).pathname
  );
}

function isHashedAsset(url) {
  return /\/assets\/.+-[A-Za-z0-9_-]{6,}\.[a-z0-9]+$/i.test(url.pathname);
}

async function networkFirstShell(event, cache) {
  const { request } = event;
  try {
    const res = await fetch(request, { cache: "no-cache" });
    if (res.ok) {
      const html = await res.clone().text();
      // Store the shell together with every asset it references, and
      // prune superseded hashed assets, before handing the page over.
      // That keeps index.html and its assets consistent offline.
      await cache.put("./index.html", res.clone());
      await Promise.all(
        [...referencedUrls(html)].map((u) => cache.add(u).catch(() => {}))
      );
      await pruneCache(cache);
    }
    return res;
  } catch (err) {
    const shell = await cache.match("./index.html", { ignoreSearch: true });
    if (shell) return shell;
    throw err;
  }
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // never touch PeerJS / cross-origin
  // The service worker script itself must always come from the network
  // (or the browser's own SW update check), never from our cache.
  if (url.pathname.endsWith("/sw.js")) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);

      if (isShellRequest(request, url)) {
        return networkFirstShell(event, cache);
      }

      if (isHashedAsset(url)) {
        const cached = await cache.match(request, { ignoreSearch: true });
        if (cached) return cached;
        const res = await fetch(request);
        if (res.ok) event.waitUntil(cache.put(request, res.clone()));
        return res;
      }

      // Everything else same-origin: network-first, cache fallback.
      try {
        const res = await fetch(request);
        if (res.ok) event.waitUntil(cache.put(request, res.clone()));
        return res;
      } catch (err) {
        const cached = await cache.match(request, { ignoreSearch: true });
        if (cached) return cached;
        throw err;
      }
    })()
  );
});
