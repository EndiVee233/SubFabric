# SubFabric 前端 UI 契约（agent 必读）

本文件是**可执行的硬约束**，不是风格建议。改 `editor/` 下任何前端（HTML/CSS/ESM）前先读本文件与
`docs/PROJECT.md` §4。目标：任何 agent 做出的界面在**明暗两色 × 全部 design/pack** 下都正确、可读、
符合当前主题口径，且不破坏模块加载与安装版完整性。违反本文件的改动视为缺陷。

---

## 1. 主题系统事实（先记住，再写样式）

- 根节点：`<body class="sf-studio" data-theme="light|dark" data-design="…" data-theme-pack="…" data-bg="…">`。
  - `data-design`：`studio`(默认) / `uwp`(Windows) / `material` / `classic`；`claude` 已下线（文件保留、无入口）。
  - `data-theme-pack`：`windows-uwp` / `material-you` 等；pack 决定 design 与圆角/模糊口径。
- **颜色 token 由 JS 注入到 `:root`**（`editor/js/studio.js` / `studio-themes.js`，`document.documentElement.style.setProperty`）。
  因此**任何**元素（含 `document.body.appendChild` 的弹窗）都继承 token；不要自己再定义一套颜色。
- **结构性覆盖（圆角/模糊/点击区）按作用域写**：`.sf-studio[data-design=uwp] …`、
  `.sf-studio[data-theme-pack="material-you"] …`。只写默认样式 = 在 Windows/Material 下出错。

### 1.1 主 token（语义名，优先用这些）

| token | 用途 | uwp 深色示例 | uwp 浅色示例 |
| --- | --- | --- | --- |
| `--bg` | 页面底 | `#1F1F1F` | `#F3F3F3` |
| `--surface` | 面板/卡片/按钮底 | `#2B2B2B` | `#FFFFFF` |
| `--surface-2` | 字段/输入框/次级面 | `#333333` | `#EDEDED` |
| `--surface-3` | 再次级面 | `#3A3A3A` | `#E5E5E5` |
| `--text` | 主文字 | `#F3F3F3` | `#202020` |
| `--muted` | 次要文字/placeholder/标签 | `#C5C5C5` | `#606060` |
| `--line` | 边框/分隔线 | `#666666` | `#B8B8B8` |
| `--outline` | 焦点/描边 | `#C8C8C8` | `#666666` |
| `--accent` | 强调/主色/焦点轮廓 | 用户选色 | 用户选色 |
| `--accent-soft` | 强调浅底(hover/选中底) | 派生 | 派生 |
| `--accent-text` | 强调色上的可读文字 | 派生(对比度) | 派生 |
| `--on-accent` | 实心强调按钮上的字 | `#fff`/`#000` | 同 |
| `--danger/--success/--warning/--info` | 语义色 | 注入 | 注入 |

### 1.2 别名（旧代码在用，等价，勿混用出自造名）

`--bg-0=--bg`、`--bg-1=--surface`、`--bg-2=--surface-2`、`--bg-3=--accent-soft`、
`--border=--line`、`--text-0=--text`、`--text-1=--text-2=--muted`、`--zh=--text`、`--en=--muted`、
`--accent-ink=--on-accent`。
（`.btn` 族用别名 `--bg-3/--text-0/--border`；`.sf-ev-*` 族用语义名。两者都已主题化，可直接复用。）

> **不存在** `--sf-border`、`--sf-field`、`--sf-accent` 这类名字。`--sf-*` 前缀只用于**动效/布局/玻璃**参数
> （如 `--sf-radius`、`--sf-ev-enter-time`、`--sf-glass-blur`），**不是颜色**。写颜色一律用上表。

---

## 2. 硬规则（DO）

1. **颜色只来自 token。** 背景/文字/边框/placeholder/焦点全部 `var(--…)`，可带浅色 fallback 但 fallback 必须是
   合理的浅色默认（如 `var(--surface-2,#f3f5f3)`），**禁止**把 fallback 当主值硬编码深色或浅色。
2. **输入框/文本框/只读代码框**统一：
   `background:var(--surface-2); color:var(--text); border:1px solid var(--line);`
   `:focus{outline:2px solid var(--accent); outline-offset:1px}`；`::placeholder{color:var(--muted)}`。
   **禁止 `color:inherit` 配自定义背景**（深色下继承浅字压浅底=不可读，实测踩过）。
