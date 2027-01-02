const { app, BrowserWindow, dialog, session, Menu, screen, Tray, nativeImage, nativeTheme, ipcMain, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFile, execFileSync, spawn } = require('child_process');
/* 应用显示名 / 任务栏归属（AUMID 必须与 package.json build.appId 一致） */
app.setName('八点艺术时钟');
if (process.platform === 'win32') app.setAppUserModelId('com.badian.chronoart');
/* 长时间隐藏（托盘/最小化）后重新打开偶发「主界面全黑但点什么都没反应、Dock 与小组件正常」：
   渲染进程还活着，但 Windows 已回收这块窗口的合成表面，Chromium 被判定为「被遮挡的后台窗口」
   后不会主动重建。这里关掉这两类后台化行为，让渲染进程始终保持着可绘制状态。
   必须在 app ready 之前设置。 */
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');

let mainWindow;
let deskPad = null;
let tray = null;
let isQuitting = false;
let isLocked = false; /* 渲染端锁定状态：锁定时强制窗口置顶/拦截最小化关闭/禁用托盘退出 */
let lockRefocusTimer = null; /* 锁定后 blur 事件触发的抢回焦点定时器（防抖用） */
let wizardWin = null; /* 启动引导向导窗口（独立有边框窗口） */
let wizardDone = false; /* 向导是否已正常结束（区分「用户关窗口」和「流程完成」） */
let wizardAborting = false; /* 用户在确认框里同意关闭程序 */
let wizardFinishedHold = false; /* 向导正常结束后、主窗口建好之前：window-all-closed 不能退出程序 */
let bootAction = ''; /* 向导返回值 go/new/import；import 时主窗口加载后自动调起导入对话框 */

// 锁定态强制窗口复位 + 置顶 + 抢焦点（顶层函数，IPC/blur 事件都能调到）
function lockHoldFocus() {
  if (!mainWindow || mainWindow.isDestroyed()) { return; }
  if (mainWindow.isMinimized()) { mainWindow.restore(); }
  if (!mainWindow.isVisible()) { mainWindow.show(); }
  try { mainWindow.setAlwaysOnTop(true, 'screen-saver', 10); } catch (e) { try { mainWindow.setAlwaysOnTop(true, 'floating', 10); } catch (_) {} }
  try { mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (e) {}
  mainWindow.focus();
  mainWindow.setAlwaysOnTop(true);
}
/* Dock 最小化窗口：watcher 每 1.2s 推快照；deskWinCount 影响 Dock 窗口宽度 */
let minimizedWindows = [];
let deskWinCount = 0;
let winWatcher = null;
let winWatcherRestart = null;
let dockPreviewWin = null;
let dockPreviewTimer = null;
/* 最小化飞入 Dock 的全屏过场 */
let minAnimWin = null;
let pendingMinAnim = null;
let minAnimTimer = null;
let minAnimActiveHwnd = null;
let minAnimPreparedHwnd = null;
let minAnimStartData = null;

/* DeskPad「地位」三档：coexist=与任务栏共存（默认，现在的模式）
   replace=代替任务栏（彻底隐藏系统任务栏，桌面底部只留 DeskPad）
   hidden=不显示（桌面层不出现 DeskPad 窗）
   持久化在 userData/deskpad-mode.json，启动即恢复 */
const DESK_MODE_FILE = () => path.join(app.getPath('userData'), 'deskpad-mode.json');
let deskpadMode = 'coexist';
function loadDeskMode() {
  try {
    const m = JSON.parse(fs.readFileSync(DESK_MODE_FILE(), 'utf8')).mode;
    if (m === 'replace' || m === 'hidden') { deskpadMode = m; }
  } catch (e) {}
}
function saveDeskMode(m) {
  try { fs.writeFileSync(DESK_MODE_FILE(), JSON.stringify({ mode: m })); } catch (e) {}
}

/* DeskPad「外观」：大小（滑杆 0-100，50=默认；倍率=2^((v-50)/50)，即 100=2 倍、0=1/2）/
   显示位置（八宫格：tl tc tr ml mr bl bc br，默认 bc 底部居中）。
   毛玻璃与悬停放大（zoomMax）都已按用户要求删除（前者不稳定，后者抢桌面点击）。
   持久化 userData/deskpad-look.json，启动即恢复；变更实时应用到桌面层窗 */
const DESK_LOOK_FILE = () => path.join(app.getPath('userData'), 'deskpad-look.json');
const DESK_POS_KEYS = ['tl', 'tc', 'tr', 'ml', 'mr', 'bl', 'bc', 'br'];
let deskLook = { scale: 50, pos: 'bc', offset: 0 };
function loadDeskLook() {
  try {
    const j = JSON.parse(fs.readFileSync(DESK_LOOK_FILE(), 'utf8')) || {};
    deskLook = {
      scale: (typeof j.scale === 'number' && isFinite(j.scale)) ? Math.min(100, Math.max(0, Math.round(j.scale))) : 50,
      pos: DESK_POS_KEYS.indexOf(j.pos) >= 0 ? j.pos : 'bc',
      offset: (typeof j.offset === 'number' && isFinite(j.offset)) ? Math.min(50, Math.max(-20, Math.round(j.offset))) : 0,
    };
  } catch (e) {}
}
function saveDeskLook() {
  try { fs.writeFileSync(DESK_LOOK_FILE(), JSON.stringify(deskLook)); } catch (e) {}
}
/* 渲染模式（个性化 → 极速/艺术）：主界面把选择同步过来，桌面常驻层（Dock/小组件）
   在后台运行时据此关掉一切过渡与自动翻页 —— 常驻画面完全静止，后台就几乎不占显卡 */
const FX_MODE_FILE = () => path.join(app.getPath('userData'), 'fx-mode.json');
let fxMode = 'art';
function loadFxMode() {
  try {
    const m = JSON.parse(fs.readFileSync(FX_MODE_FILE(), 'utf8')).mode;
    if (m === 'fast' || m === 'art') { fxMode = m; }
  } catch (e) {}
}
function saveFxMode(m) {
  try { fs.writeFileSync(FX_MODE_FILE(), JSON.stringify({ mode: m })); } catch (e) {}
}
function broadcastFxMode() {
  if (deskPad && !deskPad.isDestroyed()) { deskPad.webContents.send('fx-mode', fxMode); }
  if (widgetPad && !widgetPad.isDestroyed()) { widgetPad.webContents.send('fx-mode', fxMode); }
}
function deskScale() { return Math.pow(2, (deskLook.scale - 50) / 50); }
loadDeskLook();

/* 全局「软件自启动 / 启动时显示主界面」：默认都开启。
   自启动走 Windows 当前用户注册表 Run 项（app.setLoginItemSettings → HKCU\...\Run），
   用户登录即启动，不再依赖 shell:startup 启动文件夹；配置存 userData/startup.json */
const STARTUP_FILE = () => path.join(app.getPath('userData'), 'startup.json');
/* pure：纯净模式（默认关）—— 开启后启动图固定只显示 img/start/ 里的第 1 张，不再轮播 */
let startupCfg = { enabled: true, showMain: true, pure: false };
let launchHidden = false; /* 本次是否以「自动启动但隐藏主界面」方式运行 */

/* 原生启动图窗口：从程序启动一直盖到主界面完全就绪（引擎 + 前后端），进入主界面时才销毁 */
let splashWindow = null;
let splashShownAt = 0;
let rendererBootReady = false; /* 渲染端上报：字体/图标/背景/主界面模块全部就绪 */
let mainWindowReady = false;   /* 主窗口首帧已可绘制 */
let splashCloseTimer = null;
let splashReadyResolver = null; /* createSplash() 的 ready-to-show 完成回调 */
const SPLASH_MIN_MS = 3500;    /* 启动图最短展示时长：期间无论主界面是否加载好都不显示，预留充足加载时间 */
function loadStartupCfg() {
  try {
    const j = JSON.parse(fs.readFileSync(STARTUP_FILE(), 'utf8')) || {};
    startupCfg = { enabled: j.enabled !== false, showMain: j.showMain !== false, pure: j.pure === true };
  } catch (e) { startupCfg = { enabled: true, showMain: true, pure: false }; }
}
function saveStartupCfg() {
  try { fs.writeFileSync(STARTUP_FILE(), JSON.stringify(startupCfg)); } catch (e) {}
}
/* 作业相关 → 存储：图片默认保存位置（空 = 系统下载文件夹）。
   导出作业图片时由主进程直接写入该目录；目录不存在/不可写则回报错误，不静默改写到别处。
   配置存 userData/homework.json */
const HOMEWORK_FILE = () => path.join(app.getPath('userData'), 'homework.json');
/* quick：快速保存（指定唯一外接存储，插入即把当天作业写进设备根目录）。
   用「卷序列号」认设备——盘符会变、卷标可改，序列号在格式化前保持不变 */
const HW_QUICK_EMPTY = { enabled: false, serial: '', label: '', letter: '' };
function normalizeHwQuick(q) {
  return {
    enabled: !!(q && q.enabled),
    serial: String((q && q.serial) || '').toUpperCase(),
    label: String((q && q.label) || ''),
    letter: String((q && q.letter) || ''),
  };
}
let hwCfg = { saveDir: '', quick: Object.assign({}, HW_QUICK_EMPTY) };
function loadHwCfg() {
  try {
    const j = JSON.parse(fs.readFileSync(HOMEWORK_FILE(), 'utf8')) || {};
    hwCfg = {
      saveDir: typeof j.saveDir === 'string' ? j.saveDir : '',
      quick: normalizeHwQuick(j.quick),
    };
  } catch (e) { hwCfg = { saveDir: '', quick: Object.assign({}, HW_QUICK_EMPTY) }; }
}
function saveHwCfg() {
  try { fs.writeFileSync(HOMEWORK_FILE(), JSON.stringify(hwCfg)); } catch (e) {}
}
function hwSaveDir() { return hwCfg.saveDir || app.getPath('downloads'); }
loadHwCfg();

/* 快速保存：常驻监听外接存储插拔（主进程执行，不依赖设置页/作业界面是否打开）。
   命中已选序列号且是本次插入 → 通知渲染端导出当天作业；设备一直插着只触发一次，拔掉重插再触发 */
let hwQuickSeen = false;   /* 本次插入是否已触发过保存 */
/* 只列外接存储：可移动卷（U 盘/存储卡）+ 物理总线为 USB 的卷（移动硬盘/UASP 硬盘盒）。
   复用 usb-watch.ps1 的 -ListOnce 探测（kernel32 P/Invoke，不碰 WMI/CIM）：
   Win10 20H2 上 WMI 关联查询可能卡几十秒甚至一分钟，设置页枚举会一直转圈、插盘也无反应 */
function listHwVolumes() {
  return new Promise((resolve) => {
    execFile('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      diskPath(path.join(__dirname, 'tools', 'usb-watch.ps1')), '-ListOnce',
    ], { windowsHide: true, timeout: 15000 }, (err, stdout) => {
      if ((err && !stdout) || !stdout) { resolve([]); return; }
      try {
        let j = JSON.parse(String(stdout).trim() || '[]');
        if (!Array.isArray(j)) { j = [j]; }
        resolve(j.map((x) => ({
          letter: String((x && x.letter) || '').replace(/\\$/, '').toUpperCase(),
          name: String((x && x.name) || ''),
          serial: String((x && x.serial) || '').toUpperCase(),
          removable: !!(x && x.removable),
        })).filter((v) => /^[A-Z]:$/.test(v.letter)));
      } catch (e) { resolve([]); }
    });
  });
}
let hwQuickLastSent = { key: '', at: 0 };
function sendHwQuickInserted(vol) {
  if (!mainWindow || mainWindow.isDestroyed()) { return; }
  /* 启动兜底检查与常驻监听可能同时命中同一块盘：1.5 秒内同设备只导出一次，避免写出两个文件 */
  const now = Date.now();
  const key = String(vol.serial || '') + '|' + String(vol.letter || '');
  if (key === hwQuickLastSent.key && now - hwQuickLastSent.at < 1500) { return; }
  hwQuickLastSent = { key: key, at: now };
  const payload = { dir: vol.letter + '\\', letter: vol.letter, name: vol.name, serial: vol.serial };
  const send = () => {
    if (!mainWindow || mainWindow.isDestroyed()) { return; }
    try { mainWindow.webContents.send('hw-quick-inserted', payload); } catch (e) {}
  };
  if (mainWindow.webContents.isLoading()) { mainWindow.webContents.once('did-finish-load', send); }
  else { send(); }
}
/* 按需校验一次（勾选/更换设备、启动兜底）：查当前外接卷里有没有目标序列号 */
async function checkHwQuick() {
  const q = hwCfg.quick || {};
  if (!q.enabled || !q.serial) { hwQuickSeen = false; return; }
  let vols = [];
  try { vols = await listHwVolumes(); } catch (e) { vols = []; }
  const hit = vols.find((v) => v.serial && v.serial === q.serial);
  if (!hit) { hwQuickSeen = false; return; }
  if (hwQuickSeen) { return; }
  hwQuickSeen = true;
  sendHwQuickInserted(hit);
}
/* 常驻监听：tools/usb-watch.ps1 每 400ms 轻量巡检盘符，插拔时往 usb-events.txt 追加一行 JSON，
   这里每 300ms 读一次新增内容。不走 stdout，避免 PowerShell 重定向缓冲导致事件迟迟不来；
   插上后约 0.7~1 秒即可发现，平时开销可忽略 */
let hwUsbWatcher = null;
let hwUsbRestart = null;
let hwUsbPoll = null;
let hwUsbFile = '';
let hwUsbOffset = 0;
let hwUsbPending = '';
function handleHwUsbLine(raw) {
  const s = String(raw || '').trim();
  if (!s) { return; }
  let v = null;
  try { v = JSON.parse(s); } catch (e) { return; }
  if (!v || !v.letter) { return; }
  if (v.removed) { hwQuickSeen = false; return; } /* 拔掉后允许下次插入再存一次 */
  const q = hwCfg.quick || {};
  if (!q.enabled || !q.serial) { return; }
  const serial = String(v.serial || '').toUpperCase();
  if (!serial || serial !== q.serial) { return; }
  if (hwQuickSeen) { return; }
  hwQuickSeen = true;
  sendHwQuickInserted({ letter: String(v.letter).toUpperCase(), name: '', serial: serial });
}
function readHwUsbEvents() {
  if (!hwUsbFile) { return; }
  let st = null;
  try { st = fs.statSync(hwUsbFile); } catch (e) { return; }
  /* 文件被重建/截断（监听进程重启）→ 从头读 */
  if (st.size < hwUsbOffset) { hwUsbOffset = 0; hwUsbPending = ''; }
  if (!st || st.size <= hwUsbOffset) { return; }
  let buf = null;
  try {
    const fd = fs.openSync(hwUsbFile, 'r');
    buf = Buffer.alloc(st.size - hwUsbOffset);
    fs.readSync(fd, buf, 0, buf.length, hwUsbOffset);
    fs.closeSync(fd);
  } catch (e) { return; }
  hwUsbOffset = st.size;
  /* 保留最后一段未写完的行，避免半行 JSON 被丢弃后整条事件丢失 */
  const text = hwUsbPending + buf.toString('utf8');
  const lines = text.split('\n');
  hwUsbPending = lines.pop() || '';
  lines.forEach(handleHwUsbLine);
}
function startHwUsbWatcher() {
  if (process.platform !== 'win32' || hwUsbWatcher) { return; }
  try {
    hwUsbFile = path.join(app.getPath('userData'), 'usb-events.txt');
    try { fs.writeFileSync(hwUsbFile, ''); } catch (e) {}
    hwUsbOffset = 0;
    hwUsbPending = '';
    hwUsbWatcher = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      diskPath(path.join(__dirname, 'tools', 'usb-watch.ps1')),
      '-StatePath', hwUsbFile,
    ], { windowsHide: true });
  } catch (e) { hwUsbWatcher = null; return; }
  hwUsbWatcher.stderr.on('data', () => {});
  if (!hwUsbPoll) { hwUsbPoll = setInterval(readHwUsbEvents, 150); }
  const restart = () => {
    if (hwUsbWatcher) { try { hwUsbWatcher.kill(); } catch (e) {} hwUsbWatcher = null; }
    if (hwUsbRestart) { clearTimeout(hwUsbRestart); }
    hwUsbRestart = setTimeout(() => {
      hwUsbRestart = null;
      if (!isQuitting) { startHwUsbWatcher(); }
    }, 3000);
  };
  hwUsbWatcher.on('exit', restart);
  hwUsbWatcher.on('error', restart);
}

/* ---------- 显卡占用自检（弱核显 / 4K 客户机的兜底提示） ----------
   场景：客户机只有核显（如 12 代 i5 的 UHD），4K 分辨率下本程序一旦持续吃掉大半显卡，
   别的窗口就会「一会儿顺、一会儿卡」。这里常驻采样「本程序所有进程」的 GPU 引擎总占用
   （tools/gpu-watch.ps1，只统计自己的 pid，别的程序再忙也不算进来）：
   - 取最近 30 秒（10 个 3 秒样本）的平均值；
   - 平均值超过阈值 且 本程序不在前台（说明正在给别人添堵）才提示；
   - 提示走桌面通知层（不抢焦点、不阻塞），20 分钟内最多一次。
   采样本身开销很低（一个常驻 PowerShell，每 3 秒读一次性能计数器）。 */
const GPU_WATCH_MS = 3000;
const GPU_WATCH_WINDOW = 10;             /* 10 个样本 × 3s = 30s 窗口 */
const GPU_WATCH_LIMIT = 65;              /* 平均占用超过 65% 才算「偏高」 */
const GPU_WATCH_COOLDOWN = 20 * 60 * 1000;
let gpuWatcher = null;
let gpuWatcherPids = '';
let gpuSamples = [];
let gpuWarnAt = 0;
function appPidsCsv() {
  const ids = [process.pid];
  try { app.getAppMetrics().forEach((m) => { if (m && m.pid) { ids.push(m.pid); } }); } catch (e) {}
  return Array.from(new Set(ids)).join(',');
}
function stopGpuWatch() {
  if (gpuWatcher) { try { gpuWatcher.kill(); } catch (e) {} gpuWatcher = null; }
  gpuWatcherPids = '';
  gpuSamples = [];
}
function onGpuSample(v) {
  gpuSamples.push(v);
  if (gpuSamples.length > GPU_WATCH_WINDOW) { gpuSamples.shift(); }
  /* 进程表变了（新开渲染进程 / 窗口重建）：换一组 pid 重新采样，保证统计口径完整 */
  if (appPidsCsv() !== gpuWatcherPids) { startGpuWatch(); return; }
  if (gpuSamples.length < GPU_WATCH_WINDOW) { return; }
  const avg = gpuSamples.reduce((a, b) => a + b, 0) / gpuSamples.length;
  if (avg < GPU_WATCH_LIMIT) { return; }
  /* 自己就在前台全屏跑：占用高属于正常，只在「退到后台仍然吃满」时提示 */
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && appFocused()) { return; }
  const now = Date.now();
  if (now - gpuWarnAt < GPU_WATCH_COOLDOWN) { return; }
  gpuWarnAt = now;
  console.warn('[gpu] 持续占用偏高 avg=' + avg.toFixed(1) + '%');
  overlayToast('显卡占用偏高',
    '八点艺术时钟近 30 秒占用显卡 ' + Math.round(avg) + '%，其他窗口可能变卡。'
    + '可试：上滑菜单 → 个性化 → 极速模式；或在「桌面常驻 → 地位」里改为不显示。',
    12);
}
function startGpuWatch() {
  if (process.platform !== 'win32' || isQuitting) { return; }
  const csv = appPidsCsv();
  if (gpuWatcher && gpuWatcherPids === csv) { return; }
  stopGpuWatch();
  let child;
  try {
    child = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      diskPath(path.join(__dirname, 'tools', 'gpu-watch.ps1')),
      '-Pids', csv, '-IntervalMs', String(GPU_WATCH_MS),
    ], { windowsHide: true });
  } catch (e) { return; }
  gpuWatcher = child;
  gpuWatcherPids = csv;
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.indexOf('S|') !== 0) { continue; }
      const v = Number(line.split('|')[1]);
      if (isFinite(v)) { onGpuSample(v); }
    }
  });
  child.stderr.on('data', () => {});
  child.on('exit', () => { if (gpuWatcher === child) { gpuWatcher = null; } });
  child.on('error', () => { if (gpuWatcher === child) { gpuWatcher = null; } });
}

function syncLoginItem() {
  if (process.platform !== 'win32' || !app.isPackaged) { return; } /* 开发态不写系统启动项 */
  try {
    app.setLoginItemSettings({
      openAtLogin: !!startupCfg.enabled,
      path: process.execPath,
      args: ['--autostart'],
    });
  } catch (e) {}
  /* 清理旧安装器（installer.nsh）可能在 shell:startup 留下的残留快捷方式：
     新版已不再写 $SMSTARTUP，统一走注册表 Run 项（app.setLoginItemSettings）；
     这里主动删掉，防止"软件里关了自启动但开机还会启动"的双机制打架 */
  try {
    const startupFolder = app.getPath('startup');
    const names = ['八点艺术时钟.lnk', 'BaDianChronoArt.lnk', 'BaDian ChronoArt.lnk'];
    names.forEach((n) => {
      const p = path.join(startupFolder, n);
      try { fs.unlinkSync(p); } catch (_) {}
    });
  } catch (e) {}
}

/* 桌面小组件：屏幕右侧向右对齐的 3×4 不可见网格（12 个 1:1 正方形格子拼成 3:4 竖矩形）。
   与 Dock 同处桌面层（独立透明窗，同样经 embed-desktop.ps1 挂入 Progman/WorkerW）。
   网格放大到最大——上沿离屏幕顶 WG_MARGIN_T、下沿离任务栏 WG_MARGIN_B，尺寸按主屏工作区动态计算；
   设置页预览用另一套缩小尺寸（同样正方形）。
   userData/widgets.json 持久化：[{ id, col, row, w, h }]，col/row=左上角格子，w/h=占几格(1..2) */
