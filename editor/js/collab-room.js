const $ = id => document.getElementById(id);
const editor = $('editor');
const credentialKey = 'sf-room-credential';
const recoveryKey = 'sf-room-recovery';
const requestId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
const reasons = {
  locked: '另一位成员正在编辑这条字幕。',
  expired: '编辑锁已过期，输入已保留，可以重试。',
  conflict: '这条字幕已有更新。请对照当前内容后重新编辑。',
  invalid_edit: '请检查文字和时间。ASS 换行请使用 \\N。',
  unstable_mapping: '这次修改会改变其他条目的分组，已保留原稿。',
  save_failed: '主机无法写入，或原稿已在房间外发生变化。',
  full: '房间已满。',
  unauthorized: '邀请无效或房间已结束。',
  ended: '房间已结束。',
  readonly: '您处于只读模式',
  outside_claim: '修改后的时间超出获批区域，或跨入了其他区域。',
  invalid_claim: '请填写有效的起止时间。',
  empty_claim: '该区域没有字幕。',
  claim_overlap: '扩展后的区域已被认领，请选择其他范围。',
  claim_duplicate: '该区域已经有一笔待审批的申请。',
  claim_limit: '房间申请记录已满，请先清理已处理的申请。',
  claim_missing: '该申请已撤回或关闭。',
  claim_changed: '字幕边界已更新，请核对新范围后再批准。',
  history_conflict: '这条字幕已被再次修改，无法回退这次操作。',
  history_changed: '历史记录已更新，请重新核对。',
  join_busy: '房间正在处理多笔加入申请，请稍后重试。',
  invalid_nickname: '请填写 1 至 32 个字符的昵称。',
  join_expired: '加入申请已过期，请重新申请。'
};
let token = '', snapshot, rowId = '', baseRow, lease = null, draft = null, pending = null;
let connected = false, ended = false, busy = false, composing = false;
let storageAvailable = true, claimBusy = false, historyPending = null;

function stored(key) {
  try { return sessionStorage.getItem(key); }
  catch { storageAvailable = false; return null; }
}
function cache(key, value) {
  try {
    if (value == null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch { storageAvailable = false; }
}
const currentRow = () => snapshot?.entries.find(row => row.id === rowId);
const hasDraft = () => !!(draft || pending);
const isMine = claim => claim.memberId === snapshot.participant;
const canEdit = row => !!(row && snapshot && (snapshot.owner || snapshot.claims.some(claim =>
  isMine(claim) && claim.status === 'approved' && claim.range.start <= row.start && row.end <= claim.range.end)));
const note = text => { $('message').textContent = text; };
const textOf = row => row.text ?? [row.zh, row.en].filter(value => value != null).join('\n');

function saveRecovery() {
  const content = hasDraft() ? { sessionId: snapshot.sessionId, rowId, baseRow, draft, pending: pending?.requestId } : null;
  cache(recoveryKey, content ? JSON.stringify(content) : null);
  $('download').hidden = !content;
  if (content && !storageAvailable) note('浏览器无法保存恢复记录，请下载待恢复修改。');
}

async function api(path, data, auth = token, signal = AbortSignal.timeout(8000)) {
  const headers = { Authorization: 'Bearer ' + auth };
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch('/api/' + path, { headers, method: data === undefined ? 'GET' : 'POST',
    body: data === undefined ? undefined : JSON.stringify(data), signal });
  if (!res.ok) {
    const result = await res.json().catch(() => ({}));
    throw Object.assign(new Error(reasons[result.reason] || '房间暂时无法处理这个请求。'), result);
  }
  return res;
}

const roomVideo = $('room-video');
const roomAudio = new Audio();
roomAudio.preload = 'metadata';
let mediaRequest = null, mediaStarted = false, mediaSeek = null;

function stopRoomMedia() {
  mediaRequest?.abort();
  roomVideo.pause();
  roomAudio.pause();
  for (const track of [roomVideo, roomAudio]) {
    if (track.getAttribute('src')) { track.removeAttribute('src'); track.load(); }
  }
  if (ended) $('room-playback').hidden = true;
}

function roomMediaError() {
  if (ended || mediaRequest) return;
  $('room-media-status').textContent = '无法播放，请让主机检查网络或播放源。';
  $('room-media-retry').hidden = false;
}

async function loadRoomMedia() {
  if (!snapshot?.hasPlayback || mediaRequest || ended) return;
  mediaStarted = true;
  if (roomVideo.readyState >= 1 && mediaSeek == null) mediaSeek = roomVideo.currentTime;
  stopRoomMedia();
  $('room-playback').hidden = false;
  roomVideo.hidden = true;
  $('room-media-retry').hidden = true;
  $('room-media-status').textContent = '正在加载主机的播放源…';
  const controller = mediaRequest = new AbortController();
  try {
    const response = await api('playback', undefined, token,
      AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]));
    const result = await response.json();
    if (ended || controller.signal.aborted) return;
    const quality = result.height ? result.height + 'p' + (result.fps ? ' · ' + result.fps + ' FPS' : '') : '';
    $('room-media-status').textContent = [result.source === 'local' ? '主机的本地视频' : '', result.title, quality].filter(Boolean).join(' · ');
    roomVideo.src = result.video;
    if (result.audio) roomAudio.src = result.audio;
    roomVideo.hidden = false;
  } catch {
    mediaRequest = null;
    roomMediaError();
  } finally {
    mediaRequest = null;
  }
}

