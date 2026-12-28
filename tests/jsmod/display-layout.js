// 单一视频时钟、单一 libass、单一保存者。普通预览仅消费位图，HDR 工作区另传静音 PQ 短片，不加载编辑器。
const previewPath = '/editor/preview.html';
const channel = key => new globalThis.BroadcastChannel('sf-preview-' + key);

if (globalThis.location?.pathname === previewPath && /^#[a-f0-9-]{36}$/.test(location.hash)) {
  const bus = channel(location.hash.slice(1));
  const canvas = document.querySelector('canvas');
  const output = canvas.getContext('bitmaprenderer');
  // PQ stays in Chromium's video compositor. The bitmap path is SDR only.
  let player, objectURL, desired, closed = false;
  const query = matchMedia('(dynamic-range: high)');
  const report = () => { if (!closed) bus.postMessage({kind:'screen', high:query.matches}); };
  query.addEventListener('change', report);
  function clearClip() {
    if (!player) return;
    const old = player;
    player = null;
    old.onloadeddata = null;
    old.onerror = null;
    old.pause();
    old.removeAttribute('src');
    old.load();
    old.remove();
    URL.revokeObjectURL(objectURL);
    objectURL = null;
    canvas.style.display = '';
  }
  function sync() {
    if (!player || !player.readyState || !desired) return;
    if (!desired.play || Math.abs(player.currentTime-desired.time)>.14) player.currentTime=desired.time;
    const p = player;
    if (desired.play) {
      p.play().catch(err => {
        if (closed || p !== player || err?.name === 'AbortError') return;
        bus.postMessage('decode-failed');
      });
    } else p.pause();
  }
  window.addEventListener('pagehide', clearClip);
  bus.onmessage = ({data}) => {
    if (closed) return;
    if (data==='screen') return report();
    if (data?.kind==='clock') { desired=data; sync(); return; }
    if (data?.kind==='pq' && data.blob instanceof Blob && data.blob.type==='video/webm') {
      clearClip();
      desired=data;
      const p = player = document.createElement('video');
      Object.assign(p,{muted:true,loop:true,playsInline:true});
      p.style.cssText='display:block;width:100vw;height:100vh;object-fit:contain';
      canvas.style.display='none';
      document.body.append(p);
      p.onloadeddata=()=>{ if (closed || p !== player) return; sync(); bus.postMessage('pq-ready'); };
      p.onerror=()=>{ if (closed || p !== player) return; bus.postMessage('decode-failed'); };
      objectURL=URL.createObjectURL(data.blob);
      p.src=objectURL;
      return;
    }
    if (!(data instanceof globalThis.ImageBitmap)) return;
    clearClip();
    if (canvas.width !== data.width || canvas.height !== data.height) {
      canvas.width = data.width;
      canvas.height = data.height;
    }
    output.transferFromImageBitmap(data);
    requestAnimationFrame(() => { if (!closed) bus.postMessage('drawn'); });
  };
  bus.postMessage('ready');
  window.addEventListener('pagehide', () => {
    if (closed) return;
    closed = true;
    bus.postMessage('closed');
    bus.close();
  });
}

// 剩余高度包括人物区和时间轴。向下取整，避免小数缩放时切掉人物卡底边。
export function timelineLimit(available, roleHeight, tabs) {
  return Math.max(132, Math.floor(available - Math.max(roleHeight, tabs)));
}

