/** 右侧编辑面板: 虚拟滚动卡片列表(中英双行) + 列表内行内编辑(无独立编辑框) */
import { fmtTime, escapeHtml, bisectStart, popOrigin } from './util.js';
import { t } from './i18n.js';
import { splitEnglishWords, splitEnglishWordsWithSpans } from './karaoke.js';

/* ─────────── 虚拟滚动参数 ───────────
 * 卡片高度由内容决定(1~3 行), 所以不能按固定行高算位置: 每条的真实高度实测一次后缓存,
 * 位置表(前缀和)由缓存高度累加得出。窗口 = 可视区 ± OVERSCAN 行。
 *
 * 为什么必须虚拟化: 5000 张 .cue-card 全塞进 DOM 时, 真正贵的不是建 DOM(约 65ms)也不是
 * 布局(约 300ms), 而是**绘制**——每张卡的 overflow:hidden 会各自生成一个裁剪容器,
 * Chrome 因此要为 5000 个卡片做逐卡离屏合成, 主线程被占住约 4.5s(实测 5.3s 总卡顿)。
 * 只渲染可视窗口后同样的操作降到约 70ms(见 tools/cue_list_jank_probe.mjs)。
 */
const OVERSCAN = 6;      // 可视区上下各多渲染几行(滚动时不至于露白)
const EST_H = 86;        // 还没量过高度的条目用的估值(只影响滚动条长度, 不影响已渲染行)
/* 卡片高度测量分片：首屏先同步量 SYNC_MAX 张，其余每片 ASYNC_CHUNK 张、帧间让出主线程。
 * 原因见 EditorPanel._measure：4755 张唯一卡片一次测量会把主线程锁 2s+。 */
const MEASURE_SYNC_MAX = 80;
const MEASURE_ASYNC_CHUNK = 24;

/* ─────────── 角色(说话人)配色 ─────────── */

/** '#rrggbb' → {r,g,b} | null */
function hexRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  const h = m[1];
  return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
}

/**
 * 角色色在深色卡片底(#1a1a21)上的可读化。
 * 纯红 #e50b0b 这类低亮度颜色直接当文字色会糊进背景, 按亮度缺口混白提亮。
 */
function roleTone(hex) {
  const c = hexRgb(hex);
  if (!c) return null;
  let { r, g, b } = c;
  const L = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  if (L < 0.55) {
    const k = ((0.55 - L) / 0.55) * 0.55;
    r = Math.round(r + (255 - r) * k);
    g = Math.round(g + (255 - g) * k);
    b = Math.round(b + (255 - b) * k);
  }
  return { r, g, b, css: `rgb(${r},${g},${b})` };
}

/** 卡片正文用的中文：去掉行首 [角色名]（角色已经提升为卡片元信息）。
 *  行内编辑器仍读 item.l1（完整文本）并在提交时补回角色标签，所以这里只影响显示。 */
function cardDisplayL1(text) {
  return String(text == null ? '' : text).replace(/^(\s*\{[^}]*\})*\s*\[[^\]]+\]\s*/, '');
}

export class EditorPanel {
  constructor() {
    this.listEl = document.getElementById('cue-list');
    this.spacerEl = document.getElementById('cue-spacer');
    this.searchBox = document.getElementById('search-box');
    this.searchBtn = document.getElementById('btn-search');
    this.phName = document.getElementById('ph-name');
    this.badBtn = document.getElementById('btn-bad-rows');
    this.badCountEl = document.getElementById('bad-count');
    this.badgeEl = document.getElementById('badge-format');
    this.modeSel = document.getElementById('sel-display-mode');
    this.items = [];          // 全量
    this.filtered = [];       // 过滤后
    this.selected = null;
    this.playingItem = null;
    this._playingT = null;        // 最近一次播放时间: 从别的 Tab 切回字幕页时用它强制同步高亮/滚动
    this._filterText = '';
    this._badOnly = false;    // 只看异常行
    this._lowOnly = false;    // 只看低置信度行（ASR 置信度来自 ASS 元数据）
    this._mode = 'bi';        // bi(双行) | first(仅主) | second(仅副)
    this._progScroll = false;
    this.followPlayback = true;   // 播放时字幕列表自动滚到对应行(可在设置面板关闭)

    // ── 虚拟滚动状态 ──
    this._h = new Map();          // 内容指纹 → 行高(含卡片间距); 实测后才写, 估值不写
    this._hW = -1;                // 上面那些高度是在多宽的列表里量的(宽度变了要作废)
    this._gap = null;             // 卡片间距(实测 margin-bottom, 兜底 6)
    this._offsets = null;         // Float64Array(n+1): 每条相对列表顶部的偏移(前缀和)
    this._totalH = 0;             // 全列表总高(用来撑出滚动条)
    this._winStart = 0;           // 当前渲染窗口 = [winStart, winEnd)
    this._winEnd = 0;
    this._metricsDirty = true;    // 需要重算高度表/位置表(条目集或显示模式变了)

    // 行内编辑状态
    this.editItem = null;     // 正在编辑的条目
    this.editorEl = null;     // 行内编辑器 DOM
    this._editTag = '';       // 编辑框里被隐藏的角色标签(如 '[Spoke] '), 提交时补回

    this.onSelect = null;
    this.onSeek = null;       // 双击非文字区域 → 跳转到该条时间点
    this.onApply = null;
    this.onEnglishInput = null; // 行内英文草稿变化，交给主逻辑管理临时预览
    this.onChineseInput = null; // 行内中文草稿变化，同上(以前只有英文行实时预览，中文要等提交)
    this.onEditCancel = null;   // Esc/外部重置只撤销草稿，不提交
    this.onEditFinish = null;   // 内容未改变时仍需清理临时预览
    /* 可选：打开行内编辑时从当前字幕模型重取两行文本。
     * 卡片快照可能在“切换编辑行 / 时间轴拖动 / 自动保存重建”之间过期；编辑框必须
     * 以模型为准，否则会把上一条的英文带进这一条，下一次拖动又被全局提交写坏。 */
    this.readEditText = null;
    this.onModeChange = null;

    // Tab / 角色状态
    this._tab = 'subs';
    this._roles = [];
    this._speaker = '';       // 角色(说话人)筛选: 非空时只显示该角色字幕
    this._tabBtns = [];
    this.onAssignRole = null; // 单击角色 → 设为播放头所在字幕块的说话人
    this.onDeleteRole = null;
    this.onRenameRole = null; // 右键菜单·修改名称 → (oldName, newName) 全局
    this.onRecolorRole = null;// 右键菜单·修改颜色 → (name, '#rrggbb') 全局
    this.onDeleteCard = null; // 字幕卡片右键 → 删除该条(与时间轴右键删除同一套逻辑)
    this.onFixCard = null;    // 字幕卡片右键 → 修复该条字幕(与时间轴右键修复同一套逻辑)
    this.onToggleKaraokeStyle = null; // 字幕卡片右键 → 整轨切换颜色高亮 ↔ \k 卡拉OK
    this.onAddRole = null;    // 角色列表里的"＋ 添加角色"
    this.cardMenu = null;
    this._cardMenuItem = null;
    this.roleMenu = null;
    this.renameBox = null;
    this._menuRole = null;
    this._menuPos = { x: 0, y: 0 };
    this._renameRole = null;
    this._colorRole = null;
    this._roleEnterTimer = 0;
    this._roleEnterPlayed = false;   // 本次进入编辑器后，角色列表入场
    this._splitRoleEnterPlayed = false; // 并排侧栏「人物」列表的首次入场（与角色页各自一次）动画是否已播放
    this._settingsEnterTimer = 0;
    this._settingsEnterPlayed = false; // 同上，设置页逐个卡片入场

    /* 字幕 + 角色并排（仅 ASS 有角色时可用）：偏好持久化，实际是否展开由当前页签决定。 */
    this._splitPref = false;
    try { this._splitPref = localStorage.getItem('sf-editor-split-roles') === '1'; } catch { this._splitPref = false; }
    this._splitRoles = false;
    this._roleW = 0;                 // 并排角色栏宽度（px，localStorage 持久化；0 = 用默认比例）
    /* 并排栏显示什么：人物列表 / 备注列表（小顶栏切换，偏好持久化） */
    this._splitPane = 'roles';
    try { if (localStorage.getItem('sf-editor-split-pane') === 'notes') this._splitPane = 'notes'; } catch {}
    this.panelEl = document.getElementById('editor-panel');
    this.splitBtn = null;

    this._bind();
  }

