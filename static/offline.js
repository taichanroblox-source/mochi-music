'use strict';

const audioCache = 'mochi-audio-v1';
const catalogCache = 'mochi-catalog-v1';
const coverCache = 'mochi-covers-v1';

function mediaUrl(track, kind) {
  const path = '/media/' + track.id + '/' + kind;
  return kind === 'cover' && track.cover ? path + '?v=' + encodeURIComponent(track.cover) : path;
}

async function catalogSnapshot() {
  const cache = await caches.open(catalogCache);
  const response = await cache.match('/api/tracks') ||
    await (await caches.open('mochi-shell-v1')).match('/api/tracks');
  const data = await response?.json();
  return Array.isArray(data) ? {tracks: data, etag: response.headers.get('ETag')} : null;
}

function createOfflineLibrary(onUpdate) {
  const supported = 'serviceWorker' in navigator && 'caches' in window;
  const stored = new Map();
  let catalog = null;
  let controller;
  let running;
  let priority;
  let playbackPending = false;
  let playbackTimer;
  let status = supported ? '自動保存を準備中…' : 'このブラウザでは自動保存を利用できないよ。';

  function report() {
    const saved = Object.fromEntries([...stored].filter(([, entry]) => entry.audio && entry.track)
      .map(([id, entry]) => [id, entry.track]));
    const current = catalog ?? Object.values(saved);
    const complete = current.filter(track => {
      const entry = stored.get(track.id);
      return entry?.audio && (!track.cover || entry.covers.has(track.cover));
    }).length;
    let bytes = 0;
    for (const entry of stored.values()) {
      bytes += entry.audio + [...entry.covers.values()].reduce((sum, size) => sum + size, 0);
    }
    onUpdate({saved, complete, total: current.length, bytes, status});
  }

  function entryFor(track) {
    if (!stored.has(track.id)) stored.set(track.id, {track, audio: 0, covers: new Map()});
    const entry = stored.get(track.id);
    entry.track = track;
    return entry;
  }

  async function sizeOf(response) {
    const length = Number(response.headers.get('Content-Length'));
    if (length > 0) {
      response.body?.cancel().catch(() => {});
      return length;
    }
    return (await response.blob()).size;
  }

  function setCatalog(fresh) {
    catalog = fresh;
    for (const track of fresh) entryFor(track);
    report();
  }

  async function inspect(cache) {
    for (const key of await cache.keys()) {
      const url = new URL(key.url);
      const match = /^\/media\/([a-f0-9-]+)\/(audio|cover)$/.exec(url.pathname);
      if (!match) continue;
      const [, id, kind] = match;
      const response = await cache.match(key);
      if (!response) continue;
      const metadata = response.headers.get('X-Mochi-Track');
      let track;
      try { track = metadata && JSON.parse(decodeURIComponent(metadata)); } catch {}
      track = stored.get(id)?.track || track;
      if (!stored.has(id)) stored.set(id, {track: null, audio: 0, covers: new Map()});
      const entry = stored.get(id);
      if (track?.id === id) entry.track = track;
      if (kind === 'audio') entry.audio = await sizeOf(response);
      else entry.covers.set(url.searchParams.get('v'), await sizeOf(response));
    }
    report();
  }

  async function save(cache, track, kind, signal) {
    const url = mediaUrl(track, kind);
    const cached = await cache.match(url);
    if (cached) return sizeOf(cached);
    let response;
    if (kind === 'cover') response = await (await caches.open(coverCache)).match(url);
    // An explicit delivery parameter bypasses the worker's streaming and runtime caches.
    response ??= await fetch(url + (url.includes('?') ? '&' : '?') + 'delivery=offline', {
      signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]),
      cache: 'no-store',
      priority: track.id === priority ? 'auto' : 'low',
    });
    const mime = kind === 'audio' ? 'audio/mpeg' : 'image/';
    if (response.status !== 200 || !response.body ||
        !response.headers.get('Content-Type')?.startsWith(mime)) {
      response.body?.cancel().catch(() => {});
      throw new Error('Media unavailable');
    }
    const blob = await response.blob();
    signal.throwIfAborted();
    if (!blob.size) throw new Error('Empty media');
    const headers = new Headers(response.headers);
    headers.delete('Content-Encoding');
    headers.set('Content-Length', String(blob.size));
    if (kind === 'audio') headers.set('X-Mochi-Track', encodeURIComponent(JSON.stringify(track)));
    await cache.put(url, new Response(blob, {headers}));
    return blob.size;
  }

  const initialized = supported ? (async () => {
    try {
      const cache = await caches.open(audioCache);
      await inspect(cache);
      return cache;
    } catch {
      status = '端末の保存領域を開けなかったよ。';
      report();
      return null;
    }
  })() : Promise.resolve(null);

  async function run() {
    const cache = await initialized;
    if (!cache || !catalog || playbackPending || !navigator.onLine) return;
    status = 'オフライン用に保存中…';
    report();
    const attempted = new Set();
    let failures = false;
    let quota = false;
    while (navigator.onLine && !playbackPending) {
      const pending = catalog.filter(track => {
        const entry = stored.get(track.id);
        return !attempted.has(track.id) &&
          (!entry.audio || (track.cover && !entry.covers.has(track.cover)));
      });
      const track = pending.find(item => item.id === priority) ?? pending[0];
      if (!track) break;
      const job = new AbortController();
      controller = job;
      const entry = stored.get(track.id);
      const store = async () => {
        if (!entry.audio) {
          entry.audio = await save(cache, track, 'audio', job.signal);
          report();
        }
        if (track.cover && !entry.covers.has(track.cover)) {
          entry.covers.set(track.cover, await save(cache, track, 'cover', job.signal));
          report();
        }
      };
      try {
        if (navigator.locks) {
          await navigator.locks.request('mochi-offline-media', {signal: job.signal}, store);
        } else await store();
        attempted.add(track.id);
      } catch (error) {
        if (!job.signal.aborted) {
          attempted.add(track.id);
          failures = true;
          quota = error.name === 'QuotaExceededError';
          if (quota) break;
        }
      } finally {
        controller = null;
      }
    }
    status = quota ? '空き容量が足りないよ。空きを増やしてから同期してね。' :
      !navigator.onLine ? '再接続すると保存を再開するよ。' :
      playbackPending ? '再生の読み込みを優先中…' :
      failures ? '一部を保存できなかったよ。自動で再試行するよ。' : '同期完了';
    report();
  }

  function sync(fresh) {
    if (!supported) return Promise.resolve();
    if (fresh) setCatalog(fresh);
    if (!running) running = run().finally(() => { running = null; });
    return running;
  }

  function resumePlaybackSync() {
    if (!playbackPending) return;
    clearTimeout(playbackTimer);
    playbackPending = false;
    if (running) running.then(() => sync());
    else sync();
  }

  function prioritize(track) {
    if (!supported || !navigator.onLine || stored.get(track.id)?.audio) return;
    priority = track.id;
    playbackPending = true;
    controller?.abort();
    clearTimeout(playbackTimer);
    playbackTimer = setTimeout(resumePlaybackSync, 12000);
  }

  return {
    supported, sync, setCatalog, prioritize, resumePlaybackSync,
    disconnect() {
      controller?.abort();
      status = '再接続すると保存を再開するよ。';
      report();
    },
    setStatus(message) {
      status = message;
      report();
    },
    ready: initialized,
  };
}
