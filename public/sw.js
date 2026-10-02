/* QuickFix service worker.
 * - App shell (pages, CSS, JS, icons) is precached and served network-first with a short timeout,
 *   so it stays fresh online, loads fast on weak connections and still opens offline.
 * - API calls are never cached: live job, location and wallet data must always come from the network.
 * - Map tiles and third-party libraries use bounded runtime caches.
 * Bump VERSION whenever the precache list changes.
 */
const VERSION = "qf-v7";
const SHELL = `${VERSION}-shell`;
const RUNTIME = `${VERSION}-runtime`;
const TILES = `${VERSION}-tiles`;
const NETWORK_TIMEOUT_MS = 3000;
const MAX_TILES = 400;

const PRECACHE = [
  "offline.html",
  "index.html",
  "login.html",
  "customer.html",
  "worker.html",
  "onboarding.html",
  "become-technician.html",
  "admin.html",
  "launch.html",
  "styles.css",
  "app.css",
  "icons.svg",
  "icon.svg",
  "icon-192.png",
  "manifest.webmanifest",
  "js/pwa.js",
  "js/login.js",
  "js/customer.js",
  "js/worker.js",
  "js/onboarding.js",
  "js/admin.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((cache) => Promise.allSettled(PRECACHE.map((url) => cache.add(url))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "skipWaiting") self.skipWaiting();
});

/** Redirected responses can't be used to answer navigations, so rebuild them. */
function clean(res) {
  if (!res || !res.redirected) return res;
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

/** Pages can be cached as /customer.html but requested as /customer (clean URLs), so try both. */
async function matchShell(url) {
  const cache = await caches.open(SHELL);
  const path = url.pathname.replace(/\/+$/, "") || "/index";
  const tries = [url.pathname, path === "/index" ? "/index.html" : `${path}.html`];
  for (const p of tries) {
    const hit = await cache.match(new URL(p, url.origin), { ignoreSearch: true });
    if (hit) return clean(hit);
  }
  return undefined;
}

async function networkFirst(request, isNavigation) {
  const url = new URL(request.url);
  const cache = await caches.open(SHELL);
  try {
    const res = await withTimeout(fetch(request), NETWORK_TIMEOUT_MS);
    if (res.ok && res.type === "basic") cache.put(request, res.clone());
    return res;
  } catch {
    const hit = (await cache.match(request, { ignoreSearch: isNavigation })) || (await matchShell(url));
    if (hit) return clean(hit);
    if (isNavigation) {
      const offline = await cache.match("offline.html");
      if (offline) return clean(offline);
    }
    return Response.error();
  }
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request);
  const refresh = fetch(request)
    .then((res) => {
      if (res.ok || res.type === "opaque") cache.put(request, res.clone());
      return res;
    })
    .catch(() => undefined);
  return hit || (await refresh) || Response.error();
}

async function tileCache(request) {
  const cache = await caches.open(TILES);
  const hit = await cache.match(request);
  if (hit) return hit;
  try {
    const res = await fetch(request);
    if (res.ok) {
      await cache.put(request, res.clone());
      const keys = await cache.keys();
      if (keys.length > MAX_TILES) await Promise.all(keys.slice(0, keys.length - MAX_TILES).map((k) => cache.delete(k)));
    }
    return res;
  } catch {
    return Response.error();
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);

  if (url.origin === self.location.origin) {
    if (url.pathname.startsWith("/api/")) return;
    if (url.pathname === "/sw.js") return;
    const isNavigation = request.mode === "navigate";
    if (!isNavigation && /\.(png|svg|ico|webmanifest)$/.test(url.pathname)) {
      event.respondWith(staleWhileRevalidate(request, SHELL));
    } else {
      event.respondWith(networkFirst(request, isNavigation));
    }
    return;
  }

  if (url.hostname === "tile.openstreetmap.org") {
    event.respondWith(tileCache(request));
  } else if (["cdnjs.cloudflare.com", "fonts.googleapis.com", "fonts.gstatic.com"].includes(url.hostname)) {
    event.respondWith(staleWhileRevalidate(request, RUNTIME));
  }
});
