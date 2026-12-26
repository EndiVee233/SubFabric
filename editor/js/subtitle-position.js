// ASS 锚点坐标使用 PlayRes，和预览窗口的尺寸、黑边及缩放无关。
const position = /\\pos\s*\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*,\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)/i;
const tags = text => (text.match(/\{[^{}]*\}/g) || []).join('');
const round = value => Math.round(value * 100) / 100;

export function positionText(text, point) {
  let found = false;
  const value = point ? '\\pos(' + round(point.x) + ',' + round(point.y) + ')' : '';
  const next = text.replace(/\{[^{}]*\}/g, block => {
    if (!position.test(block)) return block;
    const out = block.replace(new RegExp(position.source, 'ig'), () => {
      const replacement = found ? '' : value;
      found = true;
      return replacement;
    });
    return out === '{}' ? '' : out;
  });
  return !found && value ? '{' + value + '}' + next : next;
}

export function positionLines(doc, row, order) {
  const width = doc.playResX, height = doc.playResY;
  const lines = [];
  for (const side of ['zh','en']) {
    const sentence = row[side];
    if (!sentence?.events?.length) continue;
    const ev = sentence.events[0], style = doc.getStyle(ev.style) || {};
    const overrides = tags(ev.text);
    const align = +(overrides.match(/\\an([1-9])/)?.[1] || style.alignment || 2);
    const margin = name => +ev._rawParts[doc.format.indexOf(name)] || +style[name] || 0;
    const left = margin('marginl'), right = width - margin('marginr'), vertical = margin('marginv');
    const x = align % 3 === 1 ? left : align % 3 === 0 ? right : (left + right) / 2;
    const y = align >= 7 ? vertical : align >= 4 ? height / 2 : height - vertical;
    const anchor = overrides.match(position);
    const size = +(overrides.match(/\\fs(\d+(?:\.\d+)?)/)?.[1] || style.fontsize || 40);
    const locked = sentence.events.some(e => {
      const block = tags(e.text);
      return /\\(?:move\s*\(|p[1-9]|t\s*\([^}]*\\pos)|\{sfPos1\}/i.test(block)
        || (block.match(/\\pos\s*\(/ig) || []).length > 1
        || (!!block.match(/\\pos\s*\(/i) !== position.test(block))
        || block.match(position)?.[0] !== anchor?.[0];
    });
    lines.push({side, sentence, align, locked, base:{x,y}, explicit:!!anchor,
      point:anchor ? {x:+anchor[1],y:+anchor[2]} : null,
      height:Math.ceil(size * (+style.scaley || 100) / 100 + 2 * (+style.outline || 0))});
  }
  // 同边距双语靠 libass 自动避让。固定为坐标时也要给另一行留出高度。
  if (lines.length === 2) {
    const [zh,en] = lines;
    const [upper,lower] = order === 'en-top' ? [en,zh] : [zh,en];
    if (upper.align === lower.align && Math.abs(upper.base.y - lower.base.y) < lower.height) {
      if (upper.align >= 7) lower.base.y = upper.base.y + upper.height;
      else upper.base.y = lower.base.y - lower.height;
    }
  }
  for (const line of lines) {
    line.point ||= {...line.base};
    line.original = {...line.point};
    line.actions = {};
    line.auto = {x:line.point.x === line.base.x, y:line.point.y === line.base.y};
    line.before = line.sentence.events.map(ev => ({ev, text:ev.text}));
  }
  return lines;
}

export function moveLines(lines, axis, amount, limit) {
  // 整组抵达画面边缘时同时停下，避免一行继续移动挤掉另一行。
  const delta = Math.max(-Math.min(...lines.map(l => l.point[axis])),
    Math.min(amount, limit - Math.max(...lines.map(l => l.point[axis]))));
  if (!delta) return;
  for (const line of lines) {
    line.actions[axis] = 'set';
    line.point[axis] = round(line.point[axis] + delta);
    line.auto[axis] = line.point[axis] === line.base[axis];
  }
}

export function resetLines(lines, axis) {
  for (const line of lines) {
    line.point[axis] = line.base[axis];
    line.auto[axis] = true;
    line.actions[axis] = 'reset';
  }
}

export function positionChanges(lines) {
  const result = new Map();
  for (const line of lines) {
    if (line.locked) continue;
    const {x,y} = line.point;
    const clear = line.auto.x && line.auto.y;
    if (x === line.original.x && y === line.original.y && !(clear && line.explicit && Object.values(line.actions).includes('reset'))) continue;
    for (const {ev,text} of line.before) {
      const next = positionText(text, clear ? null : line.point);
      if (text !== next) result.set(ev, next);
    }
  }
  return result;
}

// 只传播当前所选语言、实际操作的轴。直接套用已有位置时才复制两轴。
export function batchPositionLines(doc, rows, order, selected) {
  const sources = new Map(selected.filter(l => !l.locked).map(l => [l.side,l]));
  const result = [];
  for (const row of rows) {
    for (const line of positionLines(doc,row,order)) {
      const source = sources.get(line.side);
      if (!source) continue;
      if (source.sentence === line.sentence) {
        result.push(source);
        continue;
      }
      if (!line.locked) {
        const copyBoth = !source.actions.x && !source.actions.y;
        for (const axis of ['x','y']) {
          const action = source.actions[axis];
          if (action === 'reset') resetLines([line],axis);
          else if (copyBoth || action === 'set') {
            line.point[axis] = source.point[axis];
            line.auto[axis] = line.point[axis] === line.base[axis];
          }
        }
      }
      result.push(line);
    }
  }
  return result;
}

export function commitPositions(doc, lines) {
  const changes = positionChanges(lines);
  if (!changes.size) return false;
  doc._assertLiveEvents([...changes.keys()]);
  for (const line of lines) for (const {ev,text} of line.before) {
    if (ev.text !== text) throw Error('stale position');
  }
  // 只替换 Text，保留原始时间拼写、Name、Effect、边距和其他自定义列。
  for (const [ev,text] of changes) {
    ev.text = text;
    ev._rawParts[doc.format.indexOf('text')] = text;
    doc.lines[ev.lineIdx] = 'Dialogue: ' + ev._rawParts.join(',');
  }
  return true;
}

// 预览只重绘当前时间附近的事件，拖动不反复解析整部影片，也不改变原稿。
function previewTrack(doc, time) {
  const nearby = new Map(doc.events.filter(e => e.start <= time + 0.1 && e.end >= time - 0.1)
    .map(e => [e.lineIdx,e]));
  const source = [];
  doc.lines.forEach((line,i) => {
    if (line === null) return;
    if (!/^\s*Dialogue\s*:/i.test(line)) source.push(line);
    else if (nearby.has(i)) source.push(nearby.get(i));
  });
  return changes => source.map(item => {
    if (typeof item === 'string') return item;
    if (!changes.has(item)) return doc.lines[item.lineIdx];
    const parts = item._rawParts.slice();
    parts[doc.format.indexOf('text')] = changes.get(item);
    return 'Dialogue: ' + parts.join(',');
  }).join('\n');
}

export function openPosition({doc,row,rows,order,video,player,seek,t,toast,current,save}) {
  if (document.getElementById('sf-position')) return;
  const lines = positionLines(doc,row,order);
  const movable = lines.filter(l => !l.locked);
  if (!movable.length) return toast(t('此句含移动、绘图或多组定位，已保留原排版'));
  const width = doc.playResX, height = doc.playResY;
  const dialog = document.createElement('dialog');
  dialog.id = 'sf-position';
  dialog.setAttribute('aria-label', t('字幕位置'));
  function add(parent, tag, text, cls) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (cls) el.className = cls;
    parent.append(el);
    return el;
  }
  function button(parent, label, action, cls = '') {
    const b = add(parent,'button',t(label),'btn ' + cls);
    b.type = 'button';
    b.onclick = action;
    return b;
  }
  const top = add(dialog,'div',null,'sp-row');
  add(top,'strong',t('字幕位置') + '  ·  #' + row.no);
  add(top,'span',width + ' × ' + height + '  ASS');
  const area = add(dialog,'div',null,'sp-area');
  const canvas = add(area,'canvas');
  canvas.width = Math.min(1600, Math.max(960, video.videoWidth || width));
  canvas.height = Math.round(canvas.width * (video.videoHeight || height) / (video.videoWidth || width));
  const ctx = canvas.getContext('2d');
  const controls = add(dialog,'div',null,'sp-row sp-targets');
  let selected = movable;
  const targets = new Map();
  const inputs = {};
  let frame, timer, drag, dirty = true, render, lastTrack;
  function select(group) {
    selected = group;
    for (const [btn, items] of targets) btn.setAttribute('aria-pressed',String(group === items));
    refresh();
  }
  function target(label, group) {
    const b = button(controls,label,() => select(group));
    targets.set(b,group);
  }
  if (movable.length > 1) target('中英联动',movable);
  for (const l of movable) target(l.side === 'zh' ? '中文' : '英文',movable.length === 1 ? movable : [l]);
  add(controls,'span',t('拖动画面调整位置，数值以锚点为准'));
  if (lines.length !== movable.length) add(dialog,'div',t('此句含移动、绘图或多组定位，已保留原排版'));
  const fields = add(dialog,'div',null,'sp-fields');
  for (const [name,label,axis,reverse] of [
    ['x','水平 X · 左边距','x',false],['right','右边距','x',true],
    ['y','垂直 Y · 上边距','y',false],['bottom','下边距','y',true]
  ]) {
    const limit = axis === 'x' ? width : height;
    const field = add(fields,'label',t(label));
    const input = inputs[name] = add(field,'input');
    input.type = 'number';
    input.min = '0';
    input.max = String(limit);
    input.step = '1';
    input.name = name;
    input.oninput = () => {
      const n = input.valueAsNumber;
      if (!Number.isFinite(n) || n < 0 || n > limit) return;
      moveLines(selected,axis,(reverse ? limit - n : n) - selected[0].point[axis],limit);
      refresh(input);
    };
    input.onchange = input.onblur = () => refresh();
  }
  const scope = add(dialog,'div',null,'sp-row sp-scope');
  const label = add(scope,'label');
  const all = add(label,'input');
  all.type = 'checkbox';
  all.name = 'all';
  label.append(t('应用于全部字幕'));
  const hint = add(scope,'span');
  let nearby = [], snapshot;
  all.onchange = () => {
    snapshot = all.checked ? doc.events.map(ev => ev.text) : null;
    refresh();
  };
  const footer = add(dialog,'div',null,'sp-row sp-actions');
  for (const [axis,label] of [['x','恢复水平位置'],['y','恢复垂直位置'],['both','恢复默认位置']]) {
    button(footer,label,() => {
      for (const key of ['x','y']) if (axis === key || axis === 'both') resetLines(selected,key);
      refresh();
    });
  }
  button(footer,'取消',() => dialog.close());
  const apply = button(footer,'应用',() => {
    if (!current()) return dialog.close();
    let changed, skipped = 0;
    try {
      if (all.checked && (snapshot.length !== doc.events.length || doc.events.some((ev,i) => ev.text !== snapshot[i]))) {
        throw Error('stale batch');
      }
      const targets = all.checked ? batchPositionLines(doc,rows,order,selected) : lines;
      if (all.checked) skipped = targets.filter(l => l.locked).length;
      changed = commitPositions(doc,targets);
    }
    catch { toast(t('字幕已变化，请重新打开位置调整')); return dialog.close(); }
    dialog.close();
    if (changed) save(all.checked);
    if (all.checked) toast((changed ? t('已应用到全部可调整字幕') : t('字幕位置未变化'))
      + (skipped ? ' · ' + t('跳过特殊排版') + ' ' + skipped : ''));
  },'btn-accent');
  function refresh(skip) {
    const {x,y} = selected[0].point;
    apply.textContent = t(all.checked ? '应用全部' : '应用');
    hint.hidden = !all.checked;
    if (all.checked) {
      const lang = selected.length > 1 ? '中英联动' : selected[0].side === 'zh' ? '中文' : '英文';
      hint.textContent = t(lang) + ' · ' + t('仅同步调整过的方向，未调整时复制两轴。多轨字幕可能重叠。');
    }
    for (const [name,n] of Object.entries({x,y,right:width-x,bottom:height-y})) {
      if (inputs[name] !== skip) inputs[name].value = String(round(n));
    }
    dirty = true;
    timer ??= setTimeout(() => { timer = null; update(); },38);
  }
  function update() {
    if (!dialog.open || !current() || !render) return;
    const preview = all.checked ? batchPositionLines(doc,nearby,order,selected) : lines;
    const track = render(positionChanges(preview));
    if (track !== lastTrack) { player.updateNow(track); lastTrack = track; }
    dirty = true;
  }
  function sync() {
    const time = video.currentTime;
    nearby = rows.filter(r => r === row || [r.zh,r.en].some(s => s && s.start <= time + 0.1 && s.end >= time - 0.1));
    render = previewTrack(doc,time);
    update();
  }
  canvas.onpointerdown = e => {
    if (drag || e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    drag = {x:e.clientX,y:e.clientY,id:e.pointerId};
    e.preventDefault();
  };
  canvas.onpointermove = e => {
    if (drag?.id !== e.pointerId) return;
    const box = canvas.getBoundingClientRect();
    moveLines(selected,'x',(e.clientX-drag.x)*width/box.width,width);
    moveLines(selected,'y',(e.clientY-drag.y)*height/box.height,height);
    drag.x = e.clientX;
    drag.y = e.clientY;
    refresh();
  };
  canvas.onlostpointercapture = () => { drag = null; };
  function draw(now) {
    if (!dialog.open || !current()) { if (dialog.open) dialog.close(); return; }
    if (dirty || now - lastPaint > 90) {
      dirty = false;
      lastPaint = now;
      const w = canvas.width, h = canvas.height;
      ctx.clearRect(0,0,w,h);
      if (video.readyState >= 2 && video.videoWidth) ctx.drawImage(video,0,0,w,h);
      const overlay = player.instance?.canvas;
      if (overlay?.width && overlay.height) ctx.drawImage(overlay,0,0,w,h);
      ctx.lineWidth = Math.max(2,w/650);
      for (const line of selected) {
        const x = line.point.x*w/width, y = line.point.y*h/height;
        ctx.strokeStyle = 'white';
        ctx.fillStyle = 'black';
        ctx.beginPath();
        ctx.arc(x,y,w/145,0,2*Math.PI);
        ctx.fill();
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(x-w/80,y);
        ctx.lineTo(x+w/80,y);
        ctx.moveTo(x,y-h/45);
        ctx.lineTo(x,y+h/45);
        ctx.stroke();
      }
    }
    frame = requestAnimationFrame(draw);
  }
  let lastPaint = 0;
  dialog.onkeydown = e => e.stopPropagation();
  dialog.onclose = () => {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    video.removeEventListener('seeked',sync);
    dialog.remove();
    if (current()) player.updateNow(doc.serialize());
  };
  video.pause();
  document.body.append(dialog);
  dialog.showModal();
  select(movable);
  video.addEventListener('seeked',sync);
  const start = Math.max(...movable.map(l=>l.sentence.start));
  const end = Math.min(...movable.map(l=>l.sentence.end));
  if (video.currentTime < start || video.currentTime >= end) seek((start + Math.max(start,end)) / 2);
  sync();
  frame = requestAnimationFrame(draw);
}