function syncRoomAudio(force = false) {
  if (!roomAudio.getAttribute('src')) return;
  if (roomAudio.readyState >= 1 && (force || Math.abs(roomAudio.currentTime - roomVideo.currentTime) > 0.2)) {
    roomAudio.currentTime = roomVideo.currentTime;
  }
  roomAudio.muted = roomVideo.muted;
  roomAudio.volume = roomVideo.volume;
  roomAudio.playbackRate = roomVideo.playbackRate;
}
function resumeRoomAudio() {
  syncRoomAudio(true);
  if (roomAudio.getAttribute('src') && !roomVideo.paused && roomVideo.readyState >= 3 && !roomVideo.seeking) {
    roomAudio.play().catch(() => {});
  }
}
function seekRoomMedia(time) {
  if (!snapshot?.hasPlayback) return;
  if (roomVideo.readyState < 1) { mediaSeek = time; return; }
  mediaSeek = null;
  const dur = roomVideo.duration;
  const clamped = Number.isFinite(dur) && dur > 0 ? Math.min(Math.max(0, time), dur) : Math.max(0, time);
  roomVideo.currentTime = clamped;
}
roomVideo.addEventListener('loadedmetadata', () => { if (mediaSeek != null) seekRoomMedia(mediaSeek); });
for (const event of ['pause', 'waiting', 'seeking', 'ended']) roomVideo.addEventListener(event, () => roomAudio.pause());
for (const event of ['playing', 'seeked']) roomVideo.addEventListener(event, resumeRoomAudio);
for (const event of ['volumechange', 'ratechange', 'timeupdate']) roomVideo.addEventListener(event, () => syncRoomAudio());
roomAudio.addEventListener('loadedmetadata', resumeRoomAudio);
roomAudio.addEventListener('error', roomMediaError);
roomVideo.addEventListener('error', () => { roomAudio.pause(); roomMediaError(); });
function pauseRoomPlayback() {
  if (!roomVideo.paused) roomVideo.pause();
  if (!roomAudio.paused) roomAudio.pause();
}
window.__subfabricPausePlayback = pauseRoomPlayback;
document.addEventListener('visibilitychange', () => { if (document.hidden) pauseRoomPlayback(); });
window.addEventListener('pagehide', pauseRoomPlayback);
$('room-media-retry').addEventListener('click', loadRoomMedia);

function updateButtons() {
  const row = currentRow();
  const conflict = draft && row && row.version !== baseRow.version;
  const blocked = !connected || ended || busy || !row;
  const allowed = canEdit(row);
  $('fields').disabled = blocked || !allowed || !!pending || !!historyPending;
  $('entry-readonly').hidden = !row || allowed;
  $('mode').disabled = hasDraft();
  $('side').disabled = hasDraft();
  $('word').disabled = hasDraft();
  $('edge').disabled = hasDraft();
  $('save').disabled = blocked || !!historyPending || !hasDraft() || (!pending && (!allowed || !!conflict));
  $('discard').disabled = busy || !hasDraft();
  $('exit').disabled = !connected || ended || busy;
  $('claim-submit').disabled = !connected || ended || claimBusy;
  for (const button of $('claim-list').querySelectorAll('button')) button.disabled = !connected || ended || claimBusy;
  updateHistoryButtons();
  $('comparison').hidden = !conflict;
  if (conflict) $('comparison').textContent = '编辑前\n' + textOf(baseRow) + '\n\n当前稿件\n' +
    textOf(row) + '\n' + row.start + '–' + row.end + ' 秒';
  for (const button of $('cues').querySelectorAll('button')) button.disabled = !!(busy || (hasDraft() && button.dataset.id !== rowId));
}