const WG_COLS = 3, WG_ROWS = 4, WG_GAP = 12;
const WG_MARGIN_R = 24, WG_MARGIN_T = 20, WG_MARGIN_B = 20;
const WG_ASPECT = 1; /* 单元格宽高比：1:1 正方形，3 列 × 4 行拼成 3:4 竖矩形 */
let WG_CELL_W = 116, WG_CELL_H = 92; /* 运行时按屏幕工作区动态计算 */
function computeWidgetMetrics() {
  const area = screen.getPrimaryDisplay().workArea;
  const availH = Math.max(80, area.height - WG_MARGIN_T - WG_MARGIN_B);
  const cellH = Math.max(36, Math.floor((availH - (WG_ROWS - 1) * WG_GAP) / WG_ROWS));
  let cellW = Math.max(48, Math.floor(cellH * WG_ASPECT));
  const maxGridW = Math.max(160, area.width - WG_MARGIN_R - 16);
  if (WG_COLS * cellW + (WG_COLS - 1) * WG_GAP > maxGridW) {
    cellW = Math.max(48, Math.floor((maxGridW - (WG_COLS - 1) * WG_GAP) / WG_COLS));
  }
  WG_CELL_W = cellW; WG_CELL_H = cellH;
}
/* 网格几何：除格子尺寸外，还把「真实屏幕/工作区尺寸 + 边距」下发给设置页预览，
   让预览能按同一套真实像素等比缩放（预览 = 缩小版整屏），做到所见即真实大小。
   widgetpad.html 只读 cw/ch/gap，多出的字段对它无害 */
function widgetMeta() {
  computeWidgetMetrics(); /* 保证 cw/ch 与当前主屏工作区一致 */
  const d = screen.getPrimaryDisplay();
  const b = d.bounds, a = d.workArea;
  return {
    cols: WG_COLS, rows: WG_ROWS, cw: WG_CELL_W, ch: WG_CELL_H, gap: WG_GAP,
    screen: { w: b.width, h: b.height, wx: a.x, wy: a.y, ww: a.width, wh: a.height },
    margin: { r: WG_MARGIN_R, t: WG_MARGIN_T, b: WG_MARGIN_B }
  };
}
const WIDGETS_FILE = () => path.join(app.getPath('userData'), 'widgets.json');
let widgets = [];
/* 小组件类型：homework=作业卡片；clock=时钟卡片（旧版测试用的白框占位 blank 已移除，读取时自动丢弃）。
   作业卡默认 2×3、最小 2×3；时钟默认 2×1（最小 1×1）。 */
const WIDGET_KINDS = {
  homework: { minW: 2, minH: 3 },
  clock: { minW: 1, minH: 1 }
};
function widgetKind(t) { return (t === 'homework' || t === 'clock') ? t : null; }
/* 旧版全局设置：只作为升级旧配置时的默认值（新版改为每个小组件各存 config） */
const widgetSettingsDefault = () => ({ homework: { fontSize: 15, carousel: true, carouselInterval: 6 } });
let widgetSettings = widgetSettingsDefault();
function clampWidgetSettings(s, base) {
  const cur = ((base || widgetSettings || {}).homework) || {};
  const hw = (s && s.homework) || {};
  let fs = Number(hw.fontSize);
  if (!isFinite(fs)) { fs = (typeof cur.fontSize === 'number') ? cur.fontSize : 15; }
  fs = Math.min(28, Math.max(10, Math.round(fs)));
  const car = (hw.carousel === undefined) ? (cur.carousel !== false) : !!hw.carousel;
  let ci = Number(hw.carouselInterval);
  if (!isFinite(ci)) { ci = (typeof cur.carouselInterval === 'number') ? cur.carouselInterval : 6; }
  ci = Math.min(60, Math.max(3, Math.round(ci)));
  return { homework: { fontSize: fs, carousel: car, carouselInterval: ci } };
}
/* 每张卡片自己的设置：作业=字体/轮播/轮播间隔；时钟=无（固定只有时针与分针） */
function clampWidgetConfig(type, c, fallback) {
  c = (c && typeof c === 'object') ? c : {};
  if (type === 'homework') {
    let fs = Number(c.fontSize);
    if (!isFinite(fs)) {
      const old = (fallback && fallback.homework) || {};
      fs = (typeof old.fontSize === 'number') ? old.fontSize : 15;
    }
    fs = Math.min(28, Math.max(10, Math.round(fs)));
    let car = c.carousel;
    if (car === undefined) {
      const old = (fallback && fallback.homework) || {};
      car = (old.carousel !== false);
    }
    let ci = Number(c.carouselInterval);
    if (!isFinite(ci)) {
      const old = (fallback && fallback.homework) || {};
      ci = (typeof old.carouselInterval === 'number') ? old.carouselInterval : 6;
    }
    ci = Math.min(60, Math.max(3, Math.round(ci)));
    return { fontSize: fs, carousel: !!car, carouselInterval: ci };
  }
  if (type === 'clock') { return {}; } /* 秒针已下线：旧配置里的 seconds 字段直接丢弃 */
  return {};
}
function clampWidget(w, fallback) {
  if (!w || typeof w !== 'object') { return null; }
  const type = widgetKind(w.type);
  if (!type) { return null; } /* 未知/已移除的类型（如旧测试白框 blank）直接丢弃 */
  const lim = WIDGET_KINDS[type];
  let ww = Math.round(Number(w.w)), hh = Math.round(Number(w.h));
  if (!isFinite(ww)) { ww = lim.minW; }
  if (!isFinite(hh)) { hh = lim.minH; }
  ww = Math.min(WG_COLS, Math.max(lim.minW, ww));
  hh = Math.min(WG_ROWS, Math.max(lim.minH, hh));
  return {
    id: String(w.id || ('w' + Math.random().toString(36).slice(2, 8))),
    type,
    col: Math.min(WG_COLS - ww, Math.max(0, Math.round(Number(w.col)) || 0)),
    row: Math.min(WG_ROWS - hh, Math.max(0, Math.round(Number(w.row)) || 0)),
    w: ww, h: hh,
    config: clampWidgetConfig(type, w.config, fallback)
  };
}
function loadWidgets() {
  try {
    const j = JSON.parse(fs.readFileSync(WIDGETS_FILE(), 'utf8'));
    /* 旧版只有全局 settings：升级时把字体/轮播写进每个作业卡的 config */
    widgetSettings = clampWidgetSettings(j.settings, widgetSettingsDefault());
    if (Array.isArray(j.widgets)) { widgets = j.widgets.map((w) => clampWidget(w, widgetSettings)).filter(Boolean); }
  } catch (e) {}
}
function saveWidgets() {
  try { fs.writeFileSync(WIDGETS_FILE(), JSON.stringify({ widgets })); } catch (e) {}
}
loadWidgets();

/* 打包版里 .ps1 在 app.asar 归档内，PowerShell 无法直接执行归档文件：
   electron-builder 已配置 asarUnpack 把 tools 解包到 app.asar.unpacked，这里做路径替换；
   开发模式路径不含 app.asar，原样返回 */
function diskPath(p) { return p.replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep); }

/* 任务栏显隐：程序启动/唤回时隐藏（全屏底部不被任务栏挡），最小化/收托盘返回桌面时恢复。
   走 SHAppBarMessage ABM_SETSTATE（tools/taskbar.ps1），参考学校软件的做法 */
let taskbarApplied = null; /* 上次真正下发的状态：重复下发等于白起一个 PowerShell（Add-Type 要编译几百毫秒） */
function setTaskbar(hidden) {
  hidden = !!hidden;
  if (taskbarApplied === hidden) { return; }
  taskbarApplied = hidden;
  execFile('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', diskPath(path.join(__dirname, 'tools', 'taskbar.ps1')),
    '-State', hidden ? 'hide' : 'show',
  ], { windowsHide: true }, (err, stdout) => {
    console.log('[taskbar]', hidden ? 'hide' : 'show', String(stdout || '').trim(), err ? ('err=' + err.message) : '');
    /* 任务栏显隐会改变工作区（自动隐藏后工作区≈整屏）：Dock/小组件按新工作区重排。
       否则启动时按「任务栏还在」的工作区建窗，主界面显示、任务栏隐藏后工作区变高，
       网格仍按旧高度下发 → 右下角的小组件超出窗口被裁掉 */
    setTimeout(() => { deskApplyLook(); widgetApply(); }, 260);
  });
}

/* 任务栏硬隐藏：直接对 Shell_TrayWnd（含副屏 Shell_SecondaryTrayWnd）ShowWindow(SW_HIDE/SW_SHOW)。
   区别于 ABM_SETSTATE 的自动隐藏（屏幕底边留一条、鼠标碰触会探出），硬隐藏后完全不显示 */
function taskbarHardPs(hidden) {
  const cmd = hidden ? 0 : 5; /* SW_HIDE / SW_SHOW */
  return "$t=Add-Type -MemberDefinition '[DllImport(\"user32.dll\")]public static extern bool ShowWindow(IntPtr h,int c);[DllImport(\"user32.dll\")]public static extern IntPtr FindWindow(string c,string w);' -Name W32T -PassThru;"
    + "foreach($c in 'Shell_TrayWnd','Shell_SecondaryTrayWnd'){$h=$t::FindWindow($c,[NullString]::Value);if($h -ne [IntPtr]::Zero){$t::ShowWindow($h," + cmd + ')}}';
}
let taskbarHardApplied = null;
function setTaskbarHard(hidden) {
  hidden = !!hidden;
  if (taskbarHardApplied === hidden) { return; }
  taskbarHardApplied = hidden;
  execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', taskbarHardPs(hidden)],
    { windowsHide: true }, (err, stdout) => {
      console.log('[taskbar-hard]', hidden ? 'hide' : 'show', String(stdout || '').trim(), err ? ('err=' + err.message) : '');
    });
}

/* ---------- 音量劫持（只服务午睡唤醒音乐） ----------
   播放前把 Windows 默认播放设备的主音量拉到 80%，播完（或中断/退出）恢复旧值。
   渲染端只在「午睡结束音乐」调用；提示音、开始铃声等一律不走这里。 */
let volumeHijackOld = null;
let volumeHijackTimer = null;
let volumeHijackChain = Promise.resolve();
function callVolumeScript(action, level) {
  return new Promise((resolve) => {
    execFile('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', diskPath(path.join(__dirname, 'tools', 'volume.ps1')),
      '-Action', action, '-Level', String(level),
    ], { windowsHide: true }, (err, stdout) => {
      const out = String(stdout || '').trim();
      const m = /^OK:(-?\d+(?:\.\d+)?)$/.exec(out);
      resolve({ ok: !!m, value: m ? Number(m[1]) : null, raw: out, err: err ? err.message : '' });
    });
  });
}
/* 串行化：start/end 偶发交错时，end 一定排在 start 之后，避免音量停在 80% */
function queueVolumeOp(fn) {
  const next = volumeHijackChain.then(fn, fn);
  volumeHijackChain = next.catch(() => {});
  return next;
}
ipcMain.handle('volume-hijack', (event, action) => queueVolumeOp(async () => {
  if (action === 'start') {
    if (volumeHijackOld !== null) { return { ok: true, old: volumeHijackOld, already: true }; }
    const r = await callVolumeScript('set', 80);
    if (!r.ok) { return r; }
    volumeHijackOld = r.value;
    if (volumeHijackTimer) { clearTimeout(volumeHijackTimer); }
    /* 兜底：音乐异常未触发 ended 时，最多 30 分钟后自动恢复，别让系统音量停在 80% */
    volumeHijackTimer = setTimeout(() => {
      volumeHijackTimer = null;
      const old = volumeHijackOld;
      volumeHijackOld = null;
      if (old !== null) { callVolumeScript('restore', old); }
    }, 30 * 60 * 1000);
    console.log('[volume-hijack] start, old=', r.value);
    return { ok: true, old: r.value };
  }
  if (action === 'end') {
    if (volumeHijackTimer) { clearTimeout(volumeHijackTimer); volumeHijackTimer = null; }
    const old = volumeHijackOld;
    volumeHijackOld = null;
    if (old === null) { return { ok: true, skipped: true }; }
    const r = await callVolumeScript('restore', old);
    console.log('[volume-hijack] end, restore=', old, r.raw);
    return r;
  }
  return { ok: false, raw: 'unknown-action' };
}));

// 许可证校验模块（独立文件，apply_settings 写入；require 加载，模块隔离无变量冲突）
let __lic = null;
try { __lic = require('./license-module.js'); } catch (e) { __lic = null; }

/* 从 img/start/ 目录挑选一张启动图，按顺序轮播。
   状态存在 userData/splash-cycle.json（下次启动换一张） */
function pickSplashImage() {
  const dir = path.join(__dirname, 'img', 'start');
  let list = [];
  try {
    list = fs.readdirSync(dir).filter((f) =>
      /\.(png|jpe?g|bmp|webp)$/i.test(f)
    ).sort((a, b) => {
      /* 文件名里的数字参与排序，first-splash1 < first-splash2 */
      const na = (a.match(/\d+/) || [0])[0];
      const nb = (b.match(/\d+/) || [0])[0];
      if (na !== nb) return parseInt(na, 10) - parseInt(nb, 10);
      return a.localeCompare(b);
    }).map((f) => path.join(dir, f));
  } catch (e) { list = []; }

  if (list.length === 0) {
    /* 兜底：没有 start/ 或没有图 → 用旧的 first-splash.png（如果还存在的话） */
    const fallback = path.join(__dirname, 'img', 'first-splash.png');
    return fs.existsSync(fallback) ? fallback : null;
  }

  /* 纯净模式：固定第 1 张（first-splash1），不读也不推进轮播状态 */
  if (startupCfg.pure) { return list[0]; }

  let idx = 0;
  try {
    const st = JSON.parse(fs.readFileSync(
      path.join(app.getPath('userData'), 'splash-cycle.json'), 'utf-8'));
    idx = Math.max(0, Math.min(list.length - 1, (st.idx || 0)));
  } catch (e) {}

  /* 本次用 idx；下次用 idx+1（超过则回到 0） */
  try {
    fs.writeFileSync(path.join(app.getPath('userData'), 'splash-cycle.json'),
      JSON.stringify({ idx: (idx + 1) % list.length }));
  } catch (e) {}

  return list[idx];
}

/* ============================================================
 * 浏览器安全守卫 — 堵死内嵌网页的权限漏洞（本软件不含内置浏览器）
 * ------------------------------------------------------------
 * 问题：Electron 的 window.open / target="_blank" 默认会创建内嵌 BrowserWindow，
 *       没有权限限制，网页可以静默请求摄像头/麦克风/剪切板/屏幕录制等敏感权限，
 *       甚至可以跳转到 file:// 或 shell: 等协议直接启动本地程序。
 * 方案：
 *   1. session 级：permissionCheckHandler / permissionRequestHandler → 所有敏感权限弹确认框
 *   2. webContents 级：setWindowOpenHandler → window.open / target="_blank"
 *      一律直接交系统默认浏览器打开（不弹确认、不创建任何内嵌浏览器窗口）
 *   3. session 级：will-download → 每次下载弹确认框 + 让用户选保存路径
 *   4. webContents 级：will-navigate → 本地页面不许导航到远程网页；
 *      远程页面跳转非 http(s) 协议一律拦截
 *   5. per-webContents 级：blockedOriginsPerWC → 用户点「全部拒绝此页面」后，本次会话该 origin 所有请求静默拒绝
 *      （只在该 webContents 活着的时候有效；窗口关掉 → destroyed 事件清理 → 下次打开恢复默认询问）
 * ============================================================ */

/* per-webContents 的「本次会话全部拒绝」集合：
   key = webContents.id, value = Set<origin>
   拒绝一次后，该 webContents 内该 origin 的所有权限/下载请求静默拒绝
   webContents 销毁（窗口关掉）→ destroyed 事件清理 → 下次打开恢复默认询问 */
const blockedOriginsPerWC = new Map();

/* 工具函数 */
function secGetOrigin(url) { try { return new URL(url).origin; } catch (e) { return null; } }
function secIsHttp(url) { return !!url && /^https?:\/\//i.test(url); }
function secIsLocal(url) { return !url || url.startsWith('file://') || url === 'about:blank' || url.startsWith('data:'); }

/* 中文权限名映射 */
const SEC_PERM_NAMES = {
  camera: '摄像头', microphone: '麦克风', screen: '屏幕录制',
  'clipboard-read': '读取剪切板', 'clipboard-write': '写入剪切板',
  geolocation: '地理位置', notifications: '系统通知',
  midiSysex: 'MIDI 设备', usb: 'USB 设备', serial: '串口设备',
  fullscreen: '全屏', openExternal: '打开外部应用',
  mediaKeySystem: '媒体按键', speakerSelection: '音频输出设备',
  keyboardLock: '键盘锁定', pointerLock: '鼠标锁定',
  hid: 'HID 设备', backgroundFetch: '后台数据获取',
};

/* ---- 1. session 级权限守卫 ----
   setPermissionCheckHandler：快速预检，返回 false 则直接拒绝不弹框
   setPermissionRequestHandler：正式请求弹框（check 返回 true 后才触发） */
function installSessionGuards() {
  const ses = session.defaultSession;

  ses.setPermissionCheckHandler((webContents, permission) => {
    if (!webContents || webContents.isDestroyed()) return false;
    /* 本地 file:// / about:blank → 一律 false（本应用所有本地页面不需要浏览器级权限） */
    if (secIsLocal(webContents.getURL())) return false;
    /* 远程页面 → 返回 true 让 request handler 弹确认框 */
    return true;
  });

  ses.setPermissionRequestHandler((webContents, permission, callback) => {
    if (!webContents || webContents.isDestroyed()) return callback(false);
    const url = webContents.getURL();

    /* 本地页面 → 一律拒绝 */
    if (secIsLocal(url)) return callback(false);

    const origin = secGetOrigin(url);
    const wcKey = webContents.id;

    /* 该 origin 是否被标记为「全部拒绝」 */
    const blocked = blockedOriginsPerWC.get(wcKey);
    if (blocked && origin && blocked.has(origin)) {
      return callback(false);
    }

    const permCN = SEC_PERM_NAMES[permission] || String(permission);
    const host = origin || url;

    let choice;
    try {
      choice = dialog.showMessageBoxSync({
        type: 'question', title: '八点艺术时钟',
        message: `网站「${host}」请求访问 ${permCN}。`,
        buttons: ['允许', '拒绝', '全部拒绝此页面'],
        defaultId: 1, cancelId: 1, noLink: true,
      });
    } catch (e) { return callback(false); }

    if (choice === 0) return callback(true);
    if (choice === 2) {
      if (!blocked) blockedOriginsPerWC.set(wcKey, new Set());
      blockedOriginsPerWC.get(wcKey).add(origin || '*');
    }
    return callback(false);
  });
}

/* ---- 2. window.open / target="_blank" 拦截 ----
   本软件不含内置浏览器：http(s) 链接一律直接交系统默认浏览器打开，不弹确认、不开内嵌窗口。
   注意：setWindowOpenHandler 是 webContents 的方法（不是 session 的），
   因此这里做成决策函数，由 secSecureWebContents 为每个 webContents 挂载 */
function secDecideWindowOpen(url, webContents) {
  /* 该页面本身已被「全部拒绝」→ 静默拦截，不再打扰用户 */
  if (webContents && !webContents.isDestroyed()) {
    const origin = secGetOrigin(webContents.getURL());
    const blocked = blockedOriginsPerWC.get(webContents.id);
    if (blocked && origin && blocked.has(origin)) { return { action: 'deny' }; }
  }

  /* 非 http(s) 协议 → 阻止 + 警告（防止 file:// / shell: / app: 等危险协议） */
  if (!secIsHttp(url)) {
    try {
      dialog.showMessageBoxSync({
        type: 'warning', title: '安全拦截',
        message: `已拦截危险链接：\n${url}\n\n该链接可能尝试启动本地程序或访问敏感资源。`,
        buttons: ['确定'], defaultId: 0, noLink: true,
      });
    } catch (e) {}
    return { action: 'deny' };
  }

  /* http(s) → 直接交系统默认浏览器打开（本软件不含内置浏览器，绝不创建内嵌窗口） */
  try { shell.openExternal(url).catch(() => {}); } catch (e) {}
  return { action: 'deny' };
}

/* ---- 3. 下载守卫 ----
   本地 file:// 页面上 blob/data URL 的导出（自己的导出 json、下载图片等）
   → 直接放行，用户原生另存为，不弹二次确认
   远程 http(s) 页面 → 弹确认框 + 让用户选保存路径
   其他（file:// 外的 file://file.exe 等危险）→ 拦截 */
function installDownloadGuard() {
  const ses = session.defaultSession;
  ses.on('will-download', (event, item, wc) => {
    const filename = item.getFilename();
    const itemUrl = item.getURL();
    const pageUrl = (wc && !wc.isDestroyed()) ? wc.getURL() : '';

    /* A. 本地页面（file:///blob:/data: 等）上的下载 — 自己的应用内部导出，直接放行
          Electron 会自动弹系统另存为对话框，不需要我们再套一层确认 */
    if (secIsLocal(pageUrl)) {
      /* 但 file:// 页面上如果下载的是远程 http(s) URL（嵌入式 iframe 或 eval 出来的），还是得拦 */
      if (!secIsHttp(itemUrl)) { return; }
    }

    /* B. 远程 http(s) 页面，但下载是 blob: / data:（也是页面自己生成的安全导出）
          这种一般是用户在网页里点了导出，来源可追溯 → 放行 */
    if (/^(blob|data):/i.test(itemUrl)) { return; }

    /* C. 其他远程下载 → 继续走确认流程 */
    if (wc && !wc.isDestroyed()) {
      const origin = secGetOrigin(pageUrl);
      const blocked = blockedOriginsPerWC.get(wc.id);
      if (blocked && origin && blocked.has(origin)) {
        event.preventDefault();
        return;
      }
    }

    let choice;
    try {
      choice = dialog.showMessageBoxSync({
        type: 'question', title: '八点艺术时钟 — 下载请求',
        message: `网页请求下载文件：\n\n${filename}\n\n来源：${itemUrl}`,
        buttons: ['保存', '取消'],
        defaultId: 1, cancelId: 1, noLink: true,
      });
    } catch (e) { event.preventDefault(); return; }

    if (choice !== 0) { event.preventDefault(); return; }

    /* 让用户选保存路径（默认文件名） */
    const savePath = dialog.showSaveDialogSync({
      title: '保存文件', defaultPath: filename,
    });
    if (savePath) {
      item.setSavePath(savePath);
    } else {
      event.preventDefault();
    }
  });
}

/* ---- 4. 单个 webContents 的守卫 ----
   - setWindowOpenHandler：window.open / target="_blank" 弹确认 → 系统默认浏览器
   - will-navigate：本地页面不许跳远程网页或 shell: 等危险协议
   - destroyed：清理 per-wc 的「全部拒绝」记录（单次生效，重开恢复询问）
   幂等：同一 webContents 只挂一次（WeakSet 去重，避免重复弹框） */
const securedWebContents = new WeakSet();
function secSecureWebContents(webContents) {
  if (!webContents || webContents.isDestroyed()) return;
  /* 开发者工具等内部 webContents 不接管（否则调试时会被弹框打断） */
  try {
    const t = webContents.getType();
    if (t === 'devtools' || t === 'remote' || t === 'backgroundPage') return;
  } catch (e) {}
  if (securedWebContents.has(webContents)) return;
  securedWebContents.add(webContents);

  try {
    webContents.setWindowOpenHandler(({ url }) => secDecideWindowOpen(url, webContents));
  } catch (e) {
    console.warn('[security] setWindowOpenHandler 挂载失败:', e && e.message);
  }

  webContents.on('will-navigate', (event, url) => {
    const cur = webContents.getURL();
    /* 本应用所有页面都是本地页面：不允许把自己导航成远程网页（= 内嵌浏览器），
       http(s) 一律转交系统默认浏览器 */
    if (secIsLocal(cur) && secIsHttp(url)) {
      event.preventDefault();
      secDecideWindowOpen(url, webContents);
      return;
    }
    /* 其余离开本地（shell: / app: 等危险协议）的跳转 → 拦截；本地页面之间互跳放行 */
    if (!secIsLocal(url)) {
      try {
        dialog.showMessageBoxSync({
          type: 'warning', title: '安全拦截',
          message: `已拦截危险跳转：\n${url}\n\n该链接可能尝试启动本地程序。`,
          buttons: ['确定'], defaultId: 0, noLink: true,
        });
      } catch (e) {}
      event.preventDefault();
    }
  });

  /* 窗口关闭/销毁 → 清理 per-wc 的 blocked origins（本次会话结束，下次默认询问） */
  webContents.on('destroyed', () => {
    blockedOriginsPerWC.delete(webContents.id);
  });
}

/* ---- 5. 统一入口 ----
   session 级：权限请求 / 下载
   app 级：web-contents-created → 每个新建 webContents（含 window.open 出来的子窗）自动装守卫
   在 app.whenReady() 里调用一次即可 */
function installAllSessionGuards() {
  installSessionGuards();
  installDownloadGuard();
  app.on('web-contents-created', (_event, wc) => secSecureWebContents(wc));
}

/* 创建原生启动图窗口：无窗口边框/阴影、透明背景，只看到启动图；
   尺寸按屏幕长宽的 2048/3840 缩放：4K 屏正好 2048×1152，1080p 按同比例缩为 1024×576，居中显示 */
function createSplash() {
  if (splashWindow) { return Promise.resolve(); }
  let b = { x: 0, y: 0, width: 1200, height: 800 };
  try { b = screen.getPrimaryDisplay().bounds; } catch (e) {}
  const ratio = 2048 / 3840; /* 4K(3840×2160) → 2048×1152；1080p(1920×1080) → 1024×576 */
  const w = Math.round(b.width * ratio);
  const h = Math.round(b.height * ratio);
  splashWindow = new BrowserWindow({
    x: Math.round(b.x + (b.width - w) / 2),
    y: Math.round(b.y + (b.height - h) / 2),
    width: w, height: h,
    frame: false, resizable: false, movable: false, minimizable: false, maximizable: false,
    closable: false, focusable: false, skipTaskbar: true, hasShadow: false,
    transparent: true, backgroundColor: '#00000000',
    alwaysOnTop: true, show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, devTools: false },
  });
  try { splashWindow.setAlwaysOnTop(true, 'screen-saver'); } catch (e) {}
  splashShownAt = Date.now();
  /* 启动图真正出现在屏幕上的信号：后续桌面层窗/主窗口都等它，保证用户先看到启动图 */
  const ready = new Promise((resolve) => { splashReadyResolver = resolve; });
  const splashImg = pickSplashImage();
  splashWindow.loadFile('splash.html', { query: { img: splashImg || '' } });
  secSecureWebContents(splashWindow.webContents); /* 安全守卫 */
  splashWindow.once('ready-to-show', () => {
    splashShownAt = Date.now(); /* 最短展示时长从真正上屏开始算 */
    if (splashWindow && !splashWindow.isDestroyed()) { splashWindow.showInactive(); }
    if (splashReadyResolver) { splashReadyResolver(); splashReadyResolver = null; }
  });
  splashWindow.on('closed', () => { splashWindow = null; });
  return ready;
}

