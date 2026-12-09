'use strict';

const $ = id => document.getElementById(id);
const audio = $('audio');
const seek = $('seek');
const dialog = $('playlist-dialog');
const prefix = 'mochi.';
const audioCache = 'mochi-audio-v1';
const catalogCache = 'mochi-catalog-v1';

function read(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(prefix + key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(prefix + key, JSON.stringify(value));
  } catch {
    notice('端末にデータを保存できなかったよ。');
  }
}

let tracks = [];
let offline = {};
let favorites = read('favorites', []);
let playlists = read('playlists', []);
let history = read('history', []);
let view = 'all';
let playlistId = null;
let addTrackId = null;
let active = null;
let queue = [];
let shuffle = false;
let repeat = 0;
let pendingPosition = 0;
let lastPosition = -1;
let catalogReady = false;
let catalogError = false;
let noticeTimer;

function notice(message) {
  $('notice').textContent = message;
  $('notice').hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { $('notice').hidden = true; }, 4500);
}

function formatTime(seconds) {
  const value = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  return Math.floor(value / 60) + ':' + String(value % 60).padStart(2, '0');
}

function mediaUrl(track, kind) {
  const path = '/media/' + track.id + '/' + kind;
  return kind === 'cover' && track.cover ? path + '?v=' + encodeURIComponent(track.cover) : path;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(text, label, action, pressed) {
  const node = element('button', '', text);
  node.type = 'button';
  node.title = label;
  node.setAttribute('aria-label', label);
  if (pressed !== undefined) node.setAttribute('aria-pressed', String(pressed));
  node.addEventListener('click', action);
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '#icon-' + name);
  svg.append(use);
  return svg;
}

function iconButton(name, label, action, pressed) {
  const control = button('', label, action, pressed);
  control.append(icon(name));
  return control;
}

function setIcon(control, name) {
  control.querySelector('use').setAttribute('href', '#icon-' + name);
}

function coverFor(node, track, lazy = false) {
  const placeholder = element('span', 'cover-placeholder');
  placeholder.append(icon('note'));
  node.replaceChildren(placeholder);
  if (!track.cover) return;
  const img = element('img');
  img.alt = '';
  img.loading = lazy ? 'lazy' : 'eager';
  img.decoding = 'async';
  img.addEventListener('load', () => {
    if (img.parentNode === node) {
      img.classList.add('is-loaded');
      node.firstChild.remove();
    }
  }, {once: true});
  node.append(img);
  img.src = mediaUrl(track, 'cover');
}

function knownTracks() {
  return new Map([...Object.values(offline), ...tracks].map(track => [track.id, track]));
}

function visibleTracks() {
  const known = knownTracks();
  const selected = playlists.find(item => item.id === playlistId);
  const lists = {
    all: [...known.keys()].sort((a, b) => known.get(b).created_at.localeCompare(known.get(a).created_at)),
    favorites,
    history,
    offline: Object.keys(offline),
    playlists: selected?.tracks ?? [],
  };
  const query = $('search').value.trim().normalize('NFKC').toLocaleLowerCase('ja');
  return lists[view].map(id => known.get(id)).filter(track =>
    track && (track.title + ' ' + track.artist).normalize('NFKC').toLocaleLowerCase('ja').includes(query));
}

function changeView(next) {
  view = next;
  $('search').value = '';
  for (const node of document.querySelectorAll('[data-view]')) {
    if (node.dataset.view === next) node.setAttribute('aria-current', 'page');
    else node.removeAttribute('aria-current');
  }
  render();
}

