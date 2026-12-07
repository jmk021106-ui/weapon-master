// 무기마스터: 앱 설치용. 항상 인터넷의 최신 화면을 먼저 쓰고, 연결이 끊기면 마지막 화면을 보여 줘요.
const C = "wm-v1";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", e => {
  const r = e.request;
  if (r.method !== "GET" || new URL(r.url).origin !== location.origin) return;
  if (/\.json(\?|$)/.test(r.url)) return; // 명단·공지 등은 항상 새로
  e.respondWith(fetch(r).then(res => {
    if (res.ok) { const cp = res.clone(); caches.open(C).then(c => c.put(r, cp)); }
    return res;
  }).catch(() => caches.match(r, { ignoreSearch: r.mode === "navigate" })));
});
