'use strict';

// Bump the shell version when deploying changes to its files.
const shell = 'mochi-shell-v12';
const coverCache = 'mochi-covers-v1';
const coverLimit = 160;
const catalogCache = 'mochi-catalog-v1';
const audioCache = 'mochi-audio-v1';
const assets = ['/', '/static/style.css', '/static/app.js', '/static/offline.js', '/static/manifest.webmanifest',
  '/static/icon.svg', '/static/icon-192.png', '/static/icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(shell).then(cache => cache.addAll(assets.map(path => new Request(path, {cache: 'reload'})))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      // Keep the v1 catalog available for users upgrading while Render is asleep.
      if (key.startsWith('mochi-shell-') && key !== shell && key !== 'mochi-shell-v1') {
        await caches.delete(key);
      }
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.method !== 'GET') return;
  if (assets.includes(url.pathname)) {
    event.respondWith((async () => {
      try {
        const saved = await (await caches.open(shell)).match(url.pathname);
        if (saved) return saved;
      } catch {}
      return fetch(request);
    })());
  } else if (!url.searchParams.has('delivery') &&
             /^\/media\/[a-f0-9-]+\/(audio|cover|download)$/.test(url.pathname)) {
    event.respondWith(savedMedia(request, url, event));
  }
});

let playbackTicket;

async function getPlaybackTicket(path) {
  if (playbackTicket?.path === path && playbackTicket.validUntil > Date.now()) {
    return playbackTicket.value;
  }

  const issuedAt = Date.now();
  const entry = {path, validUntil: issuedAt + 2500, url: null};
  playbackTicket = entry;
  entry.value = (async () => {
    const response = await fetch(path + '?delivery=direct', {
      cache: 'no-store', signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) return null;
    const ticket = await response.json();
    const url = new URL(ticket.url);
    if (url.protocol !== 'https:' || !Number.isFinite(ticket.expires_in)) return null;
    entry.validUntil = issuedAt + (ticket.expires_in - 30) * 1000;
    entry.url = url.href;
    return entry.url;
  })().catch(() => null);
  return entry.value;
}

async function streamAudio(request, path, event) {
  const range = request.headers.get('Range');
  const ifRange = request.headers.get('If-Range');
  if (request.destination === 'audio' && !ifRange && (!range || /^bytes=\d+-\d*$/.test(range))) {
    try {
      const entry = playbackTicket;
      const ticket = entry?.path === path && entry.validUntil > Date.now() ? entry.url : null;
      if (ticket) {
        // Normal CORS fetch keeps the status and Range headers readable by the player.
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 2500);
        const direct = await fetch(ticket, {
          credentials: 'omit', cache: 'no-store', redirect: 'error',
          headers: range ? {Range: range} : {},
          signal: AbortSignal.any([request.signal, controller.signal]),
        }).finally(() => clearTimeout(timeout));
        if (direct.status === (range ? 206 : 200) &&
            (!range || direct.headers.has('Content-Range')) &&
            direct.headers.get('Content-Type')?.startsWith('audio/mpeg')) {
          const headers = new Headers(direct.headers);
          headers.set('Cache-Control', 'no-store');
          if (range) headers.set('Accept-Ranges', 'bytes');
          return new Response(direct.body, {status: direct.status, headers});
        }
        direct.body?.cancel().catch(() => {});
        if (playbackTicket === entry) entry.url = null;
      } else {
        // Start Flask streaming first. Prepare direct delivery for a later seek
        // without waiting for the signing endpoint before playing the first bytes.
        const stream = fetch(request);
        event.waitUntil(stream.then(response => {
          if (response.ok) return getPlaybackTicket(path);
        }).catch(() => {}));
        return stream;
      }
    } catch {
      // CORS errors can fall back without retrying the same signed URL on every seek.
      if (playbackTicket?.path === path) playbackTicket.url = null;
    }
  }
  return fetch(request);
}

async function cachedCover(request, event) {
  let cache;
  try {
    cache = await caches.open(coverCache);
    const saved = await cache.match(request);
    if (saved) return saved;
  } catch {}

  const response = await fetch(request);
  if (cache && response.status === 200 && response.headers.get('Content-Type')?.startsWith('image/jpeg')) {
    const copy = response.clone();
    event.waitUntil((async () => {
      await cache.put(request, copy);
      const keys = await cache.keys();
      await Promise.all(keys.slice(0, Math.max(0, keys.length - coverLimit)).map(key => cache.delete(key)));
    })().catch(() => {}));
  }
  return response;
}

async function savedMedia(request, url, event) {
  const download = url.pathname.endsWith('/download');
  const cover = url.pathname.endsWith('/cover');
  const key = download ? url.pathname.replace(/download$/, 'audio') : url.pathname;
  let saved;
  try {
    const cache = await caches.open(audioCache);
    saved = await cache.match(cover ? request : key);
    if (!saved && cover && url.searchParams.has('v')) {
      const legacy = await cache.match(key);
      if (legacy) {
        const audio = await cache.match(url.pathname.replace(/cover$/, 'audio'));
        const metadata = audio?.headers.get('X-Mochi-Track');
        audio?.body?.cancel().catch(() => {});
        const track = metadata && JSON.parse(decodeURIComponent(metadata));
        if (track?.cover === url.searchParams.get('v')) saved = legacy;
        else legacy.body?.cancel().catch(() => {});
      }
    }
  } catch {}
  if (!saved) {
    if (cover && url.searchParams.has('v')) return cachedCover(request, event);
    if (url.pathname.endsWith('/audio')) return streamAudio(request, url.pathname, event);
    return fetch(request);
  }

  const headers = new Headers(saved.headers);
  const metadata = headers.get('X-Mochi-Track');
  headers.delete('X-Mochi-Track');
  if (download && metadata) {
    let track = JSON.parse(decodeURIComponent(metadata));
    try {
      const catalog = await (await caches.open(catalogCache)).match('/api/tracks');
      const current = (await catalog?.json())?.find(item => item.id === track.id);
      if (current) track = current;
    } catch {}
    const name = encodeURIComponent(track.title + '.mp3').replace(/['()]/g, c => '%' + c.charCodeAt(0).toString(16));
    headers.set('Content-Disposition', "attachment; filename*=UTF-8''" + name);
  }
  const ifRange = request.headers.get('If-Range');
  const range = request.headers.get('Range');
  if (!range || (ifRange && ifRange !== headers.get('ETag'))) return new Response(saved.body, {headers});

  const blob = await saved.blob();
  const size = blob.size;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range);
  if (match && (match[1] || match[2])) {
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
    if (start <= end && start < size) {
      headers.set('Accept-Ranges', 'bytes');
      headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
      headers.set('Content-Length', String(end - start + 1));
      return new Response(blob.slice(start, end + 1), {status: 206, headers});
    }
  }
  return new Response(null, {status: 416, headers: {
    'Accept-Ranges': 'bytes', 'Content-Range': 'bytes */' + size,
  }});
}