  _bind() {
    // 滚动 → 重算窗口。用**捕获阶段**挂在 window 上, 一份监听覆盖三种滚动来源:
    //   · 桌面布局: #cue-list 自己滚;
    //   · 窄屏堆叠布局: html/body 是 height:100% + overflow-y:auto, 实际滚的是 document.body;
    //   · 极端情况下的其它祖先滚动容器。
    // scroll 事件不冒泡, 普通监听收不到子元素的滚动; 捕获阶段则能从 window 一路收到目标元素。
    // 程序化滚动(选中/跟随播放)不算"用户滚动", 否则会把自动跟随关掉 5s。
    window.addEventListener('scroll', () => {
      const prog = this._progScroll;
      this._progScroll = false;
      if (!prog) this._userScrollAt = performance.now();
      this._render();
    }, { passive: true, capture: true });
    // 单击: 文字区域 → 原地进入编辑; 非文字区域 → 仅选中(不跳转)
    // 双击(非文字区域) → 跳转: 手动判定, 因为单击会触发重渲染换掉 DOM 节点,
    // 浏览器之后就不再派发 dblclick 事件了(所以不能依赖 dblclick 监听)。
    this.listEl.addEventListener('click', (e) => {
      if (this.editorEl && this.editorEl.contains(e.target)) return;
      const card = e.target.closest('.cue-card');
      if (!card) return;
      const item = this.filtered[+card.dataset.idx];
      if (!item) return;
      const lineEl = e.target.closest('.cc-l1') || e.target.closest('.cc-l2');
      const line = lineEl ? (lineEl.classList.contains('cc-l1') ? 1 : 2) : 0;
      /* 点文字进编辑时，光标要落在**鼠标点的那两个词之间**，不是行尾。
         先把点击坐标换算成这一行文本里的字符偏移，startEdit 再按它摆光标。 */
      const caretAt = line ? this._caretIndexAt(lineEl, e.clientX, e.clientY) : -1;
      const cardText = lineEl ? (lineEl.textContent || '') : '';
      const now = performance.now();
      if (!line) {
        const last = this._lastClick;
        if (last && last.item === item && now - last.t < 400) {
          this._lastClick = null;
          if (this.onSelect) this.onSelect(item);
          if (this.onSeek) this.onSeek(item);      // 双击非文字区域 → 跳转到该条开始时间
          return;
        }
        this._lastClick = { item, t: now };
      } else {
        this._lastClick = null;                     // 点文字区域只进入编辑, 不算双击
      }
      if (this.onSelect) this.onSelect(item);
      if (line) this.startEdit(item, line, caretAt, cardText);
    });
    this.searchBox.addEventListener('input', () => {
      this._filterText = this.searchBox.value.trim().toLowerCase();
      this._applyFilter();
    });
    if (this.searchBtn) {
      // 实时过滤已由输入框承担; 按钮本身打开「查找与批量替换」(main.js 注册 onFindReplace)
      this.searchBtn.addEventListener('click', () => {
        if (this.onFindReplace) { this.onFindReplace(); return; }
        this.searchBox.focus();
      });
    }
    // 角色筛选: 选了某角色 → 只显示该角色说的字幕
    this.roleFilterSel = document.getElementById('sel-role-filter');
    if (this.roleFilterSel) {
      this.roleFilterSel.addEventListener('change', () => {
        const v = this.roleFilterSel.value;
        this.setSpeakerFilter(v === '__all__' ? '' : v);
      });
    }
    if (this.modeSel) {
      this.modeSel.addEventListener('change', () => {
        this._mode = this.modeSel.value;
        this._applyFilter();
        this.onModeChange && this.onModeChange(this._mode);
      });
    }
    this.lowBtn = document.getElementById('btn-low-conf');
    if (this.lowBtn) {
      this.lowBtn.addEventListener('click', () => {
        this._lowOnly = !this._lowOnly;
        this.lowBtn.classList.toggle('active', this._lowOnly);
        this._applyFilter();
      });
    }
    if (this.badBtn) {
      this.badBtn.addEventListener('click', () => {
        this._badOnly = !this._badOnly;
        this.badBtn.classList.toggle('active', this._badOnly);
        this._applyFilter();
      });
    }
    // Tab 切换: 字幕 / 角色 / 设置
    this._tabBtns = Array.from(document.querySelectorAll('#panel-tabs .ptab'));
    this._tabBtns.forEach(btn => {
      btn.addEventListener('click', () => this.showTab(btn.dataset.tab));
    });
    this.splitBtn = document.getElementById('panel-split-roles');
    if (this.splitBtn) this.splitBtn.addEventListener('click', () => this.toggleSplitRoles());
    this.roleGrip = document.getElementById('split-role-grip');
    this._bindRoleGrip();
    document.querySelectorAll('#split-pane-head [data-split-pane]').forEach(b => {
      b.addEventListener('click', () => this._switchSplitPane(b.dataset.splitPane));
    });
    this._bindRoleMenu();   // 角色右键菜单 / 重命名浮层 / 取色器
    this._bindCardMenu();   // 字幕卡片右键菜单(删除)
    // 点页面其它任意位置 → 退出编辑并自动保存(pointerdown 比 focusout 更可靠,
    // 覆盖点击非可聚焦区域/滚动条/控件等不会改变焦点的情形)
    // **必须延后收敛**: pointerdown 早于 click, 若在此同步移除编辑框并重建列表, 鼠标下的
    // 节点就被换掉了, 浏览器会因 mousedown/mouseup 目标不同而**不派发 click**。
    // 另外行内编辑框是浮层, 点"另一条字幕的文字行"时 pointerdown 可能落在编辑框的边缘上,
    // 于是 mousedown 与 mouseup 的目标也不是同一个节点 —— 两种情形都收不到 click。
    // 所以**换行在 pointerdown 里直接做**(不等 click), 与主流编辑器一致:
    // 点了另一条的文字行 → 立刻把编辑转移到那一条(只裁掉 `.editing` 类; 编辑框由
    // startEdit 自己重挂, 所以不会打断后续的 mousedown/click 派发)。
    document.addEventListener('pointerdown', (e) => {
      if (!this.editItem || this._switching) return;
      if (this.editorEl && this.editorEl.contains(e.target)) return;
      const card = e.target.closest ? e.target.closest('.cue-card') : null;
      const item = card ? this.filtered[+card.dataset.idx] : null;
      const lineEl = item && e.target.closest ? (e.target.closest('.cc-l1') || e.target.closest('.cc-l2')) : null;
      const line = lineEl ? (lineEl.classList.contains('cc-l1') ? 1 : 2) : 0;
      // 点了**另一条**的文字行 → 立刻把编辑转移过去(pointerdown 做, 不等 click):
      // 行内编辑框是浮层, 换行时 mousedown 与 mouseup 的目标往往不是同一节点, 浏览器就
      // 不派发 click, 靠 click 换行会变成"要点两次"。
      // 转移期间(到 pointerup 为止)挂起兜底提交 —— 否则焦点变化触发的**旧行**提交会在
      // 稍后跑完并把刚建好的新编辑框一起收掉。
      if (item && item !== this.editItem && line && (!this.isEditable || this.isEditable(item.ref))) {
        /* 光标偏移必须在 _render() 之前取：重建会把 lineEl 变成游离节点，
           caretPositionFromPoint 返回的节点已不在它里面。 */
        const caretAt = this._caretIndexAt(lineEl, e.clientX, e.clientY);
        const cardText = lineEl ? (lineEl.textContent || '') : '';
        // 整个换行过程收在一个"切换窗口"里(约一次点击的时长): 期间任何兜底提交 / 焦点收尾
        // 都跳过。换行时旧编辑框被移除、新编辑框刚挂上, 两者的 focusout 都会在同一个 tick
        // 内触发; 不屏蔽的话它们会接连跑完, 把刚建好的新编辑框连同编辑状态一起收掉
        // —— 表现就是"点另一条字幕要两次才进编辑"。
        this._switching = true;
        clearTimeout(this._switchTimer);
        this._switchTimer = setTimeout(() => { this._switching = false; }, 60);
        // 切行是提交，不是取消；直接写入旧行但暂不全量重建 DOM，避免吞掉本次点击。
        this.commitEdit({ switching: true });
        this._render();
        const next = this.items.find(x => x.ref === item.ref) || item;
        if (this.onSelect) this.onSelect(next);
        this.startEdit(next, line, caretAt, cardText);
        /* mousedown 的默认焦点动作在 pointerdown 之后才执行，会把刚聚焦的编辑行打回 body
           （点击目标还是卡片本身）。等这一轮事件结束，把焦点和光标补回用户点的那一行。 */
        setTimeout(() => {
          if (this.editItem !== next || !this.editorEl) return;
          const el = this.editorEl.querySelector(line === 2 ? '.ie-l2' : '.ie-l1');
          if (!el) return;
          if (document.activeElement !== el) el.focus();
          if (Number.isFinite(caretAt) && caretAt >= 0) {
            this._setCaret(el, this._mapCaret(cardText, el.textContent || '', caretAt));
          }
        }, 0);
        return;
      }
      this._deferCommit = true;
      try { this.commitEdit(); } finally { this._deferCommit = false; }
    });
    // 兜底: 焦点离开编辑器(键盘 Tab 等)
    document.addEventListener('focusin', (e) => {
      if (!this.editItem || this._switching) return;
      if (this.editorEl && this.editorEl.contains(e.target)) return;
      if (this._justMovedFocus()) return;
      this._deferCommit = true;
      try { this.commitEdit(); } finally { this._deferCommit = false; }
    });
  }

  /** 同一轮点击里刚把焦点/编辑转移到编辑框 → 不该被后续的 pointerdown/focusout 当成"点了别处"。
   *  浏览器把焦点交给 contenteditable 的时刻晚于 pointerdown, 而焦点落在编辑器内部同样会
   *  触发 document 上的兜底监听, 这里用一个很短的时间窗把这些后续事件让过去。 */
  _justMovedFocus() { return performance.now() - (this._focusMovesAt || 0) < 400; }

  get mode() { return this._mode; }

  /** 供快捷键调用: 提交正在进行的行内编辑 */
  applyEdit() { this.commitEdit(); }

  setBadge(text, cls) {
    this.badgeEl.textContent = t(text);
    this.badgeEl.className = 'badge' + (cls ? ' ' + cls : '');
  }

  /** 标记一次新的编辑器会话，让角色/设置页的入场动画各只播一次。 */
  resetEntranceAnimations() {
    this._roleEnterPlayed = false;
    this._splitRoleEnterPlayed = false;
    this._settingsEnterPlayed = false;
  }

  /** 面板标题显示当前字幕文件名；载入/切换文件即视为重新进入编辑器。 */
  setFileName(name) {
    this.resetEntranceAnimations();
    /* 换稿件时先清掉上一份角色，避免 setRolesEnabled() 先把旧列表渲染并消耗掉
     * 并排侧栏的首次入场（新稿件的角色随后 setRoles 才到）。 */
    this._roles = [];
    if (!this.phName) return;
    this.phName.textContent = name || '字幕总览';
    this.phName.title = name || '';
  }

  /** 更新坏行计数; 0 时按钮置灰并自动退出"只看坏行"模式; hint = 坏行类别说明(随格式变化) */
  /** 低置信度行数 → 「只看低置信度」按钮（0 行时禁用并自动取消筛选）。
   *  与 setBadCount 同款：计数为 0 就没必要让用户点它。 */
  setLowCount(n, hint) {
    this._lowCount = n;
    const b = this.lowBtn;
    if (!b) return;
    b.disabled = n === 0;
    b.title = hint || ('只显示 ASR 置信度偏低的行' + (n ? `（${n} 行）` : ''));
    const c = document.getElementById('low-conf-count');
    if (c) c.textContent = String(n);
    if (n === 0 && this._lowOnly) {
      this._lowOnly = false;
      b.classList.remove('active');
      this._applyFilter();
    }
  }

  setBadCount(n, hint) {
    if (!this.badBtn) return;
    this.badCountEl.textContent = String(n);
    this.badBtn.disabled = n === 0;
    this.badBtn.title = n
      ? `发现 ${n} 条异常行（${hint || '字幕重叠'}），点一下只看这些行`
      : '没有异常行';
    if (n === 0 && this._badOnly) {
      this._badOnly = false;
      this.badBtn.classList.remove('active');
      this._applyFilter();
    }
  }

  setModeOptions(opts, current) {
    if (!this.modeSel) return;
    // 两处都要转义: v 落在属性值里, t 落在文本节点里(同 334 行 roles 下拉的做法)
    this.modeSel.innerHTML = opts.map(o => `<option value="${escapeHtml(o.v)}">${escapeHtml(o.t)}</option>`).join('');
    this.modeSel.value = current || 'bi';
    this._mode = this.modeSel.value;
    this._metricsDirty = true;      // 显示模式变了 → 卡片行数变了 → 高度表作废
  }

  /**
   * 替换条目集.
   * keepView=true 时保留当前滚动位置(改时间/改文本/增删后不跳回顶部),
   * 载入新文件时用默认 false 重置到顶部。
   */
  /** 取第 i 条的数据（列表用**过滤后**的下标，与 data-idx 一致）。
   *  外层（main.js）靠它把行内按钮的点击解析成该句的 [start,end]。 */
  itemAt(i) {
    return (this.filtered && this.filtered[i]) || null;
  }

  setItems(items, keepView = false) {
    this.closeEdit();
    this._cancelMeasureQueue();
    const keepTop = this.listEl ? this.listEl.scrollTop : 0;
    this.items = items;
    this.selected = null;
    this.playingItem = null;
    this._syncActiveRole();
    this._playingT = null;    // 条目集/项目换了 → 旧播放时间不再可信，等下一次 tick 重新写入
    /* 只有载入新文件/换项目（keepView=false）才重置角色筛选；
     * 删除/改时间/改文本等重建（keepView=true）必须保持当前角色，
     * 即使这个角色刚被删到 0 条，也要留在该角色的空列表里。 */
    if (!keepView) {
      this._speaker = '';
      if (this.roleFilterSel) this.roleFilterSel.value = '__all__';
    }
    this._applyFilter(keepView ? keepTop : 0);
  }

  /* ─────────── Tab 切换(字幕 / 角色 / 设置) ─────────── */
  /** SRT 等格式没有角色概念 → 隐藏角色 Tab 与搜索框旁的角色筛选 */
  setWorkspaceSplit(active, dual = false) {
    if (!!this.workspaceSplit === active && !!this.dualWorkspace === dual) return;
    this.dualWorkspace = dual;
    this.workspaceSplit = active;
    this.setRolesEnabled(!!this._rolesEnabled);
  }

  get dualSidebar() {
    return !!(this.dualWorkspace && this.workspaceSplit && this._rolesEnabled);
  }

  get dualColumns() {
    return !!(this.dualWorkspace && this.workspaceSplit && !this._rolesEnabled);
  }

  _syncTabVisibility() {
    if (!this.panelEl) return;
    const columns = this.dualColumns;
    const entering = columns && !this.panelEl.classList.contains('is-dual-columns');
    this.panelEl.classList.toggle('is-dual-columns', columns);
    for (const btn of this._tabBtns) {
      const key = btn.dataset.tab;
      const visible = columns ? ['subs', 'settings', 'logs'].includes(key) : key === this._tab;
      this.panelEl.querySelector('#tab-' + key)?.classList.toggle('active', visible);
      btn.classList.toggle('active', !columns && visible);
      btn.disabled = columns;
    }
    this.onTabSync?.(this._tab, columns);
    if (entering) window.__onLogsTabShown?.();
  }

  setRolesEnabled(on) {
    this._rolesEnabled = !!on;
    const btn = this._tabBtns.find(b => b.dataset.tab === 'roles');
    if (btn) btn.hidden = !on || this.dualSidebar;
    this.onDualSidebar?.(this.dualSidebar);
    if (this.roleFilterSel) this.roleFilterSel.hidden = !on;
    if (this.splitBtn) this.splitBtn.hidden = !on;
    /* 并排模式只在有角色(ASS)时成立；换到 SRT/无角色稿件时收起，偏好本身保留。 */
    this._applySplit();
    if (this._splitRoles) this._renderSplitRoles();
    if ((!on || this.dualSidebar) && this._tab === 'roles') this.showTab('subs');
    else this._syncTabVisibility();
  }

  /** 同步「字幕 + 角色」并排的 DOM 状态（面板 grid 布局 + 按钮 aria/高亮）。 */
  _applySplit() {
    // 双屏时人物和备注常驻左侧，设置与日志只替换右栏。
    this._splitRoles = !!this._rolesEnabled && (this._tab === 'subs'
      ? !!(this.workspaceSplit || this._splitPref)
      : this.dualSidebar && (this._tab === 'settings' || this._tab === 'logs'));
    if (this.panelEl) this.panelEl.classList.toggle('is-split-roles', !!this._splitRoles);
    if (this.splitBtn) {
      this.splitBtn.setAttribute('aria-pressed', String(!!this._splitRoles));
      this.splitBtn.classList.toggle('active', !!this._splitRoles);
    }
    this._applySplitPane();
    /* 记住的角色栏宽度在面板还没布局好（clientWidth=0 / 隐藏）时会算错，这里等一帧再套一次。 */
    if (this._splitRoles && this._roleW > 0) {
      const applyW = () => this._applyRoleW(this._roleW);
      requestAnimationFrame(applyW);
      setTimeout(applyW, 150);
    }
  }

