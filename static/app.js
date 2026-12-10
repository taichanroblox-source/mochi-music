'use strict';

const $ = id => document.getElementById(id);
const audio = $('audio');
const seek = $('seek');
const dialog = $('playlist-dialog');
const prefix = 'mochi.';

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
let addTrack = null;
let active = null;
let queue = [];
let orderedPlaylistQueue = null;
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
  if (!track?.cover) return;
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

function changeView(next, id = null) {
  const route = next === 'all' ? '' : next + (id ? '/' + encodeURIComponent(id) : '');
  if (location.hash.slice(1) === route) renderRoute();
  else location.hash = route;
}

function renderRoute(focusHeading = true) {
  const [page, ...path] = location.hash.slice(1).split('/');
  const navigation = document.querySelectorAll('[data-view]');
  view = [...navigation].some(node => node.dataset.view === page) ? page : 'all';
  const id = path.join('/');
  playlistId = view === 'playlists' ?
    playlists.find(playlist => encodeURIComponent(playlist.id) === id)?.id ?? null : null;
  const search = $('search');
  search.value = '';
  const searchLabel = view === 'playlists' ? (playlistId ? 'リスト内を検索' : 'プレイリストを検索') :
    '曲やアーティストを検索';
  search.placeholder = searchLabel;
  search.setAttribute('aria-label', searchLabel);
  for (const node of navigation) {
    if (node.dataset.view === view) node.setAttribute('aria-current', 'page');
    else node.removeAttribute('aria-current');
  }
  render();
  if (focusHeading && view === 'playlists') $('section-title').focus();
}

function render() {
  const results = visibleTracks();
  const titles = {all: '最近追加された曲', favorites: 'お気に入り', history: '再生履歴',
    offline: 'オフライン', playlists: 'プレイリスト'};
  const searching = Boolean($('search').value.trim());
  $('hero').hidden = view !== 'all' || searching;
  $('offline-panel').hidden = !['all', 'offline'].includes(view);
  const selected = view === 'playlists' ? playlists.find(item => item.id === playlistId) : null;
  const gallery = view === 'playlists' && !selected;
  $('section-title').textContent = selected ? selected.name : searching && !gallery ? '検索結果' : titles[view];
  $('count').textContent = catalogReady && view !== 'playlists' ? results.length + ' 曲' : '';
  $('playlist-tools').hidden = !gallery;
  $('playlist-back').hidden = !selected;
  $('playlist-detail').hidden = !selected;
  if (gallery) renderPlaylists();
  if (selected) {
    const known = knownTracks();
    const durations = selected.tracks.map(id => known.get(id)?.duration);
    const total = durations.every(Number.isFinite) && durations.length ?
      ' · 合計 ' + formatTime(durations.reduce((sum, duration) => sum + duration, 0)) : '';
    $('playlist-summary').textContent = selected.tracks.length + ' 曲' + total;
    const playable = selected.tracks.some(id => known.has(id));
    $('playlist-play').disabled = !playable;
    $('playlist-mix').disabled = !playable;
  }

  const rows = $('tracks');
  rows.replaceChildren(...results.map(track => trackRow(track, results)));
  updatePlaybackControls();
  if (results.length || (gallery && $('playlist-list').childElementCount)) return;
  const messages = {
    all: 'まだ曲が登録されていないよ。',
    favorites: 'ハートを押した曲がここに並ぶよ。',
    history: '再生した曲がここに並ぶよ。',
    offline: '自動保存された曲がここに並ぶよ。',
    playlists: playlistId ? 'ここに追加した曲が表示されるよ。' : 'プレイリストを作ると、ここから曲をまとめて聴けるよ。',
  };
  let message = searching ? '一致する曲が見つからなかったよ。' : messages[view];
  if ((view === 'all' || selected?.tracks.length) && !catalogReady) message = '曲を読み込み中…';
  else if (selected?.tracks.length && !searching) message = '表示できる曲がないよ。';
  else if (view === 'all' && catalogError) message = '曲一覧を取得できなかったよ。通信を確認してね。';
  if (selected && !selected.tracks.length && !searching) {
    const empty = element('div', 'empty playlist-empty');
    empty.append(element('p', '', message),
      button('曲一覧から追加する', '曲一覧から追加する', () => {
        changeView('all');
      }));
    rows.append(empty);
  } else {
    rows.append(element('p', 'empty', message));
  }
}

