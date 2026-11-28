// 1. Force Immediate Activation (The "Greedy" Fix)
self.addEventListener('install', (event) => {
  // This tells the browser to throw out the old SW and use this one NOW
  self.skipWaiting() 
})

self.addEventListener('activate', (event) => {
  // Clear EVERY runtime cache a previous version of this app left behind.
  //
  // This used to look for 'next-static-js', 'pages-rsc' and 'next-data'. Two
  // problems: the real asset cache is called 'next-static-js-assets' (so it was
  // never matched), and it never touched 'pages', 'pages-rsc-prefetch' or
  // 'apis' — exactly the caches that keep a stale HTML shell and stale API
  // answers alive across deploys.
  //
  // Keeping only the workbox precache means a service worker update always
  // starts from a clean slate; everything else is refilled on demand, and
  // whatever it refills is either content-hashed or freshly fetched.
  event.waitUntil(
    caches
      .keys()
      .then((cacheNames) =>
        Promise.all(
          cacheNames.map((cacheName) => {
            if (/^workbox-precache/i.test(cacheName)) return undefined
            console.log('[SW] Clearing cache from a previous version:', cacheName)
            return caches.delete(cacheName)
          })
        )
      )
      .then(() => clients.claim())
  )
})

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting()
  }
})

// 2. Handle Push Event
self.addEventListener('push', function(event) {
  if (event.data) {
    const data = event.data.json()
    const options = {
      body: data.body,
      icon: data.icon || '/icon-192x192.png',
      badge: data.badge || data.icon || '/icon-192x192.png',
      image: data.image,
      tag: data.tag || 'general',
      renotify: data.renotify || false,
      vibrate: [100, 50, 100],
      data: {
        dateOfArrival: Date.now(),
        url: data.url || '/'
      },
      actions: [
        {
          action: 'explore', 
          title: 'View',
        }
      ]
    }
    event.waitUntil(self.registration.showNotification(data.title, options))
  }
})

// 3. Handle Click (PWA Focus Fix)
self.addEventListener('notificationclick', function(event) {
  event.notification.close()
  const targetUrl = event.notification.data.url

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then(windowClients => {
      // 1. Try to find an existing window already open to this URL
      for (var i = 0; i < windowClients.length; i++) {
        var client = windowClients[i]
        if (client.url === targetUrl && 'focus' in client) {
           return client.focus()
        }
      }
      // 2. If any window is open for this origin (PWA context), focus and navigate it
      if (windowClients.length > 0) {
        const firstClient = windowClients[0]
        if ('focus' in firstClient) {
            return firstClient.focus().then(c => c.navigate(targetUrl))
        }
      }
      // 3. Otherwise open a new window
      if (clients.openWindow) {
        return clients.openWindow(targetUrl)
      }
    })
  )
})

// 4. Intercept and cache org-icon requests to support offline startup and instant splash screens
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url)
  if (url.pathname === '/api/org-icon') {
    event.respondWith(
      caches.open('org-icons-cache').then(async (cache) => {
        const cachedResponse = await cache.match(event.request)
        const networkFetch = fetch(event.request)
          .then((networkResponse) => {
            if (networkResponse && networkResponse.status === 200) {
              cache.put(event.request, networkResponse.clone())
            }
            return networkResponse
          })
          .catch((err) => {
            console.warn('[SW] Network fetch failed for org-icon:', err)
            return null
          })

        if (cachedResponse) {
          // Stale-while-revalidate: return cached response immediately, update cache in background
          event.waitUntil(networkFetch)
          return cachedResponse
        }

        const networkRes = await networkFetch
        /**
         * NEVER RESOLVE respondWith WITH null.
         *
         * This used to `return networkRes || fetch(event.request)` — so when the network
         * failed and there was no cache, the promise resolved to undefined (or rejected with
         * the retry's own failure) and the browser reported:
         *
         *   FetchEvent.respondWith received an error: no-response
         *
         * which names the SERVICE WORKER, not the actual problem, and hides it from whoever
         * is debugging. A real Response object always comes back now, so the failure reads as
         * a failure.
         */
        return networkRes || new Response('', { status: 504, statusText: 'org icon unavailable offline' })
      })
    )
  }
})