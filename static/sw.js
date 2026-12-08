'use strict';

const shell = 'mochi-shell-v1';
const audioCache = 'mochi-audio-v1';
const assets = ['/', '/static/style.css', '/static/app.js', '/static/manifest.webmanifest',
  '/static/icon.svg', '/static/icon-192.png', '/static/icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(shell).then(cache => cache.addAll(assets)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('mochi-shell-') && key !== shell) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.method !== 'GET') return;
  if (url.pathname === '/api/tracks') {
    event.respondWith(networkFirst(request));
  } else if (assets.includes(url.pathname)) {
    event.respondWith(networkFirst(request, url.pathname));
  } else if (/^\/media\/[a-f0-9-]+\/(audio|cover|download)$/.test(url.pathname)) {
    event.respondWith(savedMedia(request, url));
  }
});

async function networkFirst(request, key = request) {
  const cache = await caches.open(shell);
  try {
    const response = await fetch(request);
    if (!response.ok) return await cache.match(key) || response;
    try { await cache.put(key, response.clone()); } catch {}
    return response;
  } catch {
    return await cache.match(key) || Response.error();
  }
}

async function savedMedia(request, url) {
  const cache = await caches.open(audioCache);
  const download = url.pathname.endsWith('/download');
  const key = download ? url.pathname.replace(/download$/, 'audio') : url.pathname;
  const saved = await cache.match(key);
  if (!saved) return fetch(request);

  const headers = new Headers(saved.headers);
  const metadata = headers.get('X-Mochi-Track');
  headers.delete('X-Mochi-Track');
  if (download && metadata) {
    const track = JSON.parse(decodeURIComponent(metadata));
    const name = encodeURIComponent(track.title + '.mp3').replace(/['()]/g, c => '%' + c.charCodeAt(0).toString(16));
    headers.set('Content-Disposition', "attachment; filename*=UTF-8''" + name);
  }
  const range = request.headers.get('Range');
  if (!range) return new Response(saved.body, {headers});

  const blob = await saved.blob();
  const size = blob.size;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
  if (match && (match[1] || match[2])) {
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
    if (start <= end && start < size) {
      headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
      headers.set('Content-Length', String(end - start + 1));
      return new Response(blob.slice(start, end + 1), {status: 206, headers});
    }
  }
  return new Response(null, {status: 416, headers: {
    'Accept-Ranges': 'bytes', 'Content-Range': 'bytes */' + size,
  }});
}
