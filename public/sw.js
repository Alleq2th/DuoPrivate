self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch {}
  event.waitUntil(self.registration.showNotification(data.title || 'DuoPrivate', {
    body: data.body || 'You have a new notification.',
    icon: '/icon-192.png', badge: '/icon-192.png',
    tag: data.tag || 'duo-notification', renotify: true,
    data: { url: data.url || '/', kind: data.kind || 'message' },
    actions: data.kind === 'voice_call' || data.kind === 'video_call'
      ? [{ action: 'answer', title: 'Open to answer' }, { action: 'dismiss', title: 'Dismiss' }]
      : [{ action: 'open', title: 'Open DuoPrivate' }]
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  if (event.action === 'dismiss') return;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (new URL(client.url).origin === self.location.origin) {
        await client.focus();
        client.postMessage({ type: 'DUO_PUSH_OPEN', kind: event.notification.data?.kind || 'message' });
        return;
      }
    }
    await self.clients.openWindow(event.notification.data?.url || '/');
  })());
});