function trackRow(track, results) {
  const row = element('article', 'track');
  const cover = element('div', 'cover');
  cover.setAttribute('aria-hidden', 'true');
  coverFor(cover, track, true);
  const main = button('', '再生 ' + track.title, () => {
    if (active?.id === track.id) {
      if (!audio.paused) {
        audio.pause();
        return;
      }
      if (orderedPlaylistQueue) {
        playTrack(track);
        return;
      }
    }
    orderedPlaylistQueue = null;
    queue = results.map(item => item.id);
    playTrack(track);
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
  const add = iconButton('playlist-add', 'プレイリストに追加', () => openPlaylistDialog(track));
  add.className = 'add-to-playlist';
  add.append(element('span', '', '追加'));
  actions.append(add);
  row.dataset.trackId = track.id;
  const saved = element('span', 'saved-track');
  saved.hidden = !offline[track.id];
  saved.title = '音声を保存済み';
  saved.setAttribute('aria-label', saved.title);
  saved.append(icon('saved'));
  actions.append(saved);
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

function playlistCard(playlist, detail, action, pressed) {
  const card = iconButton('playlist', playlist.name, action, pressed);
  card.className = 'playlist-card';
  const text = element('span', 'playlist-card-text');
  text.append(element('strong', '', playlist.name), element('small', '', detail));
  card.append(text);
  card.setAttribute('aria-label', playlist.name + '、' + detail);
  return card;
}

function renderPlaylists() {
  const known = knownTracks();
  const query = $('search').value.trim().normalize('NFKC').toLocaleLowerCase('ja');
  const matches = playlists.filter(playlist => playlist.name.normalize('NFKC').toLocaleLowerCase('ja').includes(query));
  $('playlist-list').replaceChildren(...matches.map(playlist => {
    const card = playlistCard(playlist, playlist.tracks.length + ' 曲', () => {
      changeView('playlists', playlist.id);
    });
    const artwork = element('span', 'cover playlist-artwork');
    artwork.setAttribute('aria-hidden', 'true');
    const firstCover = playlist.tracks.find(id => known.get(id)?.cover);
    coverFor(artwork, known.get(firstCover), true);
    card.firstElementChild.replaceWith(artwork);
    card.classList.add('playlist-tile');
    return card;
  }));
}

$('playlist-back').addEventListener('click', () => changeView('playlists'));

$('delete-playlist').addEventListener('click', () => {
  if (!playlistId || !window.confirm('このプレイリストを削除する？')) return;
  playlists = playlists.filter(item => item.id !== playlistId);
  write('playlists', playlists);
  window.history.replaceState(null, '', '#playlists');
  renderRoute();
});

function createPlaylist(name, trackId) {
  const playlist = {id: Date.now().toString(36) + Math.random().toString(36).slice(2),
    name, tracks: trackId ? [trackId] : []};
  playlists.push(playlist);
  write('playlists', playlists);
  return playlist;
}

function finishPlaylistAdd(playlist, track) {
  dialog.close();
  notice('「' + playlist.name + '」に追加したよ。');
  render();
  document.querySelector('article[data-track-id="' + CSS.escape(track.id) + '"] .add-to-playlist')?.focus();
}

function openPlaylistDialog(track) {
  addTrack = track;
  const createForm = $('playlist-create-and-add');
  createForm.reset();
  $('playlist-track-name').textContent = track.title + ' · ' + track.artist;
  const destinations = $('playlist-destinations');
  destinations.replaceChildren(...playlists.map(playlist => {
    const added = playlist.tracks.includes(track.id);
    const card = playlistCard(playlist, added ? '追加済み' : playlist.tracks.length + ' 曲 · 追加する', () => {
      playlist.tracks.push(track.id);
      write('playlists', playlists);
      finishPlaylistAdd(playlist, track);
    });
    card.disabled = added;
    card.append(icon(added ? 'saved' : 'playlist-add'));
    return card;
  }));
  destinations.hidden = !playlists.length;
  dialog.showModal();
  (destinations.querySelector('button:not(:disabled)') || createForm.elements.name).focus();
}

$('playlist-create-and-add').addEventListener('submit', event => {
  event.preventDefault();
  const name = event.currentTarget.elements.name.value.trim();
  if (!name || !addTrack) return;
  const playlist = createPlaylist(name, addTrack.id);
  finishPlaylistAdd(playlist, addTrack);
});

$('new-playlist').addEventListener('submit', event => {
  event.preventDefault();
  const form = event.currentTarget;
  const name = form.elements.name.value.trim();
  if (!name) return;
  const playlist = createPlaylist(name);
  form.reset();
  changeView('playlists', playlist.id);
});

function loadTrack(track, position = 0) {
  active = track;
  pendingPosition = position;
  lastPosition = Math.floor(position);
  seek.disabled = true;
  if (audio.hasAttribute('src')) {
    audio.removeAttribute('src');
    audio.load();
  }
  updateNowPlaying(track);
  syncTimeline(position, track.duration);
}

function updateNowPlaying(track) {
  $('now-title').textContent = track.title;
  $('now-artist').textContent = track.artist;
  coverFor($('now-cover'), track);
  if ('mediaSession' in navigator && 'MediaMetadata' in window) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title, artist: track.artist,
      artwork: [{src: track.cover ? mediaUrl(track, 'cover') : '/static/icon-512.png'}],
    });
  }
}