function compose(ctx, video) {
  const {width, height} = ctx.canvas;
  ctx.fillStyle = 'black';
  ctx.fillRect(0, 0, width, height);
  const box = video.getBoundingClientRect();
  if (!box.width || !box.height) return;
  if (video.readyState >= 2 && video.videoWidth) {
    const scale = Math.min(width / video.videoWidth, height / video.videoHeight);
    const w = video.videoWidth * scale, h = video.videoHeight * scale;
    ctx.drawImage(video, (width - w) / 2, (height - h) / 2, w, h);
  }
  // libass 自行计算黑边和字幕安全区，按其实际画布位置合成。
  ctx.save();
  ctx.scale(width / box.width, height / box.height);
  for (const layer of document.querySelectorAll('#video-stage canvas, #srt-overlay .ov-line, #danmaku-layer .dmk')) {
    const rect = layer.getBoundingClientRect();
    if (!rect.width || !rect.height || !layer.checkVisibility()) continue;
    const x = rect.left - box.left, y = rect.top - box.top;
    if (layer instanceof HTMLCanvasElement) {
      if (layer.width && layer.height) ctx.drawImage(layer, x, y, rect.width, rect.height);
    } else {
      const style = getComputedStyle(layer);
      ctx.font = style.font;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = style.color;
      ctx.strokeStyle = 'black';
      ctx.lineWidth = 3;
      const args = [layer.textContent, x + rect.width / 2, y + rect.height / 2, rect.width];
      ctx.strokeText(...args);
      ctx.fillText(...args);
    }
  }
  ctx.restore();
}