function render() {
  const results = visibleTracks();
  const titles = {all: '最近追加された曲', favorites: 'お気に入り', history: '再生履歴',
    offline: 'オフライン', playlists: 'プレイリスト'};
  const searching = Boolean($('search').value.trim());
  $('hero').hidden = view !== 'all' || searching;
  $('section-title').textContent = searching ? '検索結果' : titles[view];
  $('count').textContent = catalogReady ? results.length + ' 曲' : '';
  $('playlist-tools').hidden = view !== 'playlists';
  if (view === 'playlists') renderPlaylists();

  const rows = $('tracks');
  rows.replaceChildren(...results.map(track => trackRow(track, results)));
  updatePlaybackControls();
  if (results.length) return;
  const messages = {
    all: 'まだ曲が登録されていないよ。',
    favorites: 'ハートを押した曲がここに並ぶよ。',
    history: '再生した曲がここに並ぶよ。',
    offline: '曲の「オフライン保存」を押すと、ネットなしでも聴けるよ。',
    playlists: playlistId ? '曲一覧の「＋」からこのプレイリストに曲を追加できるよ。' : 'プレイリスト名を入力して作成してね。',
  };
  let message = searching ? '一致する曲が見つからなかったよ。' : messages[view];
  if (view === 'all' && !catalogReady) message = '曲を読み込み中…';
  else if (view === 'all' && catalogError) message = '曲一覧を取得できなかったよ。通信を確認してね。';
  rows.append(element('p', 'empty', message));
}

function trackRow(track, results) {
  const row = element('article', 'track');
  const cover = element('div', 'cover');
  cover.setAttribute('aria-hidden', 'true');
  coverFor(cover, track, true);
  const main = button('', '再生 ' + track.title, () => {
    queue = results.map(item => item.id);
    if (active?.id === track.id && !audio.paused) audio.pause();
    else playTrack(track);
  });
  main.className = 'track-main';
  main.dataset.trackId = track.id;
  main.dataset.title = track.title;
  const title = element('strong', 'track-title');
  title.append(icon('levels'), element('span', '', track.title));
  main.append(title,
    element('small', '', track.artist + ' · ' + formatTime(track.duration)));
  const actions = element('div', 'track-actions');
  const liked = favorites.includes(track.id);
  actions.append(iconButton('heart', liked ? 'お気に入りから外す' : 'お気に入りに追加', () => {
    favorites = liked ? favorites.filter(id => id !== track.id) : [...favorites, track.id];
    write('favorites', favorites);
    render();
  }, liked));
  actions.append(iconButton('playlist-add', 'プレイリストに追加', () => openPlaylistDialog(track)));
  const saved = Boolean(offline[track.id]);
  actions.append(iconButton(saved ? 'saved' : 'offline', saved ? 'オフライン保存を解除' : 'オフライン保存',
    event => toggleOffline(track, event.currentTarget), saved));
  const link = element('a', 'download-link');
  link.append(icon('download'), element('span', '', 'MP3'));
  link.href = mediaUrl(track, 'download');
  link.setAttribute('aria-label', track.title + 'のMP3をダウンロード');
  link.title = 'MP3ダウンロード';
  actions.append(link);
  if (view === 'playlists' && playlistId) {
    actions.append(iconButton('close', 'このプレイリストから外す', () => {
      const playlist = playlists.find(item => item.id === playlistId);
      playlist.tracks = playlist.tracks.filter(id => id !== track.id);
      write('playlists', playlists);
      render();
    }));
  }
  row.append(cover, main, actions);
  return row;
}

function renderPlaylists() {
  const container = $('playlist-list');
  container.replaceChildren();
  for (const playlist of playlists) {
    const node = button(playlist.name, playlist.name, () => {
      playlistId = playlist.id;
      render();
    }, playlist.id === playlistId);
    node.className = 'playlist-chip';
    container.append(node);
  }
  if (playlistId) container.append(button('削除', '選択中のプレイリストを削除', () => {
    if (!window.confirm('このプレイリストを削除する？')) return;
    playlists = playlists.filter(item => item.id !== playlistId);
    playlistId = playlists[0]?.id ?? null;
    write('playlists', playlists);
    render();
  }));
}

