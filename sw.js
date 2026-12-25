/* 놀이모아 서비스워커 — 네트워크 우선 + 오프라인 대비 캐시
   (항상 최신을 먼저 받아오고, 인터넷이 안 될 때만 캐시로 보여줘요) */
const CACHE = 'nolimoa-v1';
self.addEventListener('install', e => { self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;            // 저장/업로드 등은 그대로 통과
  e.respondWith(
    fetch(req).then(res => {
      try {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(req, copy)).catch(()=>{});
      } catch (_) {}
      return res;
    }).catch(() => caches.match(req))           // 오프라인이면 캐시에서
  );
});

/* 폰 알림(웹 푸시): 서버가 보낸 알림을 띄우고, 누르면 해당 글·알림창을 열어요 */
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { try { d = { body: e.data.text() }; } catch (__) {} }
  const opts = { body: d.body || '', icon: '/icon-192.png', badge: '/badge-96.png', data: { url: d.url || '/' } };
  if (d.tag) opts.tag = d.tag;
  e.waitUntil(Promise.all([
    self.registration.showNotification(d.title || '놀이모아', opts),
    self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then(cs => cs.forEach(c => c.postMessage({ type: 'push' }))).catch(() => {})   // 열려 있는 화면의 종 숫자 갱신
  ]));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  let url = (e.notification.data && e.notification.data.url) || '/';
  // 댓글 알림이면 그 글의 댓글 자리로 바로 가도록 댓글 번호를 주소에 덧붙임
  const cm = /^comment-(.+)$/.exec(e.notification.tag || '');
  if (cm && /play=/.test(url) && !/[&?]cmt=/.test(url)) url += '&cmt=' + encodeURIComponent(cm[1]);
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    const c = cs.find(x => { try { return new URL(x.url).origin === self.location.origin; } catch (_) { return false; } });
    if (!c) return self.clients.openWindow(url);
    return c.focus().then(w => { (w || c).postMessage({ type: 'push-open', url }); }).catch(() => self.clients.openWindow(url));
  }));
});