function updateHistoryButtons() {
  $('history-actions').hidden = !snapshot;
  const inactive = !connected || ended || busy || hasDraft();
  let outside = false;
  for (const direction of ['undo', 'redo']) {
    const entry = snapshot?.history?.[direction];
    const allowed = entry && canEdit(snapshot.entries.find(row => row.id === entry.entryId));
    outside ||= !!entry && !allowed;
    $(direction).disabled = inactive || (historyPending
      ? historyPending.command.op !== direction
      : !entry || entry.conflict || !allowed);
    const skip = $('skip-' + direction);
    skip.hidden = !entry?.conflict;
    skip.disabled = inactive || !!historyPending;
  }
  $('history-note').hidden = !(outside || historyPending);
  if (outside || historyPending) $('history-note').textContent = historyPending
    ? '尚未收到历史操作的回执，请重试同一个操作。'
    : '历史记录涉及只读区域，获批后才可操作。';
}

function listRows() {
  const q = $('filter').value.trim().toLowerCase();
  const rows = snapshot.entries.filter(row => !q || textOf(row).toLowerCase().includes(q));
  const fragment = document.createDocumentFragment();
  for (const row of rows) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.id = row.id;
    button.dataset.readonly = String(!canEdit(row));
    if (row.id === rowId) button.setAttribute('aria-current', 'true');
    const time = document.createElement('small');
    time.textContent = row.start.toFixed(2) + ' – ' + row.end.toFixed(2) + ' 秒';
    const text = document.createElement('span');
    text.textContent = textOf(row);
    button.append(time, text);
    li.append(button);
    fragment.append(li);
  }
  $('cues').replaceChildren(fragment);
}

function formatTime(seconds) {
  const total = Math.round(seconds * 1000);
  const min = Math.floor(total / 60000);
  const sec = String(Math.floor(total / 1000) % 60).padStart(2, '0');
  const fraction = String(total % 1000).padStart(3, '0').replace(/0+$/, '');
  return min + ':' + sec + (fraction ? '.' + fraction : '');
}

function parseClaimTime(input) {
  const value = input.trim().toLowerCase();
  const bare = /^(\d+(?:\.\d{1,3})?)\s*(min|s)?$/.exec(value);
  if (bare) return Number(bare[1]) * (bare[2] === 'min' ? 60 : 1);
  const parts = value.split(':');
  if (parts.length < 2 || parts.length > 3 ||
      !parts.slice(0, -1).every(part => /^\d+$/.test(part)) ||
      !/^\d{1,2}(?:\.\d{1,3})?$/.test(parts.at(-1)) || Number(parts.at(-1)) >= 60 ||
      (parts.length === 3 && Number(parts[1]) >= 60)) return NaN;
  return parts.reduce((seconds, part) => seconds * 60 + Number(part), 0);
}

const rangeText = range => formatTime(range.start) + ' – ' + formatTime(range.end);
const memberName = claim => isMine(claim) ? '我' : snapshot.names[claim.memberId] || '成员 ' + claim.memberId.slice(6);

