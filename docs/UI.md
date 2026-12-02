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
   骨架或 `modal.js`；进出场用 `@starting-style` + `transition:… display allow-discrete`；打开记 `lastFocus`、
   `hidden=false/inert=false`、rAF 聚焦；关闭 `inert=true/hidden=true`、还原焦点；Esc 与点遮罩关闭。
   **禁止**把弹窗挂到 `.sf-studio` 之外或给弹窗写死颜色。
6. **新前端 ESM 模块**必须登记进 `editor/server.js` 的 `STATIC_RESOURCES` 白名单（`/editor/js/<name>.js`），
   否则 HTTP 403、`import` 失败连带整块界面崩。安装版还须同步 payload + manifest（见 PROJECT.md §9 / 安装约定）。
7. **新用户可见文案**进 `editor/lang/zh-CN.json`，**键=中文原文**，动态值用 `◇` 占位；`t()` 未命中回退原文。
   `TEXTAREA/INPUT/SELECT` 内容不被 i18n 改写（提示词正文安全）。可用 `tests/gen-lang.mjs` 登记键。
8. **动效尊重 `prefers-reduced-motion: reduce`**（文件已有全局关闭块；新增动效不要绕过）。
9. **验收覆盖矩阵**：明 × 暗 × {studio, uwp, material-you} 至少各看一眼；用本地浏览器回归
   （`SUBFABRIC_BROWSER` 指向 Chrome）。纯 headless `--dump-dom/--screenshot` 对本 SPA 的入场动效/IPC 渲染不全，
   **不能**据此宣称 UI 已验证；要么真实浏览器交互，要么明确写「UI 未浏览器验证」。

---

## 3. 禁止（DON'T，含真实事故）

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

---

## 4. 最小正确配方

### 4.1 弹窗内字段（明暗自适应）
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

### 4.2 自定义页签（复用主题口径）
```css
#my-dialog .tab{ flex:1; padding:8px 12px; font:inherit; font-size:12.5px; font-weight:600; cursor:pointer;
  background:var(--surface,#fff); color:var(--text,#1b201c); border:1px solid var(--line,#d8ddd9); border-radius:10px; }
#my-dialog .tab[aria-selected="true"]{ border-color:var(--accent); color:var(--accent-text,var(--accent));
  box-shadow:inset 0 0 0 1px var(--accent); }
.sf-studio[data-design=uwp] #my-dialog .tab{ border-radius:2px; min-height:32px; box-shadow:0 1px 2px #00000014; }
```

### 4.3 动作按钮
直接用 `<button class="btn">…</button>` / `class="btn btn-accent"` / `class="btn btn-mini"`，**不要**自写按钮配色。

### 4.4 新模块接线
1. `editor/js/<name>.js`（ESM，`export` 入口）。
2. `editor/server.js` `STATIC_RESOURCES` 加 `'/editor/js/<name>.js'`。
3. 使用方 `import { … } from './<name>.js'`。
4. 新文案登记 `lang/zh-CN.json`。
5. 安装版：root→payload 复制 + manifest sha256 更新（含新文件条目）。

---

## 5. 提交前 checklist

- [ ] 无硬编码颜色、无自造 `--sf-*` 颜色变量；字段 `color:var(--text)` 非 inherit。
- [ ] uwp 与 material-you 作用域覆盖成对存在（圆角/点击区/边框/焦点）。
- [ ] 弹窗在 body 内、复用骨架与进出场动效、Esc/遮罩/焦点还原齐全。
- [ ] 新 ESM 已进 `STATIC_RESOURCES`；安装版 payload+manifest 已同步。
- [ ] 新文案已登记 lang（键=原文，动态 ◇）。
- [ ] 明 × 暗 × 主要 design/pack 真实浏览器看过；或明确标注「UI 未浏览器验证」。
- [ ] `prefers-reduced-motion` 不被绕过。

> 维护：主题 token/作用域/白名单若变化，同步更新本文件与 `docs/PROJECT.md` §4；以代码为准。