  /** 套用角色栏宽度：按当前面板宽夹一下（面板宽度未知时用保存值本身）。 */
  _applyRoleW(px) {
    if (!this.panelEl) return;
    const max = this.panelEl.clientWidth > 0
      ? Math.max(150, Math.round(this.panelEl.clientWidth * 0.45))
      : 600;
    const w = Math.max(108, Math.min(max, Math.round(px)));
    this._roleW = w;
    this.panelEl.style.setProperty('--split-role-w', w + 'px');
  }

  /** 并排栏的内容：人物列表 ↔ 备注列表。备注列表节点直接复用「日志 → 备注」那一份
   *  （事件委托挂在列表上，搬动不影响），切页/关并排时再放回日志页。 */
  _applySplitPane() {
    const head = document.getElementById('split-pane-head');
    const holder = document.getElementById('split-note-holder');
    const roleList = document.getElementById('role-list');
    const notes = document.getElementById('note-view');
    const empty = document.getElementById('note-empty');
    const logPane = document.getElementById('log-pane-note');
    const on = !!this._splitRoles;
    const backToLogs = () => {
      if (!logPane) return;
      const tb = logPane.querySelector('.log-toolbar');
      if (notes && notes.parentElement !== logPane) {
        if (tb && tb.nextSibling) logPane.insertBefore(notes, tb.nextSibling);
        else logPane.appendChild(notes);
      }
      if (empty && empty.parentElement !== logPane) logPane.appendChild(empty);
    };
    if (!on) {
      if (head) head.hidden = true;
      if (holder) holder.hidden = true;
      if (roleList) roleList.hidden = false;
      backToLogs();
      return;
    }
    if (head) head.hidden = false;
    const isNotes = this._splitPane === 'notes';
    if (head) head.querySelectorAll('[data-split-pane]').forEach(b => {
      b.classList.toggle('active', (b.dataset.splitPane === 'notes') === isNotes);
    });
    if (roleList) roleList.hidden = isNotes;
    if (holder) holder.hidden = !isNotes;
    if (isNotes && holder && notes) {
      holder.appendChild(notes);
      if (empty) holder.appendChild(empty);
      if (typeof window.__onNotesShown === 'function') window.__onNotesShown();
    } else {
      backToLogs();
    }
  }

  /** 小顶栏：人物 / 备注 */
  _switchSplitPane(pane) {
    this._splitPane = pane === 'notes' ? 'notes' : 'roles';
    try { localStorage.setItem('sf-editor-split-pane', this._splitPane); } catch {}
    this._applySplitPane();
    if (this._splitPane === 'notes' && typeof window.__onNotesShown === 'function') window.__onNotesShown();
    else if (this._splitRoles) this._renderSplitRoles();
  }

  /** 切换并排模式：偏好写 localStorage；开启时确保停在字幕页并渲染角色列表。 */
  toggleSplitRoles(force) {
    if (!this._rolesEnabled) return;
    const on = typeof force === 'boolean' ? force : !this._splitPref;
    this._splitPref = on;
    try { localStorage.setItem('sf-editor-split-roles', on ? '1' : '0'); } catch {}
    if (on && this._tab !== 'subs') this.showTab('subs');
    this._applySplit();
    if (this._splitRoles) this._renderSplitRoles();
  }