function renderTimeline(approved) {
  const lastCueEnd = snapshot.entries.reduce((end, row) => Math.max(end, row.end), 1);
  const duration = approved.reduce((end, claim) => Math.max(end, claim.range.end), lastCueEnd);
  const timeline = document.createDocumentFragment();
  const put = (type, start, end) => {
    const bar = document.createElement('span');
    bar.className = type;
    bar.style.left = (start / duration * 100) + '%';
    bar.style.width = ((end - start) / duration * 100) + '%';
    timeline.append(bar);
    return bar;
  };

  // Merge bars into at most 1200 time bins for very long documents.
  const bins = new Uint8Array(1200);
  for (const row of snapshot.entries) {
    bins.fill(1, Math.floor(row.start * bins.length / duration), Math.ceil(row.end * bins.length / duration));
  }
  for (let i = 0; i < bins.length;) {
    if (!bins[i]) { i++; continue; }
    const first = i++;
    while (bins[i]) i++;
    put('range-cue', first * duration / bins.length, i * duration / bins.length).setAttribute('aria-hidden', 'true');
  }

  const zone = (start, end, claim) => {
    if (start >= end) return;
    const readOnly = !snapshot.owner && !(claim && isMine(claim));
    if (!readOnly && !claim) return;
    const bar = put('range-zone ' + (readOnly ? 'range-mask' : 'range-owned'), start, end);
    const text = readOnly ? '您处于只读模式' : memberName(claim);
    bar.title = rangeText({ start, end }) + ' · ' + (readOnly && claim ? memberName(claim) + ' · ' : '') + text;
    bar.setAttribute('aria-label', bar.title);
    bar.setAttribute('role', 'img');
    const label = document.createElement('span');
    label.textContent = text;
    bar.append(label);
  };
  let next = 0;
  for (const claim of approved) {
    zone(next, claim.range.start, null);
    zone(claim.range.start, claim.range.end, claim);
    next = claim.range.end;
  }
  zone(next, duration, null);
  $('range-timeline').replaceChildren(timeline);
  const ruler = Array.from({ length: 5 }, (_, i) => {
    const mark = document.createElement('span');
    mark.textContent = formatTime(duration * (i / 4));
    return mark;
  });
  $('time-ruler').replaceChildren(...ruler);
}

function renderJoinRequests() {
  const box = $('join-requests');
  const requests = snapshot.joinRequests || [];
  $('join-requests-panel').hidden = !snapshot.owner || !snapshot.lan || !requests.length;
  box.replaceChildren(...requests.map(request => {
    const row = document.createElement('li');
    row.className = 'claim-row';
    const name = document.createElement('span');
    name.textContent = request.nickname;
    row.append(name);
    for (const [action, text] of [['approve', '同意加入'], ['reject', '拒绝加入']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.action = action;
      button.dataset.memberId = request.id;
      button.textContent = text;
      row.append(button);
    }
    return row;
  }));
}

$('join-requests').addEventListener('click', async event => {
  const button = event.target.closest('button[data-member-id]');
  if (!button || !connected || button.disabled) return;
  const note = $('join-review-status');
  note.hidden = true;
  button.disabled = true;
  try {
    await api('approve-join', { id: button.dataset.memberId, action: button.dataset.action });
    await refresh();
  } catch (err) {
    note.hidden = false;
    note.textContent = err.message;
  } finally { button.disabled = false; }
});

function renderClaims() {
  const approved = snapshot.claims.filter(claim => claim.status === 'approved')
    .sort((a, b) => a.range.start - b.range.start);
  $('range-section').hidden = false;
  $('claim-form').hidden = snapshot.owner;
  $('range-summary').textContent = snapshot.owner ? '审核成员申请。批准范围会扩到完整字幕。' :
    approved.some(isMine) ? '仅可修改已获批的区域。' : '您处于只读模式。请申请认领区域，等待管理员批准。';
  renderTimeline(approved);
  const box = document.createDocumentFragment();
  for (const claim of snapshot.claims) {
    const li = document.createElement('li');
    li.className = 'claim-row';
    const label = document.createElement('span');
    const status = { approved: '已认领', pending: '待审批', rejected: '已拒绝' }[claim.status];
    const changed = claim.range && (claim.range.start !== claim.requested.start || claim.range.end !== claim.requested.end);
    label.textContent = memberName(claim) + ' · ' + status + ' · ' + rangeText(claim.requested)
      + (changed ? ' → ' + rangeText(claim.range) : '');
    li.append(label);
    const action = (name, caption) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.action = name;
      button.dataset.claimId = claim.id;
      button.textContent = caption;
      li.append(button);
    };
    if (snapshot.owner && claim.status === 'pending') {
      action('approve', '批准');
      action('reject', '拒绝');
    } else if (snapshot.owner || isMine(claim)) {
      if (claim.status === 'approved') action('release', snapshot.owner ? '收回认领' : '释放区域');
      else action('release', claim.status === 'pending' ? '撤回申请' : '清除记录');
    }
    box.append(li);
  }
  $('claim-list').replaceChildren(box);
}

