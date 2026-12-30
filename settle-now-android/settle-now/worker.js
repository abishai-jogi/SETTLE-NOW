// The build injects the exact immutable asset list and a content-derived cache name.
const cacheName = "settle-shell-" + VERSION;
self.addEventListener("install", e => e.waitUntil(caches.open(cacheName).then(cache => cache.addAll(SHELL))));
self.addEventListener("activate", e => e.waitUntil((async () => {
  for (const name of await caches.keys()) {
    if (name.startsWith("settle-shell-") && name !== cacheName) await caches.delete(name);
  }
  await self.clients.claim();
})()));
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || e.request.method !== "GET" || e.request.headers.has("Authorization")) return;
  const path = url.pathname === "/" ? "/index.html" : url.pathname;
  if (!SHELL.includes(path)) return;
  e.respondWith(caches.open(cacheName).then(async cache => (await cache.match(path)) || fetch(e.request)));
});
self.addEventListener("push", e => e.waitUntil((async () => {
  const {tag,room,entry,kind} = e.data.json();
  if (kind==="test") {
    await self.registration.showNotification("Settle Now",{body:"Test alert received on this device.",icon:"/icon-192.png",tag:"test",data:{}});
    return;
  }
  const body = {
    removed:"A shared expense was deleted.",
    restored:"A shared expense was restored.",
    joined:"A roommate joined your ledger.",
    cancelled:"A payment claim was cancelled.",
    declined:"Your payment claim was declined.",
    voided:"A payment record was voided.",
    expense:"A shared expense was recorded.",
    edited:"A shared expense was edited.",
    claimed:"A payment needs your confirmation.",
    payment:"A payment was recorded.",
    partial:"A partial payment was recorded.",
    cleared:"A balance was cleared.",
    reminder:"You have an outstanding balance."
  }[kind];
  if (typeof body!=="string" || !/^[a-f0-9-]{36}$/.test(room) || !/^[a-f0-9-]{36}$/.test(entry)) return;
  await self.registration.showNotification("Settle Now", {
    tag, renotify:false, body, icon:"/icon-192.png", data:{room,entry}
  });
  const windows=await self.clients.matchAll({type:"window"});
  for (const client of windows) client.postMessage({type:"inbox-changed",room});
})()));
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = new URL("/",location.origin);
  url.search = new URLSearchParams(e.notification.data);
  e.waitUntil(self.clients.openWindow(url.href));
});