/* 销毁启动图：主界面已经显示后调用 */
function closeSplash() {
  if (!splashWindow) { return; }
  const win = splashWindow;
  splashWindow = null;
  if (!win.isDestroyed()) { win.destroy(); }
}

/* ---------------- 启动环境自检 -----------------
   fatal 项（系统不兼容）→ 启动时弹红框阻塞，点退出后不启动主程序
   warn 项（绿色版 U 盘 / HDD vs SSD / 内存 / 分辨率）→ 启动时不阻塞；
   等主界面完全加载好 + 启动图撤了之后再弹黄框，支持「今后不再提示」 */
const SKIP_ENV_CHECK_FILE = () => path.join(app.getPath('userData'), 'env-check-skip.json');
let pendingWarns = null; /* runEnvironmentCheck 时捕获的 warn 列表，等主界面上屏后弹 */

/* ---------------- 进程崩溃/异常监控 -----------------
   覆盖三类崩溃：
   1. 渲染进程崩溃（mainWindow / deskPad / widgetPad 等的 webContents 'render-process-gone'）
   2. 主进程未捕获异常（uncaughtException / unhandledRejection）
   3. 关键子进程被外部杀掉（winWatcher / 其他 spawn 的 child process 非预期退出）
   弹原生 dialog（后端实现），按钮：关闭 / 重启；重启走 app.relaunch + app.exit */
let crashDialogShown = false; /* 防止多窗口同时崩时弹多个 dialog */