  /** 并排模式下的角色栏宽：拖动左边界调整、双击复位、键盘 ←/→ 16px 步进；宽度存 localStorage。 */
  _bindRoleGrip() {
    const g = this.roleGrip;
    if (!g) return;
    const panel = this.panelEl;
    const apply = (w) => {
      if (!panel) return;
      this._applyRoleW(w);
      const px = this._roleW || Math.round(w);
      try { localStorage.setItem('sf-editor-split-role-w', String(px)); } catch {}
    };
    let drag = null;
    g.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const box = document.getElementById('tab-roles');
      drag = { x0: e.clientX, w0: box ? box.getBoundingClientRect().width : 150 };
      g.classList.add('is-dragging');
      try { g.setPointerCapture(e.pointerId); } catch {}
    });
    g.addEventListener('pointermove', (e) => {
      if (!drag) return;
      apply(drag.w0 + (drag.x0 - e.clientX));   // 往左拖 = 角色栏变宽
    });
    const end = () => {
      if (!drag) return;
      drag = null;
      g.classList.remove('is-dragging');
      /* 字幕列宽度变了 → 卡片换行高度变了，标脏重测一次，滚动位置才不含错位。 */
      this._metricsDirty = true;
      this._render();
    };
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) g.addEventListener(ev, end);
    g.addEventListener('dblclick', () => {
      if (!panel) return;
      panel.style.removeProperty('--split-role-w');
      this._roleW = 0;
      try { localStorage.removeItem('sf-editor-split-role-w'); } catch {}
      this._metricsDirty = true;
      this._render();
    });
    g.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const box = document.getElementById('tab-roles');
      const w = box ? box.getBoundingClientRect().width : 150;
      apply(w + (e.key === 'ArrowLeft' ? 16 : -16));
      this._metricsDirty = true;
      this._render();
    });
    let saved = 0;
    try { saved = Number(localStorage.getItem('sf-editor-split-role-w')) || 0; } catch {}
    if (saved > 0 && panel) this._applyRoleW(saved);
  }

  showTab(name, opts = {}) {
    if (!['subs', 'roles', 'settings', 'logs', 'workload'].includes(name)) name = 'subs';
    if (name === 'roles' && this.dualSidebar) {
      this._switchSplitPane('roles');
      return;
    }
    if (name === 'roles' && !this._rolesEnabled) name = 'subs';
    const prevTab = this._tab;
    this._tab = name;
    this._applySplit();
    const bodies = { subs: 'tab-subs', roles: 'tab-roles', settings: 'tab-settings', logs: 'tab-logs' };
    /* 新建字幕必须立刻看到输入框：跳过 .tab-body 的 260ms 入场，
       否则会表现为“已经切过去了但卡住零点几秒”。 */
    const targetBody = document.getElementById(bodies[name]);
    /* 从角色/设置/日志回到字幕页时不放 260ms 面板淡入：字幕列表是工作区，
       用户改完角色切回来就要能立刻点条目（否则看起来"列表要等一下才出来"）。
       新建字幕的 opts.instant 仍走同一套直接显示。 */
    const instantReveal = !!opts.instant || (name === 'subs' && prevTab !== 'subs');
    /* 该类要一直留到下次切页：提前移除会让 .tab-body 的 260ms 动画在之后重新启动。 */
    for (const el of document.querySelectorAll('.tab-body.is-instant-reveal')) {
      if (!instantReveal || el !== targetBody) el.classList.remove('is-instant-reveal');
    }
    if (instantReveal && targetBody) targetBody.classList.add('is-instant-reveal');
    this._syncTabVisibility();
    if (this.onTabChange) this.onTabChange(name);      // 离开角色栏 → 主逻辑会清掉没用过的新角色
    if (name === 'subs') {
      this._render();
      if (this._splitRoles) this._renderSplitRoles();
      /* 其它 Tab 是隐藏的：字幕列表量不到可见高度，播放高亮虽然记在 playingItem 上，
       * 但不会滚到当前句。切回来时必须按最近播放时间强制重定位一次，否则列表停在切走前的
       * 位置、而且因为 playingItem 早已等于当前句，tick 的 setPlayingByTime 不会再做任何事
       * （用户反馈"切到字幕列表后进度不会和播放进度同步"）。 */
      if (prevTab !== 'subs' && !opts.skipSync) this.syncPlaying();
    }
    else if (name === 'roles') {
      /* 每次进入编辑器只让第一次点开角色列表播放入场；之后切回/切走都不再重播。 */
      const animate = !this._roleEnterPlayed;
      this._roleEnterPlayed = true;
      this._renderRoles(animate);
    }
    else if (name === 'settings') {
      if (this._splitRoles && prevTab !== 'subs') this._renderSplitRoles();
      const animate = !this._settingsEnterPlayed;
      this._settingsEnterPlayed = true;
      if (animate) this._animateSettings();
    }
  }

  /** 角色(说话人)列表, 由主逻辑解析后灌入; 仅在角色 Tab 可见时渲染 */
  setRoles(roles) {
    this._roles = roles || [];
    const sel = this.roleFilterSel;
    if (sel) {
      /* 当前角色即使因为刚被删到 0 条而从 computeRoles() 消失，也要保留一个
       * “（0）”选项并继续选中它；不能自动跳回「全部角色」。 */
      const cur = this._speaker || sel.value || '__all__';
      sel.innerHTML = '<option value="__all__">全部角色</option>' +
        this._roles.map(r => `<option value="${escapeHtml(r.name)}">${escapeHtml(r.name)}（${r.count}）</option>`).join('');
      if (cur !== '__all__' && ![...sel.options].some(o => o.value === cur)) {
        sel.insertAdjacentHTML('beforeend', `<option value="${escapeHtml(cur)}">${escapeHtml(cur)}（0）</option>`);
      }
      sel.value = [...sel.options].some(o => o.value === cur) ? cur : '__all__';
      if (sel.value !== cur) this._speaker = '';       // 连零条选项都不存在时（换文件）才取消筛选
    }
    if (this._tab === 'roles') this._renderRoles();
    else if (this._splitRoles) this._renderSplitRoles();
  }

  /** 并排侧栏的「人物」列表：每个编辑器会话第一次**真正看到**它时播一次逐个入场。
   *
   *  与完整角色页各自计数（`_splitRoleEnterPlayed` / `_roleEnterPlayed`）：两种视图
   *  第一次打开都会有动画，互不吞掉。侧栏切到「备注」或还没有角色时不播、也不记账，
   *  等用户切回「人物」或角色数据到达时再播。 */
  _renderSplitRoles() {
    const el = document.getElementById('role-list');
    const visible = !el || !el.hidden;
    const animate = visible && !this._splitRoleEnterPlayed && this._roles.length > 0;
    if (animate) this._splitRoleEnterPlayed = true;
    this._renderRoles(animate);
  }

  /** 按角色(说话人)筛选字幕列表 */
  setSpeakerFilter(name) {
    this._speaker = name || '';
    if (this.roleFilterSel) this.roleFilterSel.value = this._speaker || '__all__';
    this._applyFilter();
  }
  getSpeakerFilter() { return this._speaker; }

  /** 该条字幕的说话人是否匹配筛选(条目上是 '[Wemmbu]', 下拉里是 'Wemmbu', 需归一化比较) */
  _speakerMatch(it) {
    const raw = String(it.speaker || '');
    const segs = raw.match(/\[[^\]]+\]/g);
    const names = segs && segs.length ? segs.map(s => s.slice(1, -1).trim().toLowerCase()) : [raw.trim().toLowerCase()];
    return names.includes(this._speaker.toLowerCase());
  }

  /** 当前播放句的说话人（角色 Tab 的磁贴用它描边）。 */
  _activeRoleName() {
    const it = this.playingItem;
    if (!it) return '';
    const raw = String(it.speaker || '');
    const fromSpeaker = [...raw.matchAll(/\[([^\]]+)\]/g)].map(m => m[1].trim());
    const fromText = (String(it.l1 || '').match(/^\s*\[([^\]]+)\]/) || [])[1];
    const names = [...fromSpeaker, fromText].filter(Boolean).map(n => n.toLowerCase());
    return this._roles.find(r => names.includes(r.name.toLowerCase()))?.name || '';
  }
  _syncActiveRole() {
    const el = document.getElementById('role-list');
    if (!el) return;
    const active = this._activeRoleName().toLowerCase();
    el.querySelectorAll('.role-card[data-name]').forEach(card => {
      card.classList.toggle('is-speaking', !!active && card.dataset.name.toLowerCase() === active);
    });
  }
  _renderRoles(animate = false) {
    const el = document.getElementById('role-list');
    if (!el) return;
    el.classList.remove('is-role-entering');
    const activeRole = this._activeRoleName();
    const cards = this._roles.map((r, i) => {
      const c = r.color ? hexRgb(r.color) : null;
      const dot = c ? `style="background:rgb(${c.r},${c.g},${c.b})"` : 'style="background:#5b6472"';
      return `<div class="role-card${r.name === activeRole ? ' is-speaking' : ''}" style="--role-i:${i}" data-name="${escapeHtml(r.name)}" title="点击分配角色，右键重命名、改色或删除">
        <span class="role-dot" ${dot}></span>
        <span class="role-name">${escapeHtml(r.name)}</span>
        <span class="role-count">${r.count} 条</span>
        <button type="button" class="role-delete" title="删除角色" aria-label="删除角色 ${escapeHtml(r.name)}">×</button>
      </div>`;
    });
    cards.push(`<div class="role-card role-add" style="--role-i:${this._roles.length}" data-act="add" title="添加一个新角色(如 译者注)"><span class="role-add-label">添加角色</span></div>`);
    el.innerHTML = cards.join('');
    el.querySelectorAll('.role-card').forEach(card => {
      if (card.dataset.act === 'add') {
        card.addEventListener('click', () => { if (this.onAddRole) this.onAddRole(); });
        return;
      }
      card.querySelector('.role-delete').addEventListener('click', e => {
        e.stopPropagation();
        this.onDeleteRole?.(card.dataset.name);
      });
      card.addEventListener('click', () => {
        if (this.onAssignRole) this.onAssignRole(card.dataset.name);
      });
      card.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const role = this._roles.find(r => r.name === card.dataset.name);
        if (role) this._showRoleMenu(e.clientX, e.clientY, role);
      });
    });
    if (animate && cards.length) {
      /* 强制一次布局让新节点从起始态开始；结束后摘类，后续数据刷新不再重播。 */
      void el.offsetWidth;
      el.classList.add('is-role-entering');
      clearTimeout(this._roleEnterTimer);
      this._roleEnterTimer = setTimeout(() => el.classList.remove('is-role-entering'), 260 + (cards.length - 1) * 32 + 80);
    }
  }

  /** 首次打开设置页：分组卡片逐个淡入并轻微上浮。 */
  _animateSettings() {
    const list = document.querySelector('#tab-settings .settings-list');
    if (!list) return;
    const items = [...list.children].filter(el =>
      (el.classList.contains('set-group') || el.classList.contains('st-card'))
      && !el.hidden && getComputedStyle(el).display !== 'none');
    if (!items.length) return;
    list.classList.remove('is-settings-entering');
    items.forEach((el, i) => el.style.setProperty('--settings-i', i));
    void list.offsetWidth;
    list.classList.add('is-settings-entering');
    clearTimeout(this._settingsEnterTimer);
    this._settingsEnterTimer = setTimeout(() => {
      list.classList.remove('is-settings-entering');
      items.forEach(el => el.style.removeProperty('--settings-i'));
    }, 260 + (items.length - 1) * 36 + 80);
  }

  /* ─────────── 通用确认弹窗 ─────────── */
  /** title / msg / yesText / noText / onYes: 点"是"回调 */
  showConfirm(title, msg, yesText, noText, onYes) {
    const ov = document.getElementById('confirm-overlay');
    if (!ov) return;
    if (this._confirmCleanup) this._confirmCleanup();
    document.getElementById('confirm-title').textContent = t(title || '确认');
    document.getElementById('confirm-msg').textContent = t(msg || '');
    const yesBtn = document.getElementById('confirm-yes');
    const noBtn = document.getElementById('confirm-no');
    yesBtn.textContent = t(yesText || '确定');
    noBtn.textContent = t(noText || '取消');
    ov.hidden = false;
    const cleanup = () => {
      document.removeEventListener('keydown', onKey, true);
      if (this._confirmCleanup === cleanup) this._confirmCleanup = null;
    };
    const done = (ok) => {
      ov.hidden = true;
      cleanup();
      if (ok && onYes) onYes();
    };
    const onKey = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
      else if (e.key === 'Enter') { e.preventDefault(); done(true); }
    };
    this._confirmCleanup = cleanup;
    document.addEventListener('keydown', onKey, true);
    yesBtn.onclick = () => done(true);
    noBtn.onclick = () => done(false);
    setTimeout(() => yesBtn.focus(), 0);
  }

  /* ─────────── 添加角色弹窗 ─────────── */
  /** 弹窗填写名称+颜色, 确定后回调 onSubmit({name, color}) */
  showAddRoleDialog(onSubmit) {
    const ov = document.getElementById('role-new');
    const nameEl = document.getElementById('role-new-name');
    const colorWrap = document.getElementById('role-new-colors');
    const customEl = document.getElementById('role-new-color');
    if (!ov || !nameEl) return;
    if (this._addRoleCleanup) this._addRoleCleanup();
    const PALETTE = ['#e50b0b', '#ff7a45', '#ffd54a', '#4fd1a5', '#00aaff', '#8b7cf6', '#ff00d0', '#ffffff', '#c2c2c2', '#5b6472'];
    let picked = PALETTE[0];
    colorWrap.innerHTML = PALETTE.map((c, i) =>
      `<span class="rn-swatch${i === 0 ? ' active' : ''}" data-c="${c}" style="background:${c}"></span>`).join('');
    customEl.value = picked;
    nameEl.value = '';
    ov.hidden = false;
    const syncSwatches = () => {
      colorWrap.querySelectorAll('.rn-swatch').forEach(s => s.classList.toggle('active', s.dataset.c === picked));
      customEl.value = picked;
    };
    colorWrap.querySelectorAll('.rn-swatch').forEach(s => {
      s.onclick = () => { picked = s.dataset.c; syncSwatches(); };
    });
    customEl.oninput = () => { picked = customEl.value; syncSwatches(); };
    const cleanup = () => {
      document.removeEventListener('keydown', onKey, true);
      if (this._addRoleCleanup === cleanup) this._addRoleCleanup = null;
    };
    const finish = (ok) => {
      const name = (nameEl.value || '').trim();
      if (ok && !name) { nameEl.focus(); return; }     // 名称必填: 不关闭弹窗
      // 回调返回 false(如重名) → 保持弹窗打开, 让用户改名字
      if (ok && onSubmit && onSubmit({ name, color: picked }) === false) return;
      ov.hidden = true;
      cleanup();
    };
    const onKey = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
      else if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    };
    this._addRoleCleanup = cleanup;
    document.addEventListener('keydown', onKey, true);
    document.getElementById('role-new-cancel').onclick = () => finish(false);
    document.getElementById('role-new-ok').onclick = () => finish(true);
    setTimeout(() => nameEl.focus(), 0);
  }

  /* ─────────── 通用选择弹窗(重叠台词选行等) ─────────── */
  /** rows: [{label, name, color, row}]；用户选中后回调 onPick(row)，取消不回调 */
  showRowPicker(title, rows, onPick) {
    const ov = document.getElementById('pick-overlay');
    const list = document.getElementById('pick-list');
    const titleEl = document.getElementById('pick-title');
    const cancelBtn = document.getElementById('pick-cancel');
    if (!ov || !list) return;
    if (this._rowPickerCleanup) this._rowPickerCleanup();
    titleEl.textContent = title;
    list.innerHTML = rows.map((r, i) => {
      const safeColor = hexRgb(r.color) ? r.color : '';
      const tone = safeColor ? roleTone(safeColor) : null;
      const cs = tone ? ` style="color:${tone.css}"` : '';
      const dot = `<span class="pick-dot" style="background:${safeColor || '#5b6472'}"></span>`;
      return `<button type="button" class="pick-row" data-i="${i}">
        <span class="pick-text"${cs}>${escapeHtml(r.label)}</span>
        <span class="pick-meta">${dot}<span${cs}>${escapeHtml(r.name || '(无角色)')}</span></span>
      </button>`;
    }).join('');
    ov.hidden = false;
    const cleanup = () => {
      document.removeEventListener('keydown', onKey, true);
      if (this._rowPickerCleanup === cleanup) this._rowPickerCleanup = null;
    };
    const finish = (idx) => {
      ov.hidden = true;
      list.innerHTML = '';
      cleanup();
      if (idx !== null && rows[idx] && onPick) onPick(rows[idx].row);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); }
    };
    this._rowPickerCleanup = cleanup;
    document.addEventListener('keydown', onKey, true);
    list.querySelectorAll('.pick-row').forEach(btn => {
      btn.addEventListener('click', () => finish(parseInt(btn.dataset.i, 10)));
    });
    if (cancelBtn) cancelBtn.onclick = () => finish(null);
  }

  /* ─────────── 修复字幕弹窗 ─────────── */
  /** 展示该字幕检测到的问题; needConfirm=true 时让用户确认原句(预填 prefill);
   *  点「一键修复」回调 onFix(confirmedText| null) */
  showFix(no, issues, needConfirm, prefill, onFix) {
    const ov = document.getElementById('fix-overlay');
    if (!ov) return;
    if (this._fixCleanup) this._fixCleanup();
    const titleEl = document.getElementById('fix-title');
    const listEl = document.getElementById('fix-list');
    const inputWrap = document.getElementById('fix-input-wrap');
    const inputEl = document.getElementById('fix-input');
    const okBtn = document.getElementById('fix-ok');
    titleEl.textContent = `修复字幕 #${no}`;
    const labels = {
      karaokeMissing: '这句没有逐词效果，也不和其他字幕重叠，会自动补上逐词（按字母数铺满整句时长）',
      roleName: '英文行首有已核实的角色标签，修复时会移除标签并保留逐词高亮颜色',
      wordsMismatch: '英文行的逐词和文本对不上，缺词或多词',
      enOverlap: '英文行内部有重叠或重复的字幕，同一段时间里有两条英文',
      spanMismatch: '中英起止对不上，会按比例把英文逐词的时间对齐到中文行'
    };
    const keys = Object.keys(issues);
    listEl.innerHTML = keys.map(k => {
      let extra = '';
      if (k === 'wordsMismatch') extra = `（逐词 ${issues[k].have} 个 / 文本 ${issues[k].need} 词）`;
      return `<div class="fix-issue"><span class="fix-ico">🔧</span><span>${escapeHtml(labels[k] || k)}${escapeHtml(extra)}</span></div>`;
    }).join('');
    // 逐词与文本不一致 / 英文行重复 → 必须让用户确认这句话到底是什么
    if (needConfirm) {
      inputWrap.hidden = false;
      inputEl.value = prefill || '';
    } else {
      inputWrap.hidden = true;
    }
    ov.hidden = false;
    const cleanup = () => {
      document.removeEventListener('keydown', onKey, true);
      if (this._fixCleanup === cleanup) this._fixCleanup = null;
    };
    const finish = (ok) => {
      if (ok && needConfirm && !inputEl.value.trim()) {
        inputEl.focus();   // 需要确认原句, 不允许空着修复
        return;
      }
      ov.hidden = true;
      cleanup();
      if (ok) {
        const txt = needConfirm ? inputEl.value.trim() : null;
        onFix(txt);
      }
    };
    const onKey = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
      else if (e.key === 'Enter' && !needConfirm) { e.preventDefault(); finish(true); }
    };
    this._fixCleanup = cleanup;
    document.addEventListener('keydown', onKey, true);
    document.getElementById('fix-cancel').onclick = () => finish(false);
    okBtn.onclick = () => finish(true);
    if (needConfirm) setTimeout(() => inputEl.focus(), 0);
    else setTimeout(() => okBtn.focus(), 0);
  }

  /* ─────────── 字幕卡片右键菜单(目前只有删除) ─────────── */
  _bindCardMenu() {
    this.cardMenu = document.getElementById('card-menu');
    if (this.cardMenu) {
      this.cardMenu.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-act]');
        if (!btn) return;
        const item = this._cardMenuItem;
        this._hideCardMenu();
        if (btn.dataset.act === 'delete' && item && this.onDeleteCard) this.onDeleteCard(item);
        else if (btn.dataset.act === 'fix' && item && this.onFixCard) this.onFixCard(item);
        else if (btn.dataset.act === 'retranslate' && item && this.onRetranslateCard) this.onRetranslateCard(item);
        else if (btn.dataset.act === 'realign' && item && this.onRealignCard) this.onRealignCard(item);
        else if (btn.dataset.act === 'position' && item) this.onPosition?.(item.ref);
        else if (btn.dataset.act === 'word-continuity' && item && this.onWordContinuity) this.onWordContinuity(item.ref);
      });
    }
    this.listEl.addEventListener('contextmenu', (e) => {
      const card = e.target.closest('.cue-card');
      if (!card) return;
      if (this.editorEl && this.editorEl.contains(e.target)) return;
      e.preventDefault();
      const item = this.filtered[+card.dataset.idx];
      if (!item) return;
      if (this.onSelect) this.onSelect(item);
      this._showCardMenu(e.clientX, e.clientY, item);
    });
    this.listEl.addEventListener('scroll', () => this._hideCardMenu());
    document.addEventListener('pointerdown', (e) => {
      if (this.cardMenu && !this.cardMenu.hidden && !this.cardMenu.contains(e.target)) this._hideCardMenu();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') this._hideCardMenu(); });
  }
  _showCardMenu(cx, cy, item) {
    if (!this.cardMenu) return;
    this._cardMenuItem = item;
    const continuity = this.cardMenu.querySelector('[data-act="word-continuity"]');
    if (continuity) continuity.disabled = !(item.ref && item.ref.en && item.ref.en.words.length > 1);
    this.cardMenu.hidden = false;
    const w = this.cardMenu.offsetWidth, h = this.cardMenu.offsetHeight;
    const left = Math.max(4, Math.min(cx, window.innerWidth - w - 6));
    const top = Math.max(4, Math.min(cy, window.innerHeight - h - 6));
    this.cardMenu.style.left = left + 'px';
    this.cardMenu.style.top = top + 'px';
    popOrigin(this.cardMenu, cx, cy, left, top);   // 从右键落点"长出来"
  }
  _hideCardMenu() {
    if (this.cardMenu && !this.cardMenu.hidden) this.cardMenu.hidden = true;
    this._cardMenuItem = null;
  }

  /** 整轨形态切换那一项的文案是**动态**的（当前是颜色形态就写"切换为 \k 卡拉OK", 反之写"切回颜色高亮"）。
   *  只改内层 span 的文本节点：图标是 afterbegin 插进来的 SVG, 直接 textContent 会把图标一起抹掉。 */
  _refreshKStyleLabel(menu) {
    const span = menu && menu.querySelector('[data-kstyle-label]');
    if (span && this.kStyleLabel) span.textContent = this.kStyleLabel();
  }

  /* ─────────── 角色右键菜单 / 重命名 / 换色 ─────────── */
  _bindRoleMenu() {
    this.roleMenu = document.getElementById('role-menu');
    this.renameBox = document.getElementById('role-rename');
    this.renameInput = document.getElementById('role-rename-input');
    this.colorInput = document.getElementById('role-color-input');

    if (this.roleMenu) {
      this.roleMenu.addEventListener('click', (e) => {
        const item = e.target.closest('[data-act]');
        if (!item) return;
        const role = this._menuRole;
        const act = item.dataset.act;
        const pos = { x: this._menuPos.x, y: this._menuPos.y };
        this._hideRoleMenu();
        if (!role) return;
        if (act === 'delete-role') this.onDeleteRole?.(role.name);
        else if (act === 'rename') this._showRenameBox(role, pos.x, pos.y);
        else if (act === 'recolor') this._openColorPicker(role, { x: e.clientX, y: e.clientY });
      });
    }
    if (this.renameBox) {
      const okBtn = document.getElementById('role-rename-ok');
      const commit = () => {
        const role = this._renameRole;
        const name = (this.renameInput.value || '').trim();
        this._hideRenameBox();
        if (role && name && name !== role.name && this.onRenameRole) this.onRenameRole(role.name, name);
      };
      if (okBtn) okBtn.addEventListener('click', commit);
      this.renameInput.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') { e.preventDefault(); commit(); }
        else if (e.key === 'Escape') { e.preventDefault(); this._hideRenameBox(); }
      });
    }
    if (this.colorInput) {
      this.colorInput.addEventListener('change', () => {
        const role = this._colorRole;
        this._colorRole = null;
        if (role && this.onRecolorRole) this.onRecolorRole(role.name, this.colorInput.value);
      });
    }
    // 点菜单/浮层以外的地方 → 收起
    document.addEventListener('pointerdown', (e) => {
      if (this.roleMenu && !this.roleMenu.hidden && !this.roleMenu.contains(e.target)) this._hideRoleMenu();
      if (this.renameBox && !this.renameBox.hidden && !this.renameBox.contains(e.target)) this._hideRenameBox();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') this._hideRoleMenu(); });
  }

  _showRoleMenu(cx, cy, role) {
    if (!this.roleMenu) return;
    this._menuRole = role;
    this._menuPos = { x: cx, y: cy };
    this.roleMenu.hidden = false;
    const w = this.roleMenu.offsetWidth, h = this.roleMenu.offsetHeight;
    const left = Math.max(4, Math.min(cx, window.innerWidth - w - 6));
    const top = Math.max(4, Math.min(cy, window.innerHeight - h - 6));
    this.roleMenu.style.left = left + 'px';
    this.roleMenu.style.top = top + 'px';
    popOrigin(this.roleMenu, cx, cy, left, top);   // 从右键落点"长出来"
  }
  _hideRoleMenu() {
    if (this.roleMenu && !this.roleMenu.hidden) this.roleMenu.hidden = true;
    this._menuRole = null;
  }

  _showRenameBox(role, x, y) {
    if (!this.renameBox) return;
    this._renameRole = role;
    this.renameBox.hidden = false;
    const w = this.renameBox.offsetWidth, h = this.renameBox.offsetHeight;
    this.renameBox.style.left = Math.max(4, Math.min(x, window.innerWidth - w - 6)) + 'px';
    this.renameBox.style.top = Math.max(4, Math.min(y, window.innerHeight - h - 6)) + 'px';
    this.renameInput.value = role.name;
    setTimeout(() => { this.renameInput.focus(); this.renameInput.select(); }, 0);
  }
  _hideRenameBox() {
    if (this.renameBox && !this.renameBox.hidden) this.renameBox.hidden = true;
    this._renameRole = null;
  }

  _openColorPicker(role, point = null) {
    if (!this.colorInput) return;
    this._colorRole = role;
    this.colorInput.value = role.color || '#ff7a45';
    if (window.SSColorPicker?.open) window.SSColorPicker.open(this.colorInput, point);
    else this.colorInput.click();
  }

  _matchMode(it) {
    if (this._badOnly && !it.bad) return false;
    if (this._lowOnly && !(it.confidence && it.confidence.low)) return false;
    // 异常行按类别筛（可多选，命中**任一**选中类别即通过）
    if (this._badCats && this._badCats.size) {
      const cats = it.badCats || [];
      if (!cats.some(c => this._badCats.has(c))) return false;
    }
    if (this._speaker && !this._speakerMatch(it)) return false;
    if (this._mode === 'first') return !!it.l1;
    if (this._mode === 'second') return !!it.l2;
    return true;
  }

  _cancelMeasureQueue() {
    if (this._measureTimer) { clearTimeout(this._measureTimer); this._measureTimer = 0; }
    this._measureQueue = null;
    if (this._measurePending) this._measurePending.clear();
  }

  /** 重算过滤结果; restoreTop 为重建后要恢复的滚动位置(默认回到顶部) */
  _applyFilter(restoreTop = 0) {
    this._cancelMeasureQueue();
    const q = this._filterText;
    this.filtered = this.items.filter(it => {
      if (!this._matchMode(it)) return false;
      if (!q) return true;
      return ((it.l1 || '').toLowerCase().includes(q)) || ((it.l2 || '').toLowerCase().includes(q));
    });
    const maxEnd = new Float64Array(this.filtered.length);
    let mEnd = -Infinity;
    for (let i = 0; i < this.filtered.length; i++) {
      const e = Number(this.filtered[i].end) || 0;
      if (e > mEnd) mEnd = e;
      maxEnd[i] = mEnd;
    }
    this._filteredMaxEnd = maxEnd;
    // 条数提示已按需求移除(工具栏不再显示 "17 / 658 条")
    this._metricsDirty = true;      // 条目集变了 → 位置表作废
    this.listEl.scrollTop = restoreTop;
    this._render();
  }

  /* ─────────── 卡片 HTML ─────────── */

  /** 单张卡片的 HTML。idx 必须是 **filtered 里的绝对下标** —— 点击/右键菜单都按它回查条目。 */
  _cardHtml(it, i) {
    const showFirst = this._mode !== 'second';
    const showSecond = this._mode !== 'first';
    const cls = ['cue-card'];
    if (it === this.selected) cls.push('selected');
    if (it === this.playingItem) cls.push('playing');
    if (it === this.editItem) cls.push('editing');

    const roleColor = /^#[0-9a-f]{6}$/i.test(String(it.color || '')) ? it.color : '';
    const speakerRaw = String(it.speaker || '').trim();
    const roleFromSpeaker = (speakerRaw.match(/\[([^\]]+)\]/) || [])[1] || speakerRaw.replace(/^\[|\]$/g, '').trim();
    const roleFromText = (String(it.l1 || '').match(/^\s*\[([^\]]+)\]/) || [])[1] || '';
    const roleName = roleFromSpeaker || roleFromText;
    const l1Text = cardDisplayL1(it.l1);
    const styleText = [showFirst ? it.badge1 : '', showSecond ? it.badge2 : ''].filter(Boolean).join(' · ');

    // 置信度徽标留在左侧时间列；「↻ 重识别」与「已校对」标签放到卡片底部左下角（见 .cc-foot）。
    const cf = it.confidence;
    const leftBits = [];
    const footBits = [];
    if (cf && typeof cf.score === 'number') {
      const pct = Math.round(cf.score * 100);
      const tip = `ASR 置信度 ${pct}%` + (cf.worstWord != null ? `；最可疑的是第 ${cf.worstWord + 1} 个词` : '')
        + (cf.low ? '。建议复核这一句' : '');
      leftBits.push(cf.low
        ? `<span class="cc-chip chip-conf-low" title="${escapeHtml(tip)}">◔ ${pct}%</span>`
        : `<span class="cc-chip chip-conf" title="${escapeHtml(tip)}">${pct}%</span>`);
    }
    if (Number.isFinite(it.start) && Number.isFinite(it.end) && it.end > it.start) {
      footBits.push(`<button type="button" class="cc-chip cc-rerecog" data-act="rerecog"`
        + ` title="重新识别这一句（切出该句音频 → ASR → 翻译 → 写回）" aria-label="重新识别">↻</button>`);
    }
    /* 「已校对」标签（左下角）：亮起 = 全片逐词重校对跳过这一条；编辑过的行默认亮起。 */
    footBits.push(`<button type="button" class="cc-chip cc-skip${it.realignSkip ? ' is-on' : ''}" data-act="skip"`
      + ` title="${it.realignSkip
        ? '已编辑过：全片逐词重校对会跳过这一条（点击恢复参与）'
        : '全片逐词重校对会重算这一条的逐词时间（点击标记为已校对、跳过）'}"
      >${it.realignSkip ? '✓ 已校对' : '逐词校对'}</button>`);
    const leftStack = leftBits.length ? `<div class="cc-left-stack">${leftBits.join('')}</div>` : '';
    const foot = footBits.length ? `<div class="cc-foot">${footBits.join('')}</div>` : '';

    const head = `<div class="cc-head">
      ${roleName ? `<span class="cc-role" title="${escapeHtml(roleName)}"><i class="cc-role-dot"></i>${escapeHtml(roleName)}</span>` : ''}
      ${styleText ? `<span class="cc-style">${escapeHtml(styleText)}</span>` : ''}
      ${it.bad ? `<span class="cc-warn" title="异常行：${escapeHtml(it.badReason || '')}" aria-label="异常行"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3 2.8 20h18.4L12 3Z"/><path d="M12 9v5M12 17.5v.1"/></svg></span>` : ''}
      <span class="cc-playing"><i></i>播放中</span>
    </div>`;
    // 新建但还没输入的字幕 → 显示占位提示(用户不输入就离开则这条会被撤销)
    const l1 = showFirst && l1Text ? `<div class="cc-l1">${escapeHtml(l1Text)}</div>`
      : (showFirst && it.isNew ? `<div class="cc-l1 cc-ph1">（输入中文）</div>` : '');
    const l2 = showSecond && it.l2 ? `<div class="cc-l2">${escapeHtml(it.l2)}</div>`
      : (showSecond && it.isNew ? `<div class="cc-l2 cc-ph2">（输入英文）</div>` : '');
    return `<div class="${cls.join(' ')}" data-idx="${i}"${roleColor ? ` style="--role:${roleColor}"` : ''}>
      <div class="cc-times">
        <div class="cc-t" title="开始"><b>${fmtTime(it.start)}</b></div>
        <div class="cc-t" title="结束"><b>${fmtTime(it.end)}</b></div>
        <div class="cc-t" title="时长"><b>${(it.end - it.start).toFixed(3)}s</b></div>
        <div class="cc-times-rule" aria-hidden="true"></div>
        ${foot}
        ${leftStack}
      </div>
      <div class="cc-body">
        ${head}
        ${l1}${l2}
      </div>
    </div>`;
  }

  /** 设置「异常行类别」筛选。传空数组/Set 清空（= 不按类别筛）。
   *  与「只看低置信度」是**并列**条件，两者可同时生效（交集）。 */
  setBadCats(keys) {
    this._badCats = new Set(keys || []);
    this._applyFilter();
  }

  /** 当前按类别筛了哪些（空 Set = 没筛）。 */
  get badCats() { return this._badCats || new Set(); }

  /** 只显示低置信度行（校对时快速定位可疑句）。传 false 恢复显示全部。 */
  setLowOnly(on) {
    this._lowOnly = !!on;
    if (this.lowBtn) this.lowBtn.classList.toggle('active', this._lowOnly);
    this._applyFilter();
  }

  /** 影响卡片高度的全部因素(显示模式 + 两行文本 + 徽标/异常行 + 新建占位) → 高度缓存键 */
  _hKey(it) {
    const showFirst = this._mode !== 'second';
    const showSecond = this._mode !== 'first';
    return this._mode + '\u0001' +
      (showFirst ? (it.l1 || '') : '') + '\u0001' +
      (showSecond ? (it.l2 || '') : '') + '\u0001' +
      (it.speaker || '') + '\u0001' +
      (it.badge1 || '') + '\u0001' + (showSecond ? (it.badge2 || '') : '') + '\u0001' +
      (it.bad ? (it.badReason || '1') : '') + '\u0001' +
      (showFirst && it.isNew && !it.l1 ? '1' : '') + (showSecond && it.isNew && !it.l2 ? '1' : '');
  }

  /**
   * 用**隐藏测量容器**量出若干条目的真实行高。
   * 容器宽度取 spacer 的 clientWidth, 与真实列表同宽 → 换行位置一致, 量出的高度才准。
   * 只为缓存里没有的条目量(删除一条时通常只有 0~2 条要量), 所以日常操作不会触发全量测量。
   *
   * 高度必须取 getBoundingClientRect() 的**小数**值: 卡片真实高度是小数(line-height 1.3 等),
   * 而 offsetHeight 会四舍五入成整数, 5000 条累积下来会漂 30px 以上(位置表整体偏小)。
   */
  _measure(items, keys) {
    const w = this._hW;
    if (!w) return;
    const box = document.createElement('div');
    box.className = 'cue-measure';
    box.style.width = w + 'px';
    box.innerHTML = items.map((it) => this._cardHtml(it, 0)).join('');
    document.body.appendChild(box);
    void box.offsetHeight;                 // 逼一次布局; 之后逐个子元素读高不会再触发重排
    const kids = box.children;
    for (let i = 0; i < items.length; i++) {
      const el = kids[i];
      if (!el) continue;
      if (this._gap == null) this._gap = parseFloat(getComputedStyle(el).marginBottom) || 0;
      this._h.set(keys[i], el.getBoundingClientRect().height + this._gap);
    }
    box.remove();
  }

  /** 离开稿件时释放未测条目，保留已量好的缓存。重开时按新列表重新排队。 */
  cancelPendingMeasurements() {
    clearTimeout(this._measureTimer);
    this._measureTimer = 0;
    this._measureQueue = null;
    this._measurePending?.clear();
    this._metricsDirty = true;
  }

  /** 把还差的高度测量分帧做完：每片 MEASURE_ASYNC_CHUNK 张，片间 setTimeout(0) 让出主线程。
   *  期间位置表用 EST_H 估值；全部量完后重建一次位置表，并把滚动位置锚回同一条目，
   *  避免"打开大稿件卡 2 秒"以及量完后列表跳动。 */
  _queueMeasure(items, keys) {
    const pending = this._measurePending || (this._measurePending = new Set());
    for (const k of keys) pending.add(k);
    const q = this._measureQueue;
    if (q) { q.items.push(...items); q.keys.push(...keys); return; }
    this._measureQueue = { items: items.slice(), keys: keys.slice() };
    const width = this._hW;
    const mode = this._mode;
    const run = () => {
      const queue = this._measureQueue;
      if (!queue) return;
      if (globalThis.location?.hash === '#/home') return this.cancelPendingMeasurements();
      /* 测量期间面板宽度或显示模式变了 → 已排队测量作废，交给下一次 _rebuildMetrics 重来。 */
      if (this._hW !== width || this._mode !== mode) {
        for (const k of queue.keys) pending.delete(k);
        this._measureQueue = null;
        this._measureTimer = 0;
        this._metricsDirty = true;
        if (typeof this._render === 'function') this._render();
        return;
      }
      const chunkItems = queue.items.splice(0, MEASURE_ASYNC_CHUNK);
      const chunkKeys = queue.keys.splice(0, MEASURE_ASYNC_CHUNK);
      if (chunkItems.length) this._measure(chunkItems, chunkKeys);
      for (const k of chunkKeys) pending.delete(k);
      if (queue.items.length) { this._measureTimer = setTimeout(run, 0); return; }
      this._measureQueue = null;
      this._measureTimer = 0;
      /* 补测完成：重建位置表。滚动锚点按**当前**视口顶部条目算，量完高度变小/变大时
         仍停在同一句上（否则 4755 行项目会因累计高度差跳几十行）。 */
      const anchor = this._scrollAnchor();
      this._metricsDirty = true;
      if (typeof this._render === 'function') {
        this._render();
        this._restoreScrollAnchor(anchor);
      }
    };
    this._measureTimer = setTimeout(run, 16);
  }

  /** 当前视口顶部条目 + 行内偏移（补测前后保持阅读位置）。 */
  _scrollAnchor() {
    const n = this.filtered.length, offs = this._offsets;
    if (!n || !offs || offs.length < n + 1) return null;
    const st = this.listEl.scrollTop;
    let lo = 0, hi = n;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (offs[m + 1] > st) hi = m; else lo = m + 1;
    }
    const i = Math.max(0, Math.min(n - 1, lo));
    return { i, delta: Math.max(0, st - offs[i]) };
  }

  _restoreScrollAnchor(anchor) {
    const offs = this._offsets;
    if (!anchor || !offs || offs.length < 2) return;
    const i = Math.max(0, Math.min(anchor.i, offs.length - 2));
    const top = offs[i] + anchor.delta;
    if (Number.isFinite(top)) this.listEl.scrollTop = Math.max(0, top);
  }

  /** 重建高度缓存 + 位置表(前缀和)。只在 _metricsDirty 或条目数变化时调用, 滚动时不走这里。 */
  _rebuildMetrics(n) {
    const spacer = this.spacerEl, listEl = this.listEl;
    // 测量宽度必须等于"列表撑起来之后"的实际宽度: 列表出现纵向滚动条时内容区会窄十几像素,
    // 若首次测量发生在滚动条出现之前, 量到的高度对应的是错误宽度 → 下一次重建就会把整张
    // 高度表作废重测(删除一条也要重测 5000 条的根因)。所以先按估值把 spacer 撑起来,
    // 逼一次布局让滚动条就位, 再取宽度。
    if (n * EST_H > listEl.clientHeight) {
      spacer.style.height = (n * EST_H) + 'px';
      void spacer.offsetHeight;
    }
    const w = spacer.clientWidth || listEl.clientWidth || 0;
    /* 面板隐藏（角色/设置/日志页）时 clientWidth 是 0，**不能**把 0 当成新的测量宽度记住：
     * 否则任何在隐藏页里发生的条目重建（改角色、改文本…）都会清空整张高度缓存，
     * 切回字幕页时再按真实宽度重测所有卡片 —— 实测 1200 行约 500ms，表现就是
     * 「点完人物立刻点字幕列表会卡一下」。宽度为 0 时保留原缓存与 _metricsDirty，
     * 等列表可见、拿到真实宽度后再校正（宽度真的变了才清）。 */
    if (w && this._hW !== w) { this._cancelMeasureQueue(); this._h.clear(); this._hW = w; }   // 面板宽度变了 → 换行变了 → 高度作废
    if (this._h.size > 200000) this._h.clear();                // 极端长会话积累的旧指纹, 兜底清一次(阈值要够大, 否则大稿件每次操作都被清表重测)

    const keys = new Array(n);
    const missItems = [], missKeys = [];
    const seen = new Set();
    const pending = this._measurePending || (this._measurePending = new Set());
    for (let i = 0; i < n; i++) {
      const k = this._hKey(this.filtered[i]);
      keys[i] = k;
      // 按指纹去重: 同一种内容(文本/徽标完全一样)只需要量一张卡, 重复的卡片高度必然相同
      if (!this._h.has(k) && !seen.has(k) && !pending.has(k)) { seen.add(k); missItems.push(this.filtered[i]); missKeys.push(k); }
    }
    if (missItems.length && w) {
      /* 大稿件首屏要量几千张唯一卡片。一次 innerHTML + 强制布局实测 2.2s 主线程卡死
       * （4,755 行项目打开时整个界面冻住），所以先同步量够首屏的一小批，其余分帧补测：
       * 补测期间用 EST_H 估值撑高度，量完再重建位置表并把滚动锚回同一条目。 */
      // 首次展开长稿件仅同步量一屏及少量缓冲，剩余卡片沿用可取消的补测队列。
      const firstScreen = Math.ceil(listEl.clientHeight / EST_H) + 6;
      const limit = n > 1000 ? Math.min(MEASURE_SYNC_MAX, Math.max(16, firstScreen)) : MEASURE_SYNC_MAX;
      const syncCount = Math.min(missItems.length, limit);
      this._measure(missItems.slice(0, syncCount), missKeys.slice(0, syncCount));
      if (missItems.length > syncCount) {
        this._queueMeasure(missItems.slice(syncCount), missKeys.slice(syncCount));
      }
    }

    const gap = this._gap != null ? this._gap : 0;
    const offs = new Float64Array(n + 1);
    let acc = 0;
    for (let i = 0; i < n; i++) {
      offs[i] = acc;
      const h = this._h.get(keys[i]);
      acc += h != null ? h : EST_H;
    }
    // 最后一条的卡片间距不计入总高 —— 否则列表底部会多出一条 6px 的空档
    offs[n] = Math.max(0, acc - gap);
    this._offsets = offs;
    this._totalH = offs[n];
    // 面板隐藏(宽 0)时量不准 → 保持 dirty, 等可见后再算一遍
    this._metricsDirty = !w;
  }

  /**
   * 由可见区间算出要渲染的窗口 [start, end)。
   *
   * 可见区间用**矩形求交**算: spacer ∩ list 的裁剪区 ∩ 视口, 再换算成 spacer 内部坐标。
   * 这样两种布局共用一套公式:
   *   · 桌面布局 —— #cue-list 受高度约束, 列表自己滚(scrollTop 变化);
   *   · 窄屏堆叠布局 —— #cue-list 跟着内容撑高, 整页滚(window 滚动)。
   * 只按 listEl.scrollTop 算的话, 窄屏下 clientHeight 等于内容高, 窗口会退化成"全部渲染"。
   */
  _window(n) {
    const offs = this._offsets;
    const total = this._totalH;
    const sr = this.spacerEl.getBoundingClientRect();
    const lr = this.listEl.getBoundingClientRect();
    const topPx = Math.max(sr.top, lr.top, 0);
    const botPx = Math.min(sr.bottom, lr.bottom, window.innerHeight || 0);
    let visTop = Math.max(0, topPx - sr.top);
    let visBot = Math.min(total, botPx - sr.top);
    if (!(visBot > visTop)) {
      // 面板隐藏 / 尺寸为 0 等情形量不到可见区 → 退回按 scrollTop 取顶部一小段, 保证有内容
      visTop = Math.max(0, this.listEl.scrollTop);
      visBot = Math.min(total, visTop + EST_H * 8);
    }
    // 二分: 第一个 offs[i+1] > visTop 的下标
    let lo = 0, hi = n;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (offs[m + 1] > visTop) hi = m; else lo = m + 1;
    }
    const start = Math.max(0, lo - OVERSCAN);
    let i = lo;
    while (i < n && offs[i] < visBot) i++;
    let end = Math.min(n, i + OVERSCAN);
    if (end <= start) end = Math.min(n, start + 1);
    return { start, end };
  }

  /** filtered 绝对下标 → 窗口内的卡片元素(不在窗口里返回 null) */
  _cardElAt(idx) {
    if (idx < this._winStart || idx >= this._winEnd) return null;
    const el = this.spacerEl.children[idx - this._winStart + 1];   // 第 0 个孩子是顶部占位
    return (el && el.classList.contains('cue-card')) ? el : null;
  }

  /** 条目的真实顶部/高度(来自位置表, 卡片没渲染时也准) */
  _cardTop(idx) {
    return (this._offsets && idx >= 0 && idx + 1 < this._offsets.length) ? this._offsets[idx] : 0;
  }
  _cardH(idx) {
    return (this._offsets && idx >= 0 && idx + 1 < this._offsets.length)
      ? (this._offsets[idx + 1] - this._offsets[idx]) : EST_H;
  }

  /**
   * 渲染**可视窗口**(约 10~30 张卡), 而不是全部条目。
   * 位置靠顶部占位块撑出来: 占位高 = 窗口首条的偏移 → 卡片落在正确的滚动位置上,
   * 且卡片自身的 offsetTop 仍等于它在列表里的绝对偏移(选中/编辑定位逻辑因此不用改)。
   */
  _render() {
    if (globalThis.location?.hash === '#/home') return;
    const spacer = this.spacerEl;
    const n = this.filtered.length;
    if (!n) {
      spacer.innerHTML = '';
      spacer.style.height = '';
      this._offsets = null;
      this._totalH = 0;
      this._winStart = this._winEnd = 0;
      this._lastWindow = [];
      this._lastCount = 0;      // 清空后重新灌入（换稿件）也要算"变多"，入场动画照播
      return;
    }
    if (this._metricsDirty || !this._offsets || this._offsets.length !== n + 1) this._rebuildMetrics(n);
    // 先把撑高定下来再算可见区: 首帧/内容变化后 spacer 的高度可能还是旧值(甚至 0),
    // 那时它的矩形底部等于顶部, 可见区求交会得到空区间而退回兜底窗口。
    spacer.style.height = this._totalH + 'px';
    const win = this._window(n);
    this._winStart = win.start;
    this._winEnd = win.end;
    let html = `<div class="cue-pad" style="height:${this._offsets[win.start]}px"></div>`;
    const winIdx = [];
    for (let i = win.start; i < win.end; i++) { winIdx.push(i); html += this._cardHtml(this.filtered[i], i); }
    spacer.innerHTML = html;     // 撑出完整滚动条的高度已在上面设好
    /* 只把“本次新进入窗口”的条目交给入场动画；滚动时重叠窗口不重播。 */
    const previous = this._lastWindow || [];
    const previousSet = new Set(previous);
    const added = winIdx.filter(i => !previousSet.has(i));
    /* 换窗口也会产生 "新增"（滚到新位置那批全是新的），但那不是"新加了字幕行"。
     * 播放入场动画只应发生在条目总数变多时：否则拖进度条把列表跟着滚一下，整屏卡片
     * 就会重播一次淡入 —— 视觉上是闪，代价是一次强制回流（实测单次 100ms+）。 */
    const grew = this.filtered.length > (this._lastCount || 0);
    this._lastCount = this.filtered.length;
    this._lastWindow = winIdx;
    this.listEl.dispatchEvent(new CustomEvent('sf-cue-rendered', { detail: { start: win.start, end: win.end, added, grew } }));
  }

  refreshItem() { this._metricsDirty = true; this._render(); }


  /** 按播放时间定位到对应条目: 二分找 start<=t<end 的 item, 仅在**完全不可见**时滚到视野 */
  selectByTime(t) {
    const arr = this.filtered && this.filtered.length ? this.filtered : this.items;
    if (!arr || !arr.length) return;
    const maxEnd = arr === this.filtered ? this._filteredMaxEnd : null;
    const idx = bisectStart(arr, t);
    for (let k = idx; k >= 0; k--) {
      if (maxEnd && maxEnd[k] <= t) break;
      const it = arr[k];
      if (t >= it.start && t < it.end) { this.select(it, 'keep'); return; }
    }
  }

  /**
   * 选中条目.
   * scroll=true  — 未完全可见时滚到视野中部;
   * scroll=false — 完全不滚动;
   * scroll='keep'— 仅在**完全不可见**时才滚(重建后恢复选中用, 保持阅读位置稳定)。
   */
  select(item, scroll = true) {
    const prev = this.selected;
    this.selected = item;
    // 轻量高亮: 只切 class, 不全量重建(虚拟滚动后重建虽便宜, 但切 class 更稳, 不会打断点击)
    if (prev && prev !== item) {
      const pe = this._cardElAt(this.filtered.indexOf(prev));
      if (pe) pe.classList.remove('selected');
    }
    if (item) {
      const idx = this.filtered.indexOf(item);
      if (idx >= 0) {
        const el = this._cardElAt(idx);
        if (el) el.classList.add('selected');
        if (scroll) {
          const top = this._cardTop(idx), h = this._cardH(idx);
          const st = this.listEl.scrollTop, vh = this.listEl.clientHeight;
          const need = scroll === 'keep'
            ? (top + h <= st || top >= st + vh)
            : (top < st || top > st + vh);
          if (need) {
            this._progScroll = true;
            this.listEl.scrollTop = Math.max(0, top + h / 2 - vh / 2);
            this._render();     // 窗口外的卡片不在 DOM 里 → 滚动后必须重算窗口
          }
        }
      }
    }
  }

  /** 播放高亮: 由主循环以当前时间驱动。
   *  force=true 用于「从别的 Tab 切回字幕页」：即使 playingItem 没变也要重新滚动/落位。 */
  setPlayingByTime(t, force = false) {
    this._playingT = t;
    if (!this.items.length) return;
    const arr = this.filtered;
    const maxEnd = this._filteredMaxEnd;
    let found = null;
    const i = bisectStart(arr, t);
    for (let k = i; k >= 0; k--) {
      if (maxEnd && maxEnd[k] <= t) break;
      if (arr[k].start <= t && arr[k].end > t) { found = arr[k]; break; }
    }
    if (found === this.playingItem && !force) return;
    const prevPlaying = this.playingItem;
    this.playingItem = found;
    this._syncActiveRole();
    /* 字幕页隐藏时列表高度为 0：这里如果继续走滚动逻辑，会把 scrollTop 重置成 0，
     * 切回来就停在稿子开头。隐藏期间只记录 playingItem，位置留给 showTab → syncPlaying。 */
    if ((!this.dualColumns && this._tab !== 'subs') || !this.listEl.clientHeight) return;
    // 轻量高亮: 只切 class
    const pe = this._cardElAt(prevPlaying ? this.filtered.indexOf(prevPlaying) : -1);
    if (pe) pe.classList.remove('playing');
    if (found) {
      const idx = this.filtered.indexOf(found);
      if (idx >= 0) {
        const el = this._cardElAt(idx);
        if (el) el.classList.add('playing');
        // 正常跟随受 followPlayback 开关与"用户刚手动滚动"保护；切回字幕页的强制同步不受5秒保护影响。
        const canFollow = this.followPlayback !== false;
        if (canFollow && (force || performance.now() - (this._userScrollAt || 0) > 5000)) {
          const top = this._cardTop(idx), h = this._cardH(idx);
          const st = this.listEl.scrollTop, vh = this.listEl.clientHeight;
          if (top < st || top > st + vh - h) {
            this._progScroll = true;
            this.listEl.classList.add('follow-focus');
            clearTimeout(this._followFocusTimer);
            this._followFocusTimer = setTimeout(() => this.listEl.classList.remove('follow-focus'), 900);
            this.listEl.scrollTop = Math.max(0, top + h / 2 - vh / 2);
            this._render();
          }
        }
      }
    }
  }

  /** 切回字幕页时强制按最近播放时间重定位高亮与滚动（不依赖 timeupdate 时机）。 */
  syncPlaying() {
    if (this._playingT == null) return;
    this.setPlayingByTime(this._playingT, true);
  }

  /* ─────────── 行内编辑 ─────────── */

  /** 单击文字条 → 在卡片文本位置原位编辑(中英双行)。
   *  caretAt/cardText: 点击处在**卡片那一行**文本里的字符偏移与当时的行文本，
   *  用来把光标摆到鼠标点的位置（行尾是旧行为）。 */
  startEdit(item, focusLine = 0, caretAt = -1, cardText = '') {
    if (this.editItem === item) {          // 已在编辑同一条 → 仅切换焦点行
      if (this.editorEl) this._focusLine(focusLine === 2 ? 2 : 1);
      return;
    }
    if (this.editItem) this.commitEdit();
    const idx = this.filtered.indexOf(item);
    if (idx === -1) return;

    /* 从模型重取一次正文。旧的 item.l1/l2 只是建列表时的快照；同一条经历预览、
     * 自动保存或换编辑行后可能已经过期。编辑框拿过期英文开局，时间轴拖动时又会被
     * 全局 commitEdit 写回，正是“画面是 walk up there、列表却变 We can't”的成因。 */
    const source = (typeof this.readEditText === 'function') ? this.readEditText(item) : null;
    const editL1 = source && typeof source.l1 === 'string' ? source.l1 : (item.l1 || '');
    const editL2 = source && typeof source.l2 === 'string' ? source.l2 : (item.l2 || '');
    if (source) {
      item.l1 = editL1;
      item.l2 = editL2;
      item.textRaw = editL1 + '\n' + editL2;   // commitEdit 的“未改动”判定要用同一份基线
    }

    this.editItem = item;
    // 正在把编辑转移到这一条(或刚开): 随后到达的 pointerdown/focusout 是**同一轮点击**的
    // 后续阶段, 不能当成"点了别处"再提交一次 —— 否则刚开好的编辑框会被立刻收掉。
    this._focusMovesAt = performance.now();
    // 虚拟滚动: 目标不在当前窗口里(程序化调用编辑) → 先滚到它附近, 否则拿不到卡片位置
    if (!this._cardElAt(idx)) {
      const vh = this.listEl.clientHeight;
      this._progScroll = true;
      this.listEl.scrollTop = Math.max(0, this._cardTop(idx) + this._cardH(idx) / 2 - vh / 2);
    }
    this._render();   // 先渲染, 编辑器才能贴到对应卡片的位置
    const div = document.createElement('div');
    this._editGen = (this._editGen || 0) + 1;      // 新编辑代次: 旧代次的延后收尾会自行作废
    const myGen = this._editGen;                   // 本编辑框自己的代次(focusout 里用它判别归属)
    div.className = 'inline-editor';
    // 位置取位置表(卡片没渲染时也准), 与 cardEl.offsetTop 等价(占位块已把偏移撑出来)
    const cardEl = this._cardElAt(idx);
    div.style.top = ((cardEl ? cardEl.offsetTop : this._cardTop(idx)) + 6) + 'px';
    div.innerHTML = `
      <div class="ie-line ie-l1" contenteditable="true" spellcheck="false" data-ph="（输入中文）"></div>
      <div class="ie-line ie-l2" contenteditable="true" spellcheck="false" data-ph="（输入英文）"></div>
      <div class="ie-hint">点击别处保存 · Tab 中英互切 · 回车提交 · Ctrl+回车 分句 · Ctrl+退格 并上一条</div>`;
    div.querySelector('.ie-line.ie-l2').textContent = editL2;
    // 编辑框里不显示角色名 [Spoke](它由角色栏管理, 混在正文里既碍眼又容易改坏): 只显示正文, 提交时补回
    const tagM = /^\s*\[[^\]]+\]\s*/.exec(editL1);
    this._editTag = tagM ? tagM[0] : '';
    div.querySelector('.ie-line.ie-l1').textContent = tagM ? editL1.slice(tagM[0].length) : editL1;
    // 编辑器沿用卡片的角色色作为边框/焦点强调；正文本身跟卡片一样用主题文字色
    // （旧版把中文行直接染成角色色，浅色主题下亮角色色会糊在白底上）。
    if (item.color) div.style.setProperty('--role', item.color);

    const lines = div.querySelectorAll('.ie-line');
    const [l1, l2] = lines;          // l1 = 中文行(.ie-l1) · l2 = 英文行(.ie-l2)
    // 回车 = 直接提交; Tab = 中英两行互切; Esc = 取消。
    // 两个**只在英文行**生效的编辑动作(光标位置决定, 见下):
    //   Ctrl+回车    → 在光标处把这一条切成两条(分句)
    //   Ctrl+退格    → 光标在英文行最前面时, 与上一个字幕块合并
    div.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); this.cancelEdit(); this._render(); return; }
      // 英文行限定: 光标处的切分/合并(必须在 Enter 分支之前判断 Ctrl+Enter)
      if (document.activeElement === l2) {
        const plain = (el) => (el.textContent || '').replace(/\u00a0/g, ' ');
        // Ctrl+退格 在英文行最前面 → 与上一条合并
        if (e.key === 'Backspace' && (e.ctrlKey || e.metaKey) && !e.altKey) {
          if (this._caretOffset() === 0) {
            e.preventDefault();
            if (this.onMergePrev) this.onMergePrev(this.editItem);
            return;
          }
        }
        // Ctrl+回车 在英文单词**中间** → 从这里分句(切成两条); 在首/尾 → 交给下面的提交
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          const txt = plain(l2);
          const at = this._caretOffset();
          if (this.onSplitRow && this._splitPoint(txt, at) != null) {
            e.preventDefault();
            this.onSplitRow(this.editItem, txt, at);
            return;
          }
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); this.commitEdit(); return; }
      if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        // 两行之间来回切: 英文区按 Tab → 回中文区(新字幕刚拖出来时焦点在英文区, 这样能直接写中文);
        // 中文区按 Tab → 去英文区。必须 preventDefault: 否则浏览器把焦点移到编辑器外,
        // 会触发 focusout → 误提交(还在打字就被保存/撤销)。
        e.preventDefault();
        if (document.activeElement === l2) this._focusLine(1);
        else if (document.activeElement === l1) this._focusLine(2);
        else this._focusLine(1);      // 焦点不在两行上: 回到中文行
        return;
      }
      // 上下方向键 = 模拟多行文本导航: 未到行边界先移到边界(↓→行尾 / ↑→行首), 已在边界才切另一行
      if (e.key === 'ArrowDown' && !e.ctrlKey && !e.metaKey && !e.altKey && document.activeElement === l1) {
        e.preventDefault();
        if (this._caretOffset() < (l1.textContent || '').length) this._caretLine(l1, false);  // 不在行尾 → 先到行尾
        else this._focusLine(2);                                                             // 已在行尾 → 切英文行
        return;
      }
      if (e.key === 'ArrowUp' && !e.ctrlKey && !e.metaKey && !e.altKey && document.activeElement === l2) {
        e.preventDefault();
        if (this._caretOffset() > 0) this._caretLine(l2, true);   // 不在行首 → 先到行首
        else this._focusLine(1);                                  // 已在行首 → 切中文行
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        this.commitEdit();            // 回车 = 直接提交
      }
    });
    // input 同时覆盖键入、删除、粘贴及输入法完成；组合期间不做逐词重建。
    // 中文行同理: 组合期间(拼音还没上屏)不预览 —— 否则会把拼音字母当字幕显示;
    // 组合一结束(每个字上屏)立刻刷新, 于是中文也做到"随改随变"(以前要退出编辑框才更新)。
    let composingZh = false;
    l1.addEventListener('compositionstart', () => { composingZh = true; });
    l1.addEventListener('compositionend', () => {
      composingZh = false;
      if (this.editItem === item && this.onChineseInput) this.onChineseInput(item, l1.textContent || '', this._editTag);
    });
    l1.addEventListener('input', () => {
      if (!composingZh && this.editItem === item && this.onChineseInput) this.onChineseInput(item, l1.textContent || '', this._editTag);
    });
    let composing = false;
    l2.addEventListener('compositionstart', () => { composing = true; });
    l2.addEventListener('compositionend', () => {
      composing = false;
      if (this.editItem === item && this.onEnglishInput) this.onEnglishInput(item, l2.textContent || '');
    });
    l2.addEventListener('input', () => {
      if (!composing && this.editItem === item && this.onEnglishInput) this.onEnglishInput(item, l2.textContent || '');
    });
    // 粘贴纯文本(避免带入富文本标签)
    div.addEventListener('paste', (e) => {
      e.preventDefault();
      const t = (e.clipboardData || window.clipboardData).getData('text') || '';
      document.execCommand('insertText', false, t.replace(/\r?\n/g, ' ').replace(/\s+/g, ' '));
    });
    // 焦点离开编辑器 → 自动应用。
    // 换行时(见 pointerdown 的"切换窗口")整段跳过: 那一刻编辑正在转移到另一条,
    // 这个编辑框的 focusout 只是"被移交"的副产物, 不能当成用户点了别处去提交。
    div.addEventListener('focusout', () => {
      setTimeout(() => {
        if (this._switching) return;
        // 归属判别: 只有**本编辑框**仍是当前编辑框、且它真的拿到过焦点时, 这次 focusout
        // 才代表"用户离开了编辑"。换行时被替换掉的旧编辑框(代次已过期)一律跳过 ——
        // 否则它会在新编辑框建好之后跑完, 把新编辑框一起收掉(要点两次才能换行的根因)。
        if (this._editGen !== myGen) return;
        if (this._focusedGen !== myGen) return;
        if (this.editItem && this.editorEl && !this.editorEl.contains(document.activeElement)) {
          // 走鼠标路径: 延后收敛, 别让本次点击被 DOM 变动吃掉
          this._deferCommit = true;
          try { this.commitEdit(); } finally { this._deferCommit = false; }
        }
      }, 0);
    });

    this.editorEl = div;
    this.listEl.appendChild(div);
    this._render();
    this._focusLine(focusLine === 2 ? 2 : 1);
    /* 光标从「点哪儿在哪儿」开始：把卡片行上的点击偏移映射到编辑框的文本（编辑框省掉了
       [角色] 前缀，行文本可能和卡片显示文本差一段，所以用 indexOf 对齐后再加偏移）。 */
    if (Number.isFinite(caretAt) && caretAt >= 0) {
      const el = this.editorEl.querySelector(focusLine === 2 ? '.ie-l2' : '.ie-l1');
      if (el) this._setCaret(el, this._mapCaret(cardText, el.textContent || '', caretAt));
    }
  }

  /** 点击坐标 → 行文本里的字符偏移；取不到（旧浏览器/点在行外）→ -1（回退行尾）。 */
  _caretIndexAt(lineEl, x, y) {
    if (!lineEl || typeof document === 'undefined') return -1;
    try {
      let node = null, offset = 0;
      if (typeof document.caretPositionFromPoint === 'function') {
        const p = document.caretPositionFromPoint(x, y);
        if (p) { node = p.offsetNode; offset = p.offset; }
      } else if (typeof document.caretRangeFromPoint === 'function') {
        const r = document.caretRangeFromPoint(x, y);
        if (r) { node = r.startContainer; offset = r.startOffset; }
      }
      if (!node || !lineEl.contains(node)) return -1;
      if (node.nodeType !== Node.TEXT_NODE) return -1;
      /* 行里可能不止一个文本节点（词高亮切片），累加它前面的长度。 */
      let total = 0;
      const walker = document.createTreeWalker(lineEl, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (n === node) return total + offset;
        total += (n.nodeValue || '').length;
      }
      return -1;
    } catch { return -1; }
  }

  /** 卡片行文本偏移 → 编辑框文本偏移（两者只差行首被省掉的 [角色]/覆盖标签）。 */
  _mapCaret(cardText, editorText, caret) {
    const card = cardText || '';
    if (card === editorText) return caret;
    const at = editorText.indexOf(card);
    return at >= 0 ? at + caret : Math.min(caret, editorText.length);
  }

  /** 把光标放到 el 的第 pos 个字符（el 是 .ie-line，内容为单文本节点）。 */
  _setCaret(el, pos) {
    if (!el) return;
    const sel = window.getSelection();
    if (!sel) return;
    const len = (el.textContent || '').length;
    const at = Math.max(0, Math.min(len, pos));
    const range = document.createRange();
    const node = el.firstChild;
    if (node && node.nodeType === Node.TEXT_NODE) {
      range.setStart(node, at);
      range.collapse(true);
    } else {
      range.selectNodeContents(el);
      range.collapse(at >= len);
    }
    sel.removeAllRanges();
    sel.addRange(range);
  }

  /** 聚焦编辑器的指定行并把光标移到行尾 */
  _focusLine(which) {
    if (!this.editorEl) return;
    const el = this.editorEl.querySelector(which === 2 ? '.ie-l2' : '.ie-l1');
    if (!el) return;
    el.focus();
    // 记下"这个编辑框真的拿到过焦点"的代次 —— 只有拿到过焦点的编辑框, 它的 focusout
    // 才代表"用户离开了编辑"; 刚建好、焦点还在路上就被换掉的那个不该触发提交。
    this._focusedGen = this._editGen;
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  /** 聚焦指定行并把光标放到行首(atStart=true)或行尾(false); 供上下键的行内边界导航用 */
  _caretLine(el, atStart) {
    if (!el) return;
    el.focus();
    this._focusedGen = this._editGen;
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(atStart);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  /** 当前光标在**聚焦那一行**里的字符偏移(行内只有纯文本, 直接按文本节点算)。
   *  取不到(没选区/多节点) → -1, 调用方据此保守处理(不切分、不合并)。 */
  _caretOffset() {
    const el = document.activeElement;
    if (!el || !el.classList || !el.classList.contains('ie-line')) return -1;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return -1;
    const r = sel.getRangeAt(0);
    if (!el.contains(r.startContainer)) return -1;
    try {
      const pre = document.createRange();
      pre.selectNodeContents(el);
      pre.setEnd(r.startContainer, r.startOffset);
      return pre.toString().length;
    } catch {
      const n = el.firstChild;
      if (!n || n.nodeType !== Node.TEXT_NODE) return el.textContent ? -1 : 0;
      return r.startOffset;
    }
  }

  /** 计算「在光标处分句」的切点: 返回 {k, sp} =
   *  k  = 前半的英文词数(1..词数-1)
   *  sp = 文本里的切分字符位置
   *  光标落在哪一半就切在哪一半的**词边界**上(光标在词中间时, 该词归前半)。
   *  切点落在首/尾(会切出一个空半句) → 返回 null, 调用方改为普通提交。 */
  _splitPoint(text, caret) {
    // 与 recalcWords / buildWordSpecs 同一分词与定位口径（处理前导空格、\N 与粘连标点）
    const spans = splitEnglishWordsWithSpans(text);
    if (spans.length < 2) return null;
    const at = (caret == null || caret < 0) ? text.length : caret;
    let k = 0;
    for (const s of spans) if (s.start < at) k++;
    if (k < 1) k = 1;
    if (k > spans.length - 1) k = spans.length - 1;    // 不能切出空白的后半
    if (k < 1) return null;
    // 切分点: 第 k 个词的结束位置(其后空白留给后半, 两半各自 trim)
    let sp = spans[k - 1].end;
    const m = text.slice(sp).match(/^\s+/);
    if (m) sp += m[0].length;
    return { k, sp };
  }

  /** 提交行内编辑: 文本有变化才触发 onApply(时间不变, 由主逻辑同步视频区) */
  commitEdit({ switching = false } = {}) {
    if (!this.editItem) return;
    const it = this.editItem;
    const norm = (s) => (s || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    const el = this.editorEl;
    let l1 = norm(el && el.querySelector('.ie-l1') ? el.querySelector('.ie-l1').textContent : it.l1);
    const l2 = norm(el && el.querySelector('.ie-l2') ? el.querySelector('.ie-l2').textContent : it.l2);
    // 编辑框里没有角色名 → 提交时把原来的 [Spoke] 补回(用户自己写了 [xxx] 则以用户的为准)
    if (this._editTag && !/^\[/.test(l1)) l1 = this._editTag + l1;

    // **没改动就只收编辑器, 不重建列表**(保留 SRT 标签等原始数据):
    //   以前无论如何都走 _render() → 重建列表 DOM。于是"编辑器开着时点另一张卡片"会
    //   先把节点换掉(commitEdit 由 focusout 触发, 早于 click), 浏览器的 click 落到一个
    //   已脱离文档的元素上 → 第一次点击被吞, 要点两次才进编辑。
    //   **渲染必须延后到本次点击派发完**(setTimeout 0): 立刻 _render() 同样会换掉节点。
    const newText = l1 + '\n' + l2;
    const origText = norm(it.l1) + '\n' + norm(it.l2);
    const unchanged = (newText === origText);
    if (!unchanged) this._metricsDirty = true;   // 文本变了 → 这张卡的行高要重量
    const emptyNew = !!(it.isNew && !l1 && !l2);
    const gen = this._editGen;         // 本次编辑的代次(开编辑/关编辑都会 +1)

    // 合并后的动作统一延后一次事件循环再执行 —— 编辑器被移出 DOM 会让浏览器取消本次点击:
    //   focusout 在 pointerdown 与 click 之间触发, 若此刻同步移除编辑框, 鼠标下的节点就变了,
    //   浏览器不再派发 click → "编辑器开着时点另一张卡片要点两次才进编辑"。
    //   延后到 setTimeout(0)(此时 click 已派发完) 再动 DOM, 一次点击即可切行。
    const finish = () => {
      // **只收自己那一条 / 只提交自己那一条**: 延后执行期间用户可能已经点到另一条并把编辑
      // 转移过去了(focusout 触发的旧行提交会晚一步跑完)。此时:
      //   · 绝不能 closeEdit() —— 那会收掉**新**编辑框;
      //   · 也不能再 onApply 旧行的文本 —— 否则会把界面上正显示的新行内容写回旧行。
      // 判据: 编辑已经换到别的条目 / 换到别的代次 → 本次提交作废(用户的改动由新行的编辑器承载)。
      if (this.editItem !== it || this._editGen !== gen) {
        if (el && el.parentNode) el.remove();     // 只清掉自己这个已脱离的编辑框
        return;
      }
      this.closeEdit('commit');
      if (emptyNew) {
        if (this.onEditFinish) this.onEditFinish(it);
        if (!switching) this._render();
        if (this.onEmptyNew) this.onEmptyNew(it);
        return;
      }
      if (!switching) this._render();
      if (unchanged) { if (this.onEditFinish) this.onEditFinish(it); return; }
      if (this.onApply) {
        // 必须把"正在编辑的那一条"显式带出去: 编辑期间用户可能已点了别处,
        // 此刻 state.selected 可能已经换成另一条, 用选中项会写错行。
        this.onApply({
          item: it,
          start: fmtTime(it.start),
          end: fmtTime(it.end),
          dur: (it.end - it.start).toFixed(3),
          text: newText,
          switching
        });
      }
    };
    if (this._deferCommit) setTimeout(finish, 0);
    else finish();
  }

  /** Esc 明确取消；提交只通过 commitEdit，内部移除编辑框不等于取消。 */
  cancelEdit() { this.closeEdit('cancel'); }

  /* ── 后台任务写回字幕时的编辑保护 ──
   * 逐词重排/重校对完成后会 rebuildItemsAndLanes 重建整张列表，正在行内编辑的
   * 另一个条目会连同编辑框一起被换掉，用户刚敲的字直接丢（用户实测反馈）。
   * stashInlineEdit 先把当前编辑框的文本提交进数据（switching 模式不重建列表），
   * 返回句柄；重建后 resumeInlineEdit 找到同一条目重新打开编辑并摆回光标。 */
  stashInlineEdit() {
    if (!this.editItem) return null;
    const it = this.editItem;
    const el = this.editorEl;
    const active = (el && document.activeElement && el.contains(document.activeElement))
      ? document.activeElement : null;
    let line = 0, caret = -1, cardText = '';
    if (active && active.classList && active.classList.contains('ie-line')) {
      line = active.classList.contains('ie-l2') ? 2 : 1;
      caret = this._caretOffset();
      cardText = active.textContent || '';
    }
    this.commitEdit({ switching: true });
    return { ref: it.ref, line, caret, cardText };
  }

  /** 与 stashInlineEdit 配对：重建后恢复同一行的编辑状态（找不到该行则不动）。 */
  resumeInlineEdit(snap) {
    if (!snap || !snap.ref) return;
    const item = this.items.find(x => x.ref === snap.ref);
    if (!item) return;
    this.startEdit(item, snap.line === 2 ? 2 : 1, snap.caret, snap.cardText || '');
  }

  closeEdit(reason = 'cancel') {
    const oldItem = this.editItem;
    this._editGen = (this._editGen || 0) + 1;
    this.editItem = null;
    this._editTag = '';
    if (this.editorEl) { this.editorEl.remove(); this.editorEl = null; }
    if (oldItem && reason === 'cancel' && this.onEditCancel) this.onEditCancel(oldItem);
  }
}