async function changeClaim(data) {
  if (claimBusy || !connected || ended) return;
  claimBusy = true;
  const message = $('claim-message');
  message.hidden = true;
  render();
  try {
    await api('claims', data);
    await refresh();
  } catch (err) {
    if (err.reason === 'claim_changed') await refresh().catch(() => {});
    message.hidden = false;
    message.textContent = err.message;
  } finally {
    claimBusy = false;
    render();
  }
}

$('claim-form').addEventListener('submit', event => {
  event.preventDefault();
  const start = parseClaimTime($('claim-start').value), end = parseClaimTime($('claim-end').value);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    $('claim-message').hidden = false;
    $('claim-message').textContent = reasons.invalid_claim;
    return;
  }
  void changeClaim({ action: 'request', start, end });
});
$('claim-list').addEventListener('click', event => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const { action, claimId } = button.dataset;
  const range = action === 'approve' ? snapshot.claims.find(claim => claim.id === claimId)?.range : undefined;
  void changeClaim({ action, claimId, range });
});

function renderFields(op = $('mode').value) {
  const row = currentRow();
  editor.hidden = !row;
  $('selection').hidden = !!row;
  if (!row) return;
  const isAss = snapshot.format === 'ass';
  const words = row.words || [];
  const values = draft && draft.op === op ? draft : null;
  $('mode').querySelector('[value=word]').disabled = !words.length;
  if (op === 'word' && !words.length) op = 'text';
  $('mode').value = op;
  for (const name of ['text', 'time', 'word']) $(name + '-fields').hidden = op !== name;
  $('side-label').hidden = !isAss;
  for (const option of $('side').options) option.disabled = row[option.value] == null;
  if (values?.side) $('side').value = values.side;
  if (isAss && row[$('side').value] == null) $('side').value = row.zh != null ? 'zh' : 'en';
  $('body').value = values?.text ?? (isAss ? row[$('side').value] : row.text);
  $('start').value = values?.start ?? row.start;
  $('end').value = values?.end ?? row.end;
  const index = values?.index ?? (Number($('word').value) || 0);
  $('word').replaceChildren(...words.map((word, i) => {
    const option = document.createElement('option');
    option.value = i;
    option.textContent = word.text;
    return option;
  }));
  if (words[index]) $('word').value = index;
  if (values?.edge) $('edge').value = values.edge;
  const edge = $('edge').value === 'word-start' ? 'start' : 'end';
  $('word-time').value = values?.time ?? words[$('word').value]?.[edge] ?? '';
}

function render() {
  $('connection').textContent = ended ? '房间已结束' : connected
    ? (snapshot.owner ? '主机' : '成员') + ' · 已保存版本 ' + snapshot.revision : '连接中断，正在重连…';
  $('exit').hidden = !snapshot;
  if (snapshot) $('exit').textContent = snapshot.owner ? '结束协作' : '离开房间';
  updateButtons();
}

async function refresh() {
  const next = await (await api('snapshot')).json();
  if (snapshot && (next.sessionId !== snapshot.sessionId || next.revision < snapshot.revision || next.accessVersion < snapshot.accessVersion)) return;
  const changed = !snapshot || next.revision !== snapshot.revision || next.accessVersion !== snapshot.accessVersion;
  snapshot = next;
  if (!mediaStarted && next.hasPlayback) void loadRoomMedia();
  if (!changed) return;
  listRows();
  renderClaims();
  renderJoinRequests();
  if (lease && !canEdit(snapshot.entries.find(row => row.id === lease.entryId))) lease = null;
  if (!hasDraft()) {
    baseRow = currentRow();
    renderFields();
  }
  render();
}

async function connect() {
  while (!ended) {
    const controller = new AbortController();
    let deadline = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await api('events', undefined, token, controller.signal);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffered = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          clearTimeout(deadline);
          deadline = setTimeout(() => controller.abort(), 30_000);
          buffered += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
          let end;
          while ((end = buffered.indexOf('\n\n')) >= 0) {
            const block = buffered.slice(0, end);
            buffered = buffered.slice(end + 2);
            const dataLines = [];
            for (const line of block.split('\n')) {
              if (!line || line.startsWith(':')) continue;
              if (line.startsWith('data:')) dataLines.push(line.slice(line[5] === ' ' ? 6 : 5));
            }
            if (!dataLines.length) continue;
            let event;
            try { event = JSON.parse(dataLines.join('\n')); } catch { continue; }
            if (event.closed) { ended = true; break; }
            if (!snapshot || !connected || event.revision > snapshot.revision || event.accessVersion > snapshot.accessVersion) await refresh();
            connected = true;
            render();
          }
          if (ended) break;
        }
      } finally { await reader.cancel().catch(() => {}); }
    } catch (err) {
      if (['unauthorized', 'ended'].includes(err.reason)) ended = true;
    }
    clearTimeout(deadline);
    connected = false;
    if (ended) stopRoomMedia();
    render();
    if (!ended) await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