function playTrack(track) {
  if (track.id !== active?.id) loadTrack(track);
  if (!audio.hasAttribute('src') || audio.error) {
    offlineLibrary.prioritize(track);
    audio.src = mediaUrl(track, 'audio');
  }
  audio.play().catch(error => {
    if (active?.id === track.id && error.name !== 'AbortError') notice('曲を再生できなかったよ。通信を確認してね。');
  });
}

function shuffledTracks(ids) {
  const ordered = [...ids];
  for (let index = ordered.length - 1; index > 0; index--) {
    const swap = Math.floor(Math.random() * (index + 1));
    [ordered[index], ordered[swap]] = [ordered[swap], ordered[index]];
  }
  return ordered;
}

function setShuffle(enabled) {
  shuffle = enabled;
  $('shuffle').setAttribute('aria-pressed', String(enabled));
}

function startPlaylist(mix) {
  const playlist = playlists.find(item => item.id === playlistId);
  if (!playlist) return;
  const known = knownTracks();
  const ids = playlist.tracks.filter(id => known.has(id));
  if (!ids.length) return;

  orderedPlaylistQueue = ids;
  queue = mix ? shuffledTracks(ids) : ids;
  setShuffle(mix);
  const first = known.get(queue[0]);
  if (active?.id === first.id) {
    pendingPosition = 0;
    if (audio.currentTime > 0) seekTo(0);
  }
  playTrack(first);
}

$('playlist-play').addEventListener('click', () => startPlaylist(false));
$('playlist-mix').addEventListener('click', () => startPlaylist(true));