3. **按钮复用现成类**：`.btn` / `.btn-accent` / `.btn-mini` / `.btn-danger` / `.btn-ghost`。它们已含明暗与
   uwp/material 覆盖。自定义控件（页签、开关、卡片操作）若不复用 `.btn`，**必须**补第 4 条的作用域覆盖。
4. **主题结构覆盖成对写**：
   - `.sf-studio[data-design=uwp] <sel>`：`border-radius:2px`、去模糊、`min-height:32px`(mini 28px)、
     `background:var(--surface); color:var(--text); border:1px solid var(--line)`、hover `--surface-2`+`--accent` 边、
     实心主按钮 `background:var(--accent); color:var(--on-accent)`。
   - `.sf-studio[data-theme-pack="material-you"] <sel>`：圆角放大（面板 28px、字段/页签 12–999px）。
5. **弹窗**：`document.body.appendChild(el)`（body 即 `.sf-studio`，继承 :root token）。复用 `sf-ev-backdrop/panel/head/body/foot/x`
   骨架或 `modal.js`；进出场用 `@starting-style` + `transition:… display allow-discrete`（详见 §3.3）；打开记 `lastFocus`、
   `hidden=false/inert=false`、rAF 聚焦；关闭 `inert=true/hidden=true`、还原焦点；Esc 与点遮罩关闭。
   **禁止**把弹窗挂到 `.sf-studio` 之外或给弹窗写死颜色。
6. **新前端 ESM 模块**必须登记进 `editor/server.js` 的 `STATIC_RESOURCES` 白名单（`/editor/js/<name>.js`），
   否则 HTTP 403、`import` 失败连带整块界面崩。安装版还须同步 payload + manifest（见 PROJECT.md §9 / 安装约定）。
7. **新用户可见文案**进 `editor/lang/zh-CN.json`，**键=中文原文**，动态值用 `◇` 占位；`t()` 未命中回退原文。
   `TEXTAREA/INPUT/SELECT` 内容不被 i18n 改写（提示词正文安全）。可用 `tests/gen-lang.mjs` 登记键。
8. **动效统一走 §3 的 token/关键帧/口径**，并尊重 `prefers-reduced-motion: reduce` 与界面开关 `data-motion=off`
   （CSS 全局关闭块 + JS `uwpMotionOff()` 双闸；新增动效不要绕过）。
9. **验收覆盖矩阵**：明 × 暗 × {studio, uwp, material-you} 至少各看一眼；用本地浏览器回归
   （`SUBFABRIC_BROWSER` 指向 Chrome）。纯 headless `--dump-dom/--screenshot` 对本 SPA 的入场动效/IPC 渲染不全，
   **不能**据此宣称 UI 已验证；要么真实浏览器交互，要么明确写「UI 未浏览器验证」。

---

## 3. 动画 / 动效 / 特效规范（uwp 与 material-you 口径）

动效不是装饰，是主题口径的一部分。**uwp 走 Windows 扁平快反馈，material-you 走圆润弹簧**；
两者共用同一套时长/缓动 token 与关键帧，只在「幅度、速率、是否位移」上按 design 分叉。新增任何
transition/animation/View Transition 前先对齐本节。事实出处：`editor/css/studio.css`（token 39–45、
动效原则 2118–2125、关键帧 2128–2140、uwp 4593+/5838+、my 3733+/5378+、减弱动效 4340/4342）与
`editor/js/studio.js`（`uwpMotionOff()` ~2092）。

### 3.1 统一 token（时长 / 缓动 / 入场速率）

| token | 值 | 用途 |
| --- | --- | --- |
| `--dur-1` | `.12s` | 即时反馈：hover、颜色、边框 |
| `--dur-2` | `.18s` | 小位移：按钮抬起、遮罩淡入、卡片 hover |
| `--dur-3` | `.26s` | 面板/页签/对话框进入 |
| `--dur-4` | `.42s` | 列表入场、进度条补间 |
| `--ease` | `cubic-bezier(.2,.8,.2,1)` | 默认缓动（入场/颜色） |
| `--ease-out` | `cubic-bezier(.16,1,.3,1)` | 入场收尾（淡入上浮） |
| `--ease-back` | `cubic-bezier(.34,1.4,.64,1)` | 轻微回弹（pop 类） |
| `--sf-spring` | `cubic-bezier(.2,1.22,.3,1)` | **material-you 交互弹簧**（按钮/卡片/花朵 hover/active 过冲） |
| `--uwp-enter-duration` | `180ms` | **uwp 整页/卡片/面板入场速率**（`--sf-card-duration` 在 uwp 下取此值） |
| `--sf-card-duration` | 默认 `.42s` | 卡片/面板入场时长；uwp 覆盖为 `180ms` |
| `--sf-ev-enter-time` / `--sf-ev-enter-y` | `.18s` / `6px`（uwp `.15s` / `0px`） | sf-ev 弹窗进出场时长与纵向位移 |