function reportCrash(reason, detail) {
  if (isQuitting || crashDialogShown) { return; }
  crashDialogShown = true;
  isQuitting = true;
  let choice = 1;
  try {
    choice = dialog.showMessageBoxSync({
      type: 'error',
      title: '八点艺术时钟 — 程序崩溃',
      message: `${reason}\n\n${detail}\n\n可能是被加速软件或安全工具意外终止，也可能是内存不足导致崩溃。\n选择「重启」可以重新启动八点艺术时钟。`,
      buttons: ['重启', '关闭'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
  } catch (e) { /* dialog 本身失败就直接退出 */ app.exit(1); return; }
  if (choice === 0) {
    app.relaunch();
    app.exit(0);
  } else {
    app.exit(1);
  }
}

/* 把一个 webContents 接入崩溃监控
   critical: true → 大动脉崩了，弹 dialog 让用户重启/关闭
             false → 非核心，静默尝试恢复（窗口会自己重建或用户下次点菜单打开就行） */
function watchWebContents(webContents, label, critical) {
  if (!webContents || !webContents.on) { return; }
  webContents.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit') { return; } /* 窗口正常销毁不算崩 */
    if (!critical) {
      /* 非核心崩了：只记日志，不打扰用户
         deskPad/widgetPad 的 close 已被拦截，这里 render-process-gone 说明渲染进程被外部杀了；
         下次 tryShowMain 或定时逻辑会重新 create，或者用户下次点桌面图标就重新显示 */
      console.warn(`[crash] 非核心窗口 ${label} 渲染进程崩溃: reason=${details.reason} exitCode=${details.exitCode}`);
      return;
    }
    if (isQuitting) { return; }
    reportCrash(
      `${label} 进程崩溃`,
      `原因：${details.reason}（退出码 ${details.exitCode})\n${details.wasKilled ? '进程被外部终止（可能是任务管理器/加速软件）' : '进程内部异常退出'}`
    );
  });
}

/* 把一个子进程接入崩溃监控（非正常退出才触发） */
function watchChildProcess(child, label, expectedExitCodes) {
  if (!child || !child.on) { return; }
  child.once('exit', (code, signal) => {
    if (isQuitting) { return; } /* 正常退出时 isQuitting 已置 true */
    const expected = Array.isArray(expectedExitCodes) ? expectedExitCodes : [0, null];
    const isExpected = expected.includes(code) && !signal;
    if (isExpected) { return; }
    reportCrash(
      `${label} 进程异常退出`,
      `退出码：${code}，信号：${signal || '无'}\n该进程被外部工具终止或自身崩溃。`
    );
  });
}

/* 主进程未捕获异常：进程马上要死，抓紧弹一个 dialog */
function installMainProcessGuards() {
  process.on('uncaughtException', (err) => {
    if (isQuitting) { return; }
    isQuitting = true;
    let choice = 1;
    try {
      choice = dialog.showMessageBoxSync({
        type: 'error',
        title: '八点艺术时钟 — 程序崩溃',
        message: '八点艺术时钟遇到严重错误需要退出。\n\n错误：' + (err && err.message ? err.message : String(err)) + '\n\n选择「重启」可以重新启动八点艺术时钟。',
        buttons: ['重启', '关闭'],
        defaultId: 0, cancelId: 1, noLink: true,
      });
    } catch (e) { app.exit(1); return; }
    if (choice === 0) { app.relaunch(); app.exit(1); } else { app.exit(1); }
  });
  process.on('unhandledRejection', (reason) => {
    if (isQuitting) { return; }
    console.error('[crash] unhandledRejection:', reason);
    /* unhandledRejection 不会直接杀进程，继续跑可能引发连锁崩溃 — 记日志不弹 dialog */
  });
}

function loadEnvSkipList() {
  try { return JSON.parse(fs.readFileSync(SKIP_ENV_CHECK_FILE(), 'utf8')); } catch (e) { return []; }
}
function saveEnvSkipList(list) {
  try { fs.writeFileSync(SKIP_ENV_CHECK_FILE(), JSON.stringify(list), 'utf8'); } catch (e) {}
}

/* 已改用原生 dialog（后端）：有系统边框、可关闭、可拖动、置顶、支持 Alt+F4；
   不需要 env-dialog.html 也不需要 showEnvDialog 函数 */

/* 一次同步执行所有检测：耗时控制在 ~1s 内，超时兜底跳过非致命检测 */
function detectEnvironmentSync() {
  const issues = { fatal: [], warn: [] };
  const osMod = require('os');

  /* 1. 系统主版本 < 10 → fatal */
  const rel = osMod.release();
  const parts = String(rel).split('.').map(n => parseInt(n, 10));
  const major = parts[0] || 0; const minor = parts[1] || 0;
  if (!(major > 10 || (major === 10 && minor >= 0))) {
    issues.fatal.push({
      id: 'os-version', title: '系统版本过低',
      message: `当前系统版本：${rel}\n本程序仅支持 Windows 10 / 11 及以上版本，请升级后再运行。`
    });
  }

  /* 2. 32 位系统 → fatal */
  if (process.arch === 'ia32') {
    issues.fatal.push({
      id: 'arch', title: '不支持 32 位系统',
      message: '本程序仅支持 64 位系统，请安装 64 位版本。'
    });
  }

  /* 3. 绿色版 + 非本地磁盘 → warn（允许运行，只是提醒 + 可不再提示） */
  const isPortable = app.isPackaged && !!process.env.PORTABLE_EXECUTABLE_DIR;
  if (isPortable) {
    const exePath = app.getPath('exe');
    const driveLetter = path.parse(exePath).root.replace(/[\\/:]/g, '').charAt(0);
    try {
      const out = execFileSync('powershell', [
        '-NoProfile', '-Command', '-NonInteractive',
        `Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${driveLetter}:'" | Select-Object -ExpandProperty DriveType`
      ], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (out === '2') {
        issues.warn.push({
          id: 'portable-removable', title: '绿色版运行在移动磁盘上',
          message: '检测到程序在 U 盘等移动磁盘上运行，文件读写和稳定性可能受影响。\n建议安装程序至本地硬盘，或将绿色版复制到本地硬盘后再运行。'
        });
      }
    } catch (e) {}
  }

  /* 4. 内存 ≤ 4GB → warn */
  const totalGB = Math.round(osMod.totalmem() / (1024 * 1024 * 1024));
  if (totalGB <= 4) {
    issues.warn.push({
      id: 'low-memory', title: '运行内存不足',
      message: `当前电脑运行内存为 ${totalGB}GB，可能会影响程序流畅度。\n建议使用 8GB 及以上内存运行。`
    });
  }

  /* 5. 屏幕分辨率 < 1080p 或 > 6K → warn
     注意：Electron 在 DPI-aware 模式下 bounds 返回的是逻辑像素，
     要乘 scaleFactor 才是物理像素（1920×1080 + 150% 缩放 = 逻辑 1280×720） */
  try {
    const d = screen.getPrimaryDisplay();
    const sf = d.scaleFactor || 1;
    const pw = Math.round(d.bounds.width * sf);   // 物理像素宽
    const ph = Math.round(d.bounds.height * sf);  // 物理像素高
    if (pw < 1920 || ph < 1080) {
      issues.warn.push({
        id: 'low-res', title: '屏幕分辨率过低',
        message: `当前屏幕分辨率 ${pw}×${ph}，低于 1080p，部分界面可能显示异常或被裁剪。`
      });
    }
    if (pw > 6144 || ph > 6144) {
      issues.warn.push({
        id: 'high-res', title: '屏幕分辨率过高',
        message: `当前屏幕分辨率 ${pw}×${ph}，高于 6K，可能会导致界面显示异常。`
      });
    }
  } catch (e) {}

  /* 6. 有 SSD 但在机械硬盘 → warn（仅安装版，绿色版跳过） */
  if (app.isPackaged && !isPortable) {
    try {
      const exePath = app.getPath('exe');
      const driveLetter = path.parse(exePath).root.replace(/[\\/:]/g, '').charAt(0);
      const diskOut = execFileSync('powershell', [
        '-NoProfile', '-Command', '-NonInteractive',
        `Get-PhysicalDisk | ForEach-Object { [PSCustomObject]@{ Id=$_.DeviceId; Med=$_.MediaType } } | ConvertTo-Json -Compress`
      ], { encoding: 'utf8', timeout: 6000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const disks = JSON.parse(diskOut || '[]');
      const list = Array.isArray(disks) ? disks : (disks ? [disks] : []);
      const hasSSD = list.some(x => x.Med === 'SSD');
      if (hasSSD) {
        const mediaOut = execFileSync('powershell', [
          '-NoProfile', '-Command', '-NonInteractive',
          `$p = Get-Partition -DriveLetter '${driveLetter}' -ErrorAction SilentlyContinue; if ($p) { $d = $p | Get-Disk; if ($d) { $d | Get-PhysicalDisk | Select-Object -ExpandProperty MediaType } }`
        ], { encoding: 'utf8', timeout: 6000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (mediaOut === 'HDD') {
          issues.warn.push({
            id: 'hdd-vs-ssd', title: '程序运行在机械硬盘',
            message: '检测到您的电脑装有固态硬盘，但本程序当前运行在机械硬盘上。\n建议将程序安装到固态硬盘以获得更快的启动和运行速度。'
          });
        }
      }
    } catch (e) {}
  }

  return issues;
}

/* 启动时执行检测：fatal 阻塞启动并退出；warn 暂存，等主界面上屏后再弹 */
function runEnvironmentCheck() {
  const issues = detectEnvironmentSync();

  /* —— fatal：阻塞启动流程，用户点退出才 app.quit —— */
  if (issues.fatal.length > 0) {
    const msgs = issues.fatal.map(i => `【${i.title}】\n${i.message}`).join('\n\n');
    if (splashWindow && !splashWindow.isDestroyed()) { try { splashWindow.hide(); } catch (e) {} }
    try {
      dialog.showMessageBoxSync({
        type: 'error',
        title: '八点艺术时钟 — 启动环境不兼容',
        message: msgs,
        buttons: ['确定'],
        defaultId: 0,
        noLink: true,
      });
    } catch (e) {}
    closeSplash();
    isQuitting = true;
    app.quit();
    return false;
  }

  /* —— warn：暂存，主界面上屏后再弹 —— */
  if (issues.warn.length > 0) {
    const skip = loadEnvSkipList();
    pendingWarns = issues.warn.filter(w => !skip.includes(w.id));
  }
  return true;
}

/* 主界面完全上屏后弹 warn 对话框：原生 dialog（后端实现），带系统边框、置顶、可关闭/拖动/Alt+F4 */
function showPendingWarnsAfterBoot() {
  if (!pendingWarns || pendingWarns.length === 0) { return; }
  const list = pendingWarns;
  pendingWarns = null;

  const skip = loadEnvSkipList();
  const newWarns = list.filter(w => !skip.includes(w.id));
  if (newWarns.length === 0) { return; }

  const msgs = newWarns.map(i => `【${i.title}】\n${i.message}`).join('\n\n');
  try {
    const result = dialog.showMessageBoxSync(mainWindow || undefined, {
      type: 'warning',
      title: '八点艺术时钟 — 启动环境提醒',
      message: msgs,
      buttons: ['继续'],
      defaultId: 0,
      noLink: true,
      checkboxLabel: '今后不再提示这些警告',
      checkboxChecked: false,
    });
    if (result.checkboxChecked) {
      const merged = Array.from(new Set([...skip, ...newWarns.map(w => w.id)]));
      saveEnvSkipList(merged);
    }
  } catch (e) {}
}

/* 显示主界面 / 桌面层窗的协调器：
   - 启动图最短展示时长（SPLASH_MIN_MS）到期前，一律不创建 DeskPad / WidgetPad，
     也不 show 主界面，保证用户眼里只有启动图，桌面层窗不会露白色未加载状态。
   - 最短时间到期后才建 DeskPad + WidgetPad + 启动守护线程，等它们 ready-to-show
     （deskWinShown / widgetWinShown 被置 true）再按模式显示主界面并撤启动图。
   - launchHidden 模式：同样走上面的创建流程，只是最后不 show 主界面，只撤启动图。 */

/* 桌面常驻层（Dock + 小组件）的启动 */
function startDesktopLayers() {
  if (deskpadMode !== 'hidden' && !deskPad) { createDeskPad(); }
  if (!widgetPad) { createWidgetPad(); }
  startDeskPadWatcher();           /* 防第三方工具关闭 / 防「显示桌面」隐藏 */
  startCursorBridge();             /* Dock/小组件的鼠标移动桥 */
  syncWindowWatcherForMode();      /* 「代替任务栏」模式才监听最小化窗口 */
  if (deskpadMode === 'replace') { setTaskbarHard(true); }
}

/* 显示主界面的最终闸门：主窗口 + 前端就绪 + 桌面层窗就绪 → 一起上屏，再撤启动图 */
function tryShowMain() {
  if (splashCloseTimer) { return; } /* 已经在等最短时间到期，别再排 */
  if (!splashShownAt) { return; }    /* 启动图还没 ready-to-show */
  const wait = Math.max(0, SPLASH_MIN_MS - (Date.now() - splashShownAt));
  if (wait > 0) {
    splashCloseTimer = setTimeout(() => { splashCloseTimer = null; tryShowMain(); }, wait);
    return;
  }

  /* ---------- 最短时间已到：创建桌面层窗 + 启动守护 ---------- */
  startDesktopLayers();

  if (launchHidden) {
    /* 自启动隐藏主界面模式：不 show 主窗口，只等桌面层窗就绪就撤启动图 + 弹 warn */
    if (!deskWinShown || !widgetWinShown) { setTimeout(tryShowMain, 100); return; }
    closeSplash();
    showPendingWarnsAfterBoot();
    return;
  }

  /* 正常模式：主窗口 + 前端全部就绪 + 桌面层窗就绪 → 一起上屏 */
  if (!mainWindow || mainWindow.isDestroyed()) { return; }
  if (mainWinShown) { closeSplash(); return; }
  if (!mainWindowReady || !rendererBootReady) { return; }
  if (!deskWinShown || !widgetWinShown) { setTimeout(tryShowMain, 100); return; }
  mainWinShown = true;
  mainWindow.show(); /* 先显示主界面，再撤掉启动图 */
  mainWindow.webContents.executeJavaScript("document.body.classList.remove('boot')").catch(() => {});
  setTimeout(() => {
    closeSplash();
    /* 启动图撤了之后，再弹 warn 对话框 —— 此时主界面已经完全可见、前端全部加载完 */
    showPendingWarnsAfterBoot();
  }, 350); /* 等主界面全屏首帧绘制完再撤启动图，避免闪黑 */
}

/* ---------- 主界面黑屏自愈 ----------
   复现条件：主界面收起（托盘/最小化）很久后再打开，窗口在、整块是黑的、点什么都没反应，
   而 Dock 与小组件（独立窗口）一切正常 —— 渲染进程还活着，只是这块窗口的合成表面被系统回收了。
   处理顺序：① 立刻 invalidate 强制重绘；② 整层重建（改一次 transform 再还原）；
   ③ 还是黑就直接 reload 页面（数据都在 localStorage，重载即可恢复，比一直黑着强）。 */
let mainHiddenAt = 0;
/* 现场留证：黑屏自愈动作写进 userData/paint-diag.log（打包版没有控制台），
   下次客户机再出现时能直接看是不是这条路径 */
function diagLog(line) {
  try {
    const f = path.join(app.getPath('userData'), 'paint-diag.log');
    try { if (fs.statSync(f).size > 200 * 1024) { fs.unlinkSync(f); } } catch (e) {}
    fs.appendFileSync(f, new Date().toISOString() + ' ' + line + '\r\n');
  } catch (e) {}
}
function shotMostlyBlack(img) {
  try {
    const size = img.getSize();
    if (!size.width || !size.height) { return true; }
    const bmp = img.getBitmap(); /* BGRA */
    let dark = 0, total = 0;
    const sx = Math.max(1, Math.floor(size.width / 16));
    const sy = Math.max(1, Math.floor(size.height / 16));
    for (let y = 0; y < size.height; y += sy) {
      for (let x = 0; x < size.width; x += sx) {
        const i = (y * size.width + x) * 4;
        total += 1;
        if (bmp[i] <= 6 && bmp[i + 1] <= 6 && bmp[i + 2] <= 6) { dark += 1; }
      }
    }
    return total > 16 && dark / total > 0.985;
  } catch (e) { return false; }
}
function healMainWindowPaint(tag) {
  if (!mainWindow || mainWindow.isDestroyed()) { return; }
  const hiddenMs = mainHiddenAt ? (Date.now() - mainHiddenAt) : 0;
  mainHiddenAt = 0;
  const wc = mainWindow.webContents;
  try { wc.invalidate(); } catch (e) {}
  if (hiddenMs < 60000 || isLocked) { return; } /* 短暂收起 / 锁定黑屏态：不做额外动作 */
  /* 收起超过 1 分钟：做一次「黑屏探测 → 自愈」，只在这里做，平时零开销 */
  setTimeout(() => {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) { return; }
    let rect;
    try {
      const b = mainWindow.getContentBounds();
      rect = { x: Math.max(0, Math.round(b.width / 2 - 160)), y: Math.max(0, Math.round(b.height / 2 - 120)), width: 320, height: 240 };
    } catch (e) { return; }
    wc.capturePage(rect).then((img) => {
      if (!shotMostlyBlack(img)) { return; }
      console.warn('[paint] ' + tag + '：主界面黑屏，强制整层重建');
      diagLog(tag + ' black, nudge (hidden ' + Math.round(hiddenMs / 1000) + 's)');
      wc.executeJavaScript("(function(){var d=document.documentElement;d.style.transform='translateZ(0)';void d.offsetWidth;d.style.transform='';})()").catch(() => {});
      try { wc.invalidate(); } catch (e) {}
      setTimeout(() => {
        if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) { return; }
        wc.capturePage(rect).then((img2) => {
          if (!shotMostlyBlack(img2)) { return; }
          console.warn('[paint] ' + tag + '：仍然黑屏，重载页面恢复');
          diagLog(tag + ' black, reload');
          try { wc.reload(); } catch (e) {}
        }).catch(() => {});
      }, 900);
    }).catch(() => {});
  }, 700);
}

function createWindow() {
  // 窗口尺寸不超过屏幕工作区；位置手动计算居中（不依赖 Electron 的 center，绝对居中）
  let wa = { x: 0, y: 0, width: 1200, height: 800 };
  try { wa = screen.getPrimaryDisplay().workArea; } catch (e) {}
  const w = Math.min(1200, wa.width || 1200);
  const h = Math.min(800, wa.height || 800);
  const winOpts = {
    width: w,
    height: h,
    title: '八点艺术时钟',
    minWidth: 0 || undefined,
    minHeight: 0 || undefined,
    maxWidth: 0 || undefined,
    maxHeight: 0 || undefined,
    x: Math.round(wa.x + (wa.width - w) / 2),
    y: Math.round(wa.y + (wa.height - h) / 2),
    resizable: true,
    maximizable: true,
    frame: true,
    transparent: false,
    backgroundColor: '#000000', /* 任何未绘制的间隙都保持黑色，不闪白 */
    alwaysOnTop: false, /* 不置顶：仅全屏显示；底部遮挡问题改由任务栏自动隐藏解决 */
    fullscreen: true,
    show: false, /* 启动先不显示：等桌面层窗（Dock/小组件）先挂入桌面层，最后再显示全屏主界面 */
    icon: path.join(__dirname, 'img/icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  };
  mainWindow = new BrowserWindow(winOpts);
  startSchedClock(); /* 后端时钟：驱动午睡 / 闹钟 / 定时关机 */
  watchWebContents(mainWindow.webContents, '主界面', true); /* 大动脉 — 必须弹 dialog */
  secSecureWebContents(mainWindow.webContents); /* 安全守卫：协议拦截 + 销毁清理 */
  mainWindow.on('page-title-updated', (e) => e.preventDefault());
  /* 引导里选了「导入数据」：带上查询参数，进入主界面后自动拉起导入对话框 */
  mainWindow.loadFile('index.html', bootAction === 'import' ? { query: { wz: 'import' } } : undefined);
  wizardFinishedHold = false; /* 主窗口已建：正常运行期的 window-all-closed 恢复默认退出行为 */
  /* 主界面显示：等页面首帧 + 前端全部就绪 + 桌面层窗（Dock/小组件）就绪，
     期间原生启动图一直盖在最上层；兜底 12s，异常时也绝不让启动图卡死 */
  mainWindow.once('ready-to-show', () => {
    mainWindowReady = true;
    tryShowMain();
  });
  setTimeout(() => {
    deskWinShown = true; widgetWinShown = true;
    mainWindowReady = true;
    rendererBootReady = true;
    tryShowMain();
  }, 12000);

  // Ctrl+T：快速打开工程菜单窗口（主进程拦截，不受页面焦点/输入框影响）
  mainWindow.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') { return; }
    // Ctrl+T：工程菜单（始终生效）
    if (input.control && !input.alt && !input.meta && String(input.key).toLowerCase() === 't') {
      e.preventDefault();
      openDevMenu();
      return;
    }
    // 锁定态拦截快捷键：关闭(Alt+F4) / 切屏(Alt+Tab/Esc) / 开始菜单(Meta/Win) / 显示桌面(Win+D/Win+M)
    if (isLocked) {
      const k = String(input.key || '').toLowerCase();
      const altF4 = input.alt && k === 'f4';
      const altTab = input.alt && input.code === 'Tab';
      const winKey = input.meta && !input.control && !input.alt && !input.shift; /* 单独 Win 键 */
      const winD = input.meta && k === 'd';
      const winM = input.meta && k === 'm';
      const winL = input.meta && k === 'l';
      const esc = k === 'escape';
      if (altF4 || altTab || winKey || winD || winM || winL || esc) {
        e.preventDefault();
        // 有些系统级快捷键（Alt+Tab/Win键）虽然 before-input-event 拦不住默认行为，
        // 但 preventDefault 仍能让 Electron 不把事件传给渲染层 + 立即触发抢回前台
        lockHoldFocus();
      }
      /* 注意：Ctrl+Alt+Delete / Ctrl+Shift+Esc 是 Windows 系统级保留快捷键，
         before-input-event 无法拦截，且用户明确要求保留任务管理器逃生通道 —— 放行 */
    }
  });

  // Electron 不会显示浏览器原生的「离开此网站？」挽留框：网页 beforeunload 拦截后，
  // 主进程会收到 will-prevent-unload 事件，若不处理，导航被拦但页面已卸载 → 黑屏卡死。
  // 这里转成原生 Windows 对话框：选「仍要刷新」时 preventDefault() 放行卸载，选「继续编辑」则留在原页面。
  mainWindow.webContents.on('will-prevent-unload', (e) => {
    if (isQuitting) { e.preventDefault(); return; } // 托盘退出等正常关闭直接放行，不再询问
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      buttons: ['继续编辑', '仍要刷新'],
      defaultId: 0,
      cancelId: 0,
      title: '八点艺术时钟',
      message: '你正在编辑作业，刷新页面会丢失未保存的内容(￣ω￣;)',
    });
    if (choice === 1) e.preventDefault(); // 用户坚持离开：放行本次卸载/刷新
  });

  // 点击关闭按钮时：锁定态拦截并拉回前台；非锁定态隐藏到托盘（不杀进程）
  mainWindow.on('close', (e) => {
    if (isQuitting) { return; } /* 正常退出：放行 */
    e.preventDefault();
    if (isLocked) { lockHoldFocus(); return; }
    mainWindow.hide();
  });

  // 锁定态拦截最小化（按钮/WM_SYSCOMMAND/其他程序 SendMessage 都走 minimize 事件）
  mainWindow.on('minimize', (e) => {
    if (isLocked) { e.preventDefault(); lockHoldFocus(); return; }
    mainHiddenAt = Date.now(); /* 记录收起时刻：重新显示时据此判断是否需要黑屏自愈 */
    if (deskpadMode !== 'replace') setTaskbar(false);
    updateLcWinState();
  });

  // 锁定态拦截隐藏（托盘"显示主界面"的 hideToTray 走 win-hide IPC，也拦）
  mainWindow.on('hide', () => {
    if (isLocked) { setImmediate(() => lockHoldFocus()); return; }
    mainHiddenAt = Date.now();
    if (deskpadMode !== 'replace') setTaskbar(false);
    updateLcWinState();
  });

  /* 窗口显示（启动/托盘或桌面按钮唤回）→ 隐藏任务栏；最小化/收进托盘 → 恢复任务栏。
     「代替任务栏」模式下任务栏常驻隐藏，最小化/收托盘也不恢复 */
  mainWindow.on('show', () => { setTaskbar(true); updateLcWinState(); healMainWindowPaint('show'); });
  mainWindow.on('restore', () => { setTaskbar(true); updateLcWinState(); healMainWindowPaint('restore'); });

  /* 主窗口焦点变化：失焦时锁定态立即抢回（Alt+Tab/Win键等系统级快捷键无法在事件层面拦截，
     但失焦后立即 setImmediate 双保险抢回）；非锁定态仅更新实况胶囊 */
  mainWindow.on('focus', updateLcWinState);
  mainWindow.on('blur', () => {
    if (isLocked) {
      // 有些系统级切换（Alt+Tab 显示缩略图界面）会让 blur 延迟几百毫秒才真正切换，
      // 这里用 50ms 防抖，然后立即抢回；抢回后 setImmediate 再确认一次
      if (lockRefocusTimer) { clearTimeout(lockRefocusTimer); lockRefocusTimer = null; }
      lockRefocusTimer = setTimeout(() => {
        lockRefocusTimer = null;
        if (!mainWindow || mainWindow.isDestroyed()) { return; }
        if (!mainWindow.isFocused()) { lockHoldFocus(); }
      }, 50);
      setImmediate(() => {
        if (!mainWindow || mainWindow.isDestroyed()) { return; }
        if (!mainWindow.isFocused()) { lockHoldFocus(); }
      });
    }
    updateLcWinState();
  });

  mainWindow.on('closed', () => { stopSchedClock(); mainWindow = null; updateLcWinState(); });
}

// 显示并聚焦主窗口（窗口不存在则重建）
function showWindow() {
  if (splashWindow) { return; } /* 启动图展示期间（最短 3.5s）不显示主界面，等就绪后自动进入 */
  if (mainWindow) {
    if (!mainWindow.isVisible()) mainWindow.show();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  } else {
    createWindow();
  }
}

// 渲染进程 IPC：前端全部启动完毕 → 收起原生启动图，进入主界面
ipcMain.on('boot-ready', (e) => {
  if (!mainWindow || e.sender !== mainWindow.webContents) { return; }
  rendererBootReady = true;
  tryShowMain();
});

// 渲染进程 IPC：最小化 / 隐藏到托盘（真正退出仅托盘右键「退出」；锁定态一律拦截）
ipcMain.on('win-minimize', () => {
  if (!mainWindow) { return; }
  if (isLocked) { lockHoldFocus(); return; }
  mainWindow.minimize();
});
ipcMain.on('win-hide', () => {
  if (!mainWindow) { return; }
  if (isLocked) { lockHoldFocus(); return; }
  mainWindow.hide();
});

// 渲染端锁定状态变更通知：锁定时强制窗口置顶/禁用托盘退出/强制抢回焦点；解锁时恢复
ipcMain.on('lock-state', (_e, on) => {
  isLocked = !!on;
  if (lockRefocusTimer) { clearTimeout(lockRefocusTimer); lockRefocusTimer = null; }
  if (isLocked) {
    lockHoldFocus();
  } else {
    // 解锁：恢复窗口置顶状态（回到原来的 fullscreen-only 行为）
    try { mainWindow.setAlwaysOnTop(false); } catch (e) {}
    try { mainWindow.setVisibleOnAllWorkspaces(false); } catch (e) {}
    if (mainWindow && mainWindow.isMinimized()) { mainWindow.restore(); }
  }
  // 托盘菜单刷新（退出按钮锁定时置灰不可点）
  if (tray && !tray.isDestroyed()) {
    buildTrayMenu().then((m) => { if (tray && !tray.isDestroyed()) tray.setContextMenu(m); });
  }
});

/* ---- 自绘通知层（程序不在前台 / 焦点在别的程序时）----
   以前这类提示交给 Windows 原生通知显示：Win10 上通知总开关 / 本应用开关被关掉时，
   系统会把通知静默吞掉且没有任何回调（用户什么都看不到），不同系统版本表现也不一致。
   现在统一改自绘：一个整窗点击穿透的全屏透明置顶层窗，由 overlaypad.html 用半透明卡片绘制
   （不用高斯模糊：透明窗里的 backdrop-filter 不可靠且吃显卡），配色跟随 Windows 深/浅主题，
   不再向 Windows 推送任何通知。
   定时关机的长期倒计时胶囊也画在这一层：始终点击穿透，鼠标碰到时降到 10% 不透明度。 */
let overlayWin = null;
let overlayReady = false;
let overlayShouldShow = false; /* 有内容（通知/倒计时胶囊）应当常驻显示 */
let overlayCapMsg = null;      /* 当前倒计时胶囊状态：页面重载/重建后据此恢复 */
let overlayQueue = [];       /* 页面未加载完时先排队，加载完一次补齐 */
let overlayPointerTimer = null;
let overlayPointerLast = null;

function overlayBounds() {
  let b = { x: 0, y: 0, width: 1280, height: 800 };
  try { b = screen.getPrimaryDisplay().bounds; } catch (e) {}
  return { x: b.x, y: b.y, width: b.width, height: b.height };
}

function createOverlayWin() {
  if (overlayWin && !overlayWin.isDestroyed()) { return overlayWin; }
  const b = overlayBounds();
  overlayReady = false;
  overlayWin = new BrowserWindow({
    x: b.x, y: b.y, width: b.width, height: b.height,
    frame: false, transparent: true, resizable: false, movable: false,
    minimizable: false, maximizable: false, fullscreenable: false,
    focusable: false, skipTaskbar: true, hasShadow: false, show: false,
    alwaysOnTop: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false, contextIsolation: true,
    },
  });
  overlayWin.setMenuBarVisibility(false);
  secSecureWebContents(overlayWin.webContents);
  /* 整窗永久点击穿透：通知与关机倒计时都不会挡住下面的任何窗口。
     悬停感知不走鼠标事件（穿透后收不到），改由主进程轮询光标坐标推给页面 */
  overlayWin.setIgnoreMouseEvents(true);
  try { overlayWin.setAlwaysOnTop(true, 'screen-saver'); } catch (e) {}
  overlayWin.loadFile('overlaypad.html');
  overlayWin.webContents.once('did-finish-load', () => {
    if (!overlayWin || overlayWin.isDestroyed()) { return; }
    overlayReady = true;
    const q = overlayQueue;
    overlayQueue = [];
    for (const m of q) { overlayWin.webContents.send('overlay-msg', m); }
    /* 页面重建后补回仍在进行中的倒计时胶囊 */
    if (overlayCapMsg) { overlayWin.webContents.send('overlay-msg', overlayCapMsg); }
  });
  overlayWin.on('closed', () => {
    overlayWin = null;
    overlayReady = false;
    stopOverlayPointer();
  });
  return overlayWin;
}

function overlayPush(msg) {
  const w = createOverlayWin();
  if (overlayReady && w && !w.isDestroyed()) {
    w.webContents.send('overlay-msg', msg);
    return;
  }
  /* 页面未就绪：倒计时进度只保留最后一条，队列也不会无限增长 */
  if (msg.type === 'cap' && msg.op === 'update') {
    overlayQueue = overlayQueue.filter((m) => !(m.type === 'cap' && m.op === 'update'));
  }
  if (overlayQueue.length > 12) { overlayQueue = overlayQueue.filter((m) => m.type !== 'toast'); }
  overlayQueue.push(msg);
}

function overlayShow() {
  overlayShouldShow = true;
  const w = createOverlayWin();
  if (w && !w.isDestroyed() && !w.isVisible()) { w.showInactive(); }
}

function overlayHide() {
  overlayShouldShow = false;
  stopOverlayPointer();
  if (overlayWin && !overlayWin.isDestroyed() && overlayWin.isVisible()) { overlayWin.hide(); }
}

/* 倒计时胶囊的悬停判定：按屏幕光标位置把窗口内坐标推给页面（点击穿透下仍能感知鼠标） */
function startOverlayPointer() {
  if (overlayPointerTimer) { return; }
  overlayPointerLast = null;
  overlayPointerTimer = setInterval(() => {
    if (isQuitting || !overlayWin || overlayWin.isDestroyed() || !overlayWin.isVisible()) { return; }
    const pt = screen.getCursorScreenPoint();
    if (overlayPointerLast && overlayPointerLast.x === pt.x && overlayPointerLast.y === pt.y) { return; }
    overlayPointerLast = pt;
    const b = overlayWin.getBounds();
    overlayWin.webContents.send('overlay-msg', { type: 'pointer', x: pt.x - b.x, y: pt.y - b.y });
  }, 90);
}
function stopOverlayPointer() {
  if (overlayPointerTimer) { clearInterval(overlayPointerTimer); overlayPointerTimer = null; }
  overlayPointerLast = null;
}

/* 弹一条自绘通知（程序不在前台时使用）；配色跟随 Windows 主题，由页面自己判定 */
function overlayToast(title, body, life, look) {
  const l = look || {};
  overlayPush({
    type: 'toast',
    title: String(title || '八点艺术时钟'),
    body: String(body || ''),
    life: Math.max(1, Number(life) || 6),
    fsz: l.fsz || '',
    lhs: l.lhs || '',
  });
  overlayShow();
}

ipcMain.on('overlay-notify', (_e, payload) => {
  const p = payload || {};
  overlayToast(p.title, p.body, p.life, { fsz: p.fsz, lhs: p.lhs });
});

/* 定时关机倒计时胶囊：show/update/hide 都转发给通知层页面绘制 */
ipcMain.on('sd-cap', (_e, payload) => {
  const p = payload || {};
  const msg = {
    type: 'cap', op: String(p.op || ''),
    total: p.total, remain: p.remain,
    fsz: p.fsz || '', lhs: p.lhs || '',
  };
  if (p.op === 'hide') {
    overlayCapMsg = null;
    overlayPush(msg);
    stopOverlayPointer();
    return;
  }
  if (p.op === 'show') {
    overlayCapMsg = Object.assign({}, msg);
    startOverlayPointer();
  } else if (overlayCapMsg) {
    if (p.remain != null) { overlayCapMsg.remain = p.remain; }
    if (p.total != null) { overlayCapMsg.total = p.total; }
  }
  overlayPush(msg);
  overlayShow();
});

/* 页面自己报告「已无任何内容」→ 收起通知层窗口 */
ipcMain.on('overlay-idle', () => { overlayHide(); });

/* ===== 自动化任务后端时钟 =====
   午睡 / 闹钟 / 定时关机的到点判定不再依赖渲染进程自己的 setInterval：
   主进程每秒统一发送 sched-tick，渲染进程收到脉冲后才执行到点检查。
   窗口隐藏到托盘 / 最小化 / 失去焦点时 IPC 仍会送达，任务照常进行。 */
let schedClockTimer = null;
function startSchedClock() {
  if (schedClockTimer) { return; }
  schedClockTimer = setInterval(() => {
    if (!mainWindow || mainWindow.isDestroyed()) { return; }
    mainWindow.webContents.send('sched-tick', Date.now());
  }, 1000);
}
function stopSchedClock() {
  if (schedClockTimer) { clearInterval(schedClockTimer); schedClockTimer = null; }
}

/* 定时关机：渲染端倒计时到点后请求主进程执行系统关机命令。
   取消 / 延长都在渲染端内部完成（不预排系统关机任务），这里只负责真正执行。 */
ipcMain.handle('system-power', (_e, action) => {
  if (action === 'shutdown') {
    execFile('shutdown.exe', ['/s', '/t', '0'], (err) => {
      if (err) { console.error('[sd] shutdown failed:', err.message); }
    });
    return true;
  }
  /* 关机前 1 分钟警告：把最小化 / 隐藏到托盘的主窗口唤回前台，保证警告可见 */
  if (action === 'show' && mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) { mainWindow.restore(); }
    if (!mainWindow.isVisible()) { mainWindow.show(); }
    mainWindow.focus();
    return true;
  }
  return false;
});

// Dock「文件管理」：启动 explorer.exe 并直达「此电脑」视图。
// explorer.exe 即使成功也返回非 0 退出码，回调里忽略错误即可。
ipcMain.on('open-explorer', () => {
  execFile('explorer.exe', ['shell:MyComputerFolder'], () => {});
});

/* 桌面层 Dock 点击穿透开关：渲染端检测到鼠标在胶囊上才接管点击，
   其余时间（阴影/呼吸区/空白）直通桌面，不挡桌面快捷方式 */
ipcMain.on('desk-mouse-through', (event, v) => {
  if (!deskPad || deskPad.isDestroyed()) { return; }
  deskPad.setIgnoreMouseEvents(!!v, { forward: true });
  /* 关键：Windows 上 setIgnoreMouseEvents(false) 会把 WS_EX_LAYERED 一起摘掉，
     透明窗立即变成一块不透明黑矩形（Dock 悬停时整窗发黑）。
     setOpacity(<1) 会让 Electron 重新挂回 layered，透明合成恢复；
     0.999 的恒定透明度肉眼不可见，且不影响页面自身的 alpha。 */
  if (!v) { try { deskPad.setOpacity(0.999); } catch (e) {} }
});

/* 说明书窗口：原生 Windows 窗口展示随包的 HTML 操作说明书（badian-user-manual/）。
   允许最小化/最大化/关闭，不置顶；默认 3:4 竖版（A4 观感），按工作区等比收缩保证完整可见；
   已打开时再次点击只聚焦，不重复开窗 */