function advance(direction, wrap = true) {
  const known = knownTracks();
  const currentQueue = (queue.length ? queue : visibleTracks().map(item => item.id)).filter(id => known.has(id));
  if (!currentQueue.length) return;
  const index = currentQueue.indexOf(active?.id);
  let candidate = index < 0 ? 0 : index + direction;
  if (shuffle && !orderedPlaylistQueue && currentQueue.length > 1) {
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
  if (pendingPosition > 0) seekTo(pendingPosition);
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
  offlineLibrary.resumePlaybackSync();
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
  for (const main of $('tracks').querySelectorAll('.track-main[data-track-id]')) {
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
  setShuffle(!shuffle);
  if (!orderedPlaylistQueue) return;
  queue = shuffle ? [active.id, ...shuffledTracks(orderedPlaylistQueue.filter(id => id !== active.id))] :
    orderedPlaylistQueue;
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

function showOfflineProgress({saved, complete, total, bytes, status}) {
  const listChanged = Object.keys(saved).length !== Object.keys(offline).length;
  offline = saved;
  const progress = $('offline-progress');
  progress.max = total || 1;
  progress.value = complete;
  const megabytes = new Intl.NumberFormat('ja', {maximumFractionDigits: 2}).format(bytes / 1048576);
  $('offline-count').textContent = complete + ' / ' + total + ' 曲 · ' + megabytes + ' MiB';
  const message = navigator.onLine ? status : 'オフライン · 保存済みの曲を再生できるよ。';
  if ($('offline-status').textContent !== message) $('offline-status').textContent = message;
  if (view === 'offline' && listChanged) render();
  else {
    for (const row of $('tracks').querySelectorAll('article[data-track-id]')) {
      row.querySelector('.saved-track').hidden = !offline[row.dataset.trackId];
    }
  }
}

const offlineLibrary = createOfflineLibrary(showOfflineProgress);
let refreshing;
let catalogETag;

function refreshCatalog() {
  if (refreshing) return refreshing;
  if (!navigator.onLine) return;
  $('offline-sync').disabled = true;
  if (offlineLibrary.supported) offlineLibrary.setStatus('曲一覧を確認中…');
  refreshing = (async () => {
    try {
      const response = await fetch('/api/tracks', {
        cache: 'no-store', signal: AbortSignal.timeout(45000),
        headers: catalogETag ? {'If-None-Match': catalogETag} : {},
      });
      if (response.status === 304 && catalogETag) {
        offlineLibrary.sync(tracks);
        return;
      }
      if (!response.ok) throw new Error('Catalog unavailable');
      const copy = response.clone();
      const fresh = await response.json();
      if (!Array.isArray(fresh)) throw new Error('Invalid catalog');
      const changed = !catalogReady || catalogError || JSON.stringify(tracks) !== JSON.stringify(fresh);
      tracks = fresh;
      catalogETag = response.headers.get('ETag');
      catalogError = false;
      if (changed) {
        const current = active && tracks.find(track => track.id === active.id);
        if (current && JSON.stringify(active) !== JSON.stringify(current)) {
          active = current;
          updateNowPlaying(active);
        }
        renderCatalog();
      }
      if (offlineLibrary.supported) {
        try { await (await caches.open(catalogCache)).put('/api/tracks', copy); } catch {}
      }
      offlineLibrary.sync(fresh);
    } catch {
      if (!catalogReady) {
        catalogError = true;
        renderCatalog();
      }
      if (offlineLibrary.supported) {
        offlineLibrary.setStatus('曲一覧に接続できないよ。保存済みの曲は聴けるよ。');
      }
    } finally {
      refreshing = null;
      $('offline-sync').disabled = !navigator.onLine;
    }
  })();
  return refreshing;
}

async function init() {
  renderRoute(false);
  $('offline-sync').disabled = !navigator.onLine;
  if (!offlineLibrary.supported) {
    offlineLibrary.setStatus('このブラウザでは自動保存を利用できないよ。');
  } else {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      offlineLibrary.setStatus('オフラインで開くための準備に失敗したよ。');
    });
    navigator.storage?.persist?.().catch(() => {});
    try {
      const saved = await catalogSnapshot();
      if (saved) {
        tracks = saved.tracks;
        catalogETag = saved.etag;
        offlineLibrary.setCatalog(tracks);
        renderCatalog();
      }
    } catch {}
    await offlineLibrary.ready;
    if (catalogReady || Object.keys(offline).length) renderCatalog();
    if (!navigator.onLine) offlineLibrary.disconnect();
  }
  refreshCatalog();
}
window.addEventListener('hashchange', () => renderRoute());
window.addEventListener('online', () => {
  if (refreshing) refreshing.then(refreshCatalog);
  else refreshCatalog();
});
window.addEventListener('offline', () => {
  $('offline-sync').disabled = true;
  offlineLibrary.disconnect();
});
$('offline-sync').addEventListener('click', () => {
  navigator.storage?.persist?.().catch(() => {});
  refreshCatalog();
});
setInterval(() => { if (!document.hidden) refreshCatalog(); }, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshCatalog(); });
init();