> 时长一律取 `--dur-*`（或 design 专属 `--uwp-enter-duration`/`--sf-card-duration`），缓动一律 `--ease`/`--ease-out`
> （my 交互可用 `--sf-spring`）。**禁止**裸写 `transition:.3s ease`、`animation:… 400ms` 这类硬编码。

### 3.2 五条铁律

1. **只动合成属性**：`transform` / `opacity` / `box-shadow` / `background` / `border-color`（含 `filter`/`clip-path` 特效）。
   **禁止**动画 `width/height/top/left/right/bottom/margin/padding/font-size` 等触发重排的属性
   （进度条宽度补间是既有例外，用 `transition:width var(--dur-4)`，不要新增同类）。
2. **时长/缓动取自 token**（§3.1），不自造数值。
3. **入场动画只在「变成可见」那一刻跑**：选择器写 `:not([hidden])` / `.is-entering` / `.is-*-entering`，
   配 `both` 填充。**禁止**在进度刷新、数据回填、列表 re-render 时重放入场（会闪、会遮输入框）。
   需要立即显示时用 `.is-instant-reveal{animation:none!important}`（既有口径）。
4. **减弱动效双闸**：
   - CSS 全局：`@media(prefers-reduced-motion:reduce){.sf-studio *,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}}`（4342）
     与界面开关 `body.sf-studio[data-motion=off] *{…}`（4340）已存在；新增动效自动被覆盖，**不要**用更高优先级绕过。
   - JS：`uwpMotionOff() = matchMedia('(prefers-reduced-motion: reduce)').matches || document.body.dataset.motion==='off'`。
     **任何 JS 驱动的动效**（3D、整页退场、View Transition、入场错峰定时器）都必须先过这个闸。
5. **按 design 分叉幅度/速率**（§3.4）：uwp 扁平、快、无位移；my 圆润、弹簧、有位移。只写一套 = 在另一主题下出错。

### 3.3 复用现成关键帧 / 过渡（不要另造）

- **关键帧**（2128–2140）：`fade-in`、`fade-up`(translateY 6px)、`fade-down`(-6px)、`scale-in`(scale .965 + 10px)、
  `slide-in-right`(22px)、`toast-in/out`、`pop`、`spin`、`shimmer`、`breathe`、`flash-accent`、`ring-out`。
  入场优先 `fade-up`/`scale-in`，提示用 `toast-in/out`，加载用 `spin`/`shimmer`/`breathe`。
- **按钮**（2143–2153）：`transition: background/border-color/color var(--dur-1) var(--ease), transform var(--dur-1) var(--ease-out), box-shadow var(--dur-2) var(--ease)`；
  hover `translateY(-1px)`+阴影，active `translateY(0) scale(.97)`（`.06s`）；图标/危险按钮 `transform:none`（只颜色反馈）。
  **直接复用 `.btn` 族即得**；uwp 下按钮 hover/active `transform:none`（见 §3.4）。
- **页签/面板**（2159）：`.tab-body:not([hidden]),.st-panel:not([hidden]){animation:fade-up var(--dur-3) var(--ease-out) both}`。
- **弹窗 sf-ev 进出场**（7098–7122，现代写法，新弹窗照抄）：
  ```css
  .sf-ev-backdrop{ --sf-ev-enter-time:.18s; --sf-ev-enter-y:6px;
    transition:opacity var(--sf-ev-enter-time) ease-out, display var(--sf-ev-enter-time) allow-discrete; }
  .sf-ev-backdrop .sf-ev-panel{ transition:transform var(--sf-ev-enter-time) cubic-bezier(.2,.8,.2,1); }
  .sf-ev-backdrop[hidden]{ display:none; opacity:0; transition-duration:.12s; }
  .sf-ev-backdrop[hidden] .sf-ev-panel{ transform:scale(1.02); transition:transform .12s ease-in; } /* 退场 */
  @starting-style{
    .sf-ev-backdrop:not([hidden]){ opacity:0; }
    .sf-ev-backdrop:not([hidden]) .sf-ev-panel{ transform:scale(.96) translateY(var(--sf-ev-enter-y)); } /* 入场起点 */
  }
  .sf-studio[data-design=uwp] .sf-ev-backdrop{ --sf-ev-enter-time:.15s; --sf-ev-enter-y:0px; }
  ```
  旧式遮罩弹窗（`#confirm-overlay` 等）用 `fade-in var(--dur-2)` + 首子 `scale-in var(--dur-3)`（2169–2177）。
