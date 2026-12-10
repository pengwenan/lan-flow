'use strict';
/**
 * LAN Flow Service Worker
 * 只缓存页面外壳与静态资源；所有 /api/* （SSE 房间、信令、文件中继）一律直连网络，绝不缓存。
 * 策略：network-first —— 服务器在线时永远拿最新代码，服务器不可达时回退离线缓存。
 */
const CACHE = 'lan-flow-shell-v1';
const STATIC = [
  '/',
  '/index.html',
  '/app.css',
  '/app.js',
  '/qr.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(STATIC))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin !== self.location.origin) return;
  // 动态接口不进 Service Worker：EventSource 长连接、信令、文件流
  if (u.pathname.startsWith('/api/')) return;
  event.respondWith(networkFirst(req));
});

async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  try {
    const res = await fetch(req);
    if (res && res.ok && res.type === 'basic') {
      cache.put(req, res.clone()).catch(() => { /* 配额不足时忽略 */ });
    }
    return res;
  } catch (_) {
    const hit = await cache.match(req);
    if (hit) return hit;
    if (req.mode === 'navigate') {
      const shell = await cache.match('/');
      if (shell) return shell;
    }
    return new Response('服务未连接，且没有可用的离线缓存', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
}