/* ESLint flat config —— 只抓「真会出错」的问题，不做风格管制。
 *
 * 为什么不配 indent/quotes/semi：
 *   本项目 JS 是浏览器原生 <script type="module"> + Node 混用，没有 package.json，
 *   也没有构建步骤。历史上 2 空格与 4 空格、单双引号混用是有意为之的（同一文件里
 *   嵌套层级不同），强推风格规则只会产出几百条与正确性无关的噪音，反而让人懒得看。
 *   真正值得拦的是下面这些「改了会静默出错」的东西。
 *
 * 用法：
 *   npx eslint editor/ tools/            # 全部检查
 *   npx eslint editor/ tools/ --fix      # 自动修可修的
 *   npx eslint editor/js/editor.js       # 单文件
 * 说明：根目录不安装依赖，使用 `npx --yes eslint@9 editor/ tools/ tests/ desktop/`。
 */
export default [
  { ignores: ['desktop/node_modules/**', 'desktop/dist/**', 'build/**'] },
  {
    // 浏览器侧：原生 ES module，靠 import/export，不用 node 专属语法
    files: ['editor/**/*.js', 'tools/**/*.mjs', 'tests/**/*.mjs', 'desktop/**/*.mjs', 'desktop/**/*.cjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        window: 'readonly', document: 'readonly', navigator: 'readonly',
        innerWidth: 'readonly', innerHeight: 'readonly',   // 取色器/弹窗夹取视口边界用（浏览器全局，非 window. 前缀写法）
        console: 'readonly', fetch: 'readonly', setTimeout: 'readonly',
        clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly',
        requestAnimationFrame: 'readonly', cancelAnimationFrame: 'readonly',
        alert: 'readonly', confirm: 'readonly', prompt: 'readonly',
        URL: 'readonly', URLSearchParams: 'readonly', TextDecoder: 'readonly',
        TextEncoder: 'readonly', AbortController: 'readonly', Blob: 'readonly',
        FileReader: 'readonly', FormData: 'readonly', Headers: 'readonly',
        Request: 'readonly', Response: 'readonly', localStorage: 'readonly',
        sessionStorage: 'readonly', indexedDB: 'readonly', crypto: 'readonly',
        performance: 'readonly', structuredClone: 'readonly', queueMicrotask: 'readonly',
        Audio: 'readonly', AudioContext: 'readonly', Image: 'readonly',
        XMLHttpRequest: 'readonly', MutationObserver: 'readonly', ResizeObserver: 'readonly',
        IntersectionObserver: 'readonly', Worker: 'readonly', OffscreenCanvas: 'readonly',
        Path2D: 'readonly',   // 画布路径（timeline.js 画圆角矩形用）；补上免得 no-undef 误报
        createImageBitmap: 'readonly',   // 背景图取尺寸/裁剪用（浏览器全局）
        AbortSignal: 'readonly', EventSource: 'readonly', NodeFilter: 'readonly',
        File: 'readonly', FileList: 'readonly',
        HTMLElement: 'readonly', HTMLInputElement: 'readonly', HTMLCanvasElement: 'readonly',
        HTMLVideoElement: 'readonly', HTMLSelectElement: 'readonly', Element: 'readonly', Node: 'readonly', Event: 'readonly',
        CustomEvent: 'readonly', DOMParser: 'readonly', XMLSerializer: 'readonly',
        history: 'readonly', location: 'readonly', screen: 'readonly', getComputedStyle: 'readonly',
        matchMedia: 'readonly', requestIdleCallback: 'readonly', SpeechSynthesisUtterance: 'readonly',
        globalThis: 'readonly', Intl: 'readonly', WeakMap: 'readonly', WeakSet: 'readonly',
        Map: 'readonly', Set: 'readonly', Proxy: 'readonly', Reflect: 'readonly',
        Symbol: 'readonly', Promise: 'readonly', BigInt: 'readonly',
      },
    },
    rules: {
      /* ── 正确性：这些会静默产生错误结果或直接崩 ── */
      'no-undef': 'error',                    // 用了不存在的变量 —— 最容易出真 bug 的一类
      'no-dupe-keys': 'error',
      'no-dupe-args': 'error',
      'no-duplicate-case': 'error',
      'no-unreachable': 'error',
      'no-const-assign': 'error',
      'no-func-assign': 'error',
      'no-self-compare': 'error',
      'no-unsafe-negation': 'error',
      'use-isnan': 'error',                   // x === NaN 永远false，必须 Number.isNaN
      'no-cond-assign': 'error',              // if (x = 1)少写一个 = 号
      'no-constant-condition': ['error', { checkLoops: false }],
      'no-empty': ['error', { allowEmptyCatch: true }],  // 项目大量用空catch 兜底，属既定风格
      'require-atomic-updates': 'off',        // 单线程 Node/浏览器里误报太多
      'no-async-promise-executor': 'error',

      /* ── 疑似错误 ── */
      'no-unused-vars': ['warn', {
        args: 'after-used', argsIgnorePattern: '^_', varsIgnorePattern: '^_',
        caughtErrors: 'none',                 // catch(e){} 的 e 一律不算未使用
      }],
      'no-fallthrough': 'error',
      'no-obj-calls': 'error',
      'no-sparse-arrays': 'error',
      'valid-typeof': 'error',

      /* ── 刻意不启用的规则（试过，噪音大于价值）──
       * no-restricted-properties(Object.prototype): server.js:4118 用的是
       *   Object.prototype.hasOwnProperty.call(p, k) —— 这恰恰是**推荐的安全写法**
       *   （读原型方法而非直接调 p.hasOwnProperty，防止 p 是无原型对象时被覆盖）。
       *   规则无法区分它和"真改原型"，会误报，故不启用。
       * indent / quotes / semi: 见文件头，混用是有意的，强推只产风格噪音。
       */
    },
  },

  /* Node 侧服务端：server.js 用 require/CommonJS + node 内置模块。
   * ⚠ 这里**必须逐个列文件名**，不能写 'editor/*.js' —— editor/ 下有一批"双端复用"模块
   *   （浏览器 import + Node require(esm) 同一份）是 ESM，含 `export` 语句；被当 commonjs
   *   解析会直接报 "import/export may appear only with sourceType: module"，
   *   **整个文件等于没被 lint**（2026-10-11 发现：有 10 个文件一直没被检查过）。 */
  {
    files: [
      'desktop/**/*.cjs',
      'editor/agent-cli.js', 'editor/agent-edit.js', 'editor/agent-mcp.js', 'editor/net-proxy.js',
      'editor/server.js', 'editor/collab-session.js', 'editor/collab-loopback.js', 'editor/collab-discovery.js', 'editor/asr-chunks.js', 'editor/ass-sentences.js', 'editor/audio-slice.js',
      'editor/bcut-asr.js', 'editor/capcut-asr.js', 'editor/cast.js', 'editor/fonts.js',
      'editor/glued-words.js', 'editor/k-line.js', 'editor/llm-text.js', 'editor/project-pack.js',
      'editor/reseg.js', 'editor/secret-store.js', 'editor/speech-gap.js',
      // 视频导出（硬字幕压制/生肉/字幕）：纯 Node 模块，只用 require + node 内置模块
      'editor/hardsub.js',
      'editor/hdr-export.js',
      // ffmpeg/ffprobe 定位与按需自动下载
      'editor/ffmpeg-tool.js',
      // Whisper large-v2（Faster-Whisper-XXL）参数/JSON 适配 + CrispASR token 聚词 + 术语表拼写修复
      'editor/faster-whisper.js', 'editor/crispasr.js', 'editor/glossary-repair.js',
      // 识别模型参数 schema / 默认值 / 范围校验（Whisper 等）
      'editor/asr-params.js',
      // SRT → 逐词 ASS 的纯逻辑（Node require；测试也直接 require 同一份）
      'editor/srt-ass.js',
      // 全片逐词重校对的批量分段纯逻辑
      'editor/realign-batch.js',
      // 全片术语表校对：把确认后的词条合并进方案术语表（纯逻辑，只用 require）
      'editor/glossary-merge.js',
      // 存储空间扫描/清理：纯 Node 逻辑（白名单、不跟随链接），单测直接 require
      'editor/storage-scan.js',
    ],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: {
        require: 'readonly', module: 'writable', exports: 'writable',
        __dirname: 'readonly', __filename: 'readonly', process: 'readonly',
        Buffer: 'readonly', console: 'readonly', setTimeout: 'readonly',
        clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly',
        setImmediate: 'readonly', URL: 'readonly', URLSearchParams: 'readonly',
        TextDecoder: 'readonly', TextEncoder: 'readonly', AbortController: 'readonly',
        AbortSignal: 'readonly', Timeout: 'readonly', Immediate: 'readonly',
        fetch: 'readonly', Blob: 'readonly', FormData: 'readonly', Headers: 'readonly',
        Response: 'readonly', Request: 'readonly', queueMicrotask: 'readonly',
        structuredClone: 'readonly', performance: 'readonly', crypto: 'readonly',
        globalThis: 'readonly', Promise: 'readonly', Symbol: 'readonly',
        Map: 'readonly', Set: 'readonly', WeakMap: 'readonly', WeakSet: 'readonly',
      },
    },
    rules: { 'no-undef': 'error', 'no-dupe-keys': 'error', 'no-unreachable': 'error' },
  },

  /* editor/ 下的"双端复用"模块：同一份文件既被浏览器 import，又被 Node require(esm)。
   * 它们是 ESM（有 export），但也会用到 node 全局（process / Buffer 等），
   * 所以单独给它们加 node 全局、并保持 sourceType: module（与第一块的浏览器全局合并）。 */
  {
    files: [
      'editor/align.js', 'editor/asr-service.js', 'editor/ass-group.js', 'editor/danmaku.js',
      'editor/hotwords.js', 'editor/mt-local.js', 'editor/realign-words.js', 'editor/reflect.js',
      'editor/region-merge.js', 'editor/region.js', 'editor/repair-words.js',
    ],
    languageOptions: {
      sourceType: 'module',
      globals: {
        require: 'readonly', module: 'writable', exports: 'writable',
        __dirname: 'readonly', __filename: 'readonly', process: 'readonly', Buffer: 'readonly',
        setImmediate: 'readonly', global: 'readonly',
      },
    },
    rules: { 'no-undef': 'error', 'no-dupe-keys': 'error', 'no-unreachable': 'error' },
  },

  /* tools/ 与 tests/ 是 **Node 脚本**（跑探针、跑测试、跑发布），不是浏览器代码：
   * 会用 process.exit / Buffer / WebSocket 等浏览器没有的全局。 */
  {
    files: ['tools/**/*.mjs', 'tests/**/*.mjs', 'desktop/**/*.mjs', 'editor/scripts/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        process: 'readonly', Buffer: 'readonly', console: 'readonly',
        global: 'readonly',                  // Node 的 global（karaoke-exhaustive.mjs 的 __dumped 用）
        setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly',
        clearInterval: 'readonly', setImmediate: 'readonly', queueMicrotask: 'readonly',
        URL: 'readonly', URLSearchParams: 'readonly', TextDecoder: 'readonly',
        TextEncoder: 'readonly', AbortController: 'readonly', fetch: 'readonly',
        Blob: 'readonly', FormData: 'readonly', Headers: 'readonly', Response: 'readonly',
        structuredClone: 'readonly', performance: 'readonly', crypto: 'readonly',
        globalThis: 'readonly', Promise: 'readonly', Symbol: 'readonly', Proxy: 'readonly',
        Map: 'readonly', Set: 'readonly', WeakMap: 'readonly', WeakSet: 'readonly',
        Intl: 'readonly', WebSocket: 'readonly',
        /* 探针脚本(tools/*_probe.mjs / *_diag.mjs)跑在 headless 浏览器里，
         * 会驱动真实 DOM 事件与文件拖放，故这些浏览器全局也可用。 */
        DataTransfer: 'readonly', File: 'readonly', FileList: 'readonly',
        PerformanceObserver: 'readonly', MouseEvent: 'readonly', KeyboardEvent: 'readonly',
        PointerEvent: 'readonly', WheelEvent: 'readonly', DragEvent: 'readonly',
        InputEvent: 'readonly', EventTarget: 'readonly', ClipboardEvent: 'readonly',
        DataTransferItemList: 'readonly', DOMRect: 'readonly', NodeList: 'readonly',
        HTMLCollection: 'readonly', getComputedStyle: 'readonly',
        requestAnimationFrame: 'readonly', cancelAnimationFrame: 'readonly',
        HTMLElement: 'readonly', HTMLInputElement: 'readonly', HTMLCanvasElement: 'readonly',
        HTMLVideoElement: 'readonly', HTMLSelectElement: 'readonly', Element: 'readonly',
        Node: 'readonly', Event: 'readonly', CustomEvent: 'readonly', navigator: 'readonly',
        window: 'readonly', document: 'readonly', location: 'readonly', history: 'readonly',
        localStorage: 'readonly', sessionStorage: 'readonly', alert: 'readonly',
      },
    },
    rules: { 'no-unused-vars': 'off' },
  },
  {
    files: ['desktop/**/*.mjs'],
    rules: {
      'no-unused-vars': ['warn', {
        args: 'after-used', argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none',
      }],
    },
  },

  /* tests/jsmod/package.json 只是给镜像目录打 {"type":"module"} 标记，让 .js 能被
   * 当 ESM import；editor/scripts/fetch-vendor.js 是 CommonJS 打包脚本。 */
  {
    files: ['editor/scripts/**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'commonjs',
      globals: {
        require: 'readonly', module: 'writable', exports: 'writable',
        __dirname: 'readonly', __filename: 'readonly', process: 'readonly',
        console: 'readonly', Buffer: 'readonly', fetch: 'readonly',
        setTimeout: 'readonly', clearTimeout: 'readonly', URL: 'readonly',
        AbortController: 'readonly', TextDecoder: 'readonly', TextEncoder: 'readonly',
        globalThis: 'readonly', Promise: 'readonly',
      },
    },
  },

  /* vendor 第三方库注入的全局（由 editor/scripts/fetch-vendor.js 下载到 editor/vendor/）：
   * SubtitlesOctopus 由 assplayer.js:137 直接 new，运行时由 vendor脚本挂在 window 上。 */
  {
    files: ['editor/js/**/*.js'],
    languageOptions: {
      globals: { SubtitlesOctopus: 'readonly' },
    },
  },

  /* 忽略：vendor 第三方代码、测试镜像副本、生成物 */
  {
    ignores: [
      'editor/vendor/**',   // fetch-vendor.js 下载的第三方库，不受本项目规则约束
      'tests/jsmod/**',     // editor/js 的机械副本，改动应发生在 editor/js
      'node_modules/**',
    ],
  },
];
