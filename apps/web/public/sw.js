const CACHE_NAME = "workbench-shell-v6";
const SHELL = ["/", "/manifest.webmanifest", "/icon.svg", "/icon-192.png"];
const CACHEABLE_DESTINATIONS = new Set(["script", "style", "font", "image"]);

self.addEventListener("install", (event) => {
  // The optional offline cache must never block Push registration when storage is
  // restricted or a single icon times out. Only precache public resources.
  event.waitUntil(Promise.all([
    self.skipWaiting(),
    (async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        const cache = await caches.open(CACHE_NAME);
        await Promise.allSettled(SHELL.map(async (url) => {
          const response = await fetch(url, { cache: "reload", signal: controller.signal });
          if (response.ok && !response.redirected) await cache.put(url, response);
        }));
      } catch { /* Private mode and low disk space can prevent caching. */ }
      finally { clearTimeout(timeout); }
    })(),
  ]));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(Promise.allSettled([
    self.clients.claim(),
    caches.keys().then((keys) => Promise.all(keys
      .filter((key) => key.startsWith("workbench-shell-") && key !== CACHE_NAME)
      .map((key) => caches.delete(key)))),
  ]));
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;
  // The annual iframe is an independent document. It must never replace the offline SPA shell.
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/yearbook/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request, { cache: "no-store" })
        .then((response) => {
          if (response.ok) {
            event.waitUntil(
              caches.open(CACHE_NAME).then((cache) => cache.put("/", response.clone())),
            );
          }
          return response;
        })
        .catch(async () => (await caches.match("/")) || Response.error()),
    );
    return;
  }

  if (!CACHEABLE_DESTINATIONS.has(request.destination) && url.pathname !== "/manifest.webmanifest") {
    return;
  }
  event.respondWith(
    caches.match(request).catch(() => undefined).then((cached) => {
      // Content-hashed bundles never change at the same URL.
      if (cached && /^\/assets\/.+-[\w-]{8,}\.(js|css|woff2)$/.test(url.pathname)) return cached;
      const fromNetwork = fetch(request).then((response) => {
        if (response.ok) {
          event.waitUntil(
            caches.open(CACHE_NAME).then((cache) => cache.put(request, response.clone())),
          );
        }
        return response;
      });
      if (cached) {
        event.waitUntil(fromNetwork.catch(() => undefined));
        return cached;
      }
      return fromNetwork.catch(() => Response.error());
    }),
  );
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  event.waitUntil(
    self.registration.showNotification(payload.title || "工作智能工作台", {
      body: payload.body || "你有一条新通知",
      data: { url: payload.actionUrl || "/" },
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      tag: payload.tag || payload.notificationId,
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const requested = new URL(event.notification.data?.url || "/", self.location.origin);
      const target = requested.origin === self.location.origin ? requested.href : self.location.origin;
      const windows = await clients.matchAll({ type: "window", includeUncontrolled: true });
      const existing = windows.find((client) => new URL(client.url).origin === self.location.origin);
      if (existing) {
        await existing.navigate(target);
        return existing.focus();
      }
      return clients.openWindow(target);
    })(),
  );
});

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      const applicationServerKey = event.oldSubscription?.options?.applicationServerKey;
      if (!applicationServerKey || Notification.permission !== "granted") return;
      const subscription = event.newSubscription ?? await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
      const csrfResponse = await fetch("/api/auth/csrf", { credentials: "include" });
      if (!csrfResponse.ok) return subscription.unsubscribe();
      const { csrfToken } = await csrfResponse.json();
      const response = await fetch("/api/push/subscriptions", {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({
          ...subscription.toJSON(),
          previousEndpoint: event.oldSubscription?.endpoint,
        }),
      });
      if (!response.ok) await subscription.unsubscribe();
    })(),
  );
});
