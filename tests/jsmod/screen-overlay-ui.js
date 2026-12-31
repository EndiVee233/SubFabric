/**
 * 画面嵌字 UI 控制器（设置 → 外观与特效 / ASS 嵌字模式检查器）
 * - 支持 Undo / Redo（Ctrl+Z / Ctrl+Y，最多 40 步快照）与删除确认
 * - 隐藏普通纯 ASS 静态告示牌新建入口（告示牌优先使用场景翻译；旧 sign 数据仍兼容编辑）
 * - 聊天框增强：显示 rawEn 原文对照、停留秒数 duration、定位跳转、搜索过滤、整段日志批量粘贴套译、
 *   以及输入时不重建列表 DOM 避免丢焦点/滚动位置
 * - 选中即编辑：在「ASS 嵌字模式」下选中书与笔/聊天框自动显示画布调节框；拖动采用原地更新 + rAF 防卡顿
 */
import {
  SIGN_PRESETS,
  CHAT_COLORS,
  createOverlayItem,
  normalizeOverlayItem,
  parseOverlaysFromAss,
  rectToQuad,
  quadBounds,
  translateMcChatLine,
} from './screen-overlay.js';

const KIND_LABELS = {
  sign: '告示牌',
  book: '书与笔',
  chat: '聊天框',
};

