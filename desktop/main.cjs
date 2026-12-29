'use strict';
const { app, BrowserWindow, Tray, Menu, Notification, nativeImage, dialog, shell, session, net } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { startBackend } = require('./backend.cjs');
const { sameOrigin, externalURL, collaborationURL } = require('./security.cjs');
const { createUpdater, fetchWithElectron, ACTIONS } = require('./update.cjs');
const { createBilibiliLogin, LOGIN_ROUTE } = require('./bilibili-login.cjs');
const {
  LEGACY_PORTS, migrateLegacyWorkspace, migrateLegacyProfile, hasWorkspaceState,
  readReport, writeReport, importLegacyBrowserState, applyBrowserState
} = require('./migration.cjs');

let backend, window, tray, quitting = false, quitPending = false, ready = false, trayHintShown = false, storageError = null;
let browserMigration = null;
let updater;
let biliLogin;
const smokeReport = process.env.SUBFABRIC_ELECTRON_SMOKE_REPORT;

/* ── 数据目录与旧版继承 ──────────────────────────────────────────────────
 * 当前版本与旧 SEA 一样以程序目录为 root。首个 Electron 版的 AppData workspace
 * 只迁移用户状态，逐文件校验、只补缺且不删除来源；当前文件永远优先。
 * Chromium 配置在 Electron 初始化前复制，避免两个 LevelDB 被交叉合并。 */
const programRoot = app.isPackaged ? path.dirname(app.getPath('exe')) : path.resolve(__dirname, '..');
const dataRoot = path.resolve(process.env.SUBFABRIC_DESKTOP_DATA
  || (app.isPackaged ? programRoot : path.join(programRoot, 'build/electron-dev-data')));
const profileRoot = path.join(dataRoot, '.profile');
const legacyProfile = path.resolve(process.env.SUBFABRIC_LEGACY_PROFILE
  || path.join(app.getPath('appData'), 'SubFabric Electron'));
const legacyWorkspace = path.resolve(process.env.SUBFABRIC_LEGACY_WORKSPACE || path.join(legacyProfile, 'workspace'));
const hadLegacyElectron = hasWorkspaceState(legacyWorkspace);
const browserReport = readReport(dataRoot).browser;
const shouldMigrateBrowser = app.isPackaged && !hadLegacyElectron && hasWorkspaceState(dataRoot)
  && browserReport?.status !== 'complete';
const APP_USER_MODEL_ID = 'com.endivee233.subfabric';
app.setName('SubFabric');
if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);
/* ── 播放性能：别让 Chromium 把"看不见的窗口"降级 ─────────────────────────
 * 窗口被别的窗口盖住、最小化到任务栏、或通过远程桌面/虚拟显示器使用时，Chromium
 * 会把渲染进程当成后台：rAF 挂起、定时器节流到 1Hz、合成器停摆。编辑器里直接表现
 * 为「点播放没反应」「跳转后画面要等好几秒才动」「时间轴游标卡住」。
 * 这三个开关是 Chromium 给"要持续渲染的应用"准备的正式开关，关掉降级即可。
 * 硬件解码不需要开关：GPU 支持时 Chromium 自动选硬解（解码器是否在跑可以在页面里用
 * navigator.mediaCapabilities.decodingInfo().powerEfficient 复核），所以这里只开
 * GPU 光栅化，不动 blocklist（强开有把驱动搞崩的风险）。 */
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('enable-gpu-rasterization');
if (!app.requestSingleInstanceLock()) { quitting = true; app.exit(0); }
else {
  app.on('second-instance', () => showWindow());
  (async () => {
    try {
      fs.mkdirSync(dataRoot, { recursive: true });
      const probe = path.join(dataRoot, '.write-probe');
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      const workspace = await migrateLegacyWorkspace(legacyWorkspace, dataRoot);
      const profile = await migrateLegacyProfile(legacyProfile, profileRoot);
      app.setPath('userData', profileRoot);
      if (workspace.files || profile.files) writeReport(dataRoot, { filesystem: { status: 'complete', workspace, profile } });
    } catch (error) {
      storageError = '无法安全继承程序数据：\n' + dataRoot + '\n' + error.message
        + '\n\n旧数据未被删除。请检查目录写权限后重试，或把 SubFabric 安装到有写权限的目录。';
    }
    app.whenReady().then(launch).catch(async error => {
      if (smokeReport) fs.writeFileSync(smokeReport, JSON.stringify({ ok: false, error: error.message }, null, 2));
      else await dialog.showMessageBox({ type: 'error', title: 'SubFabric', message: 'SubFabric 启动失败', detail: error.message });
      await quitApp(1);
    });
  })();
}