let manualWin = null;
function openManual() {
  if (manualWin && !manualWin.isDestroyed()) { manualWin.focus(); return; }
  let wa = { x: 0, y: 0, width: 1280, height: 960 };
  try { wa = screen.getPrimaryDisplay().workArea; } catch (e) {}
  let W = 860, H = Math.round(W * 4 / 3); /* 860×1147：正文 920px 版心完整展示，无需横向滚动 */
  const s = Math.min(1, (wa.width - 60) / W, (wa.height - 60) / H);
  W = Math.round(W * s); H = Math.round(H * s);
  manualWin = new BrowserWindow({
    width: W, height: H,
    x: Math.round(wa.x + (wa.width - W) / 2),
    y: Math.round(wa.y + (wa.height - H) / 2),
    title: '八点说明书',
    minWidth: 480, minHeight: 640,
    frame: false, /* 无边框：标题栏由说明书页面自绘（顶栏拖拽 + 右侧三个窗口按钮） */
    resizable: true, minimizable: true, maximizable: true,
    alwaysOnTop: false,
    icon: path.join(__dirname, 'img/icon.ico'),
    webPreferences: { nodeIntegration: false, contextIsolation: true, preload: path.join(__dirname, 'preload.js') },
  });
  watchWebContents(manualWin.webContents, '说明书');
  secSecureWebContents(manualWin.webContents); /* 安全守卫 */
  manualWin.on('page-title-updated', (e) => e.preventDefault()); /* 标题固定为「八点说明书」，不跟随 HTML <title> */
  /* 最大化状态实时同步给页面，用于切换「最大化/还原」按钮图标 */
  const sendMax = (v) => { if (manualWin && !manualWin.isDestroyed()) manualWin.webContents.send('manual-max', v); };
  manualWin.on('maximize', () => sendMax(true));
  manualWin.on('unmaximize', () => sendMax(false));
  manualWin.loadFile(path.join(__dirname, 'badian-user-manual', 'badian-user-manual.html'));
  manualWin.on('closed', () => { manualWin = null; });
}
ipcMain.on('open-manual', openManual);
/* 说明书自绘窗口按钮：min 最小化 / max 最大化⇄还原 / close 关闭（仅接受说明书窗口自身调用） */
ipcMain.on('manual-ctl', (e, op) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w || w !== manualWin) return;
  if (op === 'min') w.minimize();
  else if (op === 'max') { w.isMaximized() ? w.unmaximize() : w.maximize(); }
  else if (op === 'close') w.close();
});

/* ---------- 启动引导向导窗口 ----------
   独立的有边框窗口（wizard.html）。启动时若「版本号变了」或带 --wizard-new（工程菜单「重新加载引导」），
   先跑完引导再继续 splash → tray → 主窗口；引导中用户点 X / Alt+F4 视为放弃，整个程序退出、不留托盘。 */
const WIZARD_STATE = () => path.join(app.getPath('userData'), 'wizard.json'); /* 内容：{"done":"<版本号>"} */
let wizardResolve = null; /* openWizardWindow 正在等待的 Promise 回调 */

function readWizardState() {
  try {
    return JSON.parse(fs.readFileSync(WIZARD_STATE(), 'utf8')) || {};
  } catch (e) {
    return {};
  }
}
function writeWizardState(done) {
  try {
    fs.writeFileSync(WIZARD_STATE(), JSON.stringify({ done: String(done || '') }), 'utf8');
  } catch (e) {}
}

/* 打开向导窗口：返回 Promise，resolve 值为 'go' | 'new' | 'import' */
function openWizardWindow(forceNew) {
  return new Promise((resolve) => {
    wizardDone = false;
    wizardAborting = false;
    wizardResolve = resolve;
    /* 自适应各种分辨率：按主屏「工作区」（已排除任务栏）留出四周留白，绝不贴屏幕边缘、不压任务栏 */
    const wa = screen.getPrimaryDisplay().workArea;
    const gap = Math.max(24, Math.min(56, Math.round(Math.min(wa.width, wa.height) * 0.06)));
    const wizW = Math.min(1040, Math.max(560, wa.width - gap * 2));
    const wizH = Math.min(760, Math.max(460, wa.height - gap * 2));
    wizardWin = new BrowserWindow({
      width: wizW, height: wizH,
      x: Math.round(wa.x + (wa.width - wizW) / 2),
      y: Math.round(wa.y + (wa.height - wizH) / 2),
      minWidth: Math.min(760, wizW), minHeight: Math.min(580, wizH),
      show: false,
      frame: true,
      resizable: true,
      minimizable: true,
      maximizable: true,
      title: '八点向导',
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#14181a' : '#f7f8f6',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    wizardWin.setMenuBarVisibility(false);
    watchWebContents(wizardWin.webContents, '启动引导');
    secSecureWebContents(wizardWin.webContents); /* 安全守卫 */
    wizardWin.once('ready-to-show', () => {
      if (wizardWin && !wizardWin.isDestroyed()) { wizardWin.show(); }
    });
    wizardWin.loadFile('wizard.html', forceNew ? { query: { mode: 'new' } } : {});
    /* 关闭拦截：只拦第一次——弹应用内确认框；用户再点一次关闭（或框里确认）就直接退出 */
    let closeWarned = false;
    wizardWin.on('close', (ev) => {
      if (wizardDone || wizardAborting) { return; } /* 流程已完成 / 已确认关闭：放行 */
      if (closeWarned) { wizardAborting = true; return; } /* 第二次点关闭：不再拦，直接退 */
      ev.preventDefault();
      closeWarned = true;
      try { wizardWin.webContents.send('wizard-ask-close'); } catch (err) { /* 窗口已不可用则忽略 */ }
    });
    wizardWin.on('closed', () => {
      wizardWin = null;
      if (wizardDone) { return; } /* 流程正常结束：继续后面 splash / tray / 主窗口 */
      /* 用户点 X / Alt+F4：整个程序退出，不留托盘 */
      isQuitting = true;
      app.quit();
    });
  });
}

/* 向导第 3 页「打开八点说明书」：与关于页同一个入口 */
ipcMain.on('wizard-open-manual', () => openManual());

/* 关闭确认框：确认关闭 → 退出整个程序；不关闭 → 渲染端自己收起弹窗即可 */
ipcMain.on('wizard-confirm-close', (e) => {
  if (!wizardWin || wizardWin.isDestroyed() || e.sender !== wizardWin.webContents) { return; }
  wizardAborting = true;
  try { wizardWin.close(); } catch (err) { wizardWin = null; isQuitting = true; app.quit(); }
});

/* 向导走完：记状态文件 → 收窗口 → 把动作交回启动流程 */
ipcMain.on('wizard-finish', (e, action) => {
  if (!wizardWin || wizardWin.isDestroyed() || e.sender !== wizardWin.webContents) { return; }
  wizardDone = true;
  const act = (action === 'new' || action === 'import') ? action : 'go';
  writeWizardState(app.getVersion());
  wizardFinishedHold = true; /* 此时主窗口还没建：随后的 window-all-closed 不能退出程序 */
  const done = wizardResolve;
  wizardResolve = null;
  try { wizardWin.destroy(); } catch (err) { wizardWin = null; }
  if (done) { done(act); }
});

/* 工程菜单：原生右键菜单（不使用 HTML 页面，避免窗口白屏/渲染不稳定）
   入口：主界面 Ctrl+T；「关于」页双击版本号由渲染进程发送 'open-dev-menu'。
   命令一律交给主界面渲染进程执行（'dev-action'）；需要输入的项目用 Windows 自带输入框。 */
function devPrompt(title, text, def) {
  /* Electron 没有文本输入对话框：改用 Windows 自带的 VB InputBox（后端 PowerShell 调出） */
  const q = (s) => "'" + String(s == null ? '' : s).replace(/'/g, "''") + "'";
  const cmd =
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;' +
    'Add-Type -AssemblyName Microsoft.VisualBasic;' +
    '[Console]::Out.Write([Microsoft.VisualBasic.Interaction]::InputBox(' +
    q(text) + ',' + q(title) + ',' + q(def || '') + '))';
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', cmd],
      { windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
        resolve(err ? null : String(stdout || '').replace(/[\r\n]+$/, ''));
      });
  });
}

function devSend(action, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) { return; }
  mainWindow.webContents.send('dev-action', action, payload);
}

function restartWizard() {
  writeWizardState('');
  isQuitting = true;
  const args = process.argv.slice(1).filter((a) => a !== '--wizard-new');
  args.push('--wizard-new');
  app.relaunch({ args });
  app.quit();
}

function openDevMenu() {
  const fmtHM = (h) => (h < 10 ? '0' : '') + h + ':00';
  const template = [
    {
      label: '模拟弹窗…',
      click: async () => {
        const v = await devPrompt('模拟弹窗', '标题|内容|寿命(秒)', '通知|这是一条模拟弹窗内容|5');
        if (!v) { return; }
        const p = v.split('|');
        devSend('toast', {
          title: (p[0] || '通知').trim() || '通知',
          body: (p[1] || '').trim(),
          life: Math.max(1, parseInt(p[2], 10) || 5),
        });
      },
    },
    { type: 'separator' },
    {
      label: '午睡测试',
      submenu: [
        { label: '开始午睡', click: () => devSend('nap', 'start') },
        { label: '结束午睡', click: () => devSend('nap', 'end') },
      ],
    },
    {
      label: '铃声测试',
      submenu: [
        { label: '播放 02', click: () => devSend('ring-play', '02') },
        { label: '停止 02', click: () => devSend('ring-stop', '02') },
        { type: 'separator' },
        { label: '播放 05', click: () => devSend('ring-play', '05') },
        { label: '停止 05', click: () => devSend('ring-stop', '05') },
      ],
    },
    {
      label: '考试剩余时间',
      submenu: [100, 75, 50, 25, 10, 0].map((p) => ({
        label: p + '%',
        click: () => devSend('exam-ratio', p / 100),
      })),
    },
    {
      label: '修改时间',
      submenu: [
        {
          label: '设定时间…',
          click: async () => {
            const v = await devPrompt('修改时间', '输入 12 位数字：YYMMDDHHmmss', '');
            if (!v) { return; }
            devSend('set-time', v.replace(/\D/g, ''));
          },
        },
        { label: '恢复真实时间', click: () => devSend('reset-time') },
      ],
    },
    { label: '校验资源', click: () => devSend('res-check') },
    {
      label: '背景预览',
      submenu: [
        ...[6, 9, 12, 15, 18, 21].map((h) => ({
          label: fmtHM(h),
          click: () => devSend('bg-preview', h * 60),
        })),
        { type: 'separator' },
        { label: '恢复跟随真实时间', click: () => devSend('bg-reset') },
      ],
    },
    { type: 'separator' },
    { label: '重新加载启动引导…', click: () => { restartWizard(); } },
  ];
  Menu.buildFromTemplate(template).popup(mainWindow && !mainWindow.isDestroyed() ? { window: mainWindow } : {});
}
/* 主界面渲染进程触发弹出工程菜单（双击关于页版本号） */
ipcMain.on('open-dev-menu', openDevMenu);
/* 工程菜单 / 其它调试入口发来的操作命令，转发给主界面渲染进程执行 */
ipcMain.on('dev-action', (event, action, payload) => {
  if (action === 'live-window-preview') {
    toggleLiveWindow();
    // 反馈实况胶囊当前状态给工程菜单，按钮文字实时更新
    try { event.reply('lc-status', !!(liveWin && !liveWin.isDestroyed())); } catch (e) {}
    return;
  }
  if (action === 'lc-selftest') {
    /* 让实况窗画一块不透明红块：能看见=窗口正常，看不见=窗口层/合成问题 */
    if (liveWin && !liveWin.isDestroyed()) {
      liveWin.webContents.send('lc-selftest');
      liveWin.showInactive();
      liveWin.moveTop();
    }
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) { return; }
  mainWindow.webContents.send('dev-action', action, payload);
});

/* ---------- 实况胶囊窗口 ----------
   独立透明层窗，永远置顶；整窗点击穿透（forward 保留鼠标移动用于 hover）。
   显示规则：
     主窗口隐藏/最小化        → hide
     失焦                     → indicator（午睡中为紫色小点）
     有焦点 + 考试中          → exam
     有焦点 + 午睡进行中      → nap   （主界面与其它界面都常驻）
     有焦点 + 主界面          → hide  （时钟是兜底信息，主界面不显示）
     有焦点 + 本程序其它界面  → time  （HH:MM 兜底显示） */
let liveWin = null;
let napExpireTimer = null;
let lcLastForm = '';
/* 实况胶囊状态：scene/nap 由渲染端上报；visible/focused/minimized 由主进程维护 */
const lcState = {
  scene: 'home', visible: true, focused: true, minimized: false, hasEvent: false,
  nap: { active: false, startTs: 0, endTs: 0 }
};

/* 午睡是否仍在进行（active 且未到结束时刻） */
function napRunning() {
  const n = lcState.nap;
  return !!(n.active && n.endTs && Date.now() < n.endTs);
}

function computeLcForm() {
  const s = lcState;
  const nap = napRunning();
  /* 焦点不在本程序（含主窗口关闭到托盘/最小化）→ 一律指示灯；
     只有焦点在本程序窗口上才显示完整胶囊/时间 */
  if (!s.focused) {
    return nap ? 'nap-indicator' : 'indicator';
  }
  if (s.scene === 'exam') return 'exam';        /* 考试优先 */
  if (nap) return 'nap';                        /* 午睡：任何界面都显示 */
  if (s.scene === 'home') return 'hide';        /* 时钟兜底：主界面整体隐藏 */
  if (s.scene === 'time') return 'time';        /* 其它界面显示时间 */
  return 'hide';
}
/* 实况层窗口固定尺寸：左上角一块小画布，内容在其中自适应；
   固定尺寸可彻底避免「窗口被缩到很小 → 内容被裁掉」的问题 */
const LC_W = 260, LC_H = 80;

function ensureLcBounds() {
  if (!liveWin || liveWin.isDestroyed()) { return; }
  const b = liveWin.getBounds();
  if (b.x !== 0 || b.y !== 0 || b.width !== LC_W || b.height !== LC_H) {
    liveWin.setBounds({ x: 0, y: 0, width: LC_W, height: LC_H });
  }
}

/* 推最终形态给实况胶囊页面。
   注意：这里绝不 hide() 窗口——Electron 透明窗口在 Windows 上 hide→show 后
   合成器不重绘，窗口逻辑可见但屏幕一片空白（指示灯「从未出现」的根因）。
   窗口常驻可见，隐藏状态完全由页面把内容 display:none 实现。 */
function pushLcForm() {
  if (!liveWin || liveWin.isDestroyed()) return;
  const form = computeLcForm();
  liveWin.webContents.send('lc-form', form);
  ensureLcBounds();
  liveWin.setAlwaysOnTop(true, 'screen-saver');
  if (!liveWin.isVisible()) {
    liveWin.showInactive();   /* 兜底：不抢焦点 */
    liveWin.moveTop();
  }
  /* 形态变化时强制重绘，进一步规避透明窗口偶发不刷新的问题 */
  if (form !== lcLastForm) {
    lcLastForm = form;
    try { liveWin.webContents.invalidate(); } catch (e) {}
  }
}
/* 系统当前焦点窗口信息（工程菜单是开发工具，不计入本程序窗口） */
function getFocusedInfo() {
  const f = BrowserWindow.getFocusedWindow();
  if (!f) return { ours: false, title: '(系统无焦点窗口)', id: 0 };
  const ours = (f === mainWindow || f === manualWin || f === liveWin);
  return { ours, title: f.getTitle() || '(无标题窗口)', id: f.id };
}
/* 本程序窗口是否持有焦点 */
function appFocused() { return getFocusedInfo().ours; }
/* 主窗口 show/hide/minimize/restore/focus/blur 触发 */
function updateLcWinState() {
  if (isQuitting) { return; }   /* 退出程序时不要因为窗口关闭再把指示灯拉起来 */
  if (!mainWindow || mainWindow.isDestroyed()) {
    lcState.visible = lcState.focused = lcState.minimized = false;
    pushLcForm(); return;
  }
  lcState.visible = mainWindow.isVisible();
  lcState.focused = appFocused();
  lcState.minimized = mainWindow.isMinimized();
  pushLcForm();
}

function createLiveWindow() {
  if (liveWin && !liveWin.isDestroyed()) { updateLcWinState(); return liveWin; }
  liveWin = new BrowserWindow({
    width: LC_W, height: LC_H,   /* 固定小画布，内容在其左上自适应，不再随形态改尺寸 */
    x: 0, y: 0,
    frame: false, transparent: true, backgroundColor: '#00000000',
    resizable: false, movable: false, fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    /* 隐藏时也要正常处理 IPC/计时，避免再次显示时状态停摆 */
    webPreferences: { nodeIntegration: true, contextIsolation: false, backgroundThrottling: false },
  });
  liveWin.setMenuBarVisibility(false);
  /* screen-saver 层级：高于全屏主窗口，保证永远浮在最上面 */
  liveWin.setAlwaysOnTop(true, 'screen-saver');
  liveWin.loadFile('livewindow.html');
  watchWebContents(liveWin.webContents, '实况预览');
  secSecureWebContents(liveWin.webContents); /* 安全守卫 */
  liveWin.once('ready-to-show', () => {
    /* 整窗穿透：胶囊以外全透明，空白处点击直通桌面；鼠标移动仍转发给页面做 hover 判定 */
    liveWin.setIgnoreMouseEvents(true, { forward: true });
    /* 窗口常驻可见（从不 hide，避免透明窗口重绘 bug），首次以不抢焦点方式显示 */
    liveWin.showInactive();
    liveWin.moveTop();
    updateLcWinState();
  });
  liveWin.on('closed', () => { liveWin = null; });
  return liveWin;
}
function toggleLiveWindow() {
  if (liveWin && !liveWin.isDestroyed()) { liveWin.destroy(); liveWin = null; }
  else { createLiveWindow(); }
}
/* 渲染端（app.js）通过 preload 上报场景变化 */
ipcMain.on('lc-scene', (_event, scene) => {
  if (scene === 'home' || scene === 'exam' || scene === 'time') {
    lcState.scene = scene;
    pushLcForm();
  }
});
/* 渲染端上报午睡状态：{ active, startTs, endTs } */
ipcMain.on('lc-nap', (_event, info) => {
  lcState.nap = {
    active: !!(info && info.active),
    startTs: (info && +info.startTs) || 0,
    endTs: (info && +info.endTs) || 0
  };
  if (liveWin && !liveWin.isDestroyed()) { liveWin.webContents.send('lc-nap', lcState.nap); }
  pushLcForm();
  /* 到点自动收起：结束时刻再推一次，避免轮询空窗期胶囊不消失 */
  if (napExpireTimer) { clearTimeout(napExpireTimer); napExpireTimer = null; }
  if (napRunning()) {
    const ms = Math.max(0, lcState.nap.endTs - Date.now()) + 300;
    napExpireTimer = setTimeout(() => { napExpireTimer = null; pushLcForm(); }, ms);
  }
});
/* 工程菜单查询实况胶囊当前状态（打开时问一声，按钮文字初始对齐） */
ipcMain.handle('lc-get-status', () => !!(liveWin && !liveWin.isDestroyed()));
/* 页面实际渲染的形态（诊断用：和主进程算出的 form 对照，能判断消息是否送达） */
let lcPageForm = '';
ipcMain.on('lc-page-form', (_e, f) => { lcPageForm = String(f || ''); });
/* 工程菜单诊断面板：焦点位置 / 该显示什么 / 窗口实际状态 */
ipcMain.handle('lc-debug', () => {
  const fi = getFocusedInfo();
  const alive = !!(liveWin && !liveWin.isDestroyed());
  return {
    focusedTitle: fi.title,
    focusedId: fi.id,
    focusedOurs: fi.ours,
    winVisible: alive ? liveWin.isVisible() : false,
    winBounds: alive ? liveWin.getBounds() : null,
    winOnTop: alive ? liveWin.isAlwaysOnTop() : false,
    pageForm: lcPageForm,
    form: computeLcForm(),
    scene: lcState.scene,
    mainVisible: lcState.visible,
    mainMinimized: lcState.minimized,
    napActive: napRunning(),
    napEnd: lcState.nap.endTs || 0
  };
});
/* 页面加载完成后主动拉取当前形态与午睡信息（避免 ready-to-show 推送早于监听） */
ipcMain.on('lc-request', () => {
  if (!liveWin || liveWin.isDestroyed()) return;
  liveWin.webContents.send('lc-nap', lcState.nap);
  pushLcForm();
});
/* 页面按胶囊实际尺寸上报 → 窗口贴合成胶囊，不留透明大画布 */
/* 页面尺寸上报已废弃：窗口固定 260×80，避免缩放导致的裁切/抽搐 */
/* 渲染端请求切换穿透模式（后续扩展用） */
ipcMain.on('live-set-through', (e, v) => {
  if (!liveWin || liveWin.isDestroyed()) return;
  liveWin.setIgnoreMouseEvents(!!v, { forward: true });
});

/* DeskPad 预览：读取当前 Windows 桌面壁纸。
   优先注册表 HKCU\Control Panel\Desktop\Wallpaper（右键「设为桌面背景」记录的路径）；
   为空（幻灯片/聚焦/纯色）时退回系统壁纸缓存 TranscodedWallpaper（无扩展名，按魔数嗅探格式）。
   文件读成 dataURL 返回，渲染端不受 file:// 跨目录限制 */
ipcMain.handle('get-wallpaper', () => {
  try {
    let p = '';
    try {
      const out = execFileSync('reg', ['query', 'HKCU\\Control Panel\\Desktop', '/v', 'Wallpaper'],
        { encoding: 'utf8', windowsHide: true });
      const m = out.match(/Wallpaper\s+REG_SZ\s+(\S.*)/i);
      if (m) { p = m[1].trim(); }
    } catch (e) {}
    const tc = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Themes', 'TranscodedWallpaper');
    const cand = (p && fs.existsSync(p)) ? p : (fs.existsSync(tc) ? tc : '');
    if (!cand) { return null; }
    const buf = fs.readFileSync(cand);
    const isPng = cand === tc
      ? (buf[0] === 0x89 && buf[1] === 0x50)
      : path.extname(cand).toLowerCase() === '.png';
    return { path: cand, dataUrl: 'data:' + (isPng ? 'image/png' : 'image/jpeg') + ';base64,' + buf.toString('base64') };
  } catch (e) {
    console.log('[wallpaper]', e.message);
    return null;
  }
});

// ---------- 桌面层小按钮窗（实验：Progman/WorkerW 注入，把窗口挂到桌面层） ----------
// 位于壁纸之上、普通窗口之下；「时钟」唤回主界面，「作业」全屏展示作业，「编辑作业」直接进入编辑态。
/* 贴边位置：共存/不显示档用工作区（任务栏下方不让位），代替档任务栏常驻隐藏、直接用整屏底边。
   尺寸按外观滑杆倍率缩放：贴边距离 G=20+偏移（胶囊距任务栏/屏幕边缘的间隙，CSS px），
   窗口锚在区域边缘，间隙由页内 margin 实现。
   Dock 已不做悬停放大（放大动画整体删除），窗口只需容纳胶囊本体 + 阴影侧向余量 36：
   窗口越小，透明窗吞掉桌面点击的范围越少，穿透判定也越干净。
   阴影向下溢出窗口的部分由任务栏盖住（bc/bl/br 窗底=任务栏顶） */