function fmtClock(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const rem = s - m * 60;
  return `${String(m).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

function round(n, d = 2) {
  const f = 10 ** d;
  return Math.round(n * f) / f;
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function rgbToHex(r, g, b) {
  const h = v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

/** 计算 <video> 在 #video-stage 中实际绘制内容区域（剔除 object-fit: contain 黑边）。 */
function getVideoContentRect(video, stage) {
  const sr = stage.getBoundingClientRect();
  const vr = video.getBoundingClientRect();
  const vw = video.videoWidth || 1920;
  const vh = video.videoHeight || 1080;
  const scale = Math.min(vr.width / vw, vr.height / vh);
  const w = vw * scale;
  const h = vh * scale;
  const left = (vr.left - sr.left) + (vr.width - w) / 2;
  const top = (vr.top - sr.top) + (vr.height - h) / 2;
  return { left, top, width: Math.max(1, w), height: Math.max(1, h) };
}

function samplePerimeterColor(video, item) {
  if (!video || !video.videoWidth || !video.videoHeight) return null;
  const canvas = document.createElement('canvas');
  const w = Math.min(640, video.videoWidth);
  const h = Math.max(1, Math.round(w * (video.videoHeight / video.videoWidth)));
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(video, 0, 0, w, h);

  const b = item.quad ? quadBounds(item.quad) : item;
  const x0 = Math.max(0, Math.min(w - 1, Math.round(b.x * w)));
  const y0 = Math.max(0, Math.min(h - 1, Math.round(b.y * h)));
  const x1 = Math.max(x0 + 1, Math.min(w - 1, Math.round((b.x + b.w) * w)));
  const y1 = Math.max(y0 + 1, Math.min(h - 1, Math.round((b.y + b.h) * h)));

  const rs = [], gs = [], bs = [];
  const pushPx = (px, py) => {
    const d = ctx.getImageData(px, py, 1, 1).data;
    rs.push(d[0]); gs.push(d[1]); bs.push(d[2]);
  };
  const stepX = Math.max(1, Math.floor((x1 - x0) / 14));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 10));
  const insetX = Math.max(1, Math.min(4, Math.floor((x1 - x0) * 0.08)));
  const insetY = Math.max(1, Math.min(4, Math.floor((y1 - y0) * 0.08)));

  for (let x = x0 + insetX; x <= x1 - insetX; x += stepX) {
    pushPx(x, Math.min(y1, y0 + insetY));
    pushPx(x, Math.max(y0, y1 - insetY));
  }
  for (let y = y0 + insetY; y <= y1 - insetY; y += stepY) {
    pushPx(Math.min(x1, x0 + insetX), y);
    pushPx(Math.max(x0, x1 - insetX), y);
  }
  if (!rs.length) return null;
  const med = arr => {
    arr.sort((a, c) => a - c);
    return arr[arr.length >> 1];
  };
  return rgbToHex(med(rs), med(gs), med(bs));
}

function nextBookHeader(header) {
  const s = String(header || '').trim();
  const m = /第\s*(\d+)\s*页(\s*[,，]\s*共\s*(\d+)\s*页)?/.exec(s);
  if (m) {
    const cur = Number(m[1]) + 1;
    const total = m[3] ? Math.max(cur, Number(m[3])) : cur;
    return m[2] ? `第 ${cur} 页，共 ${total} 页` : `第 ${cur} 页`;
  }
  return s || '第 2 页';
}

function itemSummary(item) {
  if (item.kind === 'chat') {
    const n = (item.messages || []).length;
    const first = item.messages?.[0]?.text || '';
    return n ? `${n} 条 · ${first}` : '无消息';
  }
  if (item.kind === 'book') {
    return item.pageHeader || (item.text || '').split('\n')[0] || '空白书页';
  }
  return (item.text || '').split('\n')[0] || '空白告示牌';
}

export function initScreenOverlayUI({ getAssDoc, getFormat, video, stage, seekTo, commitOverlays, toast, tr, onChange, onConfirm }) {
  const t = typeof tr === 'function' ? tr : (s => s);
  const el = id => document.getElementById(id);

  const group = el('sf-screen-overlay-group');
  const note = el('sf-ov-note');
  const listEl = el('sf-ov-list');
  const editorEl = el('sf-ov-editor');
  const stageOverlay = el('sf-ov-stage');
  const btnAddSign = el('sf-ov-add-sign');
  const btnAddBook = el('sf-ov-add-book');
  const btnAddChat = el('sf-ov-add-chat');

  if (!group || !listEl || !editorEl || !stageOverlay) {
    return {
      syncProject() {}, closeStage() {}, getItems: () => [],
      selectById() {}, retimeById() {}, deleteById() {}, addItem() {},
      undo: () => false, redo: () => false, setOverlayMode() {},
    };
  }

  // 隐藏普通静态 ASS 告示牌入口（旧数据仍兼容加载与编辑）
  if (btnAddSign) btnAddSign.hidden = true;

  let items = [];
  let selectedId = '';
  let stageActive = false;
  let quadMode = false;
  let dragState = null;
  let stageEls = null;
  let dragRaf = 0;
  let overlayMode = false;
  let chatSearch = '';
  const hist = { undo: [], redo: [] };

  const isAss = () => getFormat() === 'ass' && !!getAssDoc();
  const getSelected = () => items.find(i => i.id === selectedId) || null;
  const snapshot = () => JSON.stringify(items);

  function pushHistory() {
    const snap = snapshot();
    if (hist.undo.at(-1) === snap) return;
    hist.undo.push(snap);
    if (hist.undo.length > 40) hist.undo.shift();
    hist.redo.length = 0;
  }

  function applyHistory(raw) {
    try {
      const parsed = JSON.parse(raw);
      items = Array.isArray(parsed) ? parsed.map(normalizeOverlayItem).filter(Boolean) : [];
      if (!items.some(i => i.id === selectedId)) selectedId = items[0]?.id || '';
      persist(false, true);
      renderEditor();
    } catch {}
  }

  function undo() {
    if (!hist.undo.length || !isAss()) return false;
    hist.redo.push(snapshot());
    applyHistory(hist.undo.pop());
    toast?.(t('已撤回嵌字修改'), 1800);
    return true;
  }

  function redo() {
    if (!hist.redo.length || !isAss()) return false;
    hist.undo.push(snapshot());
    applyHistory(hist.redo.pop());
    toast?.(t('已重做嵌字修改'), 1800);
    return true;
  }

  function confirmAction(title, msg, onYes) {
    if (typeof onConfirm === 'function') { onConfirm(title, msg, onYes); return; }
    if (confirm(msg)) onYes();
  }

  function makeBtn(label, cls, onClick, title = '') {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = t(label);
    if (title) b.title = t(title);
    b.addEventListener('click', onClick);
    return b;
  }

  function persist(reloadFonts = false, skipNotify = false) {
    if (!isAss()) return;
    commitOverlays(items, reloadFonts);
    renderList();
    if (stageActive) updateStageGeometry();
    if (!skipNotify && typeof onChange === 'function') onChange();
    else if (typeof onChange === 'function') onChange();
  }

  function closeStage() {
    if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0; }
    stageActive = false;
    dragState = null;
    stageEls = null;
    stageOverlay.hidden = true;
    stageOverlay.replaceChildren();
    document.removeEventListener('keydown', onStageKey, true);
    const btn = editorEl.querySelector('.sf-ov-stage-btn');
    if (btn) btn.textContent = t('框选/调整位置');
  }

  function onStageKey(e) {
    if (e.key === 'Escape' && stageActive) {
      e.stopPropagation();
      closeStage();
    }
  }

  function openStage() {
    const item = getSelected();
    if (!item || !isAss() || !video || !stage) return;
    stageActive = true;
    quadMode = item.kind === 'sign' && Array.isArray(item.quad);
    stageOverlay.hidden = false;
    document.addEventListener('keydown', onStageKey, true);
    mountStageBox();
    const btn = editorEl.querySelector('.sf-ov-stage-btn');
    if (btn) btn.textContent = t('完成调整');
  }

  /** 原地更新框选框位置与角点，绝不 replaceChildren() 销毁 pointer capture 节点。 */
  function updateStageGeometry() {
    const item = getSelected();
    if (!stageActive || !stageEls || !item || !video || !stage) return;
    const rect = getVideoContentRect(video, stage);
    const { frame, svg, poly, hit, handles } = stageEls;
    frame.style.left = rect.left + 'px';
    frame.style.top = rect.top + 'px';
    frame.style.width = rect.width + 'px';
    frame.style.height = rect.height + 'px';
    svg.setAttribute('viewBox', `0 0 ${rect.width} ${rect.height}`);

    const pts = (item.kind === 'sign' && item.quad) ? item.quad : rectToQuad(item.x, item.y, item.w, item.h);
    poly.setAttribute('points', pts.map(p => `${p[0] * rect.width},${p[1] * rect.height}`).join(' '));
    const b = quadBounds(pts);
    hit.style.left = (b.x * rect.width) + 'px';
    hit.style.top = (b.y * rect.height) + 'px';
    hit.style.width = (b.w * rect.width) + 'px';
    hit.style.height = (b.h * rect.height) + 'px';

    pts.forEach((p, idx) => {
      const h = handles[idx];
      h.style.left = (p[0] * rect.width) + 'px';
      h.style.top = (p[1] * rect.height) + 'px';
      h.title = quadMode ? t('拖动角点调整透视') : t('拖动角点调整大小');
    });
  }

  function scheduleGeometryUpdate() {
    if (dragRaf) return;
    dragRaf = requestAnimationFrame(() => {
      dragRaf = 0;
      updateStageGeometry();
    });
  }

  function mountStageBox() {
    const item = getSelected();
    if (!stageActive || !item || !video || !stage) return;
    stageOverlay.replaceChildren();

    const frame = document.createElement('div');
    frame.className = 'sf-ov-frame';
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'sf-ov-svg');
    const poly = document.createElementNS(svgNS, 'polygon');
    poly.setAttribute('class', 'sf-ov-poly');
    svg.append(poly);
    frame.append(svg);

    const endDrag = () => {
      if (!dragState) return;
      dragState = null;
      if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0; }
      updateStageGeometry();
      persist(false);
    };

    const hit = document.createElement('div');
    hit.className = 'sf-ov-hit';
    hit.addEventListener('pointerdown', (e) => {
      const cur = getSelected();
      if (!cur || e.target.classList.contains('sf-ov-handle')) return;
      e.preventDefault();
      e.stopPropagation();
      pushHistory();
      const rect = getVideoContentRect(video, stage);
      dragState = {
        mode: 'move',
        startX: e.clientX,
        startY: e.clientY,
        orig: { x: cur.x, y: cur.y, w: cur.w, h: cur.h, quad: cur.quad ? cur.quad.map(p => [...p]) : null },
        rect,
      };
      hit.setPointerCapture(e.pointerId);
    });
    hit.addEventListener('pointermove', (e) => {
      const cur = getSelected();
      if (!cur || !dragState || dragState.mode !== 'move') return;
      const dx = (e.clientX - dragState.startX) / dragState.rect.width;
      const dy = (e.clientY - dragState.startY) / dragState.rect.height;
      if (dragState.orig.quad) {
        cur.quad = dragState.orig.quad.map(p => [round(clamp(p[0] + dx, -0.5, 1.5), 4), round(clamp(p[1] + dy, -0.5, 1.5), 4)]);
        const nb = quadBounds(cur.quad);
        cur.x = round(clamp(nb.x, 0, 0.98), 4); cur.y = round(clamp(nb.y, 0, 0.98), 4);
        cur.w = round(clamp(nb.w, 0.02, 1), 4); cur.h = round(clamp(nb.h, 0.02, 1), 4);
      } else {
        cur.x = round(clamp(dragState.orig.x + dx, 0, 1 - dragState.orig.w), 4);
        cur.y = round(clamp(dragState.orig.y + dy, 0, 1 - dragState.orig.h), 4);
      }
      scheduleGeometryUpdate();
    });
    hit.addEventListener('pointerup', endDrag);
    hit.addEventListener('pointercancel', endDrag);
    frame.append(hit);

    const names = ['nw', 'ne', 'se', 'sw'];
    const handles = names.map((name, idx) => {
      const h = document.createElement('div');
      h.className = 'sf-ov-handle sf-ov-h-' + name;
      h.addEventListener('pointerdown', (e) => {
        const cur = getSelected();
        if (!cur) return;
        e.preventDefault();
        e.stopPropagation();
        pushHistory();
        const rect = getVideoContentRect(video, stage);
        dragState = {
          mode: 'corner',
          idx,
          startX: e.clientX,
          startY: e.clientY,
          orig: { x: cur.x, y: cur.y, w: cur.w, h: cur.h, quad: (cur.quad || rectToQuad(cur.x, cur.y, cur.w, cur.h)).map(q => [...q]) },
          rect,
        };
        h.setPointerCapture(e.pointerId);
      });
      h.addEventListener('pointermove', (e) => {
        const cur = getSelected();
        if (!cur || !dragState || dragState.mode !== 'corner') return;
        const nx = clamp((e.clientX - dragState.rect.left) / dragState.rect.width, -0.5, 1.5);
        const ny = clamp((e.clientY - dragState.rect.top) / dragState.rect.height, -0.5, 1.5);
        if (cur.kind === 'sign' && quadMode) {
          const q = dragState.orig.quad.map(v => [...v]);
          q[idx] = [round(nx, 4), round(ny, 4)];
          cur.quad = q;
          const nb = quadBounds(q);
          cur.x = round(clamp(nb.x, 0, 0.98), 4); cur.y = round(clamp(nb.y, 0, 0.98), 4);
          cur.w = round(clamp(nb.w, 0.02, 1), 4); cur.h = round(clamp(nb.h, 0.02, 1), 4);
        } else {
          delete cur.quad;
          const cx = clamp(nx, 0, 1), cy = clamp(ny, 0, 1);
          const o = dragState.orig;
          let x1 = o.x, y1 = o.y, x2 = o.x + o.w, y2 = o.y + o.h;
          if (idx === 0) { x1 = Math.min(cx, x2 - 0.03); y1 = Math.min(cy, y2 - 0.03); }
          if (idx === 1) { x2 = Math.max(cx, x1 + 0.03); y1 = Math.min(cy, y2 - 0.03); }
          if (idx === 2) { x2 = Math.max(cx, x1 + 0.03); y2 = Math.max(cy, y1 + 0.03); }
          if (idx === 3) { x1 = Math.min(cx, x2 - 0.03); y2 = Math.max(cy, y1 + 0.03); }
          cur.x = round(x1, 4); cur.y = round(y1, 4);
          cur.w = round(x2 - x1, 4); cur.h = round(y2 - y1, 4);
        }
        scheduleGeometryUpdate();
      });
      h.addEventListener('pointerup', endDrag);
      h.addEventListener('pointercancel', endDrag);
      frame.append(h);
      return h;
    });

    const bar = document.createElement('div');
    bar.className = 'sf-ov-stage-bar';
    if (item.kind === 'sign') {
      const qLabel = document.createElement('label');
      qLabel.className = 'sf-ov-chk';
      const qChk = document.createElement('input');
      qChk.type = 'checkbox';
      qChk.checked = quadMode;
      qChk.addEventListener('change', () => {
        const cur = getSelected();
        if (!cur) return;
        pushHistory();
        quadMode = qChk.checked;
        if (quadMode && !cur.quad) cur.quad = rectToQuad(cur.x, cur.y, cur.w, cur.h);
        if (!quadMode) delete cur.quad;
        persist(false);
      });
      qLabel.append(qChk, document.createTextNode(t('自由四角')));
      bar.append(qLabel);
    }
    bar.append(makeBtn('吸取底色', 'btn btn-mini', () => { const cur = getSelected(); if (cur) pickBgColor(cur); }));
    bar.append(makeBtn('完成调整', 'btn btn-mini btn-accent', () => closeStage()));
    stageOverlay.append(frame, bar);

    stageEls = { frame, svg, poly, hit, handles };
    updateStageGeometry();
  }

  function pickBgColor(item) {
    try {
      const hex = samplePerimeterColor(video, item);
      if (!hex) {
        toast?.(t('请先加载并暂停在目标视频帧上'), 3200);
        return;
      }
      pushHistory();
      item.bgColor = hex;
      persist(false);
      renderEditor();
      toast?.(t(`已吸取底色：${hex}`), 2200);
    } catch {
      toast?.(t('当前画面无法取色（请使用本地视频）'), 3600);
    }
  }

  function addItem(kind, startOverride = null, endOverride = null) {
    if (!isAss()) {
      toast?.(t('画面嵌字仅支持 ASS 稿件'), 3000);
      return null;
    }
    pushHistory();
    const cur = startOverride != null ? Number(startOverride) : (video ? video.currentTime || 0 : 0);
    const item = createOverlayItem(kind, cur);
    if (endOverride != null && Number(endOverride) > item.start + 0.05) {
      item.end = round(Number(endOverride), 2);
      if (item.kind === 'chat' && item.messages?.[0]) {
        item.messages[0].time = item.start;
        item.messages[0].duration = round(Math.min(10, Math.max(0.5, item.end - item.start)), 2);
      }
    }
    items.push(item);
    selectedId = item.id;
    persist(false);
    renderEditor();
    if (overlayMode) openStage();
    return item;
  }

  function deleteMany(ids) {
    const drop = new Set(Array.isArray(ids) ? ids : []);
    if (!drop.size) return 0;
    const before = items.length;
    pushHistory();
    items = items.filter(x => !drop.has(x.id));
    if (drop.has(selectedId)) {
      selectedId = items[0]?.id || '';
      closeStage();
    }
    persist(false);
    renderEditor();
    return before - items.length;
  }

  function dockEditor(targetEl) {
    if (targetEl) targetEl.append(editorEl);
    else group.append(editorEl);
  }

  function duplicateItem(src, nextPage = false) {
    pushHistory();
    const clone = normalizeOverlayItem(JSON.parse(JSON.stringify(src)));
    clone.id = src.kind + '-' + Math.random().toString(36).slice(2, 8);
    if (nextPage && clone.kind === 'book') {
      const dur = Math.max(0.5, src.end - src.start);
      clone.start = round(src.end, 2);
      clone.end = round(clone.start + dur, 2);
      clone.pageHeader = nextBookHeader(src.pageHeader);
      clone.text = '';
      if (seekTo) seekTo(clone.start);
    }
    items.push(clone);
    selectedId = clone.id;
    persist(false);
    renderEditor();
  }

  function deleteById(id) {
    const target = items.find(x => x.id === id);
    if (!target) return;
    confirmAction(t('删除嵌字'), t(`确定删除「${KIND_LABELS[target.kind] || target.kind}」（${fmtClock(target.start)}–${fmtClock(target.end)}）？可用撤回恢复。`), () => {
      pushHistory();
      items = items.filter(x => x.id !== id);
      if (selectedId === id) {
        selectedId = items[0]?.id || '';
        closeStage();
      }
      persist(false);
      renderEditor();
    });
  }

  function selectById(id, seek = true) {
    const item = items.find(x => x.id === id);
    if (!item) return;
    selectedId = item.id;
    if (seek && seekTo) seekTo(item.start);
    renderList();
    renderEditor();
    if (overlayMode || stageActive) {
      quadMode = item.kind === 'sign' && Array.isArray(item.quad);
      openStage();
    }
  }

  function retimeById(id, start, end, done = true) {
    const item = items.find(x => x.id === id);
    if (!item) return;
    if (done) pushHistory();
    item.start = round(Math.max(0, start), 2);
    item.end = round(Math.max(item.start + 0.1, end), 2);
    if (done) {
      persist(false);
      if (selectedId === id) renderEditor();
    }
  }

  function renderList() {
    listEl.replaceChildren();
    if (!items.length) {
      const empty = document.createElement('p');
      empty.className = 'sf-ov-empty';
      empty.textContent = t(isAss() ? '暂无嵌字。暂停在书页或聊天栏处点击上方按钮添加。' : '画面嵌字仅支持 ASS 稿件');
      listEl.append(empty);
      return;
    }
    const sorted = [...items].sort((a, b) => a.start - b.start);
    for (const item of sorted) {
      const row = document.createElement('div');
      row.className = 'sf-ov-item' + (item.id === selectedId ? ' active' : '') + (item.enabled ? '' : ' is-disabled');

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = !!item.enabled;
      chk.title = t('启用或隐藏该条嵌字');
      chk.addEventListener('click', (e) => e.stopPropagation());
      chk.addEventListener('change', () => {
        pushHistory();
        item.enabled = chk.checked;
        persist(false);
      });

      const info = document.createElement('div');
      info.className = 'sf-ov-item-info';
      const head = document.createElement('div');
      head.className = 'sf-ov-item-head';
      const badge = document.createElement('span');
      badge.className = 'sf-ov-badge sf-ov-badge-' + item.kind;
      badge.textContent = t(KIND_LABELS[item.kind] || item.kind);
      const time = document.createElement('span');
      time.className = 'sf-ov-time';
      time.textContent = `${fmtClock(item.start)}–${fmtClock(item.end)}`;
      head.append(badge, time);
      const prev = document.createElement('div');
      prev.className = 'sf-ov-item-text';
      prev.textContent = itemSummary(item);
      info.append(head, prev);

      const del = makeBtn('×', 'btn btn-mini sf-ov-del', (e) => {
        e.stopPropagation();
        deleteById(item.id);
      }, '删除该条嵌字');

      row.append(chk, info, del);
      row.addEventListener('click', () => selectById(item.id, true));
      listEl.append(row);
    }
  }

  function makeFieldRow(labelText, ...controls) {
    const row = document.createElement('div');
    row.className = 'setting-row sf-ov-row';
    const lbl = document.createElement('span');
    lbl.className = 'setting-name';
    lbl.textContent = t(labelText);
    row.append(lbl, ...controls);
    return row;
  }

  function renderEditor() {
    editorEl.replaceChildren();
    const item = getSelected();
    if (!item || !isAss()) {
      editorEl.hidden = true;
      return;
    }
    editorEl.hidden = false;

    // 1. 位置、取色、复制、撤回/重做工具条
    const tools = document.createElement('div');
    tools.className = 'sf-ov-tools';
    const stageBtn = makeBtn(stageActive ? '完成调整' : '框选/调整位置', 'btn btn-mini btn-accent sf-ov-stage-btn', () => {
      if (stageActive) closeStage();
      else openStage();
    });
    const eyeBtn = makeBtn('吸取底色', 'btn btn-mini', () => pickBgColor(item), '从当前画面边缘自动采样底色');
    const dupBtn = makeBtn(item.kind === 'book' ? '顺延下一页' : '复制', 'btn btn-mini', () => duplicateItem(item, item.kind === 'book'));
    tools.append(stageBtn, eyeBtn, dupBtn);
    editorEl.append(tools);

    const histBar = document.createElement('div');
    histBar.className = 'sf-ov-tools';
    const undoBtn = makeBtn('撤回', 'btn btn-mini', () => undo(), 'Ctrl+Z');
    const redoBtn = makeBtn('重做', 'btn btn-mini', () => redo(), 'Ctrl+Y');
    undoBtn.disabled = !hist.undo.length;
    redoBtn.disabled = !hist.redo.length;
    histBar.append(undoBtn, redoBtn);
    editorEl.append(histBar);

    // 2. 起止时间
    const startIn = document.createElement('input');
    startIn.type = 'number'; startIn.step = '0.1'; startIn.min = '0'; startIn.className = 'sf-ov-num';
    startIn.value = String(item.start);
    startIn.addEventListener('change', () => {
      pushHistory();
      item.start = round(Math.max(0, Number(startIn.value) || 0), 2);
      if (item.end <= item.start) { item.end = round(item.start + 0.5, 2); endIn.value = String(item.end); }
      persist(false);
    });
    const setStartBtn = makeBtn('当前帧', 'btn btn-mini', () => {
      pushHistory();
      const t0 = round(video?.currentTime || 0, 2);
      item.start = t0;
      if (item.end <= item.start) { item.end = round(t0 + 1, 2); endIn.value = String(item.end); }
      startIn.value = String(t0);
      persist(false);
    });
    const endIn = document.createElement('input');
    endIn.type = 'number'; endIn.step = '0.1'; endIn.min = '0.1'; endIn.className = 'sf-ov-num';
    endIn.value = String(item.end);
    endIn.addEventListener('change', () => {
      pushHistory();
      item.end = round(Math.max(item.start + 0.1, Number(endIn.value) || item.start + 1), 2);
      endIn.value = String(item.end);
      persist(false);
    });
    const setEndBtn = makeBtn('当前帧', 'btn btn-mini', () => {
      pushHistory();
      const t1 = round(Math.max(item.start + 0.1, video?.currentTime || item.start + 1), 2);
      item.end = t1;
      endIn.value = String(t1);
      persist(false);
    });
    editorEl.append(makeFieldRow('入点(秒)', startIn, setStartBtn));
    editorEl.append(makeFieldRow('出点(秒)', endIn, setEndBtn));

    // 3. 配色与预设
    if (item.kind === 'sign') {
      const swatches = document.createElement('div');
      swatches.className = 'sf-ov-swatches';
      for (const p of SIGN_PRESETS) {
        const sw = document.createElement('button');
        sw.type = 'button';
        sw.className = 'sf-ov-swatch' + (item.bgColor?.toLowerCase() === p.bgColor ? ' active' : '');
        sw.style.background = p.bgColor;
        sw.title = t(p.label);
        sw.setAttribute('aria-label', t(p.label));
        sw.addEventListener('click', () => {
          pushHistory();
          item.bgColor = p.bgColor;
          item.textColor = p.textColor;
          bgIn.value = p.bgColor;
          txIn.value = p.textColor;
          swatches.querySelectorAll('.sf-ov-swatch').forEach(x => x.classList.remove('active'));
          sw.classList.add('active');
          persist(false);
        });
        swatches.append(sw);
      }
      editorEl.append(makeFieldRow('木牌配色', swatches));
    }

    const bgIn = document.createElement('input');
    bgIn.type = 'color'; bgIn.value = item.bgColor; bgIn.title = t('底色');
    bgIn.addEventListener('input', () => { item.bgColor = bgIn.value; persist(false); });
    const txIn = document.createElement('input');
    txIn.type = 'color'; txIn.value = item.textColor; txIn.title = t('文字颜色');
    txIn.addEventListener('input', () => { item.textColor = txIn.value; persist(false); });
    const colorWrap = document.createElement('div');
    colorWrap.className = 'sf-ov-colors';
    const bgLbl = document.createElement('label'); bgLbl.append(document.createTextNode(t('底色')), bgIn);
    const txLbl = document.createElement('label'); txLbl.append(document.createTextNode(t('文字')), txIn);
    colorWrap.append(bgLbl, txLbl);
    editorEl.append(makeFieldRow('配色', colorWrap));

    // 4. 透明度 & 淡入淡出
    const opIn = document.createElement('input');
    opIn.type = 'range'; opIn.min = '0'; opIn.max = '1'; opIn.step = '0.02'; opIn.className = 'range';
    opIn.value = String(item.bgOpacity);
    const opVal = document.createElement('span');
    opVal.className = 'setting-val';
    opVal.textContent = `${Math.round(item.bgOpacity * 100)}%`;
    opIn.addEventListener('input', () => {
      item.bgOpacity = round(Number(opIn.value), 2);
      opVal.textContent = `${Math.round(item.bgOpacity * 100)}%`;
      persist(false);
    });
    editorEl.append(makeFieldRow('底色不透明', opIn, opVal));

    if (item.kind !== 'chat') {
      const fadeIn = document.createElement('input');
      fadeIn.type = 'number'; fadeIn.min = '0'; fadeIn.max = '1000'; fadeIn.step = '20'; fadeIn.className = 'sf-ov-num';
      fadeIn.value = String(item.fadeMs || 0);
      fadeIn.addEventListener('change', () => {
        pushHistory();
        item.fadeMs = Math.round(clamp(Number(fadeIn.value) || 0, 0, 1000));
        fadeIn.value = String(item.fadeMs);
        persist(false);
      });
      const fadeUnit = document.createElement('span');
      fadeUnit.className = 'setting-val';
      fadeUnit.textContent = 'ms';
      editorEl.append(makeFieldRow('淡入淡出', fadeIn, fadeUnit));
    }

    // 5. 字体 & 字号
    const fontIn = document.createElement('input');
    fontIn.type = 'text'; fontIn.className = 'sf-ov-text-in';
    fontIn.setAttribute('list', 'ass-font-list');
    fontIn.placeholder = t('留空跟随稿件字体');
    fontIn.value = item.font || '';
    fontIn.addEventListener('change', () => {
      pushHistory();
      item.font = fontIn.value.trim();
      persist(true);
    });
    editorEl.append(makeFieldRow('字体', fontIn));

    const fsIn = document.createElement('input');
    fsIn.type = 'number'; fsIn.min = '0'; fsIn.max = '300'; fsIn.step = '2'; fsIn.className = 'sf-ov-num';
    fsIn.value = String(item.fontSize || 0);
    fsIn.addEventListener('change', () => {
      pushHistory();
      item.fontSize = round(clamp(Number(fsIn.value) || 0, 0, 300), 1);
      persist(false);
    });
    const fsHint = document.createElement('span');
    fsHint.className = 'setting-val';
    fsHint.textContent = t('0=自动');
    editorEl.append(makeFieldRow('字号', fsIn, fsHint));

    // 6. 内容区
    if (item.kind === 'book') {
      const hdrIn = document.createElement('input');
      hdrIn.type = 'text'; hdrIn.className = 'sf-ov-text-in';
      hdrIn.placeholder = t('例如 第 1 页，共 1 页');
      hdrIn.value = item.pageHeader || '';
      hdrIn.addEventListener('input', () => { item.pageHeader = hdrIn.value; persist(false); });
      editorEl.append(makeFieldRow('页眉', hdrIn));
    }

    if (item.kind === 'sign' || item.kind === 'book') {
      const ta = document.createElement('textarea');
      ta.className = 'sf-ov-textarea';
      ta.rows = item.kind === 'book' ? 5 : 4;
      ta.placeholder = t(item.kind === 'book' ? '输入书页正文（自动折行并适配字号）…' : '输入告示牌文字');
      ta.value = item.text || '';
      ta.addEventListener('input', () => { item.text = ta.value; persist(false); });
      editorEl.append(ta);
    } else if (item.kind === 'chat') {
      const coverLbl = document.createElement('label');
      coverLbl.className = 'sf-ov-chk';
      const coverChk = document.createElement('input');
      coverChk.type = 'checkbox';
      coverChk.checked = item.coverFullBox === true;
      coverChk.addEventListener('change', () => {
        pushHistory();
        item.coverFullBox = coverChk.checked;
        persist(false);
      });
      coverLbl.append(coverChk, document.createTextNode(t('铺满整个聊天框（关闭则紧贴可见行数）')));
      editorEl.append(coverLbl);

      const chatBar = document.createElement('div');
      chatBar.className = 'sf-ov-tools';
      const batchBox = document.createElement('div');
      batchBox.className = 'sf-ov-batch';
      batchBox.hidden = true;
      chatBar.append(
        makeBtn('+ 当前帧消息', 'btn btn-mini btn-accent', () => {
          pushHistory();
          const mt = round(clamp(video?.currentTime || item.start, item.start, item.end - 0.1), 2);
          item.messages = item.messages || [];
          item.messages.push({ id: 'm-' + Math.random().toString(36).slice(2, 7), time: mt, duration: 10, text: '', rawEn: '', color: '#ffffff' });
          persist(false);
          renderEditor();
        }),
        makeBtn('套用 MC 模板', 'btn btn-mini', () => {
          pushHistory();
          let hit = 0;
          for (const m of item.messages || []) {
            const src = m.rawEn || m.text;
            const res = translateMcChatLine(src);
            if (res.matched) {
              if (!m.rawEn && src !== res.text) m.rawEn = src;
              m.text = res.text;
              m.color = res.color;
              hit++;
            }
          }
          persist(false);
          renderEditor();
          toast?.(hit ? t(`已套用 ${hit} 条 Minecraft 消息模板`) : t('未匹配到常见英文死亡/进出模板'), 2800);
        }),
        makeBtn('批量导入', 'btn btn-mini', () => { batchBox.hidden = !batchBox.hidden; }),
      );
      editorEl.append(chatBar);

      const batchTa = document.createElement('textarea');
      batchTa.className = 'sf-ov-textarea';
      batchTa.rows = 3;
      batchTa.placeholder = t('每行粘贴一条英文或中文消息，自动从当前帧递增 0.5 秒并保留原文');
      const batchApply = makeBtn('追加导入', 'btn btn-mini btn-accent', () => {
        const lines = batchTa.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        if (!lines.length) return;
        pushHistory();
        const baseT = round(clamp(video?.currentTime || item.start, item.start, item.end), 2);
        item.messages = item.messages || [];
        let tCursor = baseT;
        for (const raw of lines) {
          const res = translateMcChatLine(raw);
          item.messages.push({
            id: 'm-' + Math.random().toString(36).slice(2, 7),
            time: round(tCursor, 2),
            duration: 10,
            text: res.text,
            rawEn: res.matched ? raw : '',
            color: res.color,
          });
          tCursor = Math.min(item.end - 0.1, tCursor + 0.5);
        }
        batchTa.value = '';
        batchBox.hidden = true;
        persist(false);
        renderEditor();
        toast?.(t(`已导入 ${lines.length} 条聊天消息`), 2400);
      });
      batchBox.append(batchTa, batchApply);
      editorEl.append(batchBox);

      const searchIn = document.createElement('input');
      searchIn.type = 'search';
      searchIn.className = 'sf-ov-text-in';
      searchIn.placeholder = t('筛选消息内容…');
      searchIn.value = chatSearch;
      const msgBox = document.createElement('div');
      msgBox.className = 'sf-ov-msgs';

      const renderMsgRows = () => {
        msgBox.replaceChildren();
        const kw = chatSearch.trim().toLowerCase();
        const sorted = [...(item.messages || [])].sort((a, b) => a.time - b.time);
        for (const m of sorted) {
          if (kw && !String(m.text || '').toLowerCase().includes(kw) && !String(m.rawEn || '').toLowerCase().includes(kw)) continue;
          const wrap = document.createElement('div');
          wrap.className = 'sf-ov-msg-card';
          const mr = document.createElement('div');
          mr.className = 'sf-ov-msg-row';

          const mt = document.createElement('input');
          mt.type = 'number'; mt.step = '0.1'; mt.min = '0'; mt.className = 'sf-ov-msg-time';
          mt.value = String(m.time); mt.title = t('出现时间（秒）');
          mt.addEventListener('change', () => { m.time = round(Math.max(0, Number(mt.value) || 0), 2); persist(false); });

          const dur = document.createElement('input');
          dur.type = 'number'; dur.step = '0.5'; dur.min = '0.5'; dur.className = 'sf-ov-msg-dur';
          dur.value = String(m.duration || 10); dur.title = t('停留时长（秒）');
          dur.addEventListener('change', () => { m.duration = round(clamp(Number(dur.value) || 10, 0.5, 600), 1); persist(false); });

          const col = document.createElement('select');
          col.className = 'sf-ov-msg-color'; col.title = t('消息颜色');
          for (const c of CHAT_COLORS) {
            const opt = document.createElement('option');
            opt.value = c.hex; opt.textContent = t(c.label);
            if ((m.color || '#ffffff').toLowerCase() === c.hex) opt.selected = true;
            col.append(opt);
          }
          col.addEventListener('change', () => { m.color = col.value; persist(false); });

          const jump = makeBtn('定位', 'btn btn-mini sf-ov-jump', () => { if (seekTo) seekTo(m.time); }, '跳转到该条消息时间');
          const del = makeBtn('×', 'btn btn-mini sf-ov-del', () => {
            pushHistory();
            item.messages = item.messages.filter(x => x.id !== m.id);
            persist(false);
            renderMsgRows();
          }, '删除消息');
          mr.append(mt, dur, col, jump, del);

          const tx = document.createElement('input');
          tx.type = 'text'; tx.className = 'sf-ov-msg-text';
          tx.placeholder = t('中文译文（或填英文后点套用模板）');
          tx.value = m.text || '';
          tx.addEventListener('input', () => { m.text = tx.value; persist(false); });
          wrap.append(mr, tx);

          if (m.rawEn) {
            const orig = document.createElement('div');
            orig.className = 'sf-ov-msg-orig';
            orig.textContent = t(`原文：${m.rawEn}`);
            wrap.append(orig);
          }
          msgBox.append(wrap);
        }
      };

      searchIn.addEventListener('input', () => {
        chatSearch = searchIn.value;
        renderMsgRows();
      });
      editorEl.append(searchIn, msgBox);
      renderMsgRows();
    }
  }

  function syncProject() {
    closeStage();
    hist.undo.length = 0;
    hist.redo.length = 0;
    const ok = isAss();
    for (const b of [btnAddBook, btnAddChat]) if (b) b.disabled = !ok;
    if (btnAddSign) btnAddSign.hidden = true;
    if (note) note.hidden = ok;
    if (!ok) {
      items = [];
      selectedId = '';
      renderList();
      renderEditor();
      if (typeof onChange === 'function') onChange();
      return;
    }
    const doc = getAssDoc();
    items = parseOverlaysFromAss(doc.serialize());
    if (!items.some(i => i.id === selectedId)) selectedId = items[0]?.id || '';
    renderList();
    renderEditor();
    if (typeof onChange === 'function') onChange();
  }

  function setOverlayMode(active) {
    overlayMode = !!active;
    if (!overlayMode) closeStage();
    else if (getSelected()) openStage();
  }

  btnAddSign?.addEventListener('click', () => addItem('sign'));
  btnAddBook?.addEventListener('click', () => addItem('book'));
  btnAddChat?.addEventListener('click', () => addItem('chat'));

  window.addEventListener('resize', () => { if (stageActive) updateStageGeometry(); });
  if (typeof ResizeObserver === 'function' && stage) {
    new ResizeObserver(() => { if (stageActive) updateStageGeometry(); }).observe(stage);
  }

  syncProject();
  return {
    syncProject, closeStage, setOverlayMode, dockEditor,
    getItems: () => items,
    getSelectedId: () => selectedId,
    selectById, retimeById, deleteById, deleteMany, addItem, undo, redo,
  };
}