function capture() {
  if (busy || pending || historyPending || !baseRow || !canEdit(currentRow())) return;
  const op = $('mode').value;
  if (op === 'text') {
    draft = { op, text: $('body').value };
    if (snapshot.format === 'ass') draft.side = $('side').value;
  } else if (op === 'time') draft = { op, start: $('start').value, end: $('end').value };
  else draft = { op, index: Number($('word').value), edge: $('edge').value, time: $('word-time').value };
  saveRecovery();
  render();
}

function localLeaseUntil(result) {
  if (Number.isFinite(result?.ttlMs) && result.ttlMs > 0) return Date.now() + result.ttlMs;
  if (Number.isFinite(result?.serverNow) && Number.isFinite(result?.until)) {
    return Date.now() + Math.max(0, result.until - result.serverNow);
  }
  return Date.now() + 15_000;
}

async function getLease() {
  if (lease && lease.entryId === rowId && lease.localUntil > Date.now() + 2000) return lease;
  const result = await (await api('lock', { entryId: rowId })).json();
  lease = { ...result, entryId: rowId, localUntil: localLeaseUntil(result) };
  return lease;
}

async function release() {
  if (!lease) return;
  const { entryId, token: lockToken } = lease;
  lease = null;
  await api('release', { entryId, token: lockToken }).catch(() => {});
}

async function applyHistory(direction) {
  if ($(direction).disabled) return;
  busy = true;
  render();
  try {
    if (!historyPending) {
      const target = snapshot.history[direction];
      const shared = lease?.entryId === target.entryId;
      const held = shared ? await getLease() : await (await api('lock', { entryId: target.entryId })).json();
      const command = {
        op: direction, historyId: target.id, entryId: target.entryId, version: target.version,
        sessionId: snapshot.sessionId, requestId: requestId(), token: held.token
      };
      historyPending = { command, temporary: !shared };
    }
    await api('intent', historyPending.command);
    await clearHistoryRequest();
    await refresh();
    baseRow = currentRow();
    renderFields();
    note(direction === 'undo' ? '已撤销并保存。' : '已重做并保存。');
  } catch (err) {
    if (err.reason && err.reason !== 'internal') {
      await clearHistoryRequest();
      await refresh().catch(() => {});
    }
    note(historyPending ? '尚未收到历史操作的回执。' : err.message);
  } finally { busy = false; render(); }
}

async function clearHistoryRequest() {
  const held = historyPending;
  historyPending = null;
  if (held?.temporary) {
    const { entryId, token } = held.command;
    await api('release', { entryId, token }).catch(() => {});
  }
}

for (const direction of ['undo', 'redo']) {
  $(direction).addEventListener('click', () => { void applyHistory(direction); });
  $('skip-' + direction).addEventListener('click', async () => {
    if ($('skip-' + direction).disabled) return;
    busy = true;
    render();
    try {
      await api('history/skip', { direction, historyId: snapshot.history[direction].id });
      await refresh();
      note('已跳过失效记录。');
    } catch (err) {
      await refresh().catch(() => {});
      note(err.message);
    } finally { busy = false; render(); }
  });
}

window.addEventListener('keydown', event => {
  if ((!event.ctrlKey && !event.metaKey) || event.altKey || event.repeat || event.isComposing ||
      event.target.closest?.('input, textarea, select, [contenteditable]')) return;
  const key = event.key.toLowerCase();
  const direction = key === 'z' && !event.shiftKey ? 'undo' : (key === 'z' || key === 'y' ? 'redo' : '');
  if (!direction || $(direction).disabled) return;
  event.preventDefault();
  void applyHistory(direction);
});

