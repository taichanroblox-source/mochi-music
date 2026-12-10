'use strict';

const downloadForm = document.getElementById('backup-download');
const restoreForm = document.getElementById('backup-restore');
const progress = document.getElementById('backup-progress');
const status = document.getElementById('backup-status');
const reload = document.getElementById('backup-reload');
const buttons = [downloadForm, restoreForm].map(form => form.querySelector('button[type="submit"]'));
const formatSize = bytes => (bytes / (1024 * 1024)).toFixed(1) + ' MiB';

function showProgress(message, value, total) {
  status.hidden = false;
  status.textContent = message;
  progress.hidden = false;
  if (total > 0) {
    progress.max = total;
    progress.value = value;
  } else {
    progress.removeAttribute('value');
  }
}

function setBusy(busy) {
  for (const button of buttons) button.disabled = busy;
}

async function post(form, options = {body: new FormData(form)}) {
  const response = await fetch(form.action, {method: 'POST', ...options});
  if (response.redirected) throw new Error('ログインし直してからもう一度試してね。');
  if (!response.ok) {
    if (response.status === 413) throw new Error('ZIPがアップロードできるサイズを超えているよ。');
    const details = await response.json().catch(() => null);
    throw new Error(details?.error || '処理できなかったよ。管理画面を開き直してね。');
  }
  return response;
}

async function download() {
  showProgress('曲とジャケットを集めてZIPを準備中…');
  const response = await post(downloadForm);
  const total = Number(response.headers.get('Content-Length'));
  const reader = response.body.getReader();
  const parts = [];
  let bytes = 0;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    parts.push(value);
    bytes += value.byteLength;
    showProgress('ダウンロード中 · ' + formatSize(bytes) +
      (total ? ' / ' + formatSize(total) : ''), bytes, total);
  }
  if (total && bytes !== total) throw new Error('ZIPを最後まで受け取れなかったよ。');
  const url = URL.createObjectURL(new Blob(parts, {type: 'application/zip'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'mochi-music-backup.zip';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  showProgress('ZIPのダウンロード準備完了 · ' + formatSize(bytes), 1, 1);
}

async function restore() {
  showProgress('ZIPをアップロード中…');
  const response = await post(restoreForm, {
    body: restoreForm.elements.backup.files[0],
    headers: {'Content-Type': 'application/zip', 'X-CSRF-Token': restoreForm.elements.csrf.value},
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let completed = false;
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    pending += decoder.decode(value, {stream: true});
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) {
      const update = JSON.parse(line);
      if (update.restored) reload.hidden = false;
      const counts = update.restored + ' 曲を復元、' + update.skipped + ' 曲をスキップ';
      if (update.error) {
        throw new Error(update.error + '（' + counts + '）');
      }
      completed = Boolean(update.done);
      showProgress(completed ? '復元完了 · ' + counts :
        '復元中 · ' + update.processed + ' / ' + update.total + ' 曲 · ' + counts,
      completed ? 1 : update.processed, completed ? 1 : update.total);
    }
  }
  if (!completed) throw new Error('接続が切れたよ。同じZIPで復元を再試行できるよ。');
  restoreForm.reset();
}

for (const [form, action] of [[downloadForm, download], [restoreForm, restore]]) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    setBusy(true);
    try {
      await action();
    } catch (error) {
      progress.hidden = true;
      status.textContent = error.message;
    } finally {
      setBusy(false);
    }
  });
}