function trayIconPath() {
  return app.isPackaged ? path.join(process.resourcesPath, 'tray.ico') : path.join(__dirname, '../build/installer/logo.ico');
}

function hasStartMenuShortcut() {
  if (process.platform !== 'win32') return false;
  const bases = [process.env.APPDATA, process.env.PROGRAMDATA].filter(Boolean);
  for (const base of bases) {
    const programs = path.join(base, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
    if (fs.existsSync(path.join(programs, 'SubFabric.lnk')) || fs.existsSync(path.join(programs, 'SubFabric', 'SubFabric.lnk'))) {
      return true;
    }
  }
  return false;
}

function showTrayNotification(title, body) {
  const icon = nativeImage.createFromPath(trayIconPath());
  let balloonShown = false;
  const fallbackBalloon = () => {
    if (balloonShown || !tray) return;
    balloonShown = true;
    try {
      tray.displayBalloon({
        icon,
        iconType: icon.isEmpty() ? 'info' : 'custom',
        title,
        content: body
      });
    } catch {}
  };
  if (app.isPackaged && Notification && typeof Notification.isSupported === 'function' && Notification.isSupported() && hasStartMenuShortcut()) {
    try {
      const notice = new Notification({
        title,
        body,
        icon: icon.isEmpty() ? undefined : icon
      });
      notice.on('click', showWindow);
      notice.on('failed', fallbackBalloon);
      notice.show();
      return;
    } catch {}
  }
  fallbackBalloon();
}

function pauseWindowPlayback(target = window) {
  if (!target || target.isDestroyed()) return;
  target.webContents.executeJavaScript(`(() => {
    if (typeof window.__subfabricPausePlayback === 'function') window.__subfabricPausePlayback();
    for (const media of document.querySelectorAll('video, audio')) {
      if (!media.paused) media.pause();
    }
  })()`).catch(() => {});
}

function showWindow() {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

/* 右下角托盘图标：点关闭只隐藏，右键「完全退出」才结束进程（与旧版一致）。 */
function createTray() {
  try {
    tray = new Tray(nativeImage.createFromPath(trayIconPath()));
    tray.setToolTip('SubFabric');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开界面', click: showWindow },
      { label: '打开数据目录', click: () => shell.openPath(dataRoot) },
      { type: 'separator' },
      { label: '完全退出', click: () => requestQuit('托盘菜单') }
    ]));
    tray.on('double-click', showWindow);
  } catch (error) {
    tray = null;   // 托盘建不起来就退回「关窗即退出」，不能让窗口无法关闭。
    console.error('[tray] 托盘图标创建失败：' + (error && error.message));
  }
}

function hideToTray() {
  if (!window || window.isDestroyed()) return;
  pauseWindowPlayback(window);
  window.hide();
  if (tray && !trayHintShown) {
    trayHintShown = true;
    showTrayNotification('SubFabric 仍在运行', '右键任务栏托盘图标 选择「完全退出」才会结束程序');
  }
}

async function external(url) {
  if (!externalURL(url)) return;
  const result = await dialog.showMessageBox(window, { type: 'question', message: '要在默认浏览器中打开此链接吗？', detail: url, buttons: ['取消', '打开链接'], defaultId: 0, cancelId: 0 });
  if (result.response === 1) await shell.openExternal(url);
}
function legacyPorts() {
  const value = process.env.SUBFABRIC_LEGACY_BROWSER_PORTS;
  if (!value) return LEGACY_PORTS;
  return value.split(',').map(part => Number(part.trim()));
}
async function openMigrationBrowser(url) {
  const executable = process.env.SUBFABRIC_MIGRATION_BROWSER;
  if (!executable) return shell.openExternal(url);
  const args = ['--no-first-run', '--no-default-browser-check'];
  if (process.env.SUBFABRIC_MIGRATION_BROWSER_PROFILE) args.push('--user-data-dir=' + path.resolve(process.env.SUBFABRIC_MIGRATION_BROWSER_PROFILE));
  args.push('--new-window', url);
  const child = spawn(executable, args, { stdio: 'ignore', windowsHide: false });
  child.unref();
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
}

async function flush(freeze = false) {
  if (!window || window.isDestroyed() || !ready) return;
  let timer;
  try {
    await Promise.race([
      window.webContents.executeJavaScript(`(async () => {
        if (typeof window.__subfabricFlushSave !== "function") throw new Error("编辑器尚未准备好，暂时无法保存。");
        if (${freeze}) document.documentElement.inert = true;
        await window.__subfabricFlushSave();
      })()`),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('保存超时，编辑窗口已保留。')), 10000); })
    ]);
  } finally { clearTimeout(timer); }
}