- **卡片错峰入场**：`.proj-card{animation:fade-up var(--dur-4) var(--ease-out) both; animation-delay:calc(var(--i,0)*36ms)}`（2180）；
  主页/编辑器用 `.is-entering` + `--sf-card-delay`（0/60/120…ms）/`--sf-panel-delay`（0/90/180ms）+ `sf-home-card-in`/`sf-editor-panel-in`（5541+/5649+）。
  错峰靠 `--i`/`--sf-*-delay`，**不要**给每张卡写死 delay。
- **进度/状态**：进度条 `transition:width var(--dur-4) var(--ease-out)`，跑动加 `shimmer 1.5s linear infinite`；
  运行态文字 `breathe 1.7s var(--ease) infinite`（2195–2201）。**数值变化用补间，不重放入场。**
- **焦点环**：`:focus-visible{outline:2px solid var(--accent-a55); outline-offset:2px}`（2156，仅键盘导航显示）。

### 3.4 uwp 与 material-you 动效口径对照（核心）

| 维度 | uwp（Windows 扁平快） | material-you（圆润弹簧） |
| --- | --- | --- |
| 入场速率 | `--uwp-enter-duration:180ms`（`--sf-card-duration` 取此） | `--sf-card-duration:.42s` |
| 入场缓动 | `cubic-bezier(.2,.8,.2,1)`（=`--ease`） | 同左；**交互**另用 `--sf-spring` 过冲 |
| 按钮 hover/active | `transform:none`，只 `background/color .12s`（4609–4610/4752） | `translateY(-1px)`/`scale(.97)` + `transform .25s var(--sf-spring)`（3738） |
| 卡片 hover | `transform:none; border-color:var(--accent)`（4637） | `translateY(-2px)`+阴影（2186）；my 花朵/轨道 `scale(1.04)`/`rotate` 弹簧（3813–3826） |
| 面板入场 | `.st-panel.active{animation:none!important}`，改由 **JS 按可视位置「下→上、右→左」** 写 `--uwp-enter-delay`，元素 `uwp-enter-item scale(.94→1)`（4753/5841） | `.st-panel:not([hidden]){animation:fade-up var(--dur-3)}`（2159） |
| 整页入场 | `uwp-page-back-in scale(.92→1)` 180ms（5840/5876） | 卡片 `sf-home-card-in .42s` 错峰 |
| 视图/网格切换 | `uwp-view-in scale(.96→1)` 180ms（5843/5846） | `my-view-in translate 0 10px→0` .42s（5844/5850） |
| 明暗切换 View Transition | **交叉淡入** `uwp-fade .34s`（`data-mode-transition="uwp-fade"`，5393） | **圆形揭示** `sf-mode-reveal .55s`，`clip-path:circle(… at var(--sf-mode-x/y))` 从按下的按钮扩散（5381–5388） |
| 弹窗进出场 | `--sf-ev-enter-time:.15s`、`--sf-ev-enter-y:0`（无纵向）、`backdrop-filter:none`（7108/7228） | `.18s` / `6px`、遮罩 `blur(6px)` |
| 圆角/玻璃 | `2px`、去模糊 | 面板 `28px`、保留模糊 |

> 写新动效时：**先写共用 token/关键帧的默认（studio/my）口径，再补 `.sf-studio[data-design=uwp]` 覆盖**
> （压平位移、缩短到 180ms、面板交 JS 错峰）。反过来「只写 uwp」或「只写 my」都算缺陷。

### 3.5 View Transitions（整页/明暗/背景/新建项目切换）