export function initDisplayLayout(panel, video, t, assPlayer, toast) {
  if (window.androidRpc) return;
  const app = document.getElementById('app');
  // Octopus 在 resize 时会再次设置 canvas.width，暂停时也必须补绘最后一次清空的画布。
  let repaint;
  new MutationObserver(changes => {
    if (!video.paused || !changes.some(c => c.target === assPlayer.instance?.canvas)) return;
    clearTimeout(repaint);
    repaint = setTimeout(() => {
      if (video.paused && !video.seeking) assPlayer.redrawPausedFrame();
    }, 135);
  }).observe(video.parentElement, {subtree:true, attributes:true, attributeFilter:['width','height']});
  const menu = document.createElement('select');
  menu.className = 'select';
  menu.id = 'sf-layout';
  menu.setAttribute('aria-label', t('工作区布局'));
  const home = document.getElementById('btn-home');
  home.after(menu);
  // 同时覆盖原生 select 和主题生成的按钮，切换主题或缩放后仍与稿件库对齐。
  new ResizeObserver(([entry]) => {
    const h = entry.borderBoxSize?.[0]?.blockSize || home.offsetHeight;
    if (h) app.style.setProperty('--sf-home-height', h + 'px');
  }).observe(home, {box:'border-box'});
  const modes = {auto:'自动布局', landscape:'横屏布局', portrait:'竖屏布局'};
  const saved = localStorage.getItem('sf-layout');
  let mode = Object.hasOwn(modes, saved) ? saved : 'auto';
  let session = null;
  const taskbar = document.getElementById('sf-dual-taskbar');
  const taskbarRow = document.getElementById('sf-dual-taskbar-row');
  taskbar.checked = localStorage.getItem(taskbar.id) !== '0';
  taskbarRow.hidden = !window.__sfScreens;
  taskbar.onchange = () => {
    const value = taskbar.checked ? '1' : '0';
    localStorage.setItem(taskbar.id, value);
    if (session) {
      window.open(previewPath + '#taskbar:' + session.key + ':' + value);
      options();
    }
  };
  function layout() {
    const portrait = mode === 'portrait' || (mode === 'auto' && innerHeight > innerWidth);
    const stacked = session?.ready || portrait;
    if (stacked) app.dataset.layout = session?.ready ? 'dual' : 'portrait';
    else delete app.dataset.layout;
    panel.setWorkspaceSplit(!!stacked && innerWidth >= 600, app.dataset.layout === 'dual');
  }
  function options() {
    menu.replaceChildren();
    if (session) menu.add(new globalThis.Option(t('双屏预览'), 'active'));
    if (session) menu.add(new globalThis.Option(t(taskbar.checked ? '编辑屏全屏' : '保留编辑屏任务栏'), 'taskbar'));
    if (session) menu.add(new globalThis.Option(t('退出双屏'), 'stop'));
    for (const [key, label] of Object.entries(modes)) menu.add(new globalThis.Option(t(label), key));
    if (!session) for (const d of window.__sfScreens?.displays || []) {
      menu.add(new globalThis.Option(t('双屏预览') + ' · ' + t('显示器') + ' ' + d.number + ' (' + d.width + '×' + d.height + ')', String(d.id)));
    }
    menu.value = session ? 'active' : mode;
  }
  function stop(notify = true, failed = false) {
    if (!session) return;
    const old = session;
    session = null;
    clearTimeout(old.timer);
    cancelAnimationFrame(old.frame);
    old.dispose();
    old.bus.close();
    if (notify) window.open(previewPath + '#stop');
    layout();
    options();
    if (failed) toast(t('预览连接失败，已恢复单屏'));
  }
  function start(display) {
    const key = crypto.randomUUID();
    const bus = channel(key);
    const scale = Math.min(1, 1920 / Math.max(display.width, display.height));
    const width = Math.round(display.width * scale), height = Math.round(display.height * scale);
    app.style.setProperty('--preview-w', width / globalThis.devicePixelRatio + 'px');
    app.style.setProperty('--preview-h', height / globalThis.devicePixelRatio + 'px');
    const ctx = new OffscreenCanvas(width, height).getContext('2d', {alpha:false});
    const state = session = {key, bus, ready:false};
    const watchdog = () => {
      clearTimeout(state.timer);
      state.timer = setTimeout(() => { if (session === state) stop(true, true); }, 5000);
    };
    // 最多一帧在途，确认后才采最新画面。暂停时仅在 seek、字幕、弹幕变化时重绘。
    // Octopus 收到 worker 消息后，下一次 rAF 才绘制。采两帧，覆盖回调顺序相反的情况。
    let last = -Infinity, pending = 2, worker;
    const refresh = () => { pending = 2; };
    const events = ['pause','seeking','seeked','loadeddata','emptied','resize'];
    for (const event of events) video.addEventListener(event, refresh);
    const changes = new MutationObserver(refresh);
    changes.observe(video.parentElement, {childList:true, subtree:true, attributes:true, characterData:true});
    state.dispose = () => {
      changes.disconnect();
      worker?.removeEventListener('message', refresh);
      for (const event of events) video.removeEventListener(event, refresh);
    };
    function paint(now) {
      if (session !== state) return;
      if (worker !== assPlayer.instance?.worker) {
        worker?.removeEventListener('message', refresh);
        worker = assPlayer.instance?.worker;
        worker?.addEventListener('message', refresh);
        refresh();
      }
      if (now - last < 15 || (video.paused && !pending && now - last < 1000)) {
        state.frame = requestAnimationFrame(paint);
        return;
      }
      last = now;
      if (pending) pending--;
      try {
        compose(ctx, video);
        const bitmap = ctx.canvas.transferToImageBitmap();
        try { bus.postMessage(bitmap); } finally { bitmap.close(); }
        watchdog();
      } catch { stop(true, true); }
    }
    bus.onmessage = ({data}) => {
      if (session !== state) return;
      if (data === 'closed') return stop(false);
      if (data === 'ready') {
        state.ready = true;
        layout();
      } else if (data !== 'drawn') return;
      clearTimeout(state.timer);
      state.frame = requestAnimationFrame(paint);
    };
    watchdog();
    options();
    window.open(previewPath + '#' + display.id + ':' + key + ':' + (taskbar.checked ? '1' : '0'));
  }
  menu.onchange = () => {
    const value = menu.value;
    if (value === 'taskbar' && session) {
      taskbar.checked = !taskbar.checked;
      taskbar.onchange();
      return;
    }
    const display = window.__sfScreens?.displays.find(d => String(d.id) === value);
    if (display && !session) return start(display);
    if (Object.hasOwn(modes, value)) {
      mode = value;
      localStorage.setItem('sf-layout', mode);
    }
    stop();
    layout();
    options();
  };
  window.addEventListener('sf-screens', () => {
    taskbarRow.hidden = false;
    if (session && window.__sfScreens.key !== session.key) stop(false);
    options();
  });
  window.addEventListener('resize', layout);
  window.addEventListener('pagehide', () => stop(false));
  new MutationObserver(() => {
    if (document.body.dataset.workspace !== 'editor') stop();
  }).observe(document.body, {attributes:true, attributeFilter:['data-workspace']});
  layout();
  options();
}