function deskPadBounds() {
  const d = screen.getPrimaryDisplay();
  const area = deskpadMode === 'replace' ? d.bounds : d.workArea;
  const f = deskScale();
  const vert = deskLook.pos === 'ml' || deskLook.pos === 'mr';
  const G = 20 + deskLook.offset;
  /* 最小化窗口缩略图会追加到 Dock 右侧/下方：窗口需相应加宽/加高，否则会被裁掉 */
  const wc = Math.min(deskWinCount, 6);
  const extra = wc * 58;
  const W = Math.round((vert ? 78 + 2 * (G + 36) : 300 + extra + 2 * (G + 36)) * f);
  const H = Math.round((vert ? 454 + extra : 40 + G + 56) * f);
  const cx = area.x + (area.width - W) / 2;
  const cy = area.y + (area.height - H) / 2;
  const L = area.x, R = area.x + area.width - W;
  const T = area.y, B = area.y + area.height - H;
  const map = { tl: [L, T], tc: [cx, T], tr: [R, T], ml: [L, cy], mr: [R, cy], bl: [L, B], bc: [cx, B], br: [R, B] };
  const p = map[deskLook.pos] || map.bc;
  return { x: Math.round(p[0]), y: Math.round(p[1]), width: W, height: H };
}
/* 外观即时应用到桌面层窗：重定位/缩放（zoom 让 CSS 内容随窗口同比放大）、事件同步页面样式。
   ⚠ setBounds / setZoomFactor / desk-look 三个动作每一个都会让透明窗整窗重新排版 + 重合成，
   4K 弱核显上就是一次显卡尖峰：只在几何或外观真正变化时才下发，重复调用直接短路 */
let deskAppliedKey = '';
function deskApplyLook() {
  if (!deskPad || deskPad.isDestroyed()) { return; }
  const b = deskPadBounds();
  const f = deskScale();
  const key = b.x + ',' + b.y + ',' + b.width + ',' + b.height + '|' + f + '|' + deskLook.pos + ',' + deskLook.offset;
  if (key === deskAppliedKey) { return; }
  deskAppliedKey = key;
  deskPad.setBounds(b);
  try { deskPad.webContents.setZoomFactor(f); } catch (e) {}
  deskPad.webContents.send('desk-look', deskLook);
}

/* ---------- 最小化窗口监控（Dock 像任务栏一样监听最小化程序） ----------
   PowerShell watcher 常驻输出 JSON 快照；Dock 渲染缩略图，hover 用独立预览窗显示大图。
   缩略图来源：前台窗口每秒缓存一次（最小化前的内容），最小化后优先用缓存，缺失时 PrintWindow 兜底。 */
function hideDockPreview() {
  if (dockPreviewTimer) { clearTimeout(dockPreviewTimer); dockPreviewTimer = null; }
  dockPreviewHwnd = null;
  if (dockPreviewWin && !dockPreviewWin.isDestroyed() && dockPreviewWin.isVisible()) { dockPreviewWin.hide(); }
}
let dockPreviewHwnd = null;
function ensureDockPreview() {
  if (dockPreviewWin && !dockPreviewWin.isDestroyed()) { return dockPreviewWin; }
  dockPreviewWin = new BrowserWindow({
    width: 280, height: 220, frame: false, transparent: true, resizable: false, movable: false,
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false, show: false, focusable: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), nodeIntegration: false, contextIsolation: true, backgroundThrottling: false },
  });
  dockPreviewWin.setIgnoreMouseEvents(true); /* 纯预览，不接管鼠标，避免挡住桌面/窗口 */
  dockPreviewWin.loadFile('winpreview.html');
  watchWebContents(dockPreviewWin.webContents, 'Dock预览');
  secSecureWebContents(dockPreviewWin.webContents); /* 安全守卫 */
  dockPreviewWin.on('closed', () => { dockPreviewWin = null; });
  return dockPreviewWin;
}
function showDockPreview(p) {
  if (!p || !deskPad || deskPad.isDestroyed()) { return; }
  const item = minimizedWindows.filter((w) => String(w.hwnd) === String(p.hwnd))[0];
  if (!item) { return; }
  const b = deskPad.getBounds();
  const vw = Number(p.vw) || 1, vh = Number(p.vh) || 1;
  const r = p.rect || {};
  const sx = b.width / vw, sy = b.height / vh;
  const cx = b.x + ((Number(r.left) || 0) + (Number(r.width) || 0) / 2) * sx;
  const top = b.y + (Number(r.top) || 0) * sy;
  const bottom = b.y + (Number(r.bottom) || 0) * sy;
  const cy = (top + bottom) / 2;
  const PW = 280, PH = 220;
  let x, y;
  const pos = deskLook.pos || 'bc';
  if (pos === 'ml' || pos === 'mr') {
    x = pos === 'ml' ? b.x + b.width + 10 : b.x - PW - 10;
    y = cy - PH / 2;
  } else if (pos === 'tl' || pos === 'tc' || pos === 'tr') {
    x = cx - PW / 2;
    y = bottom + 10;
  } else { /* 底部三档：预览浮在 Dock 上方 */
    x = cx - PW / 2;
    y = top - PH - 10;
  }
  const area = screen.getPrimaryDisplay().workArea;
  x = Math.max(area.x + 6, Math.min(area.x + area.width - PW - 6, Math.round(x)));
  y = Math.max(area.y + 6, Math.min(area.y + area.height - PH - 6, Math.round(y)));
  const win = ensureDockPreview();
  win.setBounds({ x, y, width: PW, height: PH });
  dockPreviewHwnd = String(item.hwnd);
  const send = () => {
    if (!dockPreviewWin || dockPreviewWin.isDestroyed()) { return; }
    dockPreviewWin.webContents.send('dock-preview-data', {
      title: item.title, app: item.app, icon: item.icon, thumb: item.thumb
    });
    dockPreviewWin.showInactive();
  };
  if (win.webContents.isLoading()) { win.webContents.once('did-finish-load', send); } else { send(); }
  if (dockPreviewTimer) { clearTimeout(dockPreviewTimer); }
  dockPreviewTimer = setTimeout(hideDockPreview, 30000); /* 安全兜底：长时间不动自动收起 */
}
/* ---------- 最小化飞入 Dock 的全屏过场 ----------
   从窗口最小化前的位置/截图开始，用轻微 3D 缩放进 Dock 缩略图位置；
   过场期间 Dock 里的新缩略图先隐藏，动画结束时再淡入，形成连续的一口气效果。 */
function revealDockWin(hwnd) {
  if (deskPad && !deskPad.isDestroyed()) { deskPad.webContents.send('dock-win-reveal', String(hwnd)); }
}
function ensureMinAnimWin() {
  if (minAnimWin && !minAnimWin.isDestroyed()) { return minAnimWin; }
  const d = screen.getPrimaryDisplay();
  minAnimWin = new BrowserWindow({
    x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
    frame: false, transparent: true, resizable: false, movable: false,
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false, show: false, focusable: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), nodeIntegration: false, contextIsolation: true, backgroundThrottling: false },
  });
  minAnimWin.setIgnoreMouseEvents(true);
  minAnimWin.loadFile('minanim.html');
  watchWebContents(minAnimWin.webContents, '最小化过场');
  secSecureWebContents(minAnimWin.webContents); /* 安全守卫 */
  minAnimWin.on('closed', () => { minAnimWin = null; });
  return minAnimWin;
}
function finishMinAnim() {
  if (minAnimTimer) { clearTimeout(minAnimTimer); minAnimTimer = null; }
  const hwnd = minAnimActiveHwnd;
  minAnimActiveHwnd = null;
  minAnimPreparedHwnd = null;
  minAnimStartData = null;
  if (minAnimWin && !minAnimWin.isDestroyed() && minAnimWin.isVisible()) { minAnimWin.hide(); }
  if (hwnd) { revealDockWin(hwnd); }
}
/* 第一步：窗口刚开始最小化，就先把截图放到它原来的屏幕位置（先不飞），
   这样视觉上窗口没有消失，只是被截图接住了；等 Dock 量好落点再飞。 */
function prepareMinimizeAnim(evt) {
  if (!evt || !evt.thumb || !deskPad || deskPad.isDestroyed()) { return false; }
  const disp = screen.getPrimaryDisplay();
  const sf = disp.scaleFactor || 1;
  const start = {
    x: evt.rect.x / sf - disp.bounds.x,
    y: evt.rect.y / sf - disp.bounds.y,
    w: Math.max(40, evt.rect.w / sf),
    h: Math.max(30, evt.rect.h / sf),
  };
  if (start.w < 20 || start.h < 20) { return false; }
  if (minAnimActiveHwnd) { finishMinAnim(); }
  const win = ensureMinAnimWin();
  win.setBounds(disp.bounds);
  minAnimPreparedHwnd = String(evt.hwnd);
  minAnimStartData = { thumb: evt.thumb, start: start };
  const send = () => {
    if (!minAnimWin || minAnimWin.isDestroyed()) { return; }
    minAnimWin.webContents.send('min-anim', minAnimStartData);
    minAnimWin.showInactive();
  };
  if (win.webContents.isLoading()) { win.webContents.once('did-finish-load', send); } else { send(); }
  if (minAnimTimer) { clearTimeout(minAnimTimer); }
  minAnimTimer = setTimeout(() => { /* 落点一直没来：收起截图，让 Dock 兜底显示 */
    if (minAnimWin && !minAnimWin.isDestroyed()) { minAnimWin.hide(); }
    minAnimPreparedHwnd = null;
  }, 1500);
  return true;
}
/* 第二步：Dock 缩略图已经排好，量到真实落点，开始从原位置飞入 */
function moveMinimizeAnim(evt, anchor) {
  if (!evt) { return; }
  if (!evt.thumb) { finishMinAnim(); revealDockWin(evt.hwnd); return; } /* 没截到图：直接显示缩略图 */
  if (!deskPad || deskPad.isDestroyed() || !anchor || !anchor.rect) { finishMinAnim(); revealDockWin(evt.hwnd); return; }
  if (minAnimPreparedHwnd !== String(evt.hwnd)) {
    if (!prepareMinimizeAnim(evt)) { revealDockWin(evt.hwnd); return; }
  }
  const disp = screen.getPrimaryDisplay();
  const b = deskPad.getBounds();
  const vw = Number(anchor.vw) || 1, vh = Number(anchor.vh) || 1;
  /* Dock 的 getBounds() 与页面 rect 都是 DIP/CSS px，直接叠加即可 */
  const kx = b.width / vw, ky = b.height / vh;
  const r = anchor.rect;
  const end = {
    x: b.x + (Number(r.left) || 0) * kx - disp.bounds.x,
    y: b.y + (Number(r.top) || 0) * ky - disp.bounds.y,
    w: Math.max(20, (Number(r.width) || 56) * kx),
    h: Math.max(16, (Number(r.height) || 38) * ky),
  };
  minAnimActiveHwnd = String(evt.hwnd);
  const send = () => {
    if (!minAnimWin || minAnimWin.isDestroyed()) { revealDockWin(evt.hwnd); return; }
    minAnimWin.webContents.send('min-anim-end', { end: end });
    minAnimWin.showInactive();
  };
  const win = ensureMinAnimWin();
  if (win.webContents.isLoading()) { win.webContents.once('did-finish-load', send); } else { send(); }
  if (minAnimTimer) { clearTimeout(minAnimTimer); }
  minAnimTimer = setTimeout(finishMinAnim, 1800); /* 兜底：页面异常也要把 Dock 缩略图放出来 */
}
function restoreMinimizedWindow(hwnd) {
  const h = Number(hwnd);
  if (!isFinite(h) || h <= 0 || deskpadMode !== 'replace') { return; }
  hideDockPreview();
  /* 快速调度：把动作写进文件，常驻 watcher 每 80ms 读取并直接调已编译的 Restore，
     不再每次点击都启动一个 PowerShell（那是之前“慢半拍”的根因）。 */
  const actionPath = path.join(app.getPath('userData'), 'dock-action.txt');
  if (winWatcher) {
    try {
      const tmp = actionPath + '.tmp';
      fs.writeFileSync(tmp, 'restore|' + Math.round(h) + '|' + Date.now());
      fs.renameSync(tmp, actionPath);
      return;
    } catch (e) {}
  }
  /* 兜底：watcher 尚未就绪/意外退出时，仍能恢复，只是会慢一点 */
  execFile('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', diskPath(path.join(__dirname, 'tools', 'window-action.ps1')),
    '-Hwnd', String(h),
  ], { windowsHide: true }, (err) => {
    if (err) { console.log('[dock-win] restore err:', err.message); }
  });
}
function stopWindowWatcher() {
  if (winWatcherRestart) { clearTimeout(winWatcherRestart); winWatcherRestart = null; }
  if (winWatcher) { try { winWatcher.kill(); } catch (e) {} winWatcher = null; }
  try { fs.unlinkSync(path.join(app.getPath('userData'), 'dock-action.txt')); } catch (e) {}
  minimizedWindows = [];
  hideDockPreview();
  pendingMinAnim = null;
  minAnimPreparedHwnd = null;
  minAnimStartData = null;
  if (minAnimTimer) { clearTimeout(minAnimTimer); minAnimTimer = null; }
  if (minAnimWin && !minAnimWin.isDestroyed() && minAnimWin.isVisible()) { minAnimWin.hide(); }
  minAnimActiveHwnd = null;
  if (deskPad && !deskPad.isDestroyed()) { deskPad.webContents.send('minimized-windows', []); }
  if (deskWinCount !== 0) { deskWinCount = 0; deskApplyLook(); }
}
function startWindowWatcher() {
  if (isQuitting || winWatcher || deskpadMode !== 'replace') { return; }
  const script = diskPath(path.join(__dirname, 'tools', 'window-watch.ps1'));
  const actionPath = path.join(app.getPath('userData'), 'dock-action.txt');
  let child;
  try {
    child = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
      '-ExcludePid', String(process.pid),
      '-ActionFile', actionPath,
    ], { windowsHide: true });
  } catch (e) {
    winWatcherRestart = setTimeout(startWindowWatcher, 3000);
    return;
  }
  winWatcher = child;
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) { continue; }
      if (line.indexOf('MIN|') === 0) {
        const a = line.split('|');
        if (a.length >= 6) {
          pendingMinAnim = {
            hwnd: String(a[1]),
            rect: { x: Number(a[2]) || 0, y: Number(a[3]) || 0, w: Number(a[4]) || 0, h: Number(a[5]) || 0 },
            thumb: a[6] || null,
          };
          prepareMinimizeAnim(pendingMinAnim); /* 先把截图接在原窗口位置，等待 Dock 落点 */
        }
        continue;
      }
      try {
        const list = JSON.parse(line);
        if (!Array.isArray(list)) { continue; }
        minimizedWindows = list.slice(0, 6);
        if (pendingMinAnim) {
          const it = minimizedWindows.filter((w) => String(w.hwnd) === pendingMinAnim.hwnd)[0];
          if (it) {
            if (!pendingMinAnim.thumb && it.thumb) { pendingMinAnim.thumb = it.thumb; }
          } else {
            pendingMinAnim = null; /* 窗口已经恢复/列表没接住：放弃这次入场动画 */
          }
        }
        if (deskPad && !deskPad.isDestroyed()) {
          const listWithAnim = minimizedWindows.map((w) => (
            pendingMinAnim && String(w.hwnd) === pendingMinAnim.hwnd
              ? Object.assign({}, w, { pendingAnim: true })
              : w
          ));
          deskPad.webContents.send('minimized-windows', listWithAnim);
        }
        if (!minimizedWindows.length) { hideDockPreview(); }
        else if (dockPreviewHwnd && !minimizedWindows.some((w) => String(w.hwnd) === dockPreviewHwnd)) { hideDockPreview(); }
      } catch (e) {}
    }
  });
  child.stderr.on('data', () => {});
  const restart = () => {
    if (winWatcher === child) { winWatcher = null; }
    if (isQuitting || deskpadMode !== 'replace') { return; }
    if (winWatcherRestart) { clearTimeout(winWatcherRestart); }
    winWatcherRestart = setTimeout(startWindowWatcher, 3000);
  };
  child.on('error', restart);
  child.on('exit', restart);
}
/* 预览/调度只在「代替任务栏」模式启用；默认 coexist 不跑 watcher，零开销 */
function syncWindowWatcherForMode() {
  if (deskpadMode === 'replace') { startWindowWatcher(); } else { stopWindowWatcher(); }
}
function broadcastDeskMode() {
  if (deskPad && !deskPad.isDestroyed()) { deskPad.webContents.send('desk-mode', deskpadMode); }
}
/* 把桌面常驻窗挂入 Windows 桌面层（Progman/WorkerW），使其位于壁纸之上、普通窗口之下。
   独立成函数：新建时挂一次；被「显示桌面」拆出桌面层后守护线程再挂回。
   cb(ok)：可选回调，ok=true 表示脚本返回 OK（成功挂入）。守护线程无回调重试限频 2s。 */
let deskPadEmbedOk = false;
let deskPadReady = false;   /* 是否已完成「嵌入+显示」初始化（未就绪时守护循环不干预） */
let deskPadLastEmbed = 0;
/* 重挂的最小间隔：已经成功挂进桌面层时更久才允许再来一次。
   每次重挂 = 起一个 PowerShell（Add-Type 编译）+ SetParent + 0x052C 让 Progman 重建 WorkerW
   + MoveWindow 重绘桌面层，在 4K 屏上就是一次整屏合成；高频重挂会让显卡占用呈周期性尖峰 */
const EMBED_REPEAT_MS = 2000;        /* 失败重试间隔 */
const EMBED_REPEAT_OK_MS = 10000;    /* 已成功时（只需要在窗口被拆出桌面层后才重挂） */
function embedDeskPad(cb) {
  if (!deskPad || deskPad.isDestroyed()) { if (cb) { cb(false); } return; }
  const now = Date.now();
  const minGap = (!cb && deskPadEmbedOk) ? EMBED_REPEAT_OK_MS : EMBED_REPEAT_MS;
  if (!cb && now - deskPadLastEmbed < minGap) { return; } /* 守护重试限频，避免 PowerShell 堆积 */
  deskPadLastEmbed = now;
  let hwndBig;
  try { hwndBig = deskPad.getNativeWindowHandle().readBigUInt64LE(0); } catch (e) { hwndBig = null; }
  if (hwndBig === null) { console.log('[deskpad] 取不到窗口句柄'); if (cb) { cb(false); } return; }
  const ps = diskPath(path.join(__dirname, 'tools', 'embed-desktop.ps1'));
  execFile('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps,
    '-Hwnd', hwndBig.toString(),
  ], { windowsHide: true }, (err, stdout, stderr) => {
    const out = String(stdout || '').trim();
    const ok = out.indexOf('OK:') === 0;
    deskPadEmbedOk = ok;
    console.log('[deskpad] embed 结果:', out || '(无输出)', err ? ('err=' + err.message) : '', stderr ? ('stderr=' + stderr) : '');
    if (cb) { cb(ok); }
  });
}
/* 启动时序协调：主窗口（全屏）最后显示，避免启动瞬间桌面层窗浮在主界面上 */
let deskWinShown = false;
let widgetWinShown = false;
let mainWinShown = false;
function createDeskPad() {
  if (deskPad && !deskPad.isDestroyed()) { deskPad.show(); deskApplyLook(); return; }
  deskPadReady = false; deskPadEmbedOk = false; /* 重置初始化/嵌入状态 */
  deskAppliedKey = ''; /* 新窗口必须重新下发一次外观（去重缓存随窗口作废） */
  const b = deskPadBounds();
  deskPad = new BrowserWindow({
    width: b.width, height: b.height, x: b.x, y: b.y,
    frame: false, transparent: true, resizable: false, movable: false,
    alwaysOnTop: false, skipTaskbar: true, hasShadow: false, show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), nodeIntegration: false, contextIsolation: true },
  });
  deskPad.setMenuBarVisibility(false);
  deskPad.loadFile('deskpad.html');
  watchWebContents(deskPad.webContents, '桌面Dock');
  secSecureWebContents(deskPad.webContents); /* 安全守卫 */
  deskPad.once('ready-to-show', () => {
    deskPad.setSkipTaskbar(true);
    /* 透明窗整块矩形默认吞掉桌面点击（Windows 行为）：初始即穿透，
       渲染端检测到鼠标在胶囊上时才发 desk-mouse-through(false) 接管点击 */
    deskPad.setIgnoreMouseEvents(true, { forward: true });
    /* 先显示、再挂桌面层：透明合成必须在窗口显示后才正确初始化（先挂后显示会把透明区渲染成灰色）。
       启动时序已保证主窗口（全屏）最后显示、盖在其上，故此处先显示不会浮到主界面之上 */
    deskPad.showInactive();
    deskApplyLook();
    broadcastDeskMode(); /* 让页面知道当前是 coexist/replace/hidden（replace 时隐藏折叠钮） */
    broadcastFxMode();   /* 渲染模式：极速档下桌面层不做过渡动画 */
    deskPadReady = true;
    embedDeskPad();
    deskWinShown = true;
  });
  /* 第三方窗口管理工具会把它当普通窗口发 WM_CLOSE 关掉：这里挡下关闭请求保持常驻。
     真正退出（isQuitting）或切「不显示」档（走 destroy，不经 close）时不挡 */
  deskPad.on('close', (e) => {
    if (!isQuitting && deskpadMode !== 'hidden') { e.preventDefault(); }
  });
  /* 「显示桌面」/ Win+D 会把桌面层窗一起最小化或隐藏：先重新挂回桌面层、成功后再显示 */
  const deskRevive = () => {
    if (isQuitting || deskpadMode === 'hidden') { return; }
    if (!deskPad || deskPad.isDestroyed()) { return; }
    if (!deskPadReady || !canReviveDeskPad()) { return; } /* 同样限流：反复 hide/show 会周期性重绘 */
    deskPad.showInactive(); deskApplyLook(); embedDeskPad(); /* 拉回显示并重挂桌面层 */
  };
  deskPad.on('minimize', deskRevive);
  deskPad.on('hide', deskRevive);
  deskPad.on('closed', () => { deskPad = null; });
}

