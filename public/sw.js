const CACHE_NAME = 'manifer-shell-v10'
const CORE_PATHS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/manifer-logo.jpg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
]

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME)
    const htmlResponse = await fetch('/index.html', { cache: 'no-store' })
    if (!htmlResponse.ok) throw new Error('Could not cache the MANIFER app shell.')
    await cache.put('/index.html', htmlResponse.clone())
    const html = await htmlResponse.text()
    const assets = [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map(match => match[1])
    await cache.addAll([...new Set([...CORE_PATHS, ...assets])])
  })())
})

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const cacheNames = await caches.keys()
    await Promise.all(cacheNames.filter(name => name.startsWith('manifer-shell-') && name !== CACHE_NAME).map(name => caches.delete(name)))
    await self.clients.claim()
  })())
})

self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting()
})

self.addEventListener('sync', event => {
  if (event.tag !== 'manifer-stock-sync') return
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
    for (const client of clients) client.postMessage({ type: 'SYNC_STOCK_EVENTS' })
  }))
})

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.pathname.startsWith('/api/')) return

  if (url.origin !== self.location.origin) {
    if (!url.hostname.endsWith('googleapis.com') && !url.hostname.endsWith('gstatic.com')) return
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME)
      const cached = await cache.match(request, { ignoreVary: true })
      if (cached) return cached
      const response = await fetch(request)
      if (response.ok || response.type === 'opaque') await cache.put(request, response.clone())
      return response
    })())
    return
  }

  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).then(response => {
      if (response.ok) void caches.open(CACHE_NAME).then(cache => cache.put('/index.html', response.clone()))
      return response
    }).catch(async () => (await caches.match('/index.html')) || Response.error()))
    return
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME)
    const cached = await cache.match(request, { ignoreVary: true })
    if (cached) return cached
    const response = await fetch(request)
    if (response.ok) await cache.put(request, response.clone())
    return response
  })())
})