function openPlaylistDialog(track) {
  if (!playlists.length) {
    changeView('playlists');
    $('new-playlist').elements.name.focus();
    notice('プレイリストを作成してから、曲を追加してね。');
    return;
  }
  addTrackId = track.id;
  $('playlist-select').replaceChildren(...playlists.map(playlist => {
    const option = element('option', '', playlist.name);
    option.value = playlist.id;
    return option;
  }));
  dialog.returnValue = '';
  dialog.showModal();
}

dialog.addEventListener('close', () => {
  if (dialog.returnValue !== 'add') return;
  const playlist = playlists.find(item => item.id === $('playlist-select').value);
  if (!playlist || playlist.tracks.includes(addTrackId)) return;
  playlist.tracks.push(addTrackId);
  write('playlists', playlists);
  notice('プレイリストに追加したよ。');
  render();
});

$('new-playlist').addEventListener('submit', event => {
  event.preventDefault();
  const name = new FormData(event.target).get('name').trim();
  if (!name) return;
  const playlist = {id: Date.now().toString(36) + Math.random().toString(36).slice(2), name, tracks: []};
  playlists.push(playlist);
  playlistId = playlist.id;
  write('playlists', playlists);
  event.target.reset();
  render();
});

async function getOffline(cache) {
  const keys = await cache.keys();
  const entries = await Promise.all(keys.filter(key => new URL(key.url).pathname.endsWith('/audio')).map(async key => {
    const response = await cache.match(key);
    const metadata = response?.headers.get('X-Mochi-Track');
    return metadata ? JSON.parse(decodeURIComponent(metadata)) : null;
  }));
  return Object.fromEntries(entries.filter(Boolean).map(track => [track.id, track]));
}

async function toggleOffline(track, control) {
  if (!('serviceWorker' in navigator) || !('caches' in window) || !navigator.serviceWorker.controller) {
    notice('オフライン機能を準備中だよ。少し待ってから試してね。');
    return;
  }
  control.disabled = true;
  try {
    const cache = await caches.open(audioCache);
    const url = mediaUrl(track, 'audio');
    if (offline[track.id]) {
      await cache.delete(url);
      await cache.delete(mediaUrl(track, 'cover'));
      await cache.delete('/media/' + track.id + '/cover');
      notice('オフライン保存を解除したよ。');
    } else {
      const response = await fetch(url, {cache: 'no-store'});
      if (response.status !== 200 || !response.body ||
          !response.headers.get('Content-Type')?.startsWith('audio/mpeg')) {
        throw new Error('Audio unavailable');
      }
      const headers = new Headers(response.headers);
      headers.set('X-Mochi-Track', encodeURIComponent(JSON.stringify(track)));
      await cache.put(url, new Response(response.body, {headers}));
      if (track.cover) {
        try {
          const jacket = await fetch(mediaUrl(track, 'cover'));
          if (jacket.ok && jacket.headers.get('Content-Type')?.startsWith('image/jpeg')) {
            await cache.put(mediaUrl(track, 'cover'), jacket);
          }
        } catch {
          // Audio is already saved. The default cover still works.
        }
      }
      notice('オフラインで聴けるようになったよ。');
    }
    offline = await getOffline(cache);
    render();
  } catch {
    notice('保存できなかったよ。通信や端末の空き容量を確認してね。');
  } finally {
    control.disabled = false;
  }
}

function loadTrack(track, position = 0) {
  active = track;
  pendingPosition = position;
  lastPosition = Math.floor(position);
  seek.disabled = true;
  if (audio.hasAttribute('src')) {
    audio.removeAttribute('src');
    audio.load();
  }
  $('now-title').textContent = track.title;
  $('now-artist').textContent = track.artist;
  coverFor($('now-cover'), track);
  syncTimeline(position, track.duration);
  if ('mediaSession' in navigator && 'MediaMetadata' in window) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title, artist: track.artist,
      artwork: [{src: track.cover ? mediaUrl(track, 'cover') : '/static/icon-512.png'}],
    });
  }
}