- 用 `document.startViewTransition`（JS 侧先过 `uwpMotionOff()` 闸）；`::view-transition-old(root){animation:none}`，
  new 按 design 选 `sf-mode-reveal`（my 圆形）或 `uwp-fade`（uwp 交叉淡入）；背景切换 `data-bg-transition="fade"` 交叉淡入 `.38s`（5407）。
- 布局切换给各面板命名 `view-transition-name`（如 `np-generate/np-input/np-preview/np-process`，5423+）；
  View Transition 在 **top layer**，普通 `z-index` 挡不住，需要置顶的元素（顶栏）也纳入过渡并 `::view-transition-group(...){z-index:999}`（5437–5441）。
- 每个 View Transition 都要有 `@media(prefers-reduced-motion:reduce){…animation:none}` 分支（5389/5402/5416 既有）。

### 3.6 JS 驱动动效门控

- 入场错峰、3D、整页退场、View Transition 由 JS 触发时，**先判 `uwpMotionOff()`**（`studio.js` ~2092）；
  为真则直接落终态、不跑动画、不起定时器。`data-motion=off` 与系统减弱动效**任一**为真都要停。
- uwp 元素错峰 delay 由 JS 按可视位置写 `--uwp-enter-delay`/`--view-enter-delay`/`--uwp-cue-delay`，
  CSS 只负责 `animation:… var(--…-delay)`；**不要**在 CSS 里给 uwp 面板硬写 `fade-up`（已被 `animation:none!important` 压掉）。

---

## 4. 禁止（DON'T，含真实事故）

| 反模式 | 后果 | 正确做法 |
| --- | --- | --- |
| 自造颜色变量 `--sf-border/--sf-field/--sf-accent` | 变量不存在→回退 `#fff/#888`，深色下浅底浅字不可读（穷人模式首版事故） | 用 §1 表内 token |
| 硬编码 `background:#fff` / `border:#888` | 深色下刺眼/不可读 | `var(--surface-2)` / `var(--line)` |
| 字段 `color:inherit` + 自定义 bg | 深色继承浅字压浅底 | `color:var(--text)` |
| 只写默认圆角，不补 uwp/material 覆盖 | Windows 下圆角按钮/方角面板混搭，不符合主题 | 成对作用域覆盖（§2.4） |
| 新 ESM 模块不加 `STATIC_RESOURCES` | 403 → import 崩 → 整页功能失效 | 登记白名单 |
| 安装版只改 root 不同步 payload+manifest | 启动完整性校验把编辑**静默还原** | root→payload→manifest sha 同步 |
| 弹窗写死颜色 / 挂到 .sf-studio 外 | 不随主题、明暗错乱 | body 内 + token |
| 文案不登记 lang | 无法改文案/多语言口径不一致 | 键=原文 登记 |
| 用 headless 截图通过就宣称 UI 验证 | 假绿（SPA 动效/IPC 不渲染） | 真实浏览器或明示未验证 |
| 硬编码时长/缓动 `transition:.3s ease` | 与全局节奏脱节、减弱动效难统一 | `var(--dur-*)` + `var(--ease/--ease-out)`（§3.1） |
| 动画 `width/height/top/left/margin` | 触发重排、掉帧 | 只动 `transform/opacity/box-shadow/background/border-color`（§3.2.1） |
| 进度刷新/数据回填重放入场动画 | 列表闪烁、遮住输入框 | 入场只在 `:not([hidden])`/`.is-entering`；数值用补间（§3.2.3） |
| 只写 CSS 减弱动效、JS 动效照跑 / 绕过 `data-motion=off` | 系统/界面关了动效仍在动 | JS 先过 `uwpMotionOff()`（§3.6） |
| uwp 下给按钮/卡片加 lift/scale、给面板加 `fade-up` | 不符合 Windows 扁平口径 | uwp `transform:none`、面板 `animation:none` 交 JS 错峰（§3.4） |
| my 下用 uwp 扁平快口径 / uwp 下用 my 弹簧 | 主题动效串味 | 按 design 作用域分叉（§3.4） |

---

## 5. 最小正确配方

