const { contextBridge, ipcRenderer, webFrame } = require('electron');
contextBridge.exposeInMainWorld('electronAPI', {
  /* 无障碍「大字号」：整页缩放，等同浏览器 Ctrl+加号（不改布局单位，也不会撑破 100vw） */
  setZoom: (f) => { try { webFrame.setZoomFactor(Number(f) || 1); } catch (e) {} },
  bootReady: () => ipcRenderer.send('boot-ready'),    // 前端全部启动完毕：主进程据此收起原生启动图并显示主界面
  minimize: () => ipcRenderer.send('win-minimize'),   // 最小化按钮：窗口最小化
  hideToTray: () => ipcRenderer.send('win-hide'),     // 关闭按钮：隐藏到托盘，不杀进程
  onTrayAction: (cb) => ipcRenderer.on('tray-action', (event, action) => cb(action)), // 托盘菜单动作
  openExplorer: () => ipcRenderer.send('open-explorer'), // Dock 文件管理：打开 Windows 资源管理器
  startupGet: () => ipcRenderer.invoke('startup-get'),   // 全局：读取「软件自启动 / 启动时显示主界面」
  startupSet: (patch) => ipcRenderer.invoke('startup-set', patch), // 全局：变更并写入当前用户 Run 项
  wizardPrefsGet: () => ipcRenderer.invoke('wizard-prefs-get'),   // 向导：读取「开机自启 / 桌面 Dock」偏好
  wizardPrefsSet: (patch) => ipcRenderer.invoke('wizard-prefs-set', patch), // 向导：只持久化偏好，不建桌面层
  openManual: () => ipcRenderer.send('open-manual'),     // 关于页「说明书」：打开原生窗口展示 HTML 说明书
  wizardAskClose: (cb) => ipcRenderer.on('wizard-ask-close', () => cb()), // 向导：用户关窗口，主进程要求先弹确认框
  wizardConfirmClose: () => ipcRenderer.send('wizard-confirm-close'),     // 向导：确认关闭 → 退出整个程序
  manualCtl: (op) => ipcRenderer.send('manual-ctl', op), // 说明书无边框窗口自绘按钮：min/max/close
  onManualMax: (cb) => ipcRenderer.on('manual-max', (event, v) => cb(v)), // 说明书窗口：最大化状态变更事件
  deskAct: (act) => ipcRenderer.send('deskpad-act', act), // 桌面层小窗按钮：clock=回主界面 / hw=打开作业抽屉
  getWallpaper: () => ipcRenderer.invoke('get-wallpaper'), // DeskPad 预览：取当前 Windows 桌面壁纸（dataURL）
  deskSetLook: (patch) => ipcRenderer.invoke('deskpad-set-look', patch), // DeskPad「外观」：大小/位置
  deskGetLook: () => ipcRenderer.invoke('deskpad-get-look'),
  onDeskLook: (cb) => ipcRenderer.on('desk-look', (event, look) => cb(look)), // 桌面层窗：外观变更事件
  deskGetMode: () => ipcRenderer.invoke('deskpad-get-mode'), // DeskPad「地位」：读取 coexist/replace/hidden
  deskSetMode: (m) => ipcRenderer.invoke('deskpad-set-mode', m), // DeskPad「地位」：切换并立即生效
  onDeskMode: (cb) => ipcRenderer.on('desk-mode', (event, m) => cb(m)), // 桌面层 Dock：当前地位变化（replace 时隐藏折叠钮）
  deskGetIcons: () => ipcRenderer.invoke('deskpad-get-icons'), // 桌面层 Dock：取图标顺序配置（null=全默认）
  deskSetIcons: (icons) => ipcRenderer.invoke('deskpad-set-icons', icons), // 设置页：上报图标顺序
  onDeskConfig: (cb) => ipcRenderer.on('desk-icons', (event, icons) => cb(icons)), // 桌面层 Dock：图标配置实时重绘
  deskMouseThrough: (v) => ipcRenderer.send('desk-mouse-through', v), // 桌面层 Dock：true=点击穿透（forward 保留 hover 检测），false=接管点击
  widgetsGet: () => ipcRenderer.invoke('widgets-get'), // 桌面小组件：读取配置 { widgets, meta, settings, homework }
  widgetsSet: (list, settings) => ipcRenderer.invoke('widgets-set', settings ? { widgets: list, settings } : list), // 更新配置/设置（持久化 + 转发桌面层窗）
  onWidgets: (cb) => ipcRenderer.on('widgets-update', (event, payload) => cb(payload)), // 桌面层窗：小组件配置实时重绘
  hwSnapshot: (data) => ipcRenderer.send('hw-snapshot', data), // 主界面：把今日作业快照推给主进程/桌面小组件
  hwGet: () => ipcRenderer.invoke('hw-get'), // 桌面层窗：启动时自取作业快照
  onHwSnapshot: (cb) => ipcRenderer.on('hw-snapshot', (event, data) => cb(data)), // 桌面层窗：作业内容变更
  fxSetMode: (m) => ipcRenderer.send('fx-mode-set', m), // 渲染模式（fast/art）：主界面切换后同步给主进程与桌面常驻层
  fxGetMode: () => ipcRenderer.invoke('fx-mode-get'), // 桌面层窗：启动时自取当前渲染模式
  onFxMode: (cb) => ipcRenderer.on('fx-mode', (event, m) => cb(m)), // 桌面层窗：渲染模式实时变化
  onLayerPointer: (cb) => ipcRenderer.on('layer-pointer', (event, p) => cb(p)), // 桌面层窗（Progman 子窗）：主进程按屏幕光标转发窗口内坐标，p=null 表示移出
  volumeHijack: (action) => ipcRenderer.invoke('volume-hijack', action), // 音量劫持：start=系统音量拉到80%并返回旧值，end=恢复（只用于午睡唤醒音乐）
  dockWindowsGet: () => ipcRenderer.invoke('dock-windows-get'), // Dock：取当前最小化窗口列表（启动时自取）
  onMinimizedWindows: (cb) => ipcRenderer.on('minimized-windows', (event, list) => cb(list)), // Dock：最小化窗口实时列表
  dockWinCount: (n) => ipcRenderer.send('dock-win-count', n), // Dock：最小化缩略图数量变化 → 主进程调整 Dock 窗口宽高
  deskWinRestore: (hwnd) => ipcRenderer.send('dock-win-restore', hwnd), // Dock：点击缩略图还原并激活窗口
  dockPreviewShow: (p) => ipcRenderer.send('dock-preview-show', p), // Dock：悬停最小化缩略图显示大预览
  dockPreviewHide: () => ipcRenderer.send('dock-preview-hide'), // Dock：移出缩略图收起预览
  onDockPreview: (cb) => ipcRenderer.on('dock-preview-data', (event, d) => cb(d)), // 预览窗：接收缩略图/标题/图标
  dockWinAnchor: (p) => ipcRenderer.send('dock-win-anchor', p), // Dock：新缩略图屏幕落点，供飞入动画定位
  onDockWinReveal: (cb) => ipcRenderer.on('dock-win-reveal', (event, hwnd) => cb(hwnd)), // Dock：飞入动画结束，显示缩略图
  onMinAnim: (cb) => ipcRenderer.on('min-anim', (event, d) => cb(d)), // 全屏过场窗：把截图接在原窗口位置
  onMinAnimEnd: (cb) => ipcRenderer.on('min-anim-end', (event, d) => cb(d)), // 全屏过场窗：Dock 落点已知，开始飞入
  minAnimDone: () => ipcRenderer.send('min-anim-done'), // 全屏过场窗：动画播完
  openDevMenu: () => ipcRenderer.send('open-dev-menu'),              // 关于页版本号双击：弹出原生工程菜单
  onDevAction: (cb) => ipcRenderer.on('dev-action', (event, action, payload) => cb(action, payload)), // 接收工程菜单窗口转发的操作命令
  reportScene: (scene) => ipcRenderer.send('lc-scene', scene),      // 渲染端上报当前场景：home/exam/time
  reportNap: (info) => ipcRenderer.send('lc-nap', info),            // 渲染端上报午睡状态：{active,startTs,endTs}
  /* ===== 自绘通知层：程序不在前台时的弹窗全部由主进程透明层窗绘制（不再推 Windows 通知） ===== */
  overlayNotify: (title, body, life, look) => ipcRenderer.send('overlay-notify', Object.assign({ title, body, life }, look || {})), // 主界面：后台时弹自绘通知
  sdCap: (payload) => ipcRenderer.send('sd-cap', payload), // 主界面：定时关机倒计时胶囊 show/update/hide
  onOverlayMsg: (cb) => ipcRenderer.on('overlay-msg', (event, m) => cb(m)), // 通知层窗：绘制指令与鼠标坐标
  overlayIdle: () => ipcRenderer.send('overlay-idle'), // 通知层窗：已无内容 → 收起窗口
  onSchedTick: (cb) => ipcRenderer.on('sched-tick', () => cb()), // 后端时钟：午睡/闹钟/定时关机的到点检查由主进程每秒驱动
  systemPower: (action) => ipcRenderer.invoke('system-power', action), // 定时关机：shutdown=执行系统关机
  // ===== 乐库 / 图库 本地持久化 =====
  mediaGetRoot: () => ipcRenderer.invoke('media-get-root'),                      // 取 userData/media 绝对路径（渲染端显示用）
  mediaCopy: (filePath, destSub) => ipcRenderer.invoke('media-copy', { filePath, destSub }),    // 流式复制单文件到 media 目录
  mediaOnProgress: (cb) => ipcRenderer.on('media-progress', (_e, payload) => cb(payload)),      // 文件复制进度回调 {taskId,total,done,index,totalCount,fileName}
  mediaList: (sub) => ipcRenderer.invoke('media-list', sub),                     // 列 userData/media/<sub>/ 下的文件
  mediaDelete: (destPath) => ipcRenderer.invoke('media-delete', destPath),       // 删磁盘文件
  mediaPickAndCopy: (destSub) => ipcRenderer.invoke('media-pick-and-copy', destSub), // 主进程原生文件选择+流式复制（后台+进度+完成回推）
  // ===== 作业相关 → 存储：图片默认保存位置 =====
  hwSaveGet: () => ipcRenderer.invoke('hw-save-get'),        // 读取当前/默认保存目录
  hwSavePick: () => ipcRenderer.invoke('hw-save-pick'),      // 原生选择文件夹并持久化
  hwSaveImage: (payload) => ipcRenderer.invoke('hw-save-image', payload), // 作业图片写入保存目录
  hwSaveImageAs: (payload) => ipcRenderer.invoke('hw-save-image-as', payload), // 另存为（系统保存对话框）
  // ===== 作业相关 → 自动化：快速保存（指定外接存储） =====
  hwQuickGet: () => ipcRenderer.invoke('hw-quick-get'),      // 读取开关与目标设备
  hwQuickList: () => ipcRenderer.invoke('hw-quick-list'),    // 列出可移动/外接卷（含卷序列号）
  hwQuickSet: (dev) => ipcRenderer.invoke('hw-quick-set', dev),   // 选定目标设备（按序列号记住）
  hwQuickEnable: (on) => ipcRenderer.invoke('hw-quick-enable', !!on), // 开关
  onHwQuickInserted: (cb) => ipcRenderer.on('hw-quick-inserted', (_e, p) => { try { cb(p); } catch (e) {} }), // 指定设备插入
  lockState: (on) => ipcRenderer.send('lock-state', !!on), // 渲染端锁定状态变更通知主进程
  wizardFinish: (action) => ipcRenderer.send('wizard-finish', String(action || 'go')), // 引导完成：go=直接进入 / new=清空后进入 / import=进入后调起导入
});