function playTrack(track) {
  if (track.id !== active?.id) loadTrack(track);
  if (!audio.hasAttribute('src') || audio.error) audio.src = mediaUrl(track, 'audio');
  audio.play().catch(error => {
    if (active?.id === track.id && error.name !== 'AbortError') notice('曲を再生できなかったよ。通信を確認してね。');
  });
}

function advance(direction, wrap = true) {
  const known = knownTracks();
  const currentQueue = (queue.length ? queue : visibleTracks().map(item => item.id)).filter(id => known.has(id));
  if (!currentQueue.length) return;
  const index = currentQueue.indexOf(active?.id);
  let candidate = index < 0 ? 0 : index + direction;
  if (shuffle && currentQueue.length > 1) {
    const alternatives = currentQueue.filter(id => id !== active?.id);
    playTrack(known.get(alternatives[Math.floor(Math.random() * alternatives.length)]));
    return;
  }
  if (!wrap && (candidate < 0 || candidate >= currentQueue.length)) return;
  candidate = (candidate + currentQueue.length) % currentQueue.length;
  const track = known.get(currentQueue[candidate]);
  if (track.id === active?.id) seekTo(0);
  playTrack(track);
}

function syncTimeline(position, duration) {
  seek.max = Number.isFinite(duration) ? duration : 0;
  seek.value = position;
  $('duration').textContent = formatTime(duration);
  $('elapsed').textContent = formatTime(position);
}

function seekTo(position) {
  if (!Number.isFinite(audio.duration) || !Number.isFinite(position)) return;
  audio.currentTime = Math.max(0, Math.min(audio.duration, position));
}

function togglePlay() {
  if (!audio.paused) audio.pause();
  else if (active) playTrack(active);
  else advance(1);
}

audio.addEventListener('loadedmetadata', () => {
  seek.disabled = !Number.isFinite(audio.duration);
  seekTo(pendingPosition);
  pendingPosition = 0;
  syncTimeline(audio.currentTime, audio.duration);
});
audio.addEventListener('timeupdate', () => {
  syncTimeline(audio.currentTime, audio.duration);
  const second = Math.floor(audio.currentTime);
  if (active && second !== lastPosition && audio.readyState > 0) {
    lastPosition = second;
    write('position', {id: active.id, seconds: audio.currentTime});
  }
});
audio.addEventListener('playing', () => {
  if (!active) return;
  history = [active.id, ...history.filter(id => id !== active.id)].slice(0, 100);
  write('history', history);
  write('position', {id: active.id, seconds: audio.currentTime});
  if (view === 'history') render();
});
function updatePlaybackControls() {
  const play = $('play');
  setIcon(play, audio.paused ? 'play' : 'pause');
  play.setAttribute('aria-label', audio.paused ? '再生' : '一時停止');
  for (const main of $('tracks').querySelectorAll('[data-track-id]')) {
    const playing = main.dataset.trackId === active?.id && !audio.paused;
    const label = (playing ? '一時停止 ' : '再生 ') + main.dataset.title;
    if (main.title === label) continue;
    main.title = label;
    main.setAttribute('aria-label', label);
    main.classList.toggle('is-playing', playing);
  }
}

