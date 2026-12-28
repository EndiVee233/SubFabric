import { pixel } from './hdr-curve.js';
import { bands, monitorFrame, plotWave, clipData } from './hdr-monitor.js';

const template = /* HTML */ `<style>
    * {
      box-sizing: border-box;
    }
    :host {
      color-scheme: dark;
      --bg: #101214;
      --panel: #191c20;
      --line: #303338;
      --dim: #9da4ad;
      --mint: #91e5c8;
      --active: #263e37;
    }
    .workspace {
      margin: 0;
      background: var(--bg);
      color: #edf1f3;
      font:
        14px 'Segoe UI',
        'Microsoft YaHei UI',
        sans-serif;
      height: 100dvh;
      display: grid;
      grid-template-rows: 64px 1fr 74px;
      overflow: hidden;
    }
    button,
    select,
    input {
      font: inherit;
      color: inherit;
      accent-color: var(--mint);
    }
    button,
    select,
    .btn {
      background: #292d32;
      border: 1px solid #383d42;
      border-radius: 9px;
      padding: 8px 13px;
      cursor: pointer;
      white-space: nowrap;
    }
    button:hover,
    .btn:hover,
    select:hover {
      background: #383e43;
    }
    button:disabled,
    input:disabled {
      opacity: 0.42;
      cursor: default;
    }
    button:focus-visible,
    input:focus-visible,
    select:focus-visible {
      outline: 2px solid var(--mint);
    }
    header,
    footer,
    .row,
    .seg,
    button,
    .btn {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    header,
    footer {
      padding: 0 24px;
      background: #17191c;
      border-bottom: 1px solid var(--line);
    }
    footer {
      border-top: 1px solid var(--line);
      border-bottom: 0;
    }
    header img {
      width: 34px;
      height: 34px;
      border-radius: 10px;
    }
    header b {
      font-size: 18px;
      letter-spacing: -0.5px;
    }
    header strong {
      font-size: 16px;
      border-left: 1px solid #43464a;
      padding-left: 18px;
      margin-left: 9px;
    }
    .push {
      margin-left: auto;
    }
    small,
    .dim {
      color: var(--dim);
      font-size: 12px;
    }
    .mono,
    output,
    input[type='number'] {
      font:
        12px Consolas,
        monospace;
      font-variant-numeric: tabular-nums;
    }
    svg {
      width: 17px;
      height: 17px;
      fill: none;
      stroke: currentColor;
      stroke-width: 1.7;
      stroke-linecap: round;
      stroke-linejoin: round;
      flex: none;
    }
    main {
      display: grid;
      grid-template-columns: minmax(0, 1fr) clamp(380px, 31vw, 540px);
      min-height: 0;
    }
    article,
    aside {
      min-height: 0;
      overflow: auto;
      scrollbar-width: thin;
      scrollbar-color: #40454b transparent;
    }
    article {
      display: flex;
      flex-direction: column;
      padding: 16px clamp(16px, 2vw, 42px);
      gap: 14px;
    }
    aside {
      background: var(--panel);
      border-left: 1px solid var(--line);
      padding: 20px 22px;
    }
    h2,
    h3,
    p {
      margin: 0;
    }
    h2 {
      font-size: 17px;
    }
    h3 {
      font-size: 14px;
    }
    p {
      font-size: 12px;
      line-height: 1.7;
      color: var(--dim);
    }
    .seg {
      background: #0f1114;
      border: 1px solid #292c30;
      padding: 3px;
      border-radius: 10px;
      gap: 2px;
    }
    .seg button,
    .flat {
      border: 0;
      background: none;
      color: var(--dim);
      padding: 6px 11px;
      font-size: 13px;
      border-radius: 7px;
      justify-content: center;
    }
    .seg button.on,
    .on {
      background: #33393e;
      color: white;
    }
    .seg button:hover,
    .flat:hover {
      background: #272d32;
      color: white;
    }
    #stage {
      min-height: 260px;
      flex: 1;
      display: grid;
      place-items: center;
      background: #08090b;
      border-radius: 12px;
      overflow: hidden;
      position: relative;
    }
    #picture {
      position: relative;
      overflow: hidden;
      container-type: inline-size;
      user-select: none;
    }
    canvas,
    video {
      width: 100%;
      height: 100%;
      display: block;
    }
    #picture canvas,
    #picture video {
      position: absolute;
      inset: 0;
      object-fit: contain;
    }
    #fx {
      position: absolute;
      inset: 0;
      overflow: hidden;
      clip-path: inset(0 0 0 50%);
    }
    #split {
      position: absolute;
      top: 0;
      bottom: 0;
      left: 50%;
      width: 2px;
      background: white;
      cursor: ew-resize;
      touch-action: none;
      box-shadow: 0 0 5px #0006;
    }
    #split:after {
      content: '‹ ›';
      position: absolute;
      top: 50%;
      transform: translate(-50%, -50%);
      color: #15181d;
      background: white;
      border-radius: 50%;
      width: 32px;
      height: 32px;
      display: grid;
      place-items: center;
      font: bold 19px Arial;
    }
    .tag {
      position: absolute;
      top: 14px;
      left: 15px;
      border-radius: 6px;
      background: #090b11c9;
      color: white;
      font: 600 11px 'Segoe UI';
      letter-spacing: 1px;
      padding: 6px 10px;
    }
    #right {
      left: auto;
      right: 15px;
      color: var(--mint);
    }
    #strip {
      height: 47px;
      position: relative;
      overflow: hidden;
      border-radius: 7px;
      background: #24272d;
      cursor: pointer;
      flex: none;
    }
    #seek {
      width: 100%;
      height: 100%;
      position: absolute;
      inset: 0;
      opacity: 0;
      cursor: pointer;
      margin: 0;
    }
    #needle {
      position: absolute;
      top: 0;
      height: 100%;
      background: var(--mint);
      width: 2px;
      box-shadow: 0 0 7px black;
      pointer-events: none;
    }
    #needle:after {
      content: '';
      position: absolute;
      left: -5px;
      border: 6px solid transparent;
      border-top: 9px solid var(--mint);
    }
    #strip:focus-within {
      outline: 1px solid var(--mint);
    }
    #transport {
      gap: 4px;
    }
    #transport button {
      padding: 5px 8px;
    }
    #choices {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px;
    }
    .choice {
      display: flex;
      align-items: center;
      gap: 12px;
      border: 1px solid #393d42;
      padding: 14px;
      border-radius: 13px;
      background: var(--panel);
      cursor: pointer;
    }
    .choice:has(:checked) {
      border-color: #6eb59e;
      background: #1b2e2b;
    }
    .choice svg {
      width: 22px;
      height: 22px;
      color: var(--mint);
    }
    .choice small {
      display: block;
      margin-top: 4px;
    }
    .choice input {
      margin-left: auto;
      width: 17px;
      height: 17px;
    }
    #tabs {
      display: flex;
      border-bottom: 1px solid var(--line);
      gap: 4px;
      margin: 14px 0 17px;
      justify-content: space-between;
    }
    #tabs button {
      padding: 10px 3px;
      border: 0;
      border-radius: 0;
      background: none;
      color: var(--dim);
      font-size: 13px;
      border-bottom: 2px solid transparent;
    }
    #tabs .selected {
      color: var(--mint);
      border-color: var(--mint);
    }
    #preset {
      min-width: 115px;
      background: var(--active);
      color: var(--mint);
      border-color: #37564d;
    }
    #graph {
      background: #101316;
      border: 1px solid var(--line);
      border-radius: 12px;
      padding: 13px;
      margin: 12px 0 18px;
    }
    #plot {
      height: 165px;
      cursor: crosshair;
      touch-action: none;
      margin: 6px 0;
    }
    #graph .mono,
    .accent {
      color: var(--mint);
    }
    .field {
      display: grid;
      grid-template-columns: 1fr auto;
      gap: 7px;
      align-items: center;
      margin: 15px 0;
      font-size: 13px;
    }
    .field input[type='range'] {
      grid-column: 1/-1;
      width: 100%;
      height: 5px;
      margin: 4px 0 6px;
      cursor: pointer;
    }
    input[type='number'] {
      width: 72px;
      text-align: right;
      border: 1px solid #383c42;
      padding: 6px;
      border-radius: 6px;
      background: #111417;
      font-size: 13px;
    }
    input[type='checkbox'].toggle {
      appearance: none;
      width: 34px;
      height: 20px;
      border-radius: 14px;
      background: #51565e;
      cursor: pointer;
      margin: 0;
      padding: 3px;
    }
    .toggle:before {
      content: '';
      display: block;
      background: white;
      border-radius: 50%;
      height: 14px;
      width: 14px;
      transition: 0.15s;
    }
    .toggle:checked {
      background: var(--mint) !important;
    }
    .toggle:checked:before {
      transform: translateX(14px);
      background: #142a24;
    }
    details {
      border-top: 1px solid var(--line);
      padding: 15px 0;
    }
    summary {
      cursor: pointer;
      color: #ced5d9;
      font-size: 13px;
    }
    .primary {
      padding: 12px 21px;
      border-radius: 12px;
      font-weight: 650;
      color: #112720;
      background: var(--mint);
      border: 0;
    }
    .primary:hover {
      background: #b3f2dc;
    }
    #summary {
      max-width: 34vw;
      white-space: nowrap;
      text-overflow: ellipsis;
      overflow: hidden;
    }
    dialog {
      background: #1c2024;
      color: white;
      border: 1px solid #424549;
      border-radius: 18px;
      padding: 24px;
      width: min(460px, 94vw);
    }
    dialog::backdrop {
      background: #0009;
      backdrop-filter: blur(4px);
    }
    dialog p {
      margin: 15px 0;
    }
    #files {
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      line-height: 1.9;
      color: var(--mint);
    }
    [hidden] {
      display: none !important;
    }
    #name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 27vw;
    }
    @media (max-height: 800px) {
      .workspace {
        grid-template-rows: 54px 1fr 60px;
      }
      article {
        gap: 9px;
        padding-block: 10px;
      }
      #strip {
        height: 35px;
      }
      .choice {
        padding: 9px 12px;
      }
      #plot {
        height: 130px;
      }
    }
    @media (max-width: 1060px) {
      .extra {
        display: none;
      }
      article {
        padding-inline: 12px;
      }
      aside {
        padding: 14px;
      }
      footer,
      header {
        padding: 0 12px;
      }
      .choice {
        gap: 7px;
      }
      .choice small {
        font-size: 11px;
      }
    }
    @media (max-width: 850px) {
      .workspace {
        display: block;
        overflow: auto;
      }
      header {
        height: 56px;
      }
      main {
        display: block;
      }
      article,
      aside {
        overflow: visible;
      }
      #stage {
        min-height: 0;
        aspect-ratio: 16/9;
        flex: auto;
      }
      footer {
        position: sticky;
        bottom: 0;
        padding-block: 9px;
        z-index: 3;
        flex-wrap: wrap;
      }
      footer #summary,
      header b,
      #name,
      .choice svg {
        display: none;
      }
      footer select {
        max-width: 126px;
      }
      .primary {
        padding: 10px;
      }
      .choice {
        padding: 9px;
      }
      .seg button {
        padding-inline: 7px;
      }
      #tabs {
        position: sticky;
        top: 0;
        background: var(--panel);
        z-index: 1;
      }
    }

    :host {
      display: block;
      width: 100%;
      height: 100%;
    }
    #directory {
      min-width: 90px;
      flex: 1;
      background: #101216;
      border: 1px solid var(--line);
      padding: 10px;
      border-radius: 8px;
    }
    #target {
      max-width: 27vw;
    }
    #home,
    #state,
    #output {
      overflow-wrap: anywhere;
    }
    #output:empty {
      display: none;
    }
    #output {
      color: var(--mint);
    }
    #position {
      flex: 1;
      min-width: 20px;
    }
    #state {
      max-width: 38%;
      line-height: 1.35;
    }
    #scope {
      padding: 7px 12px;
      background: #0a0d10;
      border-radius: 9px;
    }
    #wave {
      height: 104px;
    }
    #stage {
      min-height: 210px;
    }
    #legend {
      display: flex;
      gap: 3px;
      flex-wrap: wrap;
      font-size: 11px;
    }
    #legend span {
      flex: 1;
      text-align: center;
      border-top: 5px solid;
      padding-top: 3px;
      white-space: nowrap;
    }
    #nav {
      gap: 4px;
    }
    #nav button {
      padding: 2px 7px;
    }
    #strip {
      height: 37px;
    }
    #strip:focus-within {
      outline: 1px solid var(--mint);
    }
    #name {
      max-width: 17vw;
    }
    #picture {
      max-width: 100%;
      max-height: 100%;
    }
    #picture canvas {
      image-rendering: auto;
    }
    #time,
    #where {
      white-space: nowrap;
    }
    #external.on {
      color: var(--mint);
    }
    #fields {
      padding-bottom: 15px;
    }
    #scope,
    #strip,
    #choices,
    #nav,
    #transport {
      flex-shrink: 0;
    }
    #statusBox {
      position: absolute;
      max-width: 80%;
      padding: 12px;
      text-align: center;
      background: #12161ade;
      border-radius: 12px;
      color: #f5fbff;
      overflow-wrap: anywhere;
    }
    @media (max-width: 1220px) {
      #name,
      #summary,
      header .extra {
        display: none;
      }
      header,
      footer {
        gap: 6px;
        padding: 0 10px;
      }
      #home {
        max-width: 19vw;
      }
      #state {
        max-width: 27%;
      }
    }
    @media (max-width: 960px) {
      #home,
      header b {
        display: none;
      }
      .workspace {
        overflow: auto;
      }
      header {
        flex-wrap: wrap;
      }
      #target {
        max-width: 30vw;
      }
      #stage {
        min-height: 175px;
      }
    }
    #home {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 28vw;
    }
    @media (min-width: 851px) and (max-height: 800px) {
      #stage { min-height: 150px; }
      #wave { height: 82px; }
      #scope { padding-block: 4px; }
      article { gap: 7px; }
      #output { line-height: 1.3; }
    }
  </style>
  <div class="workspace">
    <header>
      <img src="/editor/assets/app-logo.png" /><b>SubFabric</b><strong>HDR 导出</strong
      ><span class="dim extra">/</span><span class="dim" id="name"></span>
      <div class="row push">
        <small id="home"></small
        ><select id="target" aria-label="外接显示器"></select>
        <button id="external">外屏全屏</button><button id="exit">返回</button>
      </div>
    </header>
    <main>
      <article>
        <div class="row">
          <h3>画面预览</h3>
          <small id="state" role="status"></small>
          <div class="seg push" id="modes">
            <button>原片</button><button class="on">左右对比</button><button>SDR 映射</button><button>伪色</button>
          </div>
        </div>
        <div id="stage">
          <div id="picture">
            <canvas id="base"></canvas>
            <div id="fx"><canvas id="enh"></canvas></div>
            <div id="split" role="slider" tabindex="0" aria-label="分屏位置"></div>
            <span class="tag" id="left">SDR</span><span class="tag" id="right">PQ → SDR</span>
          </div>
          <div id="statusBox"></div>
        </div>
        <div class="row" id="transport">
          <button class="flat" id="play" autofocus title="播放或暂停（空格）"></button><span class="mono" id="time"></span
          ><span class="mono dim" id="duration"></span><small id="res" class="push extra"></small
          ><button id="cc" class="flat on" title="熟肉字幕预览">CC</button
          ><button class="flat" id="waveToggle">波形图</button
          ><button class="flat" id="restore" title="重新渲染"><i data-i="reset"></i></button>
        </div>
        <div id="legend" hidden></div>
        <div id="scope" hidden>
          <div class="row"><small>亮度波形 · nit</small><span class="push mono accent" id="maximum"></span></div>
          <canvas id="wave"></canvas>
        </div>
        <div id="strip">
          <canvas id="frames"></canvas>
          <div id="needle"></div>
          <input type="range" id="seek" min="0" max="10000" value="3700" aria-label="定位时间" />
        </div>
        <div class="row" id="nav">
          <button class="flat" id="prev">−3 s</button
          ><input id="position" type="range" min="0" step=".01" aria-label="项目位置" /><button
            class="flat"
            id="next"
          >
            +3 s</button
          ><small id="where"></small>
        </div>
        <div id="choices">
          <label class="choice"
            ><i data-i="film"></i>
            <div><b>HDR 生肉</b><small>仅画面与原声音轨</small></div>
            <input type="checkbox" id="raw" /></label
          ><label class="choice"
            ><i data-i="cc"></i>
            <div><b>HDR 熟肉</b><small>烧入双语与逐词高亮</small></div>
            <input type="checkbox" id="burn" checked
          /></label>
        </div>
        <p id="output"></p>
      </article>
      <aside>
        <div class="row">
          <h2>逆色调映射</h2>
          <select class="push" id="preset" aria-label="预设"></select
          ><button class="flat" id="reset" title="重置当前预设"><i data-i="reset"></i></button>
        </div>
        <div id="tabs"></div>
        <div id="heading" class="row">
          <h3 id="title"></h3>
          <small class="push" id="counter"></small>
        </div>
        <div id="graph">
          <div class="row"><small>输出亮度 · nit</small><span class="mono push" id="readout"></span></div>
          <canvas id="plot"></canvas>
          <div class="row"><small>横拖起始点 · 纵拖峰值</small><small class="push">SDR 输入</small></div>
        </div>
        <p id="hint"></p>
        <div id="fields"></div>
      </aside>
    </main>
    <footer>
      <select id="codec" aria-label="编码">
        <option>HEVC Main10</option>
        <option>AV1 10bit</option></select
      ><select id="accel" aria-label="加速">
        <option>自动 · GPU 优先</option>
        <option>NVIDIA NVENC</option>
        <option>AMD AMF</option>
        <option>Intel QSV</option>
        <option>CPU</option></select
      ><input id="directory" placeholder="导出目录" aria-label="导出目录" /><button id="browse">
        <i data-i="folder"></i>浏览</button
      ><button id="settings" class="flat" title="编码设置"><i data-i="tune"></i></button
      ><span class="dim push" id="summary"></span
      ><button class="primary" id="go"><i data-i="export"></i><span id="action"></span></button>
    </footer>
    <dialog id="encoding">
      <h2>编码设置</h2>
      <label class="field"
        >画质 · 数值越小越清晰<input type="number" required value="23" min="0" max="63" id="quality" /></label
      ><label class="field"
        >线程 · 0 为自动<input type="number" required id="threads" value="0" min="0" max="64" /></label
      ><label class="field">覆盖同名文件<input class="toggle" type="checkbox" id="overwrite" /></label
      ><button class="primary" id="done">完成</button>
    </dialog>

    <video muted playsinline loop hidden id="clock"></video>
  </div>`;