async function requestQuit(source) {
  if (quitPending) return;
  quitPending = true;
  try {
    if (window && !window.isDestroyed()) {
      if (!window.isVisible()) window.showInactive();
      await window.webContents.executeJavaScript('document.documentElement.inert = true');
    }
    await flush();
    console.log('[quit] 完全退出（来源：' + (source || '未注明') + '）');
    await quitApp(0);
  } catch (error) {
    let leaveWithoutSave = false;
    let handledInPage = false;
    if (window && !window.isDestroyed()) {
      try {
        await window.webContents.executeJavaScript('document.documentElement.inert = false');
        const idx = await window.webContents.executeJavaScript(
          `typeof window.__sfShowDesktopConfirm === "function"
            ? window.__sfShowDesktopConfirm(${JSON.stringify('未能保存最近的修改')}, ${JSON.stringify(String(error.message || error))}, "继续编辑", "不保存退出")
            : -1`
        );
        if (idx === 0 || idx === 1) { handledInPage = true; leaveWithoutSave = idx === 1; }
      } catch {}
    }
    if (!handledInPage) {
      const result = await dialog.showMessageBox(window, { type: 'warning', message: '未能保存最近的修改', detail: error.message, buttons: ['继续编辑', '不保存退出'], defaultId: 0, cancelId: 0 });
      leaveWithoutSave = result.response === 1;
    }
    if (leaveWithoutSave) await quitApp(0);
  } finally {
    if (!quitting && window && !window.isDestroyed()) {
      await window.webContents.executeJavaScript('document.documentElement.inert = false').catch(() => {});
    }
    quitPending = false;
  }
}

async function quitApp(code) {
  if (quitting) return;
  quitting = true;
  updater?.stop();
  biliLogin?.close();
  if (tray) { try { tray.destroy(); } catch {} tray = null; }
  if (backend) {
    try { await backend.stop(); }
    catch (error) { if (smokeReport) fs.writeFileSync(smokeReport, JSON.stringify({ ok: false, error: error.message })); code = 1; }
  }
  if (window && !window.isDestroyed()) window.destroy();
  app.exit(code);
}

app.on('before-quit', event => { if (!quitting) { event.preventDefault(); requestQuit('系统退出'); } });
app.on('window-all-closed', () => { if (!quitting) quitApp(0); });

async function installUpdate(installer, version, confirmed = false) {
  if (!ready || quitPending || quitting || !window || window.isDestroyed()) throw Error('SubFabric 暂时无法重启。');
  const relative = path.relative(programRoot, installer);
  if (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) throw Error('请从安装目录以外的位置运行安装程序。');
  quitPending = true;
  let stopping = false;
  try {
    if (!confirmed) {
      const { response } = await dialog.showMessageBox(window, {
        type: 'question', title: 'SubFabric', message: '安装更新并重启 SubFabric？',
        detail: '版本 ' + version + '。SubFabric 会先保存稿件并结束后台任务。',
        buttons: ['取消', '安装并重启'], defaultId: 0, cancelId: 0
      });
      if (response !== 1 || quitting) return;
    }
    await flush(true);
    stopping = true;
    await backend.stop();
    // NSIS takes the rest of the raw command line as /D=. Keep it last and unquoted.
    await new Promise((resolve, reject) => {
      const child = spawn(installer, ['/S', '--updated', '--force-run', '/D=' + programRoot], {
        argv0: '"' + installer + '"', cwd: path.dirname(installer),
        detached: true, stdio: 'ignore', windowsVerbatimArguments: true
      });
      child.once('spawn', () => { child.unref(); resolve(); });
      child.once('error', reject);
    });
    await quitApp(0);
  } catch (error) {
    if (stopping) {
      await dialog.showMessageBox(window, { type: 'error', title: 'SubFabric', message: '无法启动更新安装程序。SubFabric 将重新打开。' });
      app.relaunch();
      await quitApp(1);
    }
    throw error;
  } finally {
    if (!quitting && window && !window.isDestroyed()) void window.webContents.executeJavaScript('document.documentElement.inert = false').catch(() => {});
    quitPending = false;
  }
}