for (const event of ['play', 'pause', 'ended']) {
  audio.addEventListener(event, updatePlaybackControls);
}
audio.addEventListener('ended', () => advance(1, repeat === 2));
$('play').addEventListener('click', togglePlay);
$('back').addEventListener('click', () => seekTo(audio.currentTime - 10));
$('forward').addEventListener('click', () => seekTo(audio.currentTime + 10));
$('previous').addEventListener('click', () => advance(-1));
$('next').addEventListener('click', () => advance(1));
seek.addEventListener('input', () => seekTo(Number(seek.value)));
$('shuffle').addEventListener('click', () => {
  shuffle = !shuffle;
  $('shuffle').setAttribute('aria-pressed', String(shuffle));
});
$('repeat').addEventListener('click', () => {
  repeat = (repeat + 1) % 3;
  audio.loop = repeat === 1;
  setIcon($('repeat'), repeat === 1 ? 'repeat-one' : 'repeat');
  $('repeat').setAttribute('aria-pressed', String(repeat > 0));
  $('repeat').setAttribute('aria-label', ['リピートなし', '1曲リピート', '全曲リピート'][repeat]);
});
audio.volume = Math.max(0, Math.min(1, Number(read('volume', 1)) || 0));
$('volume').value = audio.volume;
setIcon($('volume').parentElement, audio.volume === 0 ? 'muted' : 'volume');
$('volume').addEventListener('input', () => {
  audio.volume = Number($('volume').value);
  setIcon($('volume').parentElement, audio.volume === 0 ? 'muted' : 'volume');
  write('volume', audio.volume);
});
if ('mediaSession' in navigator) {
  const handlers = {
    play: () => { if (audio.paused) togglePlay(); },
    pause: () => audio.pause(),
    previoustrack: () => advance(-1),
    nexttrack: () => advance(1),
    seekbackward: () => seekTo(audio.currentTime - 10),
    seekforward: () => seekTo(audio.currentTime + 10),
    seekto: ({seekTime}) => seekTo(seekTime),
  };
  for (const [action, handler] of Object.entries(handlers)) {
    try { navigator.mediaSession.setActionHandler(action, handler); } catch {}
  }
}

const savedTheme = read('theme', null);
const root = document.documentElement;
if (['light', 'dark'].includes(savedTheme)) root.dataset.theme = savedTheme;
function syncThemeButton() {
  const dark = (root.dataset.theme ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark';
  const theme = $('theme');
  setIcon(theme, dark ? 'sun' : 'moon');
  theme.setAttribute('aria-pressed', String(dark));
}
syncThemeButton();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncThemeButton);
$('theme').addEventListener('click', () => {
  root.dataset.theme = $('theme').getAttribute('aria-pressed') === 'true' ? 'light' : 'dark';
  write('theme', root.dataset.theme);
  syncThemeButton();
});
for (const node of document.querySelectorAll('[data-view]')) {
  node.addEventListener('click', () => changeView(node.dataset.view));
}
$('search').addEventListener('input', render);
$('discover').addEventListener('click', () => $('search').focus());

function renderCatalog() {
  catalogReady = true;
  const position = read('position', null);
  const lastTrack = knownTracks().get(position?.id);
  if (lastTrack && !active) loadTrack(lastTrack, position.seconds);
  render();
}

async function refreshCatalog() {
  const cached = (async () => {
    if (!('caches' in window) || catalogReady) return;
    try {
      const cache = await caches.open(catalogCache);
      const response = await cache.match('/api/tracks') ||
        await (await caches.open('mochi-shell-v1')).match('/api/tracks');
      const saved = await response?.json();
      if (!catalogReady && Array.isArray(saved)) {
        tracks = saved;
        renderCatalog();
      }
    } catch {}
  })();

  try {
    const response = await fetch('/api/tracks', {cache: 'no-cache'});
    if (!response.ok) throw new Error('Catalog unavailable');
    const copy = response.clone();
    const fresh = await response.json();
    if (!Array.isArray(fresh)) throw new Error('Invalid catalog');
    const changed = !catalogReady || JSON.stringify(tracks) !== JSON.stringify(fresh);
    tracks = fresh;
    catalogError = false;
    if (changed) renderCatalog();
    if ('caches' in window) {
      try { await (await caches.open(catalogCache)).put('/api/tracks', copy); } catch {}
    }
  } catch {
    await cached;
    if (!catalogReady) {
      catalogError = true;
      renderCatalog();
    }
  }
}

async function init() {
  playlistId = playlists[0]?.id ?? null;
  render();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  refreshCatalog();
  if ('caches' in window) {
    try { offline = await getOffline(await caches.open(audioCache)); } catch {}
    if (catalogReady || Object.keys(offline).length) {
      const position = read('position', null);
      if (offline[position?.id] && !active) loadTrack(offline[position.id], position.seconds);
      render();
    }
  }
}
window.addEventListener('online', refreshCatalog);
init();