$('filter').addEventListener('input', () => { if (snapshot) listRows(); render(); });
$('cues').addEventListener('click', async event => {
  const button = event.target.closest('button[data-id]');
  if (!button || busy || !connected || historyPending || (hasDraft() && button.dataset.id !== rowId)) return;
  if (rowId === button.dataset.id && hasDraft()) return;
  busy = true;
  render();
  try {
    if (rowId !== button.dataset.id) await release();
    rowId = button.dataset.id;
    baseRow = currentRow();
    if (baseRow) seekRoomMedia(baseRow.start);
    renderFields('text');
    listRows();
    if (canEdit(baseRow)) await getLease();
    note('');
  } catch (err) { note(err.message); }
  finally { busy = false; render(); }
});
for (const id of ['mode', 'side', 'word', 'edge']) $(id).addEventListener('change', () => renderFields());
for (const id of ['body', 'start', 'end', 'word-time']) $(id).addEventListener('input', capture);
$('body').addEventListener('compositionstart', () => { composing = true; });
$('body').addEventListener('compositionend', () => { composing = false; capture(); });

editor.addEventListener('submit', async event => {
  event.preventDefault();
  if (!connected || busy || historyPending || composing || !draft || (!pending && (!canEdit(currentRow()) || currentRow()?.version !== baseRow.version))) return;
  busy = true;
  render();
  try {
    if (!pending) {
      const command = { ...draft };
      for (const field of ['start', 'end', 'time']) {
        if (field in command) {
          const raw = String(command[field] ?? '').trim();
          const num = Number(raw);
          if (!raw || !Number.isFinite(num)) return note('请填写时间。');
          command[field] = num;
        }
      }
      const lock = await getLease();
      pending = { ...command, sessionId: snapshot.sessionId, entryId: rowId, version: baseRow.version,
        requestId: requestId(), token: lock.token };
      saveRecovery();
    }
    const res = await api('intent', pending);
    await res.json();
    pending = null;
    draft = null;
    saveRecovery();
    await refresh();
    baseRow = currentRow();
    renderFields();
    note('修改已保存。');
  } catch (err) {
    if (err.reason && err.reason !== 'internal') {
      pending = null;
      if (err.reason === 'expired') lease = null;
      if (err.reason === 'conflict') await refresh().catch(() => {});
    }
    saveRecovery();
    note(!err.reason || err.reason === 'internal' ? '未收到保存回执。重试会核对同一次提交。' : err.message);
  } finally { busy = false; render(); }
});

function confirmRoomAction(title, message, okLabel = '确定', cancelLabel = '取消') {
  return new Promise(resolve => {
    const dlg = document.createElement('dialog');
    dlg.className = 'room-dialog';
    const box = document.createElement('form');
    box.method = 'dialog';
    const h = document.createElement('h3');
    h.textContent = title;
    const p = document.createElement('p');
    p.textContent = message;
    const foot = document.createElement('div');
    foot.className = 'room-dialog-actions';
    const no = document.createElement('button');
    no.type = 'submit'; no.value = 'cancel'; no.textContent = cancelLabel;
    const yes = document.createElement('button');
    yes.type = 'submit'; yes.value = 'ok'; yes.className = 'primary'; yes.textContent = okLabel;
    foot.append(no, yes);
    box.append(h, p, foot);
    dlg.append(box);
    dlg.addEventListener('close', () => { const ok = dlg.returnValue === 'ok'; dlg.remove(); resolve(ok); }, { once: true });
    dlg.addEventListener('pointerdown', (e) => { if (e.target === dlg) dlg.close('cancel'); });
    document.body.append(dlg);
    dlg.showModal();
  });
}

$('discard').addEventListener('click', async () => {
  if (pending && !(await confirmRoomAction('清除本地恢复记录', '这次提交可能已写入主机。确定要清除本地恢复记录吗？', '清除', '取消'))) return;
  pending = null;
  draft = null;
  saveRecovery();
  await refresh().catch(() => {});
  baseRow = currentRow();
  renderFields();
  note('');
  render();
});