export function openHdrStudio({ pid, schema, initial, editorVideo, subtitle, browse, submit }) {
  const host = document.createElement('dialog');
  host.id = 'sf-hdr-studio';
  host.style.cssText =
    'border:0;padding:0;margin:0;width:100vw;height:100dvh;max-width:none;max-height:none;overflow:hidden;background:#101214';
  const shell = document.createElement('div');
  host.append(shell);
  const root = shell.attachShadow({ mode: 'open' });
  root.innerHTML = template;
  const $ = (id) => root.getElementById(id);
  document.body.append(host);
  host.showModal();
  editorVideo?.pause();
  const icons = {
    folder: 'M2 6V4h8l3 3h9v3M2 6v14h17l3-10H5l-3 10',
    full: 'M9 3H3v6m12-6h6v6M3 15v6h6m12-6v6h-6',
    reset: 'M3 4v6h6M3 10a9 9 0 1 1 1 7',
    cc: 'M2 5h20v14H2z M10 10a3 3 0 1 0 0 4m9-4a3 3 0 1 0 0 4',
    film: 'M2 3h20v18H2zM6 3v18M18 3v18M2 8h4M2 15h4M18 8h4M18 15h4',
    tune: 'M3 7h4m4 0h10M3 17h10m4 0h4M7 4h4v6H7zM13 14h4v6h-4z',
    export: 'M12 3v12m-5-5 5 5 5-5M4 14v6h16v-6',
    play: 'M6 4v16l14-8z',
    pause: 'M8 5v14m8-14v14',
  };
  function icon(k) {
    return '<svg viewBox="0 0 24 24"><path d="' + icons[k] + '"/></svg>';
  }
  root.querySelectorAll('[data-i]').forEach((i) => (i.outerHTML = icon(i.dataset.i)));

  const keys = Object.keys(schema.groups),
    defs = Object.assign({}, ...Object.values(schema.groups));
  const defaults = Object.fromEntries(Object.entries(defs).map(([k, d]) => [k, d[1]]));
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  let o = { ...defaults, ...initial.values },
    tab = 0,
    current = initial.preset || '自然',
    mode = 1,
    split = 0.46;
  let at = editorVideo?.currentTime || 0,
    clip,
    frame = -1,
    busy = false,
    timer,
    request,
    revision = 0,
    active = true;
  let external,
    previewUrl,
    showCC = true,
    animation,
    baseImage,
    mappedImage,
    density;
  const clock = $('clock'),
    source = $('base'),
    mapped = $('enh');
  clock.muted = true;
  const sdr = document.createElement('canvas');
  host.setAttribute('aria-label', 'HDR 导出工作区');
  const projectValid = () => window.__sfCurrentProjectId?.() === pid;
  function status(text) {
    $('statusBox').textContent = text;
    $('statusBox').hidden = !text;
  }
  function time(t) {
    return [Math.floor(t / 60), Math.floor(t % 60), Math.floor(100 * t) % 100]
      .map((v) => String(v).padStart(2, '0'))
      .join(':').replace(/:(\d{2})$/,'.$1');
  }
  function position(t) {
    const n = clip?.info.duration || editorVideo?.duration || 0;
    $('position').max = Math.max(0, n - 0.1);
    $('position').value = t;
    $('where').textContent = time(t) + ' / ' + time(n);
  }
  function jump(t) {
    at = clamp(t, 0, +$('position').max);
    position(at);
    schedule();
  }
  $('position').oninput = (e) => jump(+e.target.value);
  $('prev').onclick = () => jump(at - 3);
  $('next').onclick = () => jump(at + 3);
  $('restore').onclick = () => schedule(0);
  $('cc').onclick = () => {
    showCC = !showCC;
    sync();
  };
  $('waveToggle').onclick = () => {
    $('scope').hidden = !$('scope').hidden;
    $('waveToggle').classList.toggle('on', !$('scope').hidden);
    repaint(true);
  };
  bands.forEach(([n, color], i) => {
    const el = document.createElement('span');
    el.style.borderColor = color;
    el.textContent = (i ? bands[i - 1][0] : 0) + (Number.isFinite(n) ? '–' + n : '+ nit');
    $('legend').append(el);
  });
  function reference(index) {
    const { ref } = clip.frame(index);
    for (let j = 0, k = 0; j < ref.length; j += 3, k += 4) {
      baseImage.data[k] = ref[j];
      baseImage.data[k + 1] = ref[j + 1];
      baseImage.data[k + 2] = ref[j + 2];
      baseImage.data[k + 3] = 255;
    }
    source.getContext('2d').putImageData(baseImage, 0, 0);
  }
  function resize() {
    if (!clip) return;
    const { width, height, count } = clip.info;
    const box = $('stage'),
      w = Math.min(box.clientWidth, (box.clientHeight * width) / height);
    $('picture').style.width = w + 'px';
    $('picture').style.height = (w * height) / width + 'px';
    const strip = $('frames'),
      ctx = strip.getContext('2d');
    strip.width = strip.clientWidth;
    strip.height = strip.clientHeight;
    const n = Math.min(count, Math.max(1, Math.round(((strip.width / strip.height) * height) / width)));
    for (let i = 0; i < n; i++) {
      reference(Math.floor((i / n) * count));
      ctx.drawImage(source, (strip.width * i) / n, 0, strip.width / n - 1, strip.height);
    }
    repaint(true);
    chart();
  }
  function repaint(force = false) {
    if (!clip) return;
    const { sw, count, start } = clip.info;
    const index = clamp(Math.floor(clock.currentTime * 15 + 0.001), 0, count - 1);
    if (!force && frame === index) return;
    frame = index;
    reference(index);
    const { pq } = clip.frame(index);
    const max = monitorFrame(
      pq,
      mappedImage.data,
      clip.options.white,
      clip.options.peak,
      mode === 3,
      $('scope').hidden ? null : density,
      sw
    );
    mapped.getContext('2d').putImageData(mappedImage, 0, 0);
    if (!$('scope').hidden) {
      plotWave($('wave'), density, sw, clip.options.peak, clip.options.white);
      $('maximum').textContent = '采样峰值 ' + Math.round(max) + ' nit';
    }
    $('time').textContent = time(start + clock.currentTime);
    $('duration').textContent = '· ' + (count / 15).toFixed(1) + ' s';
    $('seek').value = index;
    $('needle').style.left = (index / Math.max(1, count - 1)) * 100 + '%';
    if (external?.ready && external.pq === false && !external.pending) {
      if (mode === 3) {
        monitorFrame(pq, mappedImage.data, clip.options.white, clip.options.peak, false, null, sw);
        sdr.getContext('2d').putImageData(mappedImage, 0, 0);
      }
      const target = external;
      target.pending = true;
      createImageBitmap(mode === 3 ? sdr : mapped)
        .then((bitmap) => {
          if (target === external && !target.pq) target.bus.postMessage(bitmap);
          bitmap.close();
        })
        .catch(() => {
          target.pending = false;
        });
    }
    if (external?.pq && !clock.paused && index % 10 === 0) sendTime();
  }
  function tick() {
    repaint();
    if (active && !clock.paused) animation = requestAnimationFrame(tick);
  }
  function sendTime() {
    if (external?.pq) external.bus.postMessage({ kind: 'clock', time: clock.currentTime, play: !clock.paused });
  }
  clock.onplay = () => {
    $('play').innerHTML = icon('pause');
    cancelAnimationFrame(animation);
    tick();
    sendTime();
  };
  clock.onpause = () => {
    $('play').innerHTML = icon('play');
    sendTime();
  };
  clock.onseeked = () => {
    repaint();
    sendTime();
  };
  clock.onerror = () => {
    if (active && clock.hasAttribute('src')) status('无法解码 10 位 VP9 预览，请检查系统解码支持');
  };
  $('play').innerHTML = icon('play');
  $('play').onclick = () => {
    if (clip) {
      if (clock.paused) clock.play().catch(() => status('预览播放失败'));
      else clock.pause();
    }
  };
  $('seek').oninput = (e) => {
    if (clip) {
      clock.currentTime = +e.target.value / 15;
      repaint();
      sendTime();
    }
  };
  function schedule(delay = 380) {
    clearTimeout(timer);
    request?.abort();
    const id = ++revision;
    $('state').textContent = '等待渲染…';
    timer = setTimeout(async () => {
      if (!projectValid()) return close();
      const ctl = (request = new AbortController());
      const options = { ...o },
        burn = showCC && $('burn').checked;
      $('state').textContent = '渲染预览中…';
      if (!clip) status('正在渲染 10 位 PQ 预览…');
      try {
        const r = await fetch('/api/projects/' + encodeURIComponent(pid) + '/export-video/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: ctl.signal,
          body: JSON.stringify({ at, hdr: options, burn, subtitleText: burn ? subtitle() : null }),
        });
        if (!r.ok) throw Error((await r.json()).error || r.status);
        const info = JSON.parse(r.headers.get('X-SF-HDR'));
        const data = await r.arrayBuffer();
        if (id !== revision || !active) return;
        const resume = !clock.paused;
        const offset = clip?.info.start === info.start ? clock.currentTime : 0;
        clock.pause();
        clip = { ...clipData(data, info), options };
        frame = -1;
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        clock.src = previewUrl = URL.createObjectURL(clip.blob);
        clock.onloadeddata = () => {
          if (id !== revision || !active) return;
          clock.currentTime = offset;
          if (resume) clock.play().catch(() => {});
          repaint(true);
          sendTime();
        };
        for (const c of [source, mapped, sdr]) {
          c.width = info.sw;
          c.height = info.sh;
        }
        baseImage = source.getContext('2d').createImageData(info.sw, info.sh);
        mappedImage = mapped.getContext('2d').createImageData(info.sw, info.sh);
        density = new Uint16Array(info.sw * 128);
        $('seek').max = info.count - 1;
        $('state').textContent = '15 fps · 静音';
        $('res').textContent = info.width + ' × ' + info.height + ' · PQ';
        position(info.start);
        resize();
        status('');
        sendClip();
      } catch (e) {
        if (ctl.signal.aborted || !active) return;
        $('state').textContent = '预览失败';
        status(e.message);
      }
    }, delay);
  }

  const path = '/editor/preview.html#';
  const displayText = (d) => {
    const state =
      d.mode === 2
        ? 'HDR 已开启'
        : d.mode === 1
          ? '广色域 · HDR 未开启'
          : d.supported === 1
            ? 'HDR 未开启'
            : d.supported === 0
              ? 'SDR'
              : 'HDR 状态未知';
    return (d.label || '显示器 ' + d.number) + ' · ' + state + (d.bits ? ' · ' + d.bits + ' bit' : '');
  };
  function screens() {
    const state = window.__sfScreens,
      select = $('target');
    const keep = select.value,
      list = state?.displays || [];
    $('home').textContent = state?.home
      ? displayText(state.home)
      : matchMedia('(dynamic-range: high)').matches
        ? '当前屏 HDR'
        : '当前屏 SDR';
    select.replaceChildren();
    for (const d of list) select.add(new window.Option(displayText(d), String(d.id)));
    if (!list.length) select.add(new window.Option(state ? '未连接外屏' : '桌面版支持双屏', ''));
    select.value =
      list.find((d) => String(d.id) === keep)?.id ?? list.find((d) => d.mode === 2)?.id ?? list[0]?.id ?? '';
    $('external').disabled = !list.length;
    if (external) {
      if (!list.some((d) => d.id === external.id) || (external.ack && state.key !== external.key))
        return stopExternal(false);
      if (state.key === external.key) external.ack = true;
      if (external.ready) external.bus.postMessage('screen');
    }
  }
  function stopExternal(notify = true) {
    if (!external) return;
    const old = external;
    external = null;
    clearTimeout(old.timer);
    old.bus.close();
    if (notify && (!window.__sfScreens?.key || window.__sfScreens.key === old.key)) window.open(path + 'stop');
    $('target').disabled = false;
    $('external').textContent = '外屏全屏';
    $('external').classList.remove('on');
    $('output').textContent = '';
  }
  function sendClip() {
    if (!clip || !external?.ready || external.pq === undefined) return;
    if (external.pq) {
      external.bus.postMessage({ kind: 'pq', blob: clip.blob, time: clock.currentTime, play: !clock.paused });
      $('output').textContent = '外屏正在载入 PQ 短片…';
    } else {
      $('output').textContent = '外屏使用 SDR 色调映射，未确认 HDR 输出或解码不可用';
      external.pending = false;
      repaint(true);
    }
  }
  $('external').onclick = () => {
    if (external) return stopExternal();
    if (window.__sfScreens?.key) {
      $('output').textContent = '请先退出编辑器的双屏预览';
      return;
    }
    const id = Number($('target').value);
    const key = crypto.randomUUID(),
      bus = new globalThis.BroadcastChannel('sf-preview-' + key);
    const target = (external = { key, id, bus });
    target.timer = setTimeout(() => {
      if (external !== target) return;
      stopExternal();
      $('output').textContent = '外屏未响应，请重新连接';
    }, 8000);
    $('target').disabled = true;
    $('external').textContent = '停止外屏';
    $('external').classList.add('on');
    bus.onmessage = ({ data }) => {
      if (external !== target) return;
      if (data === 'closed') return stopExternal(false);
      if (data === 'ready') {
        target.ready = true;
        clearTimeout(target.timer);
        bus.postMessage('screen');
      }
      if (data === 'decode-failed') {
        target.failed = true;
        target.pq = false;
        sendClip();
      }
      if (data === 'drawn') target.pending = false;
      if (data === 'pq-ready') $('output').textContent = '外屏正在播放 10 位 PQ · BT.2020 · 短片循环';
      if (data?.kind === 'screen') {
        const display = window.__sfScreens.displays.find((d) => d.id === id);
        const pq = !target.failed && (display?.mode === 2 || ((display?.mode ?? -1) < 0 && data.high));
        if (target.pq !== pq) {
          target.pq = pq;
          sendClip();
        }
      }
    };
    window.open(path + id + ':' + key + ':1:hdr');
  };
  window.addEventListener('sf-screens', screens);
  const checkScreens = () => {
    if (window.__sfScreens) window.open(path + 'colors');
  };
  const checkTimer = setInterval(() => {
    if (!projectValid()) close();
    else checkScreens();
  }, 15000);
  screens();
  checkScreens();

  function compare() {
    $('legend').hidden = mode !== 3;
    $('right').textContent = mode === 3 ? '亮度伪色' : 'PQ → SDR';
    repaint(true);
    $('fx').style.clipPath = 'inset(0 0 0 ' + (mode === 1 ? split * 100 : mode === 0 ? 100 : 0) + '%)';
    $('split').hidden = mode !== 1;
    $('split').style.left = split * 100 + '%';
    $('split').setAttribute('aria-valuenow', Math.round(split * 100));
    $('left').hidden = mode >= 2;
    $('right').hidden = mode === 0;
    [...$('modes').children].forEach((b, i) => b.classList.toggle('on', mode === i));
  }
  function drag(el, fn) {
    el.onpointerdown = (e) => {
      el.setPointerCapture(e.pointerId);
      fn(e, true);
    };
    el.onpointermove = (e) => {
      if (el.hasPointerCapture(e.pointerId)) fn(e, false);
    };
  }
  drag($('split'), (e) => {
    let b = $('picture').getBoundingClientRect();
    split = clamp((e.clientX - b.left) / b.width, 0.03, 0.97);
    compare();
  });
  $('split').onkeydown = (e) => {
    if (e.key.startsWith('Arrow')) {
      split = clamp(split + (e.key === 'ArrowRight' ? 0.03 : -0.03), 0.03, 0.97);
      compare();
    }
  };
  [...$('modes').children].forEach(
    (b, i) =>
      (b.onclick = () => {
        mode = i;
        compare();
      })
  );
  function nits(p) {
    let v = p ** (32 / 2523);
    return 10000 * (Math.max(0, v - 3424 / 4096) / (2413 / 128 - (2392 / 128) * v)) ** (16384 / 2610);
  }
  let dot, scale;
  function chart() {
    if (tab) return;
    let el = $('plot'),
      w = el.clientWidth,
      h = el.clientHeight;
    if (!w) return;
    let c = el.getContext('2d');
    el.width = w * 2;
    el.height = h * 2;
    c.scale(2, 2);
    const X = (x) => 37 + (w - 47) * x,
      Y = (n) => h - 22 - ((h - 32) * n) / o.peak;
    scale = [X(0), X(1), Y(0), Y(o.peak)];
    c.font = '11px Consolas';
    c.fillStyle = '#8d959d';
    c.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      let q = i / 4,
        x = X(q),
        y = Y(q * o.peak);
      c.strokeStyle = '#292f34';
      c.beginPath();
      c.moveTo(x, Y(0));
      c.lineTo(x, 10);
      c.moveTo(X(0), y);
      c.lineTo(X(1), y);
      c.stroke();
      c.textAlign = 'right';
      c.fillText(Math.round(o.peak * q), 30, y + 4);
      c.textAlign = 'center';
      c.fillText(i * 25 + '%', x - 4, h - 3);
    }
    let f = (x) => nits(pixel([x, x, x], o)[0]);
    c.beginPath();
    for (let i = 0; i <= 200; i++) c.lineTo(X(i / 200), Y(f(i / 200)));
    c.lineWidth = 2;
    c.strokeStyle = '#91e5c8';
    c.stroke();
    c.lineTo(X(1), Y(0));
    c.lineTo(X(0), Y(0));
    let g = c.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, '#91e5c84c');
    g.addColorStop(1, '#91e5c800');
    c.fillStyle = g;
    c.fill();
    c.setLineDash([4, 4]);
    c.strokeStyle = '#ebb376';
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(X(0), Y(o.white));
    c.lineTo(X(1), Y(o.white));
    c.stroke();
    c.setLineDash([]);
    dot = [X(o.knee / 100), Y(f(o.knee / 100))];
    for (let [x, y] of [dot, [X(1), Y(o.peak)]]) {
      c.beginPath();
      c.arc(x, y, 5, 0, Math.PI * 2);
      c.fillStyle = '#12181b';
      c.strokeStyle = '#91e5c8';
      c.lineWidth = 2;
      c.fill();
      c.stroke();
    }
    $('readout').textContent = '参考白 ' + o.white + '  /  峰值 ' + o.peak;
  }
  let handle, origin;
  drag($('plot'), (e, start) => {
    let r = $('plot').getBoundingClientRect(),
      x = e.clientX - r.left,
      y = e.clientY - r.top;
    if (start) {
      handle = x > scale[1] - 20 && y < 30 ? 'peak' : 'knee';
      origin = [e.clientY, o.peak];
    }
    change(
      handle,
      handle === 'peak'
        ? origin[1] * Math.pow(2, (origin[0] - e.clientY) / 65)
        : (100 * (x - scale[0])) / (scale[1] - scale[0])
    );
  });
  function change(k, v) {
    const [, def, min, max, step] = defs[k];
    o[k] = typeof def === 'boolean' ? v : +clamp(min + Math.round((v - min) / step) * step, min, max).toFixed(4);
    $('preset').value = '自定义';
    sync();
  }
  function sync() {
    for (const k of Object.keys(defs)) {
      for (let el of root.querySelectorAll('[data-k="' + k + '"]')) {
        if (el.type === 'checkbox') el.checked = o[k];
        else el.value = o[k];
        el.disabled =
          (!o.independent && ['zh', 'en', 'unsung'].includes(k)) ||
          (!o.adaptive && ['percentile', 'adapt'].includes(k));
      }
    }
    let n = +$('raw').checked + +$('burn').checked;
    $('go').disabled = !n;
    $('action').textContent = n ? '开始导出 · ' + n + ' 份' : '选择输出';
    $('summary').textContent = 'BT.2020  /  PQ  ·  ' + o.peak + ' nit  ·  10 bit';
    $('cc').disabled = !$('burn').checked;
    $('cc').classList.toggle('on', showCC && $('burn').checked);
    $('hint').textContent = [
      '',
      '调节暗部和局部纹理。细节恢复过高可能产生光晕。',
      '原始 BT.709 颜色映射到 BT.2020。建议先小幅调整饱和度。',
      '启用场景、亮区或界面保护后，正式导出会先扫描视频。静态界面通过亮度和边缘估算。',
      '英文逐词高亮锁定在 ' + o.peak + ' nit，随目标峰值变化。普通字幕亮度受峰值限制。',
    ][tab];
    chart();
    schedule();
  }
  function panel() {
    [...$('tabs').children].forEach((b, i) => b.classList.toggle('selected', tab === i));
    $('graph').hidden = !!tab;
    $('title').textContent = keys[tab];
    let list = Object.entries(schema.groups[keys[tab]]);
    $('counter').textContent = list.length + ' 项';
    $('fields').replaceChildren();
    let box = $('fields');
    list.forEach(([k, [label, def, min, max, step]], i) => {
      if (!tab && i === 4) {
        box = document.createElement('details');
        box.innerHTML = '<summary>高光与曲线细调</summary>';
        $('fields').append(box);
      }
      let row = document.createElement('div');
      row.className = 'field';
      row.innerHTML =
        '<label></label>' +
        (typeof def === 'boolean' ? '<input type=checkbox class=toggle>' : '<input type=number><input type=range>');
      row.firstChild.textContent = label;
      row.firstChild.htmlFor = 'v' + k;
      [...row.querySelectorAll('input')].forEach((el, j) => {
        el.dataset.k = k;
        el.id = (j ? 'r' : 'v') + k;
        el.setAttribute('aria-label', label);
        if (el.type === 'checkbox') el.onchange = () => change(k, el.checked);
        else {
          Object.assign(el, { min, max, step });
          el.title = min + ' – ' + max;
          el[el.type === 'range' ? 'oninput' : 'onchange'] = () => change(k, el.value === '' ? o[k] : +el.value);
        }
        el.ondblclick = () => change(k, schema.presets[current][k] ?? def);
      });
      box.append(row);
    });
    $('fields').closest('aside').scrollTop = 0;
    sync();
  }
  for (let [i, label] of ['亮度', '对比度', '色彩', '场景', '字幕'].entries()) {
    let b = document.createElement('button');
    b.textContent = label;
    b.onclick = () => {
      tab = i;
      panel();
    };
    $('tabs').append(b);
  }
  for (let name of [...Object.keys(schema.presets), '自定义']) $('preset').add(new window.Option(name, name));
  $('preset').lastChild.disabled = true;

  function preset(name) {
    current = name;
    o = { ...defaults, ...schema.presets[name] };
    $('preset').value = name;
    panel();
  }
  $('preset').value = initial.preset || '自定义';
  $('reset').onclick = () => preset(current);
  $('preset').onchange = (e) => preset(e.target.value);
  $('raw').checked = initial.raw;
  $('burn').checked = initial.burn;
  $('raw').onchange = $('burn').onchange = sync;
  $('name').textContent = initial.name;
  $('directory').value = initial.dir;
  $('quality').value = initial.quality;
  $('threads').value = initial.threads;
  $('overwrite').checked = initial.overwrite;
  $('codec').selectedIndex = +(initial.codec === 'av1');
  const accelerators = ['auto', 'nvidia', 'amd', 'intel', 'cpu'];
  $('accel').selectedIndex = Math.max(0, accelerators.indexOf(initial.accel));
  for (const [i, key] of accelerators.entries())
    if (i > 0 && key !== 'cpu' && !initial.accelerators.includes(key)) $('accel').options[i].disabled = true;
  $('settings').onclick = () => $('encoding').showModal();
  $('done').onclick = () => {
    if ($('quality').reportValidity() && $('threads').reportValidity()) $('encoding').close();
  };
  $('browse').onclick = async () => {
    $('browse').disabled = true;
    try {
      const dir = await browse();
      if (dir) $('directory').value = dir;
    } finally {
      $('browse').disabled = false;
    }
  };
  const observer = new globalThis.ResizeObserver(resize);
  observer.observe($('stage'));
  function close() {
    if (!active) return;
    if (!busy && projectValid()) initial.remember(o, $('preset').value);
    active = false;
    revision++;
    clearInterval(checkTimer);
    clearTimeout(timer);
    request?.abort();
    cancelAnimationFrame(animation);
    observer.disconnect();
    stopExternal();
    window.removeEventListener('sf-screens', screens);
    window.removeEventListener('pagehide', close);
    window.removeEventListener('hashchange', close);
    window.removeEventListener('keydown', keysDown, true);
    clock.pause();
    clock.removeAttribute('src');
    clock.load();
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    host.close();
    host.remove();
  }
  function keysDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      if ($('encoding').open) $('encoding').close();
      else if (external) stopExternal();
      else close();
    }
  }
  window.addEventListener('pagehide', close);
  window.addEventListener('hashchange', close);
  window.addEventListener('keydown', keysDown, true);
  host.oncancel = (e) => {
    e.preventDefault();
    close();
  };
  host.onkeydown = (e) => {
    e.stopPropagation();
    if ((e.key !== ' ' && e.code !== 'Space') || e.defaultPrevented || e.isComposing ||
        e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || $('encoding').open) return;
    // Outside the shadow root e.target is the shell, not the focused control.
    const target = e.composedPath()[0];
    if (target.isContentEditable || target.matches?.('textarea,select,input:not([type=range])')) return;
    e.preventDefault();
    if (!e.repeat) $('play').click();
  };
  $('exit').onclick = close;
  $('go').onclick = () => {
    if (busy) return;
    if (!projectValid()) return close();
    if (!$('directory').value.trim()) {
      $('directory').focus();
      $('output').textContent = '请先选择导出目录';
      return;
    }
    if (!$('quality').checkValidity() || !$('threads').checkValidity()) return $('encoding').showModal();
    busy = true;
    const config = {
      hdr: o,
      preset: $('preset').value === '自定义' ? '' : $('preset').value,
      raw: $('raw').checked,
      burn: $('burn').checked,
      dir: $('directory').value.trim(),
      codec: $('codec').selectedIndex ? 'av1' : 'h265',
      accel: accelerators[$('accel').selectedIndex],
      quality: +$('quality').value,
      threads: +$('threads').value,
      overwrite: $('overwrite').checked,
    };
    close();
    submit(config);
  };
  panel();
  compare();
  position(at);
}