function registerDesktopRequests() {
  const base = backend.origin + '/api/desktop-update';
  const biliRoute = backend.origin + LOGIN_ROUTE;
  const openExternalRoute = backend.origin + '/api/desktop-open-external';
  const routes = new Set([biliRoute, openExternalRoute, base, ...ACTIONS.map(action => base + '/' + action)]);
  const contents = window.webContents;
  contents.session.webRequest.onBeforeSendHeaders({ urls: [biliRoute, openExternalRoute, base + '*'] }, (details, callback) => {
    if (!contents.isDestroyed() && details.webContentsId === contents.id && details.frame === contents.mainFrame
      && details.initiatorOrigin === backend.origin && routes.has(details.url)) {
      details.requestHeaders['X-SubFabric-Token'] = backend.token;
    }
    callback({ requestHeaders: details.requestHeaders });
  });
  biliLogin = createBilibiliLogin({ BrowserWindow, session, backend, parent: window });
  backend.child.on('message', message => {
    if (!quitting && message?.type === 'subfabric-bilibili-login-open') biliLogin.open();
    if (!quitting && message?.type === 'subfabric-open-external' && externalURL(message.url)) {
      shell.openExternal(message.url).catch(() => {});
    }
  });
}

function startWindowsUpdates() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  let notifiedVersion;
  // NSIS scans running processes under the destination directory. Its own image must live outside it.
  const key = createHash('sha256').update(programRoot.toLowerCase()).digest('hex').slice(0, 24);
  const cacheRoot = path.join(app.getPath('temp'), 'subfabric-update-' + key);
  updater = createUpdater({
    profileRoot, cacheRoot, version: backend.fileVersion, beta: app.getVersion().includes('-beta.'),
    fetcher: (url, options) => fetchWithElectron(net, url, options),
    publish(state) {
      if (backend.child.connected) backend.child.send({ type: 'subfabric-update-state', state }, () => {});
      if (tray && state.phase === 'ready' && state.available !== notifiedVersion) {
        notifiedVersion = state.available;
        showTrayNotification('SubFabric 更新已就绪', '在全局设置的「软件更新」中安装版本 ' + state.available);
      }
    },
    install: installUpdate
  });
  backend.child.on('message', message => {
    if (message?.type === 'subfabric-update-command') updater.command(message.action, { confirmed: Boolean(message.confirmed) });
  });
  updater.start();
}

const collaborationWindows = new Map();
function openCollaborationRoom(room) {
  const key = room.origin + (room.hash.startsWith('#host=') ? '|host' : '|guest');
  const existing = collaborationWindows.get(key);
  if (existing && !existing.isDestroyed()) { existing.show(); existing.focus(); return; }
  const profile = session.fromPartition('collaboration-' + require('node:crypto').randomUUID(), { cache: false });
  profile.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  profile.setPermissionCheckHandler(() => false);
  profile.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !sameOrigin(details.url, room.origin) }));
  const child = new BrowserWindow({
    width: 1140, height: 850, minWidth: 640, minHeight: 560,
    title: '共同协作 · SubFabric', backgroundColor: '#16181d',
    webPreferences: { session: profile, nodeIntegration: false, contextIsolation: true, sandbox: true,
      webSecurity: true, allowRunningInsecureContent: false }
  });
  const guard = (event, url) => {
    if (!sameOrigin(url, room.origin) || !collaborationURL(url, backend.origin)) event.preventDefault();
  };
  child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  child.webContents.on('will-navigate', guard);
  child.webContents.on('will-redirect', guard);
  child.webContents.on('will-attach-webview', event => event.preventDefault());
  child.on('minimize', () => pauseWindowPlayback(child));
  child.on('hide', () => pauseWindowPlayback(child));
  collaborationWindows.set(key, child);
  child.on('closed', () => {
    collaborationWindows.delete(key);
    profile.webRequest.onBeforeRequest(null);
  });
  child.loadURL(room.href).catch(() => {});
}