### 5.1 弹窗内字段（明暗自适应）
```css
#my-dialog textarea, #my-dialog input[type=text]{
  width:100%; box-sizing:border-box; padding:9px 12px;
  font:12px/1.55 ui-monospace,"Cascadia Mono",Consolas,monospace;
  background:var(--surface-2,#f3f5f3); color:var(--text,#1b201c);
  border:1px solid var(--line,#d8ddd9); border-radius:10px;
}
#my-dialog textarea:focus{ outline:2px solid var(--accent,#ff7a45); outline-offset:1px; }
#my-dialog textarea::placeholder{ color:var(--muted,#6b756e); }
.sf-studio[data-design=uwp] #my-dialog textarea{ border-radius:2px; }
.sf-studio[data-theme-pack="material-you"] #my-dialog textarea{ border-radius:12px; }
```

### 5.2 自定义页签（复用主题口径）
```css
#my-dialog .tab{ flex:1; padding:8px 12px; font:inherit; font-size:12.5px; font-weight:600; cursor:pointer;
  background:var(--surface,#fff); color:var(--text,#1b201c); border:1px solid var(--line,#d8ddd9); border-radius:10px; }
#my-dialog .tab[aria-selected="true"]{ border-color:var(--accent); color:var(--accent-text,var(--accent));
  box-shadow:inset 0 0 0 1px var(--accent); }
.sf-studio[data-design=uwp] #my-dialog .tab{ border-radius:2px; min-height:32px; box-shadow:0 1px 2px #00000014; }
```

### 5.3 动作按钮
直接用 `<button class="btn">…</button>` / `class="btn btn-accent"` / `class="btn btn-mini"`，**不要**自写按钮配色与动效
（`.btn` 已含 hover/active 与 uwp `transform:none` 覆盖）。

### 5.4 列表卡片错峰入场（明暗 + uwp/my 口径）
```css
/* 默认（studio/my）：淡入上浮 + 按序号错峰 */
.my-list > .card{ animation:fade-up var(--dur-4) var(--ease-out) both; animation-delay:calc(var(--i,0)*36ms);
  transition:transform var(--dur-2) var(--ease-out), box-shadow var(--dur-2) var(--ease), border-color var(--dur-2) var(--ease); }
.my-list > .card:hover{ transform:translateY(-2px); border-color:var(--accent-a40); box-shadow:0 12px 28px rgba(0,0,0,.38); }
/* uwp：压平位移、缩短速率，hover 只换边框 */
.sf-studio[data-design=uwp] .my-list > .card{ animation-duration:var(--uwp-enter-duration,180ms); }
.sf-studio[data-design=uwp] .my-list > .card:hover{ transform:none; border-color:var(--accent); box-shadow:none; }
```
JS 给每张卡写 `style.setProperty('--i', index)`；入场容器加 `.is-entering`，结束后移除，避免 re-render 重放。

### 5.5 新模块接线
1. `editor/js/<name>.js`（ESM，`export` 入口）。
2. `editor/server.js` `STATIC_RESOURCES` 加 `'/editor/js/<name>.js'`。
3. 使用方 `import { … } from './<name>.js'`。
4. 新文案登记 `lang/zh-CN.json`。
5. 安装版：root→payload 复制 + manifest sha256 更新（含新文件条目）。

---

## 6. 提交前 checklist

- [ ] 无硬编码颜色、无自造 `--sf-*` 颜色变量；字段 `color:var(--text)` 非 inherit。
- [ ] uwp 与 material-you 作用域覆盖成对存在（圆角/点击区/边框/焦点）。
- [ ] 弹窗在 body 内、复用骨架与进出场动效（`@starting-style`+`display allow-discrete`）、Esc/遮罩/焦点还原齐全。
- [ ] 新 ESM 已进 `STATIC_RESOURCES`；安装版 payload+manifest 已同步。
- [ ] 新文案已登记 lang（键=原文，动态 ◇）。
- [ ] 动效时长/缓动取自 `--dur-*`/`--ease`（my 交互可用 `--sf-spring`），无硬编码 `.3s ease`。
- [ ] 只动 `transform/opacity/box-shadow/background/border-color`；入场只在变可见时跑，进度/回填不重放。
- [ ] uwp 扁平快（180ms、`transform:none`、面板交 JS 错峰）与 my 弹簧圆润（.42s、位移）口径分别正确。
- [ ] `prefers-reduced-motion` 与 `data-motion=off` 双闸不被绕过；JS 动效经 `uwpMotionOff()` 门控。
- [ ] 明 × 暗 × 主要 design/pack 真实浏览器看过；或明确标注「UI 未浏览器验证」。

> 维护：主题 token/作用域/白名单/动效口径若变化，同步更新本文件与 `docs/PROJECT.md` §4；以代码为准。