/* 桌面常驻窗守护：周期巡检，兜底修复两个已知问题——
   1) 被第三方窗口管理工具销毁（DestroyWindow 不走 close 事件）→ 重建；
   2) 被「显示桌面」隐藏但事件未触发 → 重新显示并挂回桌面层。
   桌面小组件窗同层同守护。
   ⚠ 重新显示 / 重挂桌面层都会让整块透明窗重绘（4K 下 = 整屏合成 + 一次 PowerShell），
   开机时序异常时窗口可能一直被判为「不可见」，若不加限制就会每 800ms~2s 修一次，
   显卡占用呈现规律的「100% → 0% → 100%」方波，并连累其他程序。这里做两件事：
   a) 未 ready 的窗口一律不碰；b) 每个窗口 1 分钟内最多修 4 次，超了停手并留日志 */
let deskPadWatcher = null;
function makeReviveGate(label) {
  const history = [];
  let reported = false;
  return function allow() {
    const now = Date.now();
    while (history.length && now - history[0] > 60000) { history.shift(); }
    if (history.length >= 4) {
      if (!reported) {
        reported = true;
        console.warn('[resident] ' + label + ' 1 分钟内反复被判不可见，已暂停自动重挂（避免周期性重绘吃满显卡）');
      }
      return false;
    }
    history.push(now);
    return true;
  };
}
const canReviveDeskPad = makeReviveGate('桌面 Dock');
const canReviveWidgetPad = makeReviveGate('桌面小组件');
function startDeskPadWatcher() {
  if (deskPadWatcher) { return; }
  deskPadWatcher = setInterval(() => {
    if (isQuitting) { return; }
    if (deskpadMode !== 'hidden') {
      if (!deskPad || deskPad.isDestroyed()) { createDeskPad(); }
      else if (deskPadReady && (!deskPad.isVisible() || deskPad.isMinimized()) && canReviveDeskPad()) {
        deskPad.showInactive(); deskApplyLook(); embedDeskPad(); /* 被「显示桌面」拆出后重挂回桌面层 */
      }
    }
    if (!widgetPad || widgetPad.isDestroyed()) { createWidgetPad(); }
    else if (widgetPadReady && (!widgetPad.isVisible() || widgetPad.isMinimized()) && canReviveWidgetPad()) {
      widgetPad.showInactive(); embedWidgetPad();
    }
    /* 通知层守护：倒计时胶囊长期驻留期间被「显示桌面」隐藏或被第三方工具销毁后拉回/重建 */
    if (overlayShouldShow) {
      if (!overlayWin || overlayWin.isDestroyed()) {
        if (overlayCapMsg) { createOverlayWin(); overlayShow(); }
      } else if (!overlayWin.isVisible()) { overlayWin.showInactive(); }
    }
  }, 800);
}

/* ---------- 桌面小组件窗 ----------
   独立透明层窗，右侧向右对齐摆放 3×4 网格上的白色圆角矩形；
   当前为纯展示（整窗穿透），编辑在设置页「桌面常驻 → 小组件」里进行 */
let widgetPad = null;
function widgetPadBounds() {
  const area = screen.getPrimaryDisplay().workArea;
  computeWidgetMetrics();
  const gw = WG_COLS * WG_CELL_W + (WG_COLS - 1) * WG_GAP;
  const gh = WG_ROWS * WG_CELL_H + (WG_ROWS - 1) * WG_GAP;
  return {
    x: area.x + area.width - WG_MARGIN_R - gw, /* 向右对齐 */
    y: area.y + WG_MARGIN_T,                   /* 上抵屏幕顶（留 20px） */
    width: gw, height: gh                      /* 下抵任务栏（留 20px） */
  };
}
let widgetPadEmbedOk = false;
let widgetPadReady = false;
let widgetPadLastEmbed = 0;
function embedWidgetPad(cb) {
  if (!widgetPad || widgetPad.isDestroyed()) { if (cb) { cb(false); } return; }
  const now = Date.now();
  const minGap = (!cb && widgetPadEmbedOk) ? EMBED_REPEAT_OK_MS : EMBED_REPEAT_MS;
  if (!cb && now - widgetPadLastEmbed < minGap) { return; } /* 守护重试限频 */
  widgetPadLastEmbed = now;
  let hwndBig;
  try { hwndBig = widgetPad.getNativeWindowHandle().readBigUInt64LE(0); } catch (e) { hwndBig = null; }
  if (hwndBig === null) { console.log('[widgetpad] 取不到窗口句柄'); if (cb) { cb(false); } return; }
  const ps = diskPath(path.join(__dirname, 'tools', 'embed-desktop.ps1'));
  execFile('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps,
    '-Hwnd', hwndBig.toString(),
  ], { windowsHide: true }, (err, stdout, stderr) => {
    const out = String(stdout || '').trim();
    const ok = out.indexOf('OK:') === 0;
    widgetPadEmbedOk = ok;
    console.log('[widgetpad] embed 结果:', out || '(无输出)', err ? ('err=' + err.message) : '', stderr ? ('stderr=' + stderr) : '');
    if (cb) { cb(ok); }
  });
}
/* 作业数据快照：主界面渲染端把「今天（今天空则最近一天）」的作业推给主进程，
   主进程缓存并转发桌面层小组件窗（桌面窗先于主界面加载，所以还提供 hw-get 供其自取） */
let homeworkSnapshot = null;
function clampHwSnapshot(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.groups)) { return null; }
  const groups = d.groups.slice(0, 24).map((g) => ({
    name: String((g && g.name) || '').slice(0, 40),
    lines: (Array.isArray(g && g.lines) ? g.lines : []).slice(0, 60)
      .map((x) => String(x == null ? '' : x).slice(0, 400)).filter(Boolean)
  })).filter((g) => g.name && g.lines.length);
  return {
    key: String(d.key || '').slice(0, 20),
    date: String(d.date || '').slice(0, 40),
    week: String(d.week || '').slice(0, 12),
    groups
  };
}
ipcMain.on('hw-snapshot', (event, data) => {
  const snap = clampHwSnapshot(data);
  if (!snap) { return; }
  homeworkSnapshot = snap;
  if (widgetPad && !widgetPad.isDestroyed()) { widgetPad.webContents.send('hw-snapshot', homeworkSnapshot); }
});
ipcMain.handle('hw-get', () => homeworkSnapshot);

/* 桌面层窗挂进 Progman 后是「子窗口」：Windows 不会把 forward 态鼠标移动送给子窗，
   导致 hover（小组件淡出 / Dock 波浪）与 Dock 的点击接管都收不到事件。
   这里按屏幕光标位置把「窗口内坐标」通过 IPC 发给渲染端（不注入合成鼠标事件）：
   小组件据此做悬停淡出；Dock 的 dpTick 据此做 elementFromPoint 命中判断并切回可点击态。
   两者都只是读光标位置，不改变窗口的 WS_EX_TRANSPARENT，点击穿透保持原样。 */
const cursorBridgeLast = new Map();
let cursorBridgeTimer = null;
let cursorBridgePt = null; /* 上一次轮询到的光标坐标：没动就整轮跳过，避免空转 IPC */
function cursorBridgeOne(win, pt) {
  if (!win || win.isDestroyed() || !win.isVisible() || !win.webContents) { return; }
  const b = win.getBounds();
  const x = Math.round(pt.x - b.x);
  const y = Math.round(pt.y - b.y);
  const inside = x >= 0 && y >= 0 && x < b.width && y < b.height;
  const last = cursorBridgeLast.get(win.id);
  if (inside) {
    if (last && last.x === x && last.y === y) { return; }
    cursorBridgeLast.set(win.id, { x, y });
    win.webContents.send('layer-pointer', { x, y });
  } else if (last) {
    cursorBridgeLast.delete(win.id);
    win.webContents.send('layer-pointer', null);
  }
}
function startCursorBridge() {
  if (cursorBridgeTimer) { return; }
  cursorBridgeTimer = setInterval(() => {
    if (isQuitting) { return; }
    const pt = screen.getCursorScreenPoint();
    /* 光标没动（桌面常驻的大多数时间）：什么都不用发，省掉 IPC 与命中检测 */
    if (cursorBridgePt && cursorBridgePt.x === pt.x && cursorBridgePt.y === pt.y) { return; }
    cursorBridgePt = pt;
    cursorBridgeOne(deskPad, pt);
    cursorBridgeOne(widgetPad, pt);
  }, 80);
}

function widgetPayload() {
  return { widgets, meta: widgetMeta(), settings: widgetSettings, homework: homeworkSnapshot };
}
let widgetAppliedKey = '';
function widgetApply() {
  if (!widgetPad || widgetPad.isDestroyed()) { return; }
  /* 同 deskApplyLook：setBounds 与整份 widgets-update（页面据此整页重建 DOM）都非常贵，
     内容与几何都没变就不要再下发一次 */
  const b = widgetPadBounds();
  const key = b.x + ',' + b.y + ',' + b.width + ',' + b.height + '|'
    + JSON.stringify(widgetMeta()) + '|' + JSON.stringify(widgets) + '|'
    + JSON.stringify(widgetSettings) + '|' + JSON.stringify(homeworkSnapshot);
  if (key === widgetAppliedKey) { return; }
  widgetAppliedKey = key;
  widgetPad.setBounds(b);
  widgetPad.webContents.send('widgets-update', widgetPayload());
}
/* 工作区/显示器变化（任务栏显隐、改缩放、改分辨率、插拔副屏）统一触发桌面层窗重排：
   几何数据与窗口尺寸必须成对刷新，任一滞后都会让小组件被窗口边缘裁掉。
   150ms 合并突发事件，避免 setBounds/PS 重挂被打爆 */
let desktopLayoutTimer = null;
let desktopSyncHistory = [];
function scheduleDesktopLayerSync() {
  if (desktopLayoutTimer) { clearTimeout(desktopLayoutTimer); }
  desktopLayoutTimer = setTimeout(() => {
    desktopLayoutTimer = null;
    if (isQuitting) { return; }
    /* 任务栏自动隐藏会在底边反复探出/收回，工作区也就跟着来回变：
       若每一轮都重排桌面层，透明窗的整窗重合成会周期性打满显卡（4K 弱核显尤其明显）。
       1 分钟内最多重排 8 次，超出直接丢掉这一轮 */
    const now = Date.now();
    desktopSyncHistory = desktopSyncHistory.filter((t) => now - t < 60000);
    if (desktopSyncHistory.length >= 8) { return; }
    desktopSyncHistory.push(now);
    if (!deskPad || deskPad.isDestroyed()) { if (deskpadMode !== 'hidden') { createDeskPad(); } }
    else { deskApplyLook(); }
    if (!widgetPad || widgetPad.isDestroyed()) { createWidgetPad(); }
    else { widgetApply(); }
    /* 通知层是整屏透明的画布：分辨率/缩放变化后必须重设尺寸，否则通知与倒计时会错位 */
    if (overlayWin && !overlayWin.isDestroyed()) {
      const ob = overlayBounds();
      const cur = overlayWin.getBounds();
      if (ob.x !== cur.x || ob.y !== cur.y || ob.width !== cur.width || ob.height !== cur.height) {
        overlayWin.setBounds(ob);
      }
    }
  }, 150);
}
function createWidgetPad() {
  if (widgetPad && !widgetPad.isDestroyed()) { widgetPad.show(); widgetApply(); return; }
  widgetPadReady = false; widgetPadEmbedOk = false; /* 重置初始化/嵌入状态 */
  widgetAppliedKey = ''; /* 新窗口必须重新下发一次配置 */
  const b = widgetPadBounds();
  widgetPad = new BrowserWindow({
    width: b.width, height: b.height, x: b.x, y: b.y,
    frame: false, transparent: true, resizable: false, movable: false,
    alwaysOnTop: false, skipTaskbar: true, hasShadow: false, show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'), nodeIntegration: false, contextIsolation: true,
      /* 不开 backgroundThrottling:false：桌面层窗被其他窗口盖住/不可见时，
         必须让 Chromium 停掉动画与定时器，否则轮播进度动画会在后台一直逐帧跑，
         弱核显设备上等于常驻吃满显卡。轮播/时钟在重新可见时会自动校正到当前时间 */
    },
  });
  widgetPad.setMenuBarVisibility(false);
  widgetPad.loadFile('widgetpad.html');
  watchWebContents(widgetPad.webContents, '桌面小组件');
  secSecureWebContents(widgetPad.webContents); /* 安全守卫 */
  widgetPad.once('ready-to-show', () => {
    widgetPad.setSkipTaskbar(true);
    widgetPad.setIgnoreMouseEvents(true, { forward: true }); /* 纯展示：点击穿透；forward 让页面仍能收到 hover 移动事件 */
    widgetPad.webContents.send('widgets-update', widgetPayload());
    /* 先显示、再挂桌面层（与 Dock 同理）：透明区若先挂后显示会渲染成灰色 */
    widgetPad.showInactive();
    widgetPadReady = true;
    widgetPad.webContents.send('fx-mode', fxMode); /* 渲染模式：极速档下小组件不做自动翻页 */
    embedWidgetPad();
    widgetWinShown = true;
  });
  /* 与 Dock 同款防护：第三方工具关闭 / 「显示桌面」隐藏都拉回 */
  widgetPad.on('close', (e) => { if (!isQuitting) { e.preventDefault(); } });
  const rev = () => {
    if (isQuitting) { return; }
    if (!widgetPad || widgetPad.isDestroyed()) { return; }
    if (!widgetPadReady || !canReviveWidgetPad()) { return; }
    widgetPad.showInactive(); embedWidgetPad(); /* 拉回显示并重挂桌面层 */
  };
  widgetPad.on('minimize', rev);
  widgetPad.on('hide', rev);
  widgetPad.on('closed', () => { widgetPad = null; });
}
/* 小组件配置：读取 / 更新（设置页编辑后上报，持久化并实时转发桌面层窗重绘）
   payload 兼容旧调用：数组=仅更新列表；{widgets, settings}=列表与作业卡外观一起更新 */
ipcMain.handle('widgets-get', () => widgetPayload());
ipcMain.handle('widgets-set', (event, payload) => {
  const list = Array.isArray(payload) ? payload
    : (payload && Array.isArray(payload.widgets) ? payload.widgets : null);
  const hasSettings = !!(payload && !Array.isArray(payload) && payload.settings);
  if (list) { widgets = list.map(clampWidget).filter(Boolean); }
  if (hasSettings) {
    widgetSettings = clampWidgetSettings(payload.settings, widgetSettings);
  }
  if (list !== null || hasSettings) { saveWidgets(); }
  /* 编辑后网格几何可能已随工作区变化：必须先用新 meta 重设窗口大小再让页面重绘，
     否则页面按新格宽铺开、窗口还是旧尺寸 → 右侧/底部方块被窗口边缘裁掉 */
  widgetApply();
  return widgetPayload();
});

/* DeskPad 图标配置（图标管理页编辑结果）：顺序数组存 userData/deskpad-icons.json，
   设置页上报后持久化并实时转发桌面层窗重绘；桌面层窗启动时自取，无配置=全默认 */
const DESK_ICONS_FILE = () => path.join(app.getPath('userData'), 'deskpad-icons.json');
ipcMain.handle('deskpad-get-icons', () => {
  try {
    const j = JSON.parse(fs.readFileSync(DESK_ICONS_FILE(), 'utf8'));
    return Array.isArray(j.icons) ? j.icons : null;
  } catch (e) { return null; }
});
ipcMain.handle('deskpad-set-icons', (event, icons) => {
  if (!Array.isArray(icons)) { return null; }
  let valid = [...new Set(icons.filter((id) => ['clock', 'hw', 'edit', 'file', 'task'].indexOf(id) >= 0))];
  if (valid.indexOf('clock') !== 0) { valid.unshift('clock'); } /* 时钟永远第一位、不可删 */
  try { fs.writeFileSync(DESK_ICONS_FILE(), JSON.stringify({ icons: valid })); } catch (e) {}
  if (deskPad && !deskPad.isDestroyed()) { deskPad.webContents.send('desk-icons', valid); }
  return valid;
});

// DeskPad「地位」：设置页读取/切换三档，立即生效并持久化
ipcMain.handle('deskpad-get-mode', () => deskpadMode);
ipcMain.handle('deskpad-set-mode', (event, mode) => {
  if (mode !== 'coexist' && mode !== 'replace' && mode !== 'hidden') { return deskpadMode; }
  deskpadMode = mode;
  saveDeskMode(mode);
  if (mode === 'replace') {
    createDeskPad();
    setTaskbarHard(true); /* 硬隐藏任务栏：完全不显示，底部只留 DeskPad */
  } else {
    if (mode === 'hidden') {
      if (deskPad && !deskPad.isDestroyed()) { deskPad.destroy(); }
    } else {
      createDeskPad();
    }
    setTaskbarHard(false); /* 之前可能处于代替档硬隐藏：先恢复真实任务栏 */
    setTaskbar(mainWindow && mainWindow.isVisible()); /* 再按共存档常规行为处理（主界面开着=自动隐藏） */
  }
  syncWindowWatcherForMode(); /* 代替任务栏才启用最小化预览/调度 */
  broadcastDeskMode();
  return deskpadMode;
});

// DeskPad「外观」：设置页读取/变更（大小/位置），立即生效并持久化
ipcMain.handle('deskpad-get-look', () => deskLook);
ipcMain.handle('deskpad-set-look', (event, patch) => {
  if (patch && typeof patch === 'object') {
    if (typeof patch.scale === 'number' && isFinite(patch.scale)) { deskLook.scale = Math.min(100, Math.max(0, Math.round(patch.scale))); }
    if (DESK_POS_KEYS.indexOf(patch.pos) >= 0) { deskLook.pos = patch.pos; }
    if (typeof patch.offset === 'number' && isFinite(patch.offset)) { deskLook.offset = Math.min(50, Math.max(-20, Math.round(patch.offset))); }
  }
  saveDeskLook();
  deskApplyLook();
  return deskLook;
});
/* 渲染模式（极速/艺术）：主界面切换后同步过来；桌面常驻层据此决定是否跑过渡/自动翻页 */
ipcMain.handle('fx-mode-get', () => fxMode);
ipcMain.on('fx-mode-set', (_e, m) => {
  const next = (m === 'fast') ? 'fast' : 'art';
  if (next === fxMode) { return; }
  fxMode = next;
  saveFxMode(next);
  broadcastFxMode();
});

/* 全局「软件自启动 / 启动时显示主界面」：设置页读取与变更。
   自启动写当前用户 Run 项（登录即启动），隐藏主界面只影响带 --autostart 的登录启动 */
ipcMain.handle('startup-get', () => ({ enabled: !!startupCfg.enabled, showMain: !!startupCfg.showMain, pure: !!startupCfg.pure }));
ipcMain.handle('startup-set', (event, patch) => {
  if (patch && typeof patch === 'object') {
    if (typeof patch.enabled === 'boolean') { startupCfg.enabled = patch.enabled; }
    if (typeof patch.showMain === 'boolean') { startupCfg.showMain = patch.showMain; }
    if (typeof patch.pure === 'boolean') { startupCfg.pure = patch.pure; }
  }
  saveStartupCfg();
  syncLoginItem();
  return { enabled: !!startupCfg.enabled, showMain: !!startupCfg.showMain, pure: !!startupCfg.pure };
});

/* 向导「个性化设置」页：只持久化偏好，不创建任何桌面层窗口（向导期间桌面层必须干净，
   真正的 Dock/小组件在启动流程里按 deskpadMode 创建） */
ipcMain.handle('wizard-prefs-get', () => ({ startup: !!startupCfg.enabled, dock: deskpadMode !== 'hidden' }));
ipcMain.handle('wizard-prefs-set', (event, patch) => {
  if (patch && typeof patch === 'object') {
    if (typeof patch.startup === 'boolean') { startupCfg.enabled = patch.startup; saveStartupCfg(); syncLoginItem(); }
    if (typeof patch.dock === 'boolean') { deskpadMode = patch.dock ? 'coexist' : 'hidden'; saveDeskMode(deskpadMode); }
  }
  return { startup: !!startupCfg.enabled, dock: deskpadMode !== 'hidden' };
});

/* 作业相关 → 存储：默认图片保存位置的读取、选择与作业图片落盘。
   目录不存在（或已不是文件夹）报 missing，无写权限报 unwritable，渲染端据此提示 */