$('download').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify({ sessionId: snapshot.sessionId, rowId, baseRow, draft,
    requestId: pending?.requestId }, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'SubFabric-协作恢复.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

$('exit').addEventListener('click', async () => {
  if (hasDraft() && !(await confirmRoomAction('离开协作房间', '还有待恢复修改。要保留恢复记录并离开吗？', '离开', '取消'))) return;
  try {
    await api(snapshot.owner ? 'end' : 'leave', {});
    ended = true;
    connected = false;
    stopRoomMedia();
    cache(credentialKey, null);
    render();
  } catch (err) { note(err.message); }
});

const leaseTimer = setInterval(async () => {
  if (ended) { clearInterval(leaseTimer); return; }
  if (!connected || busy || !lease) return;
  const prior = lease;
  try {
    const result = await (await api('lock', { entryId: prior.entryId, token: prior.token })).json();
    if (lease === prior) lease = { ...result, entryId: prior.entryId, localUntil: localLeaseUntil(result) };
  } catch {
    if (lease === prior) lease = null;
  }
}, 5000);
window.addEventListener('beforeunload', event => {
  if (hasDraft()) { event.preventDefault(); event.returnValue = ''; }
});

async function enterRoom() {
  cache(credentialKey, token);
  await refresh();
  $('join-panel').hidden = true;
  $('room-work').hidden = false;
  let saved = null;
  try { saved = JSON.parse(stored(recoveryKey)); } catch {}
  if (saved?.sessionId === snapshot.sessionId && saved.draft && snapshot.entries.some(row => row.id === saved.rowId)) {
    let outcome;
    if (saved.pending) {
      try { outcome = await (await api('receipt', { requestId: saved.pending })).json(); }
      catch { /* 认证或网络出错时仍保留输入。 */ }
    }
    if (outcome?.result?.ok) {
      cache(recoveryKey, null);
      note('已核对此前的提交，它已在主机保存。');
    } else {
      ({ rowId, baseRow, draft } = saved);
      listRows();
      renderFields(draft.op);
      $('download').hidden = false;
      note(saved.pending && !outcome ? '已恢复输入。此前提交可能已保存，请先与当前稿件核对。' : '已恢复待提交输入。');
    }
  }
  void connect();
}

async function awaitApproval() {
  const message = $('join-status');
  message.hidden = false;
  message.textContent = '正在等待管理员批准。';
  let failures = 0;
  for (;;) {
    try {
      const outcome = await (await api('join-status')).json();
      failures = 0;
      if (outcome.status === 'approved') return enterRoom();
      if (outcome.status === 'rejected') throw Object.assign(new Error('管理员拒绝了加入申请。'), { reason: 'rejected' });
    } catch (err) {
      if (['unauthorized', 'ended', 'join_expired', 'rejected'].includes(err.reason)) throw err;
      if (++failures >= 5) throw err;
    }
    await new Promise(resolve => setTimeout(resolve, 1250));
  }
}

function showJoinError(err) {
  if (!err?.reason || ['unauthorized', 'ended', 'join_expired', 'rejected'].includes(err.reason)) {
    cache(credentialKey, null);
    token = '';
  }
  $('join-submit').disabled = false;
  const message = $('join-status');
  message.hidden = false;
  message.textContent = err.message;
}

$('join-form').addEventListener('submit', async event => {
  event.preventDefault();
  if ($('join-submit').disabled) return;
  $('join-submit').disabled = true;
  try {
    const joined = await (await api('join', { nickname: $('join-name').value }, '')).json();
    token = joined.token;
    cache(credentialKey, token);
    await awaitApproval();
  } catch (err) { showJoinError(err); }
});

try {
  const params = new URLSearchParams(location.hash.slice(1));
  const invite = params.get('invite'), host = params.get('host');
  if (location.hash) history.replaceState(null, '', location.pathname);
  const info = await (await api('info', undefined, '')).json();
  $('room-title').textContent = info.lan ? info.name : '本机协作';
  document.title = $('room-title').textContent + ' · SubFabric';
  token = host || stored(credentialKey);
  if (info.lan && !host) {
    $('join-panel').hidden = false;
    $('connection').textContent = '局域网协作';
    if (token) {
      $('join-submit').disabled = true;
      try { await awaitApproval(); } catch (err) { showJoinError(err); }
    }
  } else {
    if (invite && !host) token = (await (await api('join', {}, invite)).json()).token;
    if (!token) throw new Error('请从 SubFabric 复制本机协作邀请链接。');
    await enterRoom();
  }
} catch (err) {
  ended = true;
  $('connection').textContent = '无法连接房间';
  $('room-work').hidden = false;
  note(err.message);
}