// Studio 只能请求固定的只读预览页。网页弹窗仍一律 deny，无 preload 或 Node 桥。
// Query active targets by their source desktop coordinates. Keep device paths and
// serial numbers out of the renderer. No project text is interpolated here.
const monitorScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class ActiveMonitors {
 [DllImport("user32.dll")] static extern int GetDisplayConfigBufferSizes(uint flags,out uint n,out uint m);
 [DllImport("user32.dll")] static extern int QueryDisplayConfig(uint flags,ref uint n,IntPtr paths,ref uint m,IntPtr modes,IntPtr topology);
 [DllImport("user32.dll")] static extern int DisplayConfigGetDeviceInfo(IntPtr buffer);
 public static void Read(){
  uint n,m;
  if(GetDisplayConfigBufferSizes(2,out n,out m)!=0)return;
  IntPtr paths=Marshal.AllocHGlobal((int)n*72),modes=Marshal.AllocHGlobal((int)m*64),info=Marshal.AllocHGlobal(36);
  try {
   if(QueryDisplayConfig(2,ref n,paths,ref m,modes,IntPtr.Zero)!=0)return;
   for(int i=0;i<n;i++){
    int index=Marshal.ReadInt32(paths,i*72+12);
    if(index<0 || index>=m)continue;
    int pos=index*64+28,target=i*72+20;
    // DISPLAYCONFIG_GET_ADVANCED_COLOR_INFO_2, or the legacy query on older Windows.
    for(int b=0;b<36;b++) Marshal.WriteByte(info,b,0);
    Marshal.WriteInt64(info,8,Marshal.ReadInt64(paths,target));
    Marshal.WriteInt32(info,16,Marshal.ReadInt32(paths,target+8));
    foreach(int type in new int[]{15,9}){
     Marshal.WriteInt32(info,0,type); Marshal.WriteInt32(info,4,type==15?36:32);
     if(DisplayConfigGetDeviceInfo(info)!=0)continue;
     int flags=Marshal.ReadInt32(info,20);
     Console.WriteLine("{0},{1},{2},{3},{4},{5},{6}",Marshal.ReadInt32(modes,pos),Marshal.ReadInt32(modes,pos+4),
       type==15?((flags>>4)&1):-1,type==15?Marshal.ReadInt32(info,32):-1,Marshal.ReadInt32(info,28),Marshal.ReadInt32(modes,pos-12),Marshal.ReadInt32(modes,pos-8));
     break;
    }
   }
  } finally {
   Marshal.FreeHGlobal(paths); Marshal.FreeHGlobal(modes); Marshal.FreeHGlobal(info);
  }
 }
}
"@
[ActiveMonitors]::Read()
`;

function monitorModes(done) {
  if (process.platform !== 'win32') return;
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  require('node:child_process').execFile(exe, ['-NoProfile','-NonInteractive','-Command',monitorScript],
    {windowsHide:true,timeout:8000,maxBuffer:16384}, (error, text) => {
      const modes = new Map();
      if (!error) for (const line of text.trim().split(/\r?\n/)) {
        if (!/^-?\d+,-?\d+,-?\d+,-?\d+,\d+,\d+,\d+$/.test(line)) continue;
        const [x,y,supported,mode,bits,width,height]=line.split(',').map(Number);
        modes.set(x+','+y,{x,y,supported,mode,bits,width,height});
      }
      done(modes);
    });
}

function installDisplayLayout(owner) {
  const { screen } = require('electron');
  const path = backend.origin + '/editor/preview.html';
  const studio = backend.origin + '/editor/studio.html';
  const wc = owner.webContents;
  const isStudio = () => !wc.isDestroyed() && wc.getURL().split('#')[0] === studio;
  const current = () => screen.getDisplayMatching(owner.getBounds()).id;
  let active = null, modes = new Map(), probing = false, lastProbe = 0;
  function probe() {
    if (process.platform !== 'win32' || probing || Date.now()-lastProbe < 1200) return;
    probing = true;
    lastProbe = Date.now();
    monitorModes(result => {
      probing = false;
      modes = result;
      if (!owner.isDestroyed()) publish();
    });
  }
  function publish() {
    if (!isStudio()) return;
    const home = current();
    const all = screen.getAllDisplays().map(({id,bounds,scaleFactor,label},index)=>{
      const center = {x:Math.round(bounds.x+bounds.width/2),y:Math.round(bounds.y+bounds.height/2)};
      const point = process.platform==='win32' ? screen.dipToScreenPoint(center) : center;
      const color = [...modes.values()].find(d=>point.x>=d.x && point.x<d.x+d.width && point.y>=d.y && point.y<d.y+d.height);
      return {id, number:index+1, label, width:color?.width??Math.round(bounds.width*scaleFactor),
        height:color?.height??Math.round(bounds.height*scaleFactor), mode:color?.mode??-1, supported:color?.supported??-1,bits:color?.bits};
    });
    const displays = all.filter(d=>d.id!==home);
    const state = JSON.stringify({ displays, home:all.find(d=>d.id===home), key: active?.key || '' });
    wc.executeJavaScript(`window.__sfScreens = ${state}; window.dispatchEvent(new Event('sf-screens'))`).catch(() => {});
  }
  // 保留原窗口和渲染进程。Windows 的原生全屏忽略 setBounds，改为只显示工作区内的客户区。
  function fitEditor(session, retry = true) {
    const display = screen.getAllDisplays().find(d => d.id === session.home);
    if (!display || session !== active || !session.keepTaskbar || owner.isDestroyed()) return;
    if (owner.isFullScreen()) owner.setFullScreen(false);
    if (!session.normal) {
      session.normal = owner.getNormalBounds();
      session.maximized = owner.isMaximized();
      session.menu = owner.isMenuBarVisible();
    }
    if (owner.isMaximized()) owner.unmaximize();
    owner.setMenuBarVisibility(false);
    const area = display.workArea;
    if (process.platform === 'win32') {
      owner.setContentBounds(area);
      const frame = owner.getBounds(), content = owner.getContentBounds();
      // 混合 DPI 时外框和内容的取整可能相差一个 DIP。
      if (Math.abs(content.x - area.x) <= 1 && Math.abs(content.y - area.y) <= 1
        && Math.abs(content.width - area.width) <= 1 && Math.abs(content.height - area.height) <= 1) {
        owner.setShape([{ x: area.x - frame.x, y: area.y - frame.y, width: area.width, height: area.height }]);
        return;
      }
      // Windows 从全屏回到最大化时，需等还原窗口的尺寸事件完成。
      if (retry) {
        setTimeout(() => fitEditor(session, false), 120);
        return;
      }
      owner.setShape([]);
    }
    owner.maximize();
  }
  function restoreEditor(session) {
    if (!session.normal) return;
    if (process.platform === 'win32') owner.setShape([]);
    if (owner.isMaximized()) owner.unmaximize();
    owner.setMenuBarVisibility(session.menu);
    if (current() === session.home) {
      owner.setBounds(session.normal);
      if (session.maximized) owner.maximize();
    }
    session.normal = null;
  }
  function applyMode(session) {
    if (session.keepTaskbar) fitEditor(session);
    else {
      restoreEditor(session);
      owner.setFullScreen(true);
    }
  }
  function stop() {
    if (!active) return;
    const session = active;
    const { child, fullscreen } = session;
    active = null;
    if (!child.isDestroyed()) child.destroy();
    if (!owner.isDestroyed()) {
      restoreEditor(session);
      if (owner.isFullScreen() !== fullscreen) owner.setFullScreen(fullscreen);
    }
    publish();
  }
  function inspect() {
    if (owner.isDestroyed()) return;
    if (active?.hdr) probe();
    if (active && (current() !== active.home || !screen.getAllDisplays().some(d => d.id === active.id))) stop();
    publish();
  }
  const changed = (_event, display, metrics) => {
    if (active && [active.id, active.home].includes(display.id)
      && metrics.some(key => ['bounds', 'scaleFactor', 'rotation'].includes(key))) stop();
    if (!active?.hdr && active?.started && active.keepTaskbar && display.id === active.home && metrics.includes('workArea')) fitEditor(active);
    inspect();
  };
  screen.on('display-added', inspect);
  screen.on('display-removed', inspect);
  screen.on('display-metrics-changed', changed);
  owner.on('closed', () => {
    screen.off('display-added', inspect);
    screen.off('display-removed', inspect);
    screen.off('display-metrics-changed', changed);
    stop();
  });
  owner.on('moved', inspect);
  for (const name of ['hide','minimize']) owner.on(name, stop);
  owner.on('leave-full-screen', () => { if (active && !active.keepTaskbar) stop(); });
  owner.on('enter-full-screen', () => { if (active?.keepTaskbar) stop(); });
  wc.on('did-finish-load', publish);
  wc.on('did-start-navigation', (_event, _url, inPlace, main) => { if (main && !inPlace) stop(); });
  const escape = (event, input) => {
    if (active && !active.hdr && input.type === 'keyDown' && input.key === 'Escape') { event.preventDefault(); stop(); }
  };
  wc.on('before-input-event', escape);
  return url => {
    if (!url.startsWith(path + '#')) return false;
    if (!isStudio()) return true;
    const request = url.slice(path.length + 1);
    if (request === 'colors') { probe(); return true; }
    if (request === 'stop') { stop(); return true; }
    if (!/^#\/(editor$|project\/)/.test(new URL(wc.getURL()).hash)) return true;
    const toggle = /^taskbar:([a-f0-9-]{36}):([01])$/.exec(request);
    if (toggle) {
      if (active && toggle[1] === active.key && active.keepTaskbar !== (toggle[2] === '1')) {
        active.keepTaskbar = toggle[2] === '1';
        if (active.started) applyMode(active);
      }
      return true;
    }
    const match = /^(-?\d+):([a-f0-9-]{36}):([01])(:hdr)?$/.exec(request);
    const target = match && screen.getAllDisplays().find(d => d.id === Number(match[1]) && d.id !== current());
    if (!target || active || !owner.isVisible()) { publish(); return true; }
    const child = new BrowserWindow({
      // Windows 在屏幕交界处仍会合成被裁掉的标题栏。只让预览高于自己的编辑器。
      ...target.bounds, parent: owner, show: false, frame: false, backgroundColor: '#000000',
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true }
    });
    const session = active = { child, hdr: !!match[4], id: target.id, home: current(), key: match[2], keepTaskbar: match[3] === '1', fullscreen: owner.isFullScreen() };
    const finish = () => { if (active === session) stop(); };
    for (const event of ['closed','minimize','leave-full-screen']) child.on(event, finish);
    const preview = child.webContents;
    preview.setWindowOpenHandler(() => ({ action: 'deny' }));
    for (const event of ['will-navigate','will-redirect','will-attach-webview']) preview.on(event, e => e.preventDefault());
    preview.on('render-process-gone', finish);
    preview.on('did-start-navigation', (_event, url, inPlace, main) => {
      if (main && !inPlace && preview.getURL()) finish();
    });
    preview.on('before-input-event', escape);
    child.loadURL(path + '#' + session.key).then(() => {
      if (active !== session) return;
      child.setFullScreen(true);
      child.showInactive();
      session.started = true;
      if (!session.hdr) applyMode(session);
      owner.focus();
      publish();
    }).catch(finish);
    return true;
  };
}

async function launch() {
  if (storageError) {
    if (smokeReport) fs.writeFileSync(smokeReport, JSON.stringify({ ok: false, error: storageError }, null, 2));
    else await dialog.showMessageBox({ type: 'error', title: 'SubFabric', message: '程序目录不可写', detail: storageError });
    await quitApp(1);
    return;
  }
  const resourceRoot = app.isPackaged ? path.join(process.resourcesPath, 'backend') : path.resolve(__dirname, '../build/electron-stage');
  backend = await startBackend({ resourceRoot, dataRoot, port: smokeReport ? 0 : Number(process.env.SUBFABRIC_DESKTOP_PORT || 8325), onExit: () => { if (!quitting) quitApp(1); } });
  if (quitting) { await backend.stop(); return; }
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  window = new BrowserWindow({
    width: 1440, height: 960, minWidth: 640, minHeight: 640,
    title: 'SubFabric', backgroundColor: '#16181d', show: false,
    icon: path.join(dataRoot, 'editor/assets/app-logo.png'),
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false }
  });
  const displayRequest = installDisplayLayout(window);
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (displayRequest(url)) return { action: 'deny' };
    const room = collaborationURL(url, backend.origin);
    if (room) openCollaborationRoom(room);
    else external(url).catch(() => {});
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => { if (!sameOrigin(url, backend.origin)) { event.preventDefault(); external(url).catch(() => {}); } });
  window.webContents.on('will-redirect', (event, url) => { if (!sameOrigin(url, backend.origin)) event.preventDefault(); });
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('render-process-gone', () => { if (!quitting) quitApp(1); });
  window.on('minimize', () => pauseWindowPlayback(window));
  window.on('hide', () => pauseWindowPlayback(window));
  window.on('close', event => {
    if (quitting) return;
    event.preventDefault();
    if (tray) hideToTray(); else requestQuit('关闭窗口');
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '文件', submenu: [
      { label: '打开数据目录', click: () => shell.openPath(dataRoot) },
      { type: 'separator' },
      { label: '完全退出', click: () => requestQuit('菜单') }
    ] },
    { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
    { label: '视图', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { role: 'togglefullscreen' }, ...(!app.isPackaged ? [{ role: 'toggleDevTools' }] : [])] }
  ]));
  let pendingMigrationWarning = '';
  if (shouldMigrateBrowser) {
    try {
      browserMigration = await importLegacyBrowserState({ ports: legacyPorts(), openExternal: openMigrationBrowser });
      if (browserMigration.keys) {
        // A JSON response on the backend origin gives us a minimal same-origin page.
        // Import before Studio modules read their preferences; existing keys always win.
        await window.loadURL(backend.origin + '/api/version');
        browserMigration.imported = await applyBrowserState(window, browserMigration.values);
      } else browserMigration.imported = 0;
      writeReport(dataRoot, { browser: { status: 'complete', origins: browserMigration.origins, keys: browserMigration.keys, imported: browserMigration.imported } });
    } catch (error) {
      browserMigration = { error: error.message };
      writeReport(dataRoot, { browser: { status: 'pending', error: error.message } });
      pendingMigrationWarning = error.message + '\n\n项目、模型与服务端设置已保留，旧浏览器数据也未被修改。完全退出旧版后，下次启动会自动重试。';
    }
  }
  registerDesktopRequests();
  startWindowsUpdates();
  await window.loadURL(backend.origin + '/editor/studio.html');
  createTray();
  ready = true;
  if (smokeReport) await smoke();
  else {
    window.show();
    if (pendingMigrationWarning) {
      const shown = await window.webContents.executeJavaScript(
        `typeof window.__sfShowDesktopNotice === "function"
          ? (window.__sfShowDesktopNotice(${JSON.stringify('旧浏览器界面设置暂未迁移')}, ${JSON.stringify(pendingMigrationWarning)}), true)
          : false`
      ).catch(() => false);
      if (!shown) {
        await dialog.showMessageBox(window, {
          type: 'warning', title: 'SubFabric', message: '旧浏览器界面设置暂未迁移',
          detail: pendingMigrationWarning
        });
      }
    }
  }
}

async function smoke() {
  window.showInactive();
  const renderer = await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 20000;
    function check() {
      if (typeof window.__subfabricFlushSave === 'function') resolve({ title: document.title, app: !!document.getElementById('app'), node: typeof require, process: typeof process, textLength: document.body.innerText.length });
      else if (Date.now() > deadline) reject(new Error('Studio initialization timed out'));
      else setTimeout(check, 100);
    }
    check();
  })`);
  if (!renderer.app || renderer.node !== 'undefined' || renderer.process !== 'undefined' || renderer.textLength === 0) throw Error('Renderer or isolation smoke failed');
  if (!tray) throw Error('Tray icon was not created');
  if (path.resolve(app.getPath('userData')) !== path.resolve(dataRoot, '.profile')) throw Error('Chromium profile is not inside the program directory');
  for (const relative of ['subtitles-octopus.js', 'subtitles-octopus-worker.js', 'subtitles-octopus-worker.wasm', 'fonts/NotoSansCJKsc-Regular.otf']) {
    const result = await fetch(backend.origin + '/editor/vendor/' + relative, { method: 'HEAD', signal: AbortSignal.timeout(5000) });
    if (!result.ok) throw Error('Bundled renderer unavailable: ' + relative);
  }
  await window.webContents.executeJavaScript('new Promise(resolve => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(resolve)), 1200))');
  await flush();
  const image = await window.webContents.capturePage();
  fs.writeFileSync(smokeReport.replace(/\.json$/, '') + '.png', image.toPNG());
  // 关窗必须只是隐藏到托盘，而不是退出。
  window.close();
  await new Promise(resolve => setTimeout(resolve, 500));
  const hiddenToTray = !!tray && !window.isDestroyed() && !window.isVisible();
  if (!hiddenToTray) throw Error('Closing the window must hide it to the tray');
  const smokeKeys = (process.env.SUBFABRIC_ELECTRON_SMOKE_LOCALSTORAGE || '').split(',').map(key => key.trim()).filter(Boolean);
  if (smokeKeys.length) renderer.migrationValues = await window.webContents.executeJavaScript(`Object.fromEntries(${JSON.stringify(smokeKeys)}.map(key => [key, localStorage.getItem(key)]))`);
  const [projectsResponse, asrResponse] = await Promise.all([
    fetch(backend.origin + '/api/projects', { signal: AbortSignal.timeout(5000) }),
    fetch(backend.origin + '/api/asr/status', { signal: AbortSignal.timeout(10000) })
  ]);
  if (!projectsResponse.ok || !asrResponse.ok) throw Error('Migrated backend state could not be read');
  const projects = await projectsResponse.json(), asr = await asrResponse.json();
  const projectList = Array.isArray(projects) ? projects : (Array.isArray(projects.projects) ? projects.projects : []);
  const info = {
    ok: true, packaged: app.isPackaged, electron: process.versions.electron,
    backendVersion: backend.version, backendPid: backend.pid, port: backend.port,
    dataRoot: backend.dataRoot, programRoot, userData: app.getPath('userData'), tray: !!tray,
    hiddenToTray, windowTitle: window.getTitle(), renderer, flushed: true,
    projectIds: projectList.map(project => project.id),
    asrModels: Array.isArray(asr.models) ? asr.models.map(model => ({ id: model.id, dir: model.dir, missing: model.missing, filesOk: model.filesOk, ready: model.ready })) : [],
    migration: readReport(dataRoot), browserMigration: browserMigration && { keys: browserMigration.keys, imported: browserMigration.imported, origins: browserMigration.origins, error: browserMigration.error }
  };
  await backend.stop();
  info.backendStopped = backend.child.exitCode !== null;
  if (!info.backendStopped) throw Error('Backend did not stop cleanly');
  fs.writeFileSync(smokeReport, JSON.stringify(info, null, 2) + '\n');
  await quitApp(0);
}