ipcMain.handle('hw-save-get', () => ({
  dir: hwCfg.saveDir,
  effective: hwSaveDir(),
  defaultDir: app.getPath('downloads'),
}));
ipcMain.handle('hw-save-pick', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const opts = {
    title: '选择图片默认保存位置',
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: hwSaveDir(),
  };
  const picked = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  if (picked.canceled || !picked.filePaths.length) { return { ok: true, canceled: true }; }
  const dir = picked.filePaths[0];
  try {
    const st = await fs.promises.stat(dir);
    if (!st.isDirectory()) { return { ok: false, reason: 'unwritable', dir }; }
    await fs.promises.access(dir, fs.constants.W_OK);
  } catch (e) {
    return { ok: false, reason: 'unwritable', dir };
  }
  hwCfg.saveDir = dir;
  saveHwCfg();
  return { ok: true, dir, effective: dir };
});
ipcMain.handle('hw-save-image', async (event, payload) => {
  const m = /^data:image\/png;base64,(.+)$/.exec(String((payload && payload.dataUrl) || ''));
  if (!m) { return { ok: false, reason: 'bad-data' }; }
  /* dir：快速保存等显式目标（外接存储根目录）；不传则用「默认图片保存位置」 */
  const dir = (payload && typeof payload.dir === 'string' && payload.dir) ? payload.dir : hwSaveDir();
  try {
    const st = await fs.promises.stat(dir);
    if (!st.isDirectory()) { return { ok: false, reason: 'missing', dir }; }
    await fs.promises.access(dir, fs.constants.W_OK);
  } catch (e) {
    return { ok: false, reason: (e && e.code === 'ENOENT') ? 'missing' : 'unwritable', dir };
  }
  try {
    const raw = String((payload && payload.name) || '').replace(/[\\/:*?"<>|]/g, '_') || ('作业-' + Date.now() + '.png');
    const ext = path.extname(raw);
    let dest = path.join(dir, raw);
    for (let i = 2; fs.existsSync(dest); i++) {
      dest = path.join(dir, path.basename(raw, ext) + ' (' + i + ')' + ext);
    }
    await fs.promises.writeFile(dest, Buffer.from(m[1], 'base64'));
    return { ok: true, path: dest };
  } catch (e) {
    return { ok: false, reason: 'unwritable', dir };
  }
});

/* 另存为：默认保存位置不可用时，用户选择另存到其他位置。
   用系统保存对话框并实际写入，成功/取消/失败都能区分（成功也放成功音，取消不打扰） */
ipcMain.handle('hw-save-image-as', async (event, payload) => {
  const m = /^data:image\/png;base64,(.+)$/.exec(String((payload && payload.dataUrl) || ''));
  if (!m) { return { ok: false, reason: 'bad-data' }; }
  const win = BrowserWindow.fromWebContents(event.sender);
  const name = String((payload && payload.name) || ('作业-' + Date.now() + '.png')).replace(/[\\/:*?"<>|]/g, '_');
  const opts = {
    title: '另存为作业图片',
    defaultPath: path.join(hwSaveDir(), name),
    filters: [{ name: 'PNG 图片', extensions: ['png'] }],
  };
  const picked = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
  if (picked.canceled || !picked.filePath) { return { ok: true, canceled: true }; }
  try {
    await fs.promises.writeFile(picked.filePath, Buffer.from(m[1], 'base64'));
    return { ok: true, path: picked.filePath };
  } catch (e) {
    return { ok: false, reason: 'unwritable', dir: path.dirname(picked.filePath) };
  }
});

/* 快速保存：读取/选择目标设备（按卷序列号唯一识别）、开关、设备列表 */
ipcMain.handle('hw-quick-get', () => ({
  enabled: !!(hwCfg.quick && hwCfg.quick.enabled),
  serial: (hwCfg.quick && hwCfg.quick.serial) || '',
  label: (hwCfg.quick && hwCfg.quick.label) || '',
  letter: (hwCfg.quick && hwCfg.quick.letter) || '',
  connected: !!hwQuickSeen,
}));
ipcMain.handle('hw-quick-list', async () => await listHwVolumes());
ipcMain.handle('hw-quick-set', (event, dev) => {
  const serial = String((dev && dev.serial) || '').toUpperCase();
  if (!serial) { return { ok: false, reason: 'bad-device' }; }
  hwCfg.quick = {
    enabled: !!hwCfg.quick.enabled,
    serial: serial,
    label: String((dev && dev.name) || ''),
    letter: String((dev && dev.letter) || ''),
  };
  hwQuickSeen = false; /* 换目标设备后允许立刻重新检测 */
  saveHwCfg();
  checkHwQuick();
  return { ok: true, quick: hwCfg.quick };
});
ipcMain.handle('hw-quick-enable', (event, on) => {
  if (on && !hwCfg.quick.serial) { return { ok: false, reason: 'no-device' }; }
  hwCfg.quick.enabled = !!on;
  hwQuickSeen = false;
  saveHwCfg();
  checkHwQuick();
  return { ok: true, quick: hwCfg.quick };
});

/* ===== 媒体库 / 图库 本地持久化 =====
   userData/media/music/  源音频与视频（copy 到此处，IndexedDB 存 meta+路径）
   userData/media/gallery/  源图片
   流式复制 + chunk 进度回推，后台执行 */
const MEDIA_ROOT = () => path.join(app.getPath('userData'), 'media');
ipcMain.handle('media-get-root', () => MEDIA_ROOT());
ipcMain.handle('media-copy', async (event, { filePath, destSub, taskId = 'batch' }) => {
  try {
    const root = MEDIA_ROOT();
    await fs.promises.mkdir(path.join(root, destSub), { recursive: true });
    const ext = path.extname(filePath);
    const base = path.basename(filePath, ext).replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || 'untitled';
    // 防同名覆盖：加 7 位随机后缀
    const suffix = Math.random().toString(36).slice(2, 9);
    const dest = path.join(root, destSub, base + '-' + suffix + ext);
    const stat = await fs.promises.stat(filePath);
    const total = stat.size || 0;
    let done = 0;
    const rs = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    const ws = fs.createWriteStream(dest);
    await new Promise((resolve, reject) => {
      ws.on('error', reject);
      rs.on('error', reject);
      rs.on('end', resolve);
      rs.on('data', (chunk) => {
        done += chunk.length;
        if (event.sender && !event.sender.isDestroyed()) {
          event.sender.send('media-progress', {
            taskId, dest, total, done, fileName: path.basename(dest), speed: 0
          });
        }
      });
      rs.pipe(ws);
    });
    return { ok: true, dest, size: total };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
});
ipcMain.handle('media-list', async (sub) => {
  const root = path.join(MEDIA_ROOT(), sub);
  try {
    const names = await fs.promises.readdir(root);
    const out = [];
    for (const n of names) {
      const p = path.join(root, n);
      try {
        const s = await fs.promises.stat(p);
        if (s.isFile()) { out.push({ name: n, size: s.size, mtime: s.mtimeMs, path: p }); }
      } catch (_) {}
    }
    return out;
  } catch (e) { return []; }
});
ipcMain.handle('media-delete', async (destPath) => {
  try {
    const root = MEDIA_ROOT();
    if (!destPath || !destPath.startsWith(root)) { return { ok: false, reason: 'path-outside' }; }
    await fs.promises.unlink(destPath);
    return { ok: true };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});
/* 主进程原生文件选择 → 逐个流式 copy，每文件 emit media-progress，完成回推全部结果
   走主进程不阻塞渲染端，窗口最小化后继续跑；完成后可选 Windows 系统通知 */
ipcMain.handle('media-pick-and-copy', async (event, destSub) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) { return { ok: false, error: 'no-window' }; }
  const isMusic = destSub === 'music';
  const filters = isMusic
    ? [{ name: '音频与视频文件', extensions: ['mp3', 'flac', 'wav', 'wma', 'm4a', 'ogg', 'aac', 'ape', 'amr', 'mp4', 'webm', 'mov', 'm4v', 'mkv', 'avi'] },
       { name: '所有文件', extensions: ['*'] }]
    : [{ name: '图片文件', extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif', 'avif', 'tif', 'tiff'] },
       { name: '所有文件', extensions: ['*'] }];
  const picked = await dialog.showOpenDialog(win, {
    title: isMusic ? '选择音频或视频文件' : '选择图片文件',
    properties: ['openFile', 'multiSelections'],
    filters
  });
  if (picked.canceled || !picked.filePaths.length) { return { ok: true, canceled: true }; }
  const taskId = 'task-' + Date.now();
  const totalCount = picked.filePaths.length;
  const results = [];
  for (let i = 0; i < picked.filePaths.length; i++) {
    const src = picked.filePaths[i];
    try {
      const root = MEDIA_ROOT();
      await fs.promises.mkdir(path.join(root, destSub), { recursive: true });
      const ext = path.extname(src);
      const base = path.basename(src, ext).replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || 'untitled';
      const suffix = Math.random().toString(36).slice(2, 9);
      const dest = path.join(root, destSub, base + '-' + suffix + ext);
      const stat = await fs.promises.stat(src);
      const total = stat.size || 0;
      let done = 0;
      await new Promise((resolve, reject) => {
        const rs = fs.createReadStream(src, { highWaterMark: 256 * 1024 });
        const ws = fs.createWriteStream(dest);
        let lastSent = 0, lastTs = Date.now();
        ws.on('error', reject);
        rs.on('error', reject);
        rs.on('end', resolve);
        rs.on('data', (chunk) => {
          done += chunk.length;
          // 节流：chunk 级进度可能太高，每 200ms 或每 1% 才发一次
          const now = Date.now();
          if (now - lastTs >= 180 || done - lastSent > total * 0.01 || done === total) {
            lastSent = done; lastTs = now;
            if (!event.sender.isDestroyed()) {
              event.sender.send('media-progress', {
                taskId, total, done, index: i + 1, totalCount,
                fileName: path.basename(src), dest,
                ts: now
              });
            }
          }
        });
        rs.pipe(ws);
      });
      results.push({ ok: true, src, dest, size: total, name: path.basename(src) });
    } catch (e) {
      results.push({ ok: false, src, error: String(e && e.message || e) });
    }
  }
  // 批量完成：回推完成信号，由渲染端按「前台/后台」自动选择程序内通知或自绘通知层
  try {
    if (!win.isDestroyed()) {
      event.sender.send('media-progress', { taskId, done: -1, totalCount, index: totalCount, fileName: 'DONE' });
    }
  } catch (_) {}
  return { ok: true, results };
});

/* Dock 最小化窗口：列表、宽度、还原、预览 */
ipcMain.handle('dock-windows-get', () => (deskpadMode === 'replace' ? minimizedWindows : []));
ipcMain.on('dock-win-count', (event, n) => {
  if (deskpadMode !== 'replace') { n = 0; }
  const c = Math.max(0, Math.min(6, Math.round(Number(n)) || 0));
  if (c !== deskWinCount) {
    deskWinCount = c;
    deskApplyLook(); /* 重新计算 Dock 窗口宽高，容纳/收起缩略图 */
  }
});
ipcMain.on('dock-win-restore', (event, hwnd) => { restoreMinimizedWindow(hwnd); });
ipcMain.on('dock-preview-show', (event, p) => { if (deskpadMode === 'replace') { showDockPreview(p); } else { hideDockPreview(); } });
ipcMain.on('dock-preview-hide', () => { hideDockPreview(); });
ipcMain.on('dock-win-anchor', (event, p) => {
  if (!pendingMinAnim || !p || String(p.hwnd) !== pendingMinAnim.hwnd) { return; }
  const evt = pendingMinAnim;
  pendingMinAnim = null;
  moveMinimizeAnim(evt, p);
});
ipcMain.on('min-anim-done', () => { finishMinAnim(); });

// 桌面小窗按钮动作：clock=唤回主界面；hw=唤回主界面并全屏展示作业；hwedit=唤回主界面并进入编辑作业；
// task=唤出启动台（上滑菜单）
ipcMain.on('deskpad-act', (event, act) => {
  showWindow();
  if (!mainWindow || mainWindow.isDestroyed()) { return; }
  if (act === 'hw') {
    mainWindow.webContents.send('tray-action', 'hwfs');
  } else if (act === 'hwedit') {
    // 复用托盘「编辑作业」通道：enterHwEdit 自带开抽屉+全屏+防重复
    mainWindow.webContents.send('tray-action', 'edit');
  } else if (act === 'clock') {
    // 「时钟」不只是唤醒窗口：通知渲染端收起作业展示等界面，回到时钟主界面
    mainWindow.webContents.send('tray-action', 'clock');
  } else if (act === 'task') {
    // 「多任务」统一为唤出启动台（上滑菜单）
    mainWindow.webContents.send('tray-action', 'launchpad');
  }
});

// ===== 托盘菜单图标：以 img/icon/svg 下的矢量 SVG 为源，渲染成高分辨率位图 =====
// Electron 45 的 nativeImage 无法直接栅格化 SVG，故在隐藏窗口里用 canvas 矢量绘制：
// 颜色跟随系统主题（深色→白 / 浅色→黑），尺寸跟随当前 DPI，保证清晰且不撑大菜单项。
let rasterWin = null;
function getRasterWin() {
  if (rasterWin && !rasterWin.isDestroyed()) return rasterWin;
  rasterWin = new BrowserWindow({ show: false, focusable: false, skipTaskbar: true, frame: false, width: 1, height: 1 });
  rasterWin.loadURL('about:blank');
  secSecureWebContents(rasterWin.webContents); /* 安全守卫 */
  return rasterWin;
}

// 把指定 SVG 渲染成 size×size 的 NativeImage；失败返回 null
function rasterizeSvgIcon(svgName, size) {
  return new Promise((resolve) => {
    const svgPath = path.join(__dirname, 'img/icon/svg', svgName + '.svg');
    let svg;
    try { svg = fs.readFileSync(svgPath, 'utf8'); } catch (e) { return resolve(null); }
    const fill = nativeTheme.shouldUseDarkColors ? '#FFFFFF' : '#000000';
    svg = svg.replace(/#000000/gi, fill);
    const win = getRasterWin();
    const run = () => {
      const script = `(function(){var svg=${JSON.stringify(svg)},size=${size};var img=new Image();return new Promise(function(r){img.onload=function(){var c=document.createElement('canvas');c.width=size;c.height=size;var x=c.getContext('2d');x.drawImage(img,0,0,size,size);r(c.toDataURL('image/png'));};img.onerror=function(){r('');};img.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);});})()`;
      win.webContents.executeJavaScript(script).then((dataUrl) => {
        if (!dataUrl) return resolve(null);
        let img = nativeImage.createFromDataURL(dataUrl);
        if (img.isEmpty()) return resolve(null);
        // 缩放到当前 DPI 对应的菜单图标物理尺寸（16×DPI，对齐官方推荐 16/20/24/32）
        const dpi = (screen.getPrimaryDisplay() && screen.getPrimaryDisplay().scaleFactor) || 1;
        const target = Math.max(16, Math.round(16 * dpi));
        if (target !== size) img = img.resize({ width: target, height: target, quality: 'best' });
        resolve(img);
      }).catch(() => resolve(null));
    };
    if (win.webContents.isLoading()) win.webContents.once('did-finish-load', run);
    else run();
  });
}

// 生成单个菜单图标：优先 SVG，失败回退到原 PNG
async function trayMenuIcon(svgName, pngFallback) {
  const img = await rasterizeSvgIcon(svgName, 64);
  if (img && !img.isEmpty()) return img;
  const fb = nativeImage.createFromPath(path.join(__dirname, 'img/tray', pngFallback));
  return fb.isEmpty() ? null : fb;
}

async function buildTrayMenu() {
  const [iconEdit, iconShow, iconQuit] = await Promise.all([
    trayMenuIcon('ic_public_edit_filled', 'edit.png'),
    trayMenuIcon('ic_device_smartscreen_filled', 'monitor.png'),
    trayMenuIcon('ic_public_quit', 'quit.png'),
  ]);
  return Menu.buildFromTemplate([
    {
      label: '编辑作业',
      icon: iconEdit,
      enabled: !isLocked,
      click: () => {
        showWindow();
        if (mainWindow) { mainWindow.webContents.send('tray-action', 'edit'); }
      }
    },
    { label: '显示主界面', icon: iconShow, enabled: !isLocked, click: () => showWindow() },
    { type: 'separator' },
    {
      label: isLocked ? '已锁定 · 无法退出' : '退出',
      icon: iconQuit,
      enabled: !isLocked,
      click: () => {
        // 原生对话框挽留一次：默认焦点在「取消」，防误点
        const choice = dialog.showMessageBoxSync({
          type: 'warning',
          buttons: ['关闭', '算了吧'],
          defaultId: 1,
          cancelId: 1,
          title: '(」ﾟﾛﾟ)｣',
          message: '嗯...老师，我猜您是不小心点到的对吧？这个最好不要关掉哦(~‾▿‾)~'
        });
        if (choice === 0) { isQuitting = true; app.quit(); }
      }
    }
  ]);
}

// 创建托盘图标
async function createTray() {
  const iconPath = path.join(__dirname, 'img/icon.ico');
  const icon = nativeImage.createFromPath(iconPath);
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon);
  tray.setToolTip('八点艺术时钟');
  tray.setContextMenu(await buildTrayMenu());
  // 单击托盘即显示主界面（原为双击）
  tray.on('click', () => showWindow());
  // 系统主题 / DPI 变化时重建菜单图标（颜色与分辨率跟随）
  nativeTheme.on('updated', () => { if (tray && !tray.isDestroyed()) buildTrayMenu().then((m) => tray.setContextMenu(m)); });
  screen.on('display-metrics-changed', () => { if (tray && !tray.isDestroyed()) buildTrayMenu().then((m) => tray.setContextMenu(m)); });
}

// 单实例锁：托盘常驻期间再次双击 exe，不启动第二个进程，而是唤起已有窗口
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // 安装向导勾选「进一步了解（运行八点说明书）」时，第二个实例带 --open-manual 进来
  app.on('second-instance', (event, argv) => {
    showWindow();
    if (argv.includes('--open-manual')) openManual();
  });

  app.whenReady().then(async () => {
    installMainProcessGuards(); /* 主进程未捕获异常：弹 dialog + 重启 */
    Menu.setApplicationMenu(null);
    installAllSessionGuards(); /* ⬅ 浏览器安全守卫（权限/窗口打开/下载/协议拦截） */
    if (__lic && !__lic()) {
      try { dialog.showMessageBoxSync({ type: 'warning', title: 'Application', message: '使用次数已达上限', detail: '请联系授权方获取授权。' }); } catch (e) {}
      isQuitting = true;
      app.quit();
      return;
    }
    loadDeskMode();
    loadFxMode(); /* 渲染模式：桌面常驻层启动时按上次选择决定是否静止 */
    /* 全局启动项：读取「自启动 / 启动时显示主界面」；默认都开启。
       默认值下首次运行会把本程序写入当前用户 Run 项；登录启动带 --autostart */
    loadStartupCfg();
    syncLoginItem();
    launchHidden = process.argv.includes('--autostart') && !startupCfg.showMain;
    /* ---------- 启动引导：版本号变了 / 带 --wizard-new 时，先走独立向导窗口，再继续启动 ---------- */
    const forceNew = process.argv.includes('--wizard-new');
    const st = readWizardState();
    const needWizard = forceNew || st.done !== app.getVersion();
    if (needWizard) {
      bootAction = await openWizardWindow(forceNew);
      launchHidden = false; /* 刚走完引导，一定要看到主界面 */
    }
    /* 原生启动图：无论是否隐藏主界面都展示，盖到「主界面 + Dock + 小组件」全部就绪为止 */
    const splashReady = createSplash();
    createTray();
    /* 焦点在本应用任一窗口之间切换（主界面 ⇄ 工程菜单/说明书）都不算失焦 */
    app.on('browser-window-focus', () => updateLcWinState());
    app.on('browser-window-blur', () => setTimeout(updateLcWinState, 50));
    /* 先等启动图真正出现在屏幕上（最多 800ms），再建主窗口；
       桌面层窗（Dock/小组件）延后到启动图最短展示时长到期后再创建，
       这样启动图期间它们不会露出来（不提前建、不显示白色未加载状态） */
    await Promise.race([splashReady, new Promise((r) => setTimeout(r, 800))]);
    /* 启动环境自检：fatal 问题用系统 dialog 阻塞退出；warn 暂存，等主界面上屏后再弹 */
    if (!runEnvironmentCheck()) { return; }
    deskWinShown = (deskpadMode === 'hidden'); /* 隐藏档不建 Dock，视为已就绪 */
    /* 工作区变化（任务栏显隐/改缩放/改分辨率/插拔屏）→ 桌面层窗重排 */
    screen.on('display-metrics-changed', scheduleDesktopLayerSync);
    screen.on('display-added', scheduleDesktopLayerSync);
    screen.on('display-removed', scheduleDesktopLayerSync);
    createWindow(); /* 主窗口 show:false，等桌面层窗就绪 + 最短启动时间到了再 show */
    startHwUsbWatcher(); /* 快速保存：常驻监听外接存储插拔（与界面是否打开无关） */
    /* 显卡占用自检：等启动这一波合成过去再开始采样，避免把开机加载的高占用当成异常 */
    setTimeout(startGpuWatch, 20000);
    /* 实况胶囊已改为程序内图层（index.html #lcCapsule），不再创建独立置顶窗口 */
    // 首次实例直接带参数启动（安装向导完成页勾选说明书选项且程序未运行时）
    if (process.argv.includes('--open-manual')) { openManual(); }
    app.on('activate', () => { showWindow(); });
  });

  // 真正退出前打标记，让 close 事件放行；并用同步调用恢复任务栏，避免退出后任务栏残留隐藏
  app.on('before-quit', () => {
    isQuitting = true;
    if (splashCloseTimer) { clearTimeout(splashCloseTimer); splashCloseTimer = null; }
    if (hwUsbRestart) { clearTimeout(hwUsbRestart); hwUsbRestart = null; }
    if (hwUsbPoll) { clearInterval(hwUsbPoll); hwUsbPoll = null; }
    if (hwUsbWatcher) { try { hwUsbWatcher.kill(); } catch (e) {} hwUsbWatcher = null; }
    stopGpuWatch();
    closeSplash();
    if (winWatcherRestart) { clearTimeout(winWatcherRestart); winWatcherRestart = null; }
    if (winWatcher) { try { winWatcher.kill(); } catch (e) {} winWatcher = null; }
    try { fs.unlinkSync(path.join(app.getPath('userData'), 'dock-action.txt')); } catch (e) {}
    hideDockPreview();
    stopOverlayPointer();
    if (overlayWin && !overlayWin.isDestroyed()) { try { overlayWin.destroy(); } catch (e) {} overlayWin = null; }
    if (minAnimTimer) { clearTimeout(minAnimTimer); minAnimTimer = null; }
    if (minAnimWin && !minAnimWin.isDestroyed()) { try { minAnimWin.destroy(); } catch (e) {} minAnimWin = null; }
    if (dockPreviewWin && !dockPreviewWin.isDestroyed()) { try { dockPreviewWin.destroy(); } catch (e) {} dockPreviewWin = null; }
    /* 音量劫持进行中退出：同步恢复系统音量，避免把用户电脑停在 80% */
    if (volumeHijackOld !== null) {
      try {
        execFileSync('powershell.exe', [
          '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', diskPath(path.join(__dirname, 'tools', 'volume.ps1')),
          '-Action', 'restore', '-Level', String(volumeHijackOld),
        ], { windowsHide: true });
      } catch (e) {}
      volumeHijackOld = null;
    }
    try {
      execFileSync('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', taskbarHardPs(false),
      ], { windowsHide: true }); /* 代替档硬隐藏过的：退出前恢复真实任务栏 */
    } catch (e) {}
    try {
      execFileSync('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', diskPath(path.join(__dirname, 'tools', 'taskbar.ps1')), '-State', 'show',
      ], { windowsHide: true });
    } catch (e) {}
  });

  app.on('window-all-closed', () => {
    if (wizardFinishedHold) { return; } /* 向导刚结束、主窗口还没建：不能因此退出 */
    if (process.platform !== 'darwin') app.quit();
  });
}
