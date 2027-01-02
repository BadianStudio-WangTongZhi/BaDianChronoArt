
  /* ---------- 版本号（唯一维护点：改这里即可） ---------- */
  /* ---- 可调时间（工程菜单「修改时间」用）：给全局 Date 打补丁，
       无参 new Date() / Date.now() 会叠加一个偏移，其余构造用法保持原样 ---- */
  (function () {
    var RealDate = Date;
    window.__RealDate = RealDate;
    var offset = 0;
    window.__setTimeOffset = function (ms) {
      offset = ms || 0;
      if (window.__bgPaint) { window.__bgPaint(); } /* 时间被改后立即重绘壁纸（壁纸按分钟心跳，不等它） */
    };
    function FakeDate() {
      var args = Array.prototype.slice.call(arguments);
      if (!(this instanceof FakeDate)) { return new RealDate(RealDate.now() + offset).toString(); }
      if (args.length === 0) { return new RealDate(RealDate.now() + offset); }
      return new (Function.prototype.bind.apply(RealDate, [null].concat(args)))();
    }
    FakeDate.now = function () { return RealDate.now() + offset; };
    FakeDate.parse = RealDate.parse;
    FakeDate.UTC = RealDate.UTC;
    FakeDate.prototype = RealDate.prototype;
    window.Date = FakeDate;
  })();
  var APP_VERSION = '2.6.0';
  var RES_VERSION = '2.3'; /* 资源版本号，不带 v，显示格式为 版本号(资源号)；2.3 卷纸新增量词模式（条目 pm 字段：张/套/号） */

  /* 自动化任务（午睡 / 闹钟 / 定时关机）统一由主进程时钟驱动：
     主进程每秒发 sched-tick，窗口隐藏到托盘 / 最小化时也照常收到，不依赖前台。 */
  function onBackendTick(fn) {
    if (window.electronAPI && window.electronAPI.onSchedTick) {
      window.electronAPI.onSchedTick(fn);
    } else {
      setInterval(fn, 1000);
    }
  }

  document.title = '八点艺术时钟v' + APP_VERSION;
  (function () {
    var tb = document.getElementById('testBadge');
    if (tb) {
      tb.textContent = '内部测试 v' + APP_VERSION;
      tb.addEventListener('click', function () { location.reload(); }); /* 点徽标=刷新网页 */
    }
  })();

  /* ---------- 启动就绪门控：前端全部启动完毕后上报主进程，由主进程收起原生启动图并直接进入主界面 ---------- */
  (function () {
    var doneFlag = {}, resolver = {}, waiting = {};

    /* 页面本身保持黑屏；等字体、界面图标、背景与主界面模块全部就绪后通知主进程 */
    function reportReady() {
      if (window.__bootReadySent) { return; }
      window.__bootReadySent = true;
      if (window.__autoShowBoot) { window.__autoShowBoot(); } /* 处于「自动展示」时段则直接进作业全屏 */
      if (window.electronAPI && window.electronAPI.bootReady) { window.electronAPI.bootReady(); }
    }

    /* 其他模块就绪后调用 window.__bootDone('bg' / 'app') 上报 */
    window.__bootDone = function (name) {
      if (doneFlag[name]) { return; }
      doneFlag[name] = true;
      if (resolver[name]) { resolver[name](); resolver[name] = null; }
    };
    function flagged(name) {
      if (doneFlag[name]) { return Promise.resolve(); }
      if (!waiting[name]) {
        waiting[name] = new Promise(function (r) { resolver[name] = r; });
      }
      return waiting[name];
    }

    /* 界面图标：DOM 中已有的 <img> 全部加载完成 */
    var imgs = Array.prototype.slice.call(document.querySelectorAll('img')).map(function (im) {
      if (im.complete) { return Promise.resolve(); }
      return new Promise(function (r) {
        im.addEventListener('load', r, { once: true });
        im.addEventListener('error', r, { once: true });
      });
    });

    Promise.all([
      document.fonts.ready,
      Promise.all(imgs),
      flagged('bg'),
      flagged('app')
    ]).then(reportReady);
    setTimeout(reportReady, 6000); /* 兜底：异常情况下也不让启动图卡死 */
  })();

  /* 启动引导里选了「导入数据」：进入主界面后自动拉起导入对话框 */
  if (new URLSearchParams(location.search).get('wz') === 'import') {
    setTimeout(function () { var f = document.getElementById('dataImportFile'); if (f) { f.click(); } }, 1500);
  }

  /* ---------- 四时壁纸：img/bg/0~3.png 为同一景物的手绘 4K 图，按天空亮度 0(最暗)→3(最亮) 排列。
     依据北京当日日出/太阳正午/日落（js/suntimes.js 周采样表，线性插值到当日）把当前时间
     映射为连续亮度值 b∈[0,3]，#bgLayer 内 4 层帧交叉重叠渐变；每分钟步进一次，
     由 CSS 2.8s 过渡无感衔接。字形遮罩内的模糊填充图（#bgImage）跟随主导亮度层淡出切换。 ---------- */
  (function () {
    var bgLayer = document.getElementById('bgLayer');
    var svgImage = document.getElementById('bgImage');
    var WHITE_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    var URLS = ['img/bg/0.png', 'img/bg/1.png', 'img/bg/2.png', 'img/bg/3.png'];
    var frames = [
      document.getElementById('bgF0'), document.getElementById('bgF1'),
      document.getElementById('bgF2'), document.getElementById('bgF3')
    ];

    /* 图已确认可用，下一帧触发启动动画（只上报一次） */
    var revealed = false;
    function reveal() {
      if (revealed) { return; }
      revealed = true;
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          document.body.classList.add('ready');
          if (window.__bootDone) { window.__bootDone('bg'); } /* 上报启动画面：背景就绪 */
        });
      });
    }

    /* "HH:MM" → 当日分钟数 */
    function hm(s) { var p = s.split(':'); return (+p[0]) * 60 + (+p[1]); }

    /* 当日太阳时刻：在周采样表中找到 doy 前后两点线性插值（误差 ≤2 分钟，切换无感） */
    function todaySun() {
      var T = window.BEIJING_SUN_TIMES;
      if (!T || !T.length) { return null; }
      var now = new Date();
      var doy = Math.floor((now - new Date(now.getFullYear(), 0, 0)) / 864e5);
      var a = T[0], b = T[T.length - 1];
      for (var i = 0; i < T.length; i++) {
        if (T[i][0] <= doy) { a = T[i]; }
        if (T[i][0] >= doy) { b = T[i]; break; }
      }
      var f = b[0] > a[0] ? (doy - a[0]) / (b[0] - a[0]) : 0;
      return {
        rise: hm(a[1]) + (hm(b[1]) - hm(a[1])) * f,
        noon: hm(a[2]) + (hm(b[2]) - hm(a[2])) * f,
        set:  hm(a[3]) + (hm(b[3]) - hm(a[3])) * f
      };
    }

    /* 时间 → 亮度锚点曲线（段间线性插值），锚点按四张图实际画面 + 生活经验校准：
       0.png 星空深夜 / 1.png 黎明黄昏蓝调 / 2.png 日出日落柔光 / 3.png 白天明亮蓝天
       · 重叠拉长：相邻两级之间都留很长的交叉渐变（清晨 0→1 约 22% 昼长、1→2 约 10% 昼长，
         2→3 一直渐变到上午偏晚），全程配合 2.8s 过渡，变化始终缓慢无感
       · 傍晚按生活经验大幅前移：下午四点左右从暖光转入黄昏，五点多已接近最黑，
         日落时刻直接归零（日落不等于还亮着，而是天已黑透）
       · 清晨 2 级仍精确锚在日出时刻（2.png≈北京 6:50），上午不提前变亮 */
    function brightnessAt(min, sun) {
      var D = sun.set - sun.rise;                        /* 昼长，用于把晨昏偏移按时长比例缩放 */
      var A = [
        [sun.rise - D * 0.22, 0],                        /* 日出前 22% 昼长：仍满天星空 */
        [sun.rise - D * 0.10, 1],                        /* 日出前 10%：黎明蓝调 */
        [sun.rise, 2],                                   /* 日出时刻：柔和晨光 */
        [sun.rise + (sun.noon - sun.rise) * 0.60, 3],    /* 上午偏晚才完全转晴（长重叠） */
        [sun.noon + (sun.set - sun.noon) * 0.35, 3],     /* 午后偏早即开始转暖 */
        [sun.set - D * 0.16, 2],                         /* 日落前 16%：黄昏暖光 */
        [sun.set - D * 0.06, 1],                         /* 日落前 6%：黄昏蓝调 */
        [sun.set, 0]                                     /* 日落时刻：天已黑透（即最黑） */
      ];
      if (min <= A[0][0] || min >= A[A.length - 1][0]) { return 0; }
      for (var i = 0; i < A.length - 1; i++) {
        if (min <= A[i + 1][0]) {
          return A[i][1] + (A[i + 1][1] - A[i][1]) * ((min - A[i][0]) / (A[i + 1][0] - A[i][0]));
        }
      }
      return 0;
    }

    /* 连续亮度 b 拆解为「下层 k 全不透明 + 上层 k+1 按小数部分淡入」，其余层隐藏 */
    function frameWeights(b) {
      var k = Math.min(2, Math.floor(b)), f = b - k;
      if (b >= 3) { k = 3; f = 0; }
      return [0, 1, 2, 3].map(function (i) { return i === k ? 1 : (i === k + 1 ? f : 0); });
    }

    var glyphCur = -1;  /* 字形填充图当前主导层 */
    var glyphT = null;
    /* 主导层变化时：字形内模糊图先淡出、换图、再淡入（高斯模糊后只是柔色，变化极轻微） */
    function switchGlyph(idx) {
      if (idx === glyphCur) { return; }
      glyphCur = idx;
      svgImage.style.opacity = 0;
      clearTimeout(glyphT);
      glyphT = setTimeout(function () {
        svgImage.setAttribute('href', URLS[glyphCur]);
        svgImage.style.opacity = 1;
      }, 420);
    }

    /* 工程菜单「背景预览」：只改变壁纸的时间（分钟数），不动屏幕时钟；null=跟随真实时间 */
    var previewMin = null;
    window.__bgSetPreview = function (m) {
      previewMin = (typeof m === 'number' && isFinite(m)) ? m : null;
      paint();
    };

    /* 自定义壁纸（跟随电脑/导入）标志：为 true 时每分钟心跳不再接管四层透明度与字形图，
       否则 paint() 会把 __bgApply 写进去的壁纸覆盖回四时壁纸 */
    var customBg = false;

    /* 每分钟主循环：重算当日太阳时刻与亮度，驱动 4 帧透明度 + 字形填充联动 */
    function paint() {
      if (customBg) { return; } /* 自定义壁纸接管期间不自动切回四时壁纸 */
      var sun = todaySun();
      if (!sun) { return; }
      var d = new Date();
      var min = (previewMin != null) ? previewMin
        : d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
      var b = brightnessAt(min, sun);
      var w = frameWeights(b);
      for (var i = 0; i < 4; i++) { frames[i].style.opacity = w[i]; }
      var dom = w[3] > 0.5 ? 3 : (w[2] > 0.5 ? 2 : (w[1] > 0.5 ? 1 : 0));
      if (frames[0].style.backgroundImage) { switchGlyph(dom); }
    }

    /* 应用自定义壁纸（跟随电脑壁纸 / 导入图片）：固定用顶层承载，其余三层清空透明度 */
    window.__bgApply = function (url) {
      customBg = true;
      clearTimeout(glyphT);
      for (var i = 0; i < 3; i++) { frames[i].style.opacity = 0; }
      frames[3].style.backgroundImage = 'url("' + url + '")';
      frames[3].style.opacity = 1;
      svgImage.setAttribute('href', url);
      svgImage.style.opacity = 1;
    };
    /* 切回四时壁纸：解除自定义标志，恢复四层图并让 paint 重新接管 */
    window.__bgReset = function () {
      customBg = false;
      clearTimeout(glyphT);
      for (var i = 0; i < 4; i++) {
        frames[i].style.backgroundImage = 'url("' + URLS[i] + '")';
        frames[i].style.opacity = '';
      }
      glyphCur = -1;
      paint();
    };
    /* 供设置预览屏（glRenderBg）同步 4 帧内联样式 */
    window.__bgFrames = frames;
    /* 供「修改时间」等外部模块在改完时间后立即重绘（否则要等下一分钟心跳） */
    window.__bgPaint = paint;

    /* 启动：先算当前主导层并优先加载它，就绪后立即亮相；
       其余 3 层随后并行加载（初始透明度均为 0，按需渐显，不阻塞启动） */
    function bootIdx() {
      var sun = todaySun();
      if (!sun) { return 2; }
      var d = new Date();
      var b = brightnessAt(d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60, sun);
      var w = frameWeights(b);
      return w[3] > 0.5 ? 3 : (w[2] > 0.5 ? 2 : (w[1] > 0.5 ? 1 : 0));
    }
    var first = bootIdx();
    var probe = new Image();
    probe.onload = function () {
      if (!customBg) { /* 自定义壁纸已接管时不写入四时帧，避免覆盖 */
        frames[first].style.backgroundImage = 'url("' + URLS[first] + '")';
        svgImage.setAttribute('href', URLS[first]);
        glyphCur = first;
        for (var i = 0; i < 4; i++) {
          if (i !== first) { frames[i].style.backgroundImage = 'url("' + URLS[i] + '")'; }
        }
        paint();
      }
      reveal();
      setInterval(paint, 60000); /* 每分钟渐变一次，CPU 开销可忽略 */
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden) { paint(); } /* 唤醒/回前台立即校准 */
      });
    };
    probe.onerror = function () { /* 四图全丢失时退回纯色渐变 + 纯白数字 */
      bgLayer.style.backgroundImage = 'linear-gradient(160deg, #2b3a55, #101826)';
      svgImage.setAttribute('href', WHITE_GIF);
      reveal();
    };
    probe.src = URLS[first];
  })();

  /* ---------- 模拟指针表盘构建器 ----------
     黑底圆面 + 60 条浅白分钟刻度（5 分位加长加亮）
     时针/分针 = 最亮白色，秒针 = 橙色
     set(h, m, s)：三个连续分量（已含低位进位），角度各自独立换算 */
  function createAnalogClock(container) {
    var NS = 'http://www.w3.org/2000/svg';
    function el(name, attrs) {
      var n = document.createElementNS(NS, name);
      for (var k in attrs) { n.setAttribute(k, attrs[k]); }
      return n;
    }
    var svg = el('svg', { viewBox: '-100 -100 200 200', class: 'analog' });

    /* 黑色表盘 */
    svg.appendChild(el('circle', { class: 'a-face', cx: 0, cy: 0, r: 98 }));

    /* 表盘细边 */
    svg.appendChild(el('circle', { class: 'a-rim', cx: 0, cy: 0, r: 98 }));

    /* 60 条分钟刻度 */
    for (var i = 0; i < 60; i++) {
      var major = (i % 5 === 0);
      var a = (i * 6 - 90) * Math.PI / 180;
      var r1 = major ? 83 : 89, r2 = 94;
      svg.appendChild(el('line', {
        'class': 'a-tick' + (major ? ' major' : ''),
        x1: (r1 * Math.cos(a)).toFixed(2),
        y1: (r1 * Math.sin(a)).toFixed(2),
        x2: (r2 * Math.cos(a)).toFixed(2),
        y2: (r2 * Math.sin(a)).toFixed(2)
      }));
    }

    /* 1~12 数字（刻度内侧 r=70） */
    for (var n = 1; n <= 12; n++) {
      var an = (n * 30 - 90) * Math.PI / 180;
      var t = el('text', {
        'class': 'a-num',
        x: (70 * Math.cos(an)).toFixed(2),
        y: (70 * Math.sin(an)).toFixed(2),
        'text-anchor': 'middle',
        'dominant-baseline': 'central'
      });
      t.textContent = n;
      svg.appendChild(t);
    }

    /* 三根针：rotate(0) 时指向 12 点，带一小段尾巴；分针止于数字内侧 */
    var hHand = el('line', { 'class': 'a-hand hour', x1: 0, y1: 10, x2: 0, y2: -47 });
    var mHand = el('line', { 'class': 'a-hand min',  x1: 0, y1: 14, x2: 0, y2: -66 });
    var sHand = el('line', { 'class': 'a-hand sec',  x1: 0, y1: 20, x2: 0, y2: -80 });
    svg.appendChild(hHand);
    svg.appendChild(mHand);
    svg.appendChild(sHand);

    /* 中心轴座：黑底白圈 + 白心 */
    svg.appendChild(el('circle', { 'class': 'a-cap-ring', cx: 0, cy: 0, r: 5.5 }));
    svg.appendChild(el('circle', { 'class': 'a-cap-dot',  cx: 0, cy: 0, r: 2.2 }));

    container.appendChild(svg);

    return {
      /* h/m/s 均为连续值：时针 30°/h，分针 6°/m，秒针 6°/s */
      set: function (h, m, s) {
        hHand.setAttribute('transform', 'rotate(' + (h * 30) + ')');
        mHand.setAttribute('transform', 'rotate(' + (m * 6) + ')');
        sHand.setAttribute('transform', 'rotate(' + (s * 6) + ')');
      }
    };
  }

  /* ---------- 时钟刷新（含秒钟） ---------- */
  (function () {
    var mHM  = document.getElementById('mHM');
    var mSec = document.getElementById('mSec');
    var sHM  = document.getElementById('sHM');
    var sSec = document.getElementById('sSec');
    /* 考试模式顶部：当前时间指针表盘（12 小时制） */
    var nowClock = createAnalogClock(document.getElementById('examClock'));
    /* 沉浸模式指针时钟（个性化设置开启时替代数字时钟） */
    var immClock = createAnalogClock(document.getElementById('immClock'));

    function tick() {
      var now = new Date();
      var hm = String(now.getHours()).padStart(2, '0') + ':' +
               String(now.getMinutes()).padStart(2, '0');
      var ss = ':' + String(now.getSeconds()).padStart(2, '0');
      mHM.textContent = hm;  mSec.textContent = ss;
      sHM.textContent = hm;  sSec.textContent = ss;
      nowClock.set(
        (now.getHours() % 12) + now.getMinutes() / 60 + now.getSeconds() / 3600,
        now.getMinutes() + now.getSeconds() / 60,
        now.getSeconds()
      );
      immClock.set(
        (now.getHours() % 12) + now.getMinutes() / 60 + now.getSeconds() / 3600,
        now.getMinutes() + now.getSeconds() / 60,
        now.getSeconds()
      );
      /* 跨天检测（午夜零点触发一次，供重要日等按天重算的功能挂钩） */
      var dayKey = now.getFullYear() + '-' + now.getMonth() + '-' + now.getDate();
      if (dayKey !== tick._day) {
        tick._day = dayKey;
        if (window.__onDayChange) { window.__onDayChange(); }
      }
    }

    /* 秒针平滑扫动（sweep）：按毫秒连续驱动，1 分钟匀速转一圈不跳格；
       数字文本仍由 tick 每秒更新，后台标签 rAF 暂停时由 tick 兜底跳秒 */
    function sweep() {
      var now = new Date();
      nowClock.set(
        (now.getHours() % 12) + now.getMinutes() / 60 + now.getSeconds() / 3600,
        now.getMinutes() + now.getSeconds() / 60,
        now.getSeconds() + now.getMilliseconds() / 1000
      );
      immClock.set(
        (now.getHours() % 12) + now.getMinutes() / 60 + now.getSeconds() / 3600,
        now.getMinutes() + now.getSeconds() / 60,
        now.getSeconds() + now.getMilliseconds() / 1000
      );
      requestAnimationFrame(sweep);
    }

    /* 字体非等宽，数字变化会让时钟左右抖动。
       取每个 tspan 里最宽可能字符串（HH:MM→"88:88"，:SS→":88"）的实际渲染宽度，
       用 SVG textLength + lengthAdjust="spacing" 固定占位，只调字符间距不变形字形。
       窗口 resize 时 font-size 随 vh/vw 变化，需要重新测量 */
    function lockClockWidth() {
      var targets = [
        ['mHM', '88:88'], ['sHM', '88:88'],
        ['mSec', ':88'],  ['sSec', ':88'],
        ['glMhm', '88:88'], ['glShm', '88:88'],
        ['glMsec', ':88'],  ['glSsec', ':88']
      ];
      targets.forEach(function (t) {
        var el = document.getElementById(t[0]);
        if (!el) return;
        el.textContent = t[1];
        var w = el.getComputedTextLength();
        if (w <= 0) return; /* display:none 时宽度为 0，跳过 */
        el.setAttribute('textLength', w);
        el.setAttribute('lengthAdjust', 'spacing');
      });
    }
    var _lock = function () { lockClockWidth(); };
    window.__lockClockWidth = _lock; /* 暴露给个性化面板打开时调用 */
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(_lock);
    } else {
      window.addEventListener('load', _lock);
    }
    window.addEventListener('resize', _lock);

    tick();
    setInterval(tick, 1000);
    requestAnimationFrame(sweep);
  })();

  /* ---------- 关闭 / 退出按钮（考试模式下变为"退出考试"） ---------- */
  function exitPage() {
    /* 关闭键 = 最小化到托盘：只隐藏窗口，不杀进程；真正退出在托盘右键「退出」 */
    if (window.electronAPI && window.electronAPI.hideToTray) { window.electronAPI.hideToTray(); return; }
    window.close();
    setTimeout(function () {
      location.href = 'about:blank';
    }, 300);
  }

  function refreshExitBtn() {
    var exam = document.body.classList.contains('exam');
    /* 只改文字与图标类，保留快捷栏"图标+悬停展开文字"的结构 */
    ['btnExit', 'btnExit2'].forEach(function (id) {
      var b = document.getElementById(id);
      b.querySelector('.eb-t').textContent = exam ? '退出考试' : '关闭';
      var ico = b.querySelector('.bico');
      ico.classList.toggle('ico-power', !exam);
      ico.classList.toggle('ico-home', exam); /* 考试中图标为 home：回到主界面 */
    });
  }

  ['btnExit', 'btnExit2'].forEach(function (id) {
    document.getElementById(id).addEventListener('click', function () {
      if (interceptHwQuit(this)) { return; } /* 作业编辑有未保存数据：先弹左下角确认 */
      if (document.body.classList.contains('exam')) {
        endExam(false);
      } else {
        exitPage();
      }
    });
  });

  /* ---------- 最小化按钮：软件默认全屏打开，此键只做最小化（固定两个向内箭头图标） ---------- */
  document.getElementById('btnFs').addEventListener('click', function () {
    if (window.electronAPI && window.electronAPI.minimize) { window.electronAPI.minimize(); }
  });

  /* ---------- 沉浸 / 画报 切换 ---------- */
  function setImm(on) {
    document.body.classList.toggle('imm', on);
    document.getElementById('immTxt').textContent = on ? '画报' : '沉浸'; /* 只改文字，保留图标 */
  }
  document.getElementById('btnImm').addEventListener('click', function () {
    if (document.body.classList.contains('exam')) { return; } /* 考试中锁定沉浸模式 */
    setImm(!document.body.classList.contains('imm'));
  });

  /* ---------- 弹窗系统 ---------- */
  var toastRoot = document.getElementById('toastRoot');

  /* 全屏变暗衬底：有通知时亮起，纯视觉层不拦截点击 */
  var toastDim = document.createElement('div');
  toastDim.className = 'toast-dim';
  toastRoot.insertBefore(toastDim, toastRoot.firstChild);
  var toastDimCount = 0;
  function toastDimOn(delta) {
    toastDimCount = Math.max(0, toastDimCount + delta);
    toastDim.classList.toggle('on', toastDimCount > 0);
  }

  /* 折叠布局：提示多于 4 个时，前 4 个（最旧的）折叠只留标题，第 5 个起显示正文；
     折叠的悬停（.hovered 由 mousemove 命中测试维护）时展开 */
  function relayoutToasts() {
    var n = toastRoot.children.length - 1; /* 去掉变暗层 */
    for (var i = 1; i < toastRoot.children.length; i++) {
      toastRoot.children[i].classList.toggle('folded', n > 4 && (i - 1) < 4);
    }
    /* 按需加高：折叠态只保留矮高度（清掉内联高度，否则会盖住 .folded / .hovered 的规则），
       展开态重新量一次正文高度，让字号/行距放大后的长文本能完整显示 */
    for (var j = 1; j < toastRoot.children.length; j++) {
      var t = toastRoot.children[j];
      if (t.classList.contains('folded')) {
        t.classList.remove('grow');
        t.style.height = '';
        t.style.maxHeight = '';
      } else {
        fitToast(t, t._titleEl, t._bodyEl);
      }
    }
  }

  /* 自绘通知层要用的字号/行距系数（配色跟随 Windows 主题，不再跟随程序内的沉浸模式） */
  function overlayLook() {
    var de = document.documentElement;
    return {
      fsz: de.style.getPropertyValue('--fsz') || '',
      lhs: de.style.getPropertyValue('--lhs') || ''
    };
  }

  function showToast(title, bodyText, lifeSec, onClick) {
    var life = Math.max(1, Number(lifeSec) || defaultToastLife());
    /* 程序不在前台（最小化 / 关闭到托盘 / 焦点在其它应用）时，右上角通知根本看不到：
       改由主进程的透明通知层自绘（同一套 .toast 样式），不再推 Windows 通知 */
    var lcBackground = !document.hasFocus() || document.visibilityState === 'hidden';
    if (lcBackground && window.electronAPI && window.electronAPI.overlayNotify) {
      window.electronAPI.overlayNotify(title || '八点', bodyText || '', life, overlayLook());
      return null;
    }

    /* 防重叠：最多 8 个，超出立即移除最旧的一个 */
    while (toastRoot.children.length >= 9) { /* 9 = 变暗层 + 8 个通知 */
      var oldest = toastRoot.children[1];
      clearTimeout(oldest._t1);
      clearTimeout(oldest._t2);
      toastDimOn(-1);
      oldest.remove();
    }

    var el = document.createElement('div');
    el.className = 'toast';
    if (onClick) { el.style.cursor = 'pointer'; el._onClick = onClick; }

    var titleEl = document.createElement('div');
    titleEl.className = 'toast-title';
    titleEl.textContent = title || '通知';

    var bodyEl = document.createElement('div');
    bodyEl.className = 'toast-body';
    bodyEl.textContent = bodyText || '';

    el._titleEl = titleEl;  /* 供 relayoutToasts 按需加高时测量 */
    el._bodyEl = bodyEl;

    var bar = document.createElement('div');
    bar.className = 'toast-bar';

    /* 右上角 ×：点击只关闭本条通知，不触发通知自身的点击回调 */
    var x = document.createElement('button');
    x.className = 'toast-x';
    x.type = 'button';
    x.textContent = '×';
    x.addEventListener('click', function (e) {
      e.stopPropagation();
      dismissToast(el);
    });

    el.appendChild(titleEl);
    el.appendChild(bodyEl);
    el.appendChild(bar);
    el.appendChild(x);
    toastRoot.appendChild(el);
    toastDimOn(1);
    relayoutToasts();

    /* 双 rAF 确保初始状态先渲染，再播滑入动画和进度条 */
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        el.classList.add('in');
        bar.style.transition = 'transform ' + life + 's linear';
        bar.style.transform = 'scaleX(0)';
      });
    });

    el._t1 = setTimeout(function () { el.classList.add('bye'); }, life * 1000);
    el._t2 = setTimeout(function () {
      toastDimOn(-1);
      el.remove();
      relayoutToasts();
    }, life * 1000 + 700);
    return el;

    /* 手动关闭（×）：播退场动画后移除 */
    function dismissToast(t) {
      if (t._gone) { return; }
      t._gone = true;
      clearTimeout(t._t1);
      clearTimeout(t._t2);
      toastDimOn(-1);
      t.classList.add('bye');
      setTimeout(function () { t.remove(); relayoutToasts(); }, 700);
    }
  }
  window.__showToast = showToast; /* 调试口（同 __closeTimePicker 惯例） */

  /* 悬停检测：通知本体 pointer-events:none 不挡点击，
     改用 mousemove 命中测试给悬停中的通知加 .hovered 以显示 × */
  document.addEventListener('mousemove', function (e) {
    if (toastRoot.children.length <= 1) { return; } /* 只有变暗层，无通知 */
    for (var i = 1; i < toastRoot.children.length; i++) {
      var t = toastRoot.children[i];
      var r = t.getBoundingClientRect();
      var inside = e.clientX >= r.left && e.clientX <= r.right &&
                   e.clientY >= r.top && e.clientY <= r.bottom;
      t.classList.toggle('hovered', inside);
    }
  });

  /* 通知点击分发：点击坐标落在带回调的通知矩形内即触发其回调。
     × 按钮的 click 已 stopPropagation，不会重复进入这里（点 × 只关闭不触发回调） */
  document.addEventListener('click', function (e) {
    for (var i = toastRoot.children.length - 1; i >= 1; i--) {
      var t = toastRoot.children[i];
      if (t._gone) { continue; }
      var r = t.getBoundingClientRect();
      if (e.clientX >= r.left && e.clientX <= r.right &&
          e.clientY >= r.top && e.clientY <= r.bottom) {
        if (t._onClick) { t._onClick(); }
        return;
      }
    }
  });

  /* ---------- 顶部胶囊提示（轻量级一档） ----------
     屏幕上方居中滑入的胶囊，不压暗屏幕、不挡点击、多条纵向堆叠互不重叠；
     用于"已保存 / 已添加"这类操作反馈。重要事件（考试、午睡、试听等）
     仍走右上角 showToast，两者层级与职责分明。
     opts 传数字=存活秒数（兼容旧调用），或 {pos:'top'|'left', life, action:{text,onClick}}：
     pos='left' 与顶部档同一纵坐标，仅横向居中在屏幕左 1/4 处（作业编辑界面纸片人在左侧），
     action 在胶囊尾部加一个主题绿「撤销」按钮 */
  var snackRoot = document.getElementById('snackRoot');
  var snackRootL = document.getElementById('snackRootL');
  var SNACK_SVG_NS = 'http://www.w3.org/2000/svg';

  function snackDrainArc(el, life) {
    /* 在胶囊左端半圆盖上描一条主题绿圆弧表示剩余时间：弧线头从顶端"掉"向底端 */
    var h = el.offsetHeight;
    if (!h) { return; }
    var sw = 3;
    var r = h / 2 - sw / 2 - 1;
    var svg = document.createElementNS(SNACK_SVG_NS, 'svg');
    svg.setAttribute('class', 'snack-arc');
    svg.setAttribute('width', h);
    svg.setAttribute('height', h);
    var p = document.createElementNS(SNACK_SVG_NS, 'path');
    /* 从圆盖顶点起，逆时针（sweep=0 走左侧）画半圆到底点 */
    p.setAttribute('d', 'M ' + (h / 2) + ' ' + (sw / 2 + 1) +
      ' A ' + r + ' ' + r + ' 0 0 0 ' + (h / 2) + ' ' + (h - sw / 2 - 1));
    p.setAttribute('pathLength', '100'); /* 归一化：无论胶囊多大，dash 动画都是 0→100 */
    p.style.animationDuration = life + 's';
    svg.appendChild(p);
    el.insertBefore(svg, el.firstChild);
  }

  function showSnack(text, opts) {
    var o = (typeof opts === 'number') ? { life: opts } : (opts || {});
    var root = o.pos === 'left' ? snackRootL : snackRoot;
    var life = Math.max(1, Number(o.life) || 3);

    /* key 去重：同一条还没消失时，重置其生命周期并换显示内容，不叠新条 */
    if (o.key) {
      var pools = [snackRoot.children, snackRootL.children];
      for (var pi = 0; pi < pools.length; pi++) {
        for (var ci = 0; ci < pools[pi].length; ci++) {
          var prev = pools[pi][ci];
          if (prev._snackKey !== o.key) { continue; }
          prev.querySelector('.snack-txt').textContent = text || '';
          var oa = prev.querySelector('.snack-arc');
          if (oa) { oa.remove(); }
          snackDrainArc(prev, life);
          clearTimeout(prev._t1);
          clearTimeout(prev._t2);
          prev.classList.remove('bye');
          prev._t1 = setTimeout(function () { prev.classList.add('bye'); }, life * 1000);
          prev._t2 = setTimeout(function () { prev.remove(); }, life * 1000 + 700);
          return prev;
        }
      }
    }

    /* 防重叠：每个停靠位最多 3 条，超出立即移除最旧（最下方）的一条 */
    while (root.children.length >= 3) {
      var oldest = root.lastElementChild;
      clearTimeout(oldest._t1);
      clearTimeout(oldest._t2);
      oldest.remove();
    }

    var el = document.createElement('div');
    el.className = 'snack';
    el._snackKey = o.key || null;
    var txt = document.createElement('span');
    txt.className = 'snack-txt';
    txt.textContent = text || '';
    el.appendChild(txt);

    if (o.action && typeof o.action.onClick === 'function') {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'snack-act';
      btn.textContent = o.action.text || '撤销';
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        clearTimeout(el._t1);
        el.classList.add('bye');
        el._t2 = setTimeout(function () { el.remove(); }, 700);
        o.action.onClick();
      });
      el.appendChild(btn);
    }

    root.insertBefore(el, root.firstChild); /* 新的置顶，旧的自动下移 */
    snackDrainArc(el, life); /* 入布局部后才能量到高度，再画圆弧 */

    /* 双 rAF 确保初始状态先渲染，再播滑入动画（同 toast 惯例） */
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { el.classList.add('in'); });
    });

    el._t1 = setTimeout(function () { el.classList.add('bye'); }, life * 1000);
    el._t2 = setTimeout(function () { el.remove(); }, life * 1000 + 700);
    return el;
  }
  window.__showSnack = showSnack; /* 调试口（同 __showToast 惯例） */

  /* ---------- 铃声（供工程菜单测试 + 考试使用） ---------- */
  var alarm05 = document.getElementById('alarm05');
  var alarm02 = document.getElementById('alarm02');
  function playAlarm(el) {
    try { el.currentTime = 0; el.volume = 1.0; el.play(); } catch (e) {}
  }
  function stopAlarm(el) {
    try { el.pause(); el.currentTime = 0; } catch (e) {}
  }
  function stopAllAlarms() { stopAlarm(alarm05); stopAlarm(alarm02); }

  /* 午睡铃声：按缓存选择的文件与音量播放（动态 Audio，支持任意路径） */
  var napAlarmAudio = null;
  function playNapAlarm(src, vol) {
    try {
      var a = new Audio(src);
      a.volume = (typeof vol === 'number' ? vol : 80) / 100;
      a.play();
      return a;
    } catch (e) { return null; }
  }
  function stopNapAlarm() {
    if (napAlarmAudio) {
      try { napAlarmAudio.pause(); } catch (e) {}
      napAlarmAudio = null;
    }
    soundHijackEnd(); /* 中断唤醒音乐：系统音量立即恢复 */
  }
  /* 缓缓消音：约 1.3 秒内音量渐弱到 0 后停止；结束后再恢复被劫持的系统音量 */
  function fadeOutNapAlarm() {
    if (!napAlarmAudio) { soundHijackEnd(); return; }
    var a = napAlarmAudio;
    napAlarmAudio = null;
    var vol = a.volume;
    var timer = setInterval(function () {
      vol -= 0.06;
      if (vol <= 0) {
        clearInterval(timer);
        try { a.pause(); } catch (e) {}
        soundHijackEnd();
        return;
      }
      try { a.volume = vol; } catch (e) {}
    }, 100);
  }

  /* ---------- 工程菜单：主进程原生右键菜单（入口=关于页双击版本号 / Ctrl+T） ----------
     菜单本身由 main.js 用原生 Menu 弹出，不依赖任何 HTML 页面。
     主界面只负责：双击版本号 → 通知主进程弹菜单；接收主进程转发的 dev-action 命令 → 执行对应功能 */

  /* 关于页版本号双击（1 秒内两次双击）触发工程菜单 */
  (function () {
    var lastDbl = 0;
    var verEl = document.getElementById('moreVer');
    if (verEl) {
      verEl.style.cursor = 'pointer';
      verEl.title = '双击打开工程菜单';
      verEl.addEventListener('click', function () {
        var now = Date.now();
        if (now - lastDbl <= 500) {
          if (window.electronAPI && window.electronAPI.openDevMenu) {
            window.electronAPI.openDevMenu();
          }
          lastDbl = 0;
        } else {
          lastDbl = now;
        }
      });
    }
  })();

  /* 接收工程菜单窗口转发的操作命令 */
  if (window.electronAPI && window.electronAPI.onDevAction) {
    window.electronAPI.onDevAction(function (action, payload) {
      switch (action) {
        case 'toast':
          showToast(payload.title, payload.body, payload.life);
          break;
        case 'nap':
          napFire(payload);
          break;
        case 'ring-play': {
          var el = payload === '02' ? alarm02 : alarm05;
          stopAllAlarms();
          playAlarm(el);
          break;
        }
        case 'ring-stop': {
          var el = payload === '02' ? alarm02 : alarm05;
          stopAlarm(el);
          break;
        }
        case 'exam-ratio': {
          if (!examState.active) { break; }
          var ratio = payload;
          if (examState.mode === 'preset' && !examState.started) {
            var newToStart = Math.round((examState.preStartTotal || 600) * ratio);
            examState.startTs = Date.now() + newToStart * 1000;
            examState.remain = newToStart;
          } else if (examState.mode === 'preset') {
            var newRemain = Math.round(examState.total * ratio);
            examState.endTs = Date.now() + newRemain * 1000;
            examState.remain = newRemain;
          } else {
            examState.remain = Math.max(0, Math.round(examState.total * ratio));
          }
          renderCountdown();
          break;
        }
        case 'set-time': {
          var v = (payload || '').replace(/\D/g, '');
          if (v.length !== 12) { showToast('修改时间', '请输入 12 位数字：YYMMDDHHmmss', 5); break; }
          var RDate = window.__RealDate;
          var yy = 2000 + Number(v.slice(0, 2));
          var mo = Number(v.slice(2, 4)), da = Number(v.slice(4, 6));
          var hh = Number(v.slice(6, 8)), mi = Number(v.slice(8, 10)), ss = Number(v.slice(10, 12));
          var t = new RDate(yy, mo - 1, da, hh, mi, ss, 0);
          if (isNaN(t.getTime()) || t.getMonth() !== mo - 1 || t.getDate() !== da ||
              hh > 23 || mi > 59 || ss > 59) {
            showToast('修改时间', '时间不合法', 5); break;
          }
          window.__setTimeOffset(t.getTime() - RDate.now());
          showToast('修改时间', '已设为 ' + v, 5);
          break;
        }
        case 'reset-time':
          window.__setTimeOffset(0);
          showToast('修改时间', '已恢复真实时间', 5);
          break;
        case 'res-check':
          if (!window.__resCheckNow) { showToast('校验资源', '校验模块未就绪', 3); break; }
          var el = showToast('校验资源', '正在校验 0%…', 20);
          window.__resCheckNow(function (p, isDone) {
            if (isDone || !el || !el._bodyEl) { return; }
            var pct = (p && p.total) ? Math.round(p.done / p.total * 100) : 0;
            el._bodyEl.textContent = '正在校验 ' + pct + '%（' + p.done + '/' + p.total + '）';
          }).then(function (missing) {
            if (!missing || !missing.length) { showToast('校验资源', '资源完整，未发现缺失文件', 4); return; }
            showToast('校验资源', '共缺失 ' + missing.length + ' 个文件', 5);
          });
          break;
        case 'bg-preview':
          if (window.__bgSetPreview) { window.__bgSetPreview(payload); }
          break;
        case 'bg-reset':
          if (window.__bgSetPreview) { window.__bgSetPreview(null); }
          showToast('背景预览', '已恢复跟随真实时间', 3);
          break;
      }
    });
  }

  /* ---------- 午睡调度统一由「午睡设置」轮询负责（见 napFire / napFired） ----------
     旧版此处有硬编码每日 12:15 自动沉浸+提示的遗留逻辑，不读 napCfg.enabled，
     与午睡设置触发叠加造成同一天双响（且未启用也会响），已整体移除 */

  /* ========== 实况胶囊：场景上报 ==========
     监听 body class 变化，判定当前场景并主动上报主进程，
     主进程据此决定实况胶囊显示：home=隐藏 / exam=考试态 / lock=锁定提示 / time=显示时间 HH:MM */
  (function () {
    var api = window.electronAPI;
    if (!api || !api.reportScene) { return; }

    function getScene() {
      var body = document.body;
      if (body.classList.contains('locked')) return 'lock';
      if (body.classList.contains('exam')) return 'exam';
      var isHome = !body.classList.contains('sheet-mode')
                && !body.classList.contains('drawer-fs')
                && !body.classList.contains('hw-edit');
      if (isHome) return 'home';
      return 'time';
    }

    var lastScene = null;
    function report() {
      var s = getScene();
      if (s !== lastScene) {
        lastScene = s;
        api.reportScene(s);
      }
    }

    // MutationObserver：所有场景变化都会触发 body class 变化（sheet-mode / exam / hw-edit / drawer-fs）
    var mo = new MutationObserver(report);
    mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });

    // 立即上报初始状态
    report();
  })();

  /* ========== 实况胶囊：午睡状态上报 ==========
     午睡窗口（enabled 且当前时间落在 start~end 之间）或工程菜单手动触发时，
     上报 {active,startTs,endTs}，主进程据此显示紫色午睡胶囊与剩余时长圆环 */
  (function () {
    var api = window.electronAPI;
    if (!api || !api.reportNap) { return; }
    var NAP_KEY = 'badian.nap.v1';
    var lastKey = '';

    function todayAt(hm) {
      var p = String(hm || '').split(':');
      var h = parseInt(p[0], 10), m = parseInt(p[1], 10);
      if (isNaN(h) || isNaN(m)) { return 0; }
      var d = new Date();
      d.setHours(h, m, 0, 0);
      return d.getTime();
    }

    function tick() {
      var cfg = null;
      try { cfg = JSON.parse(localStorage.getItem(NAP_KEY) || 'null'); } catch (e) {}
      var now = Date.now();
      var active = false, startTs = 0, endTs = 0;

      if (cfg && cfg.enabled) {
        startTs = todayAt(cfg.start);
        endTs = todayAt(cfg.end);
        if (endTs <= startTs) { endTs = startTs + 60000; } /* 跨零点/非法配置兜底 */
        active = now >= startTs && now < endTs;
      }
      /* 工程菜单手动测试：napFire 会写 window.__badianNapOn */
      if (window.__badianNapOn === true) {
        if (!startTs) { startTs = now; endTs = now + 30 * 60000; }
        if (endTs <= now) { endTs = now + Math.max(60000, endTs - startTs); }
        active = true;
      }

      var key = active ? ('1|' + startTs + '|' + endTs) : '0';
      if (key !== lastKey) {
        lastKey = key;
        api.reportNap({ active: active, startTs: startTs, endTs: endTs });
      }
    }

    window.__badianNapPoke = tick;
    tick();
    setInterval(tick, 3000);
  })();

  /* ========== 考试引擎 ========== */
  var examState = { active: false, total: 0, remain: 0, timer: null,
                    tenWarned: false, slider: document.getElementById('examSlider') };
  var examPanel = document.getElementById('examPanel');
  var cdText = document.getElementById('cdText');
  var cdBar = document.getElementById('cdBar');

  /* ---- 打开/关闭考试设置窗口（出场动画与时间弹层一致） ---- */
  var examPanelTimer = 0;
  function closeExamPanel() {
    if (examPanel.hidden) { return; }
    examPanel.classList.remove('show');
    if (window.__closeTimePicker) { window.__closeTimePicker(); }
    if (window.__closeDurPicker) { window.__closeDurPicker(); }
    /* 等收起动画播完再真正隐藏 */
    examPanelTimer = setTimeout(function () { examPanel.hidden = true; }, 280);
  }
  window.__closeExamPanel = closeExamPanel;
  document.getElementById('btnExam').addEventListener('click', function () {
    /* 考试进行中禁止再次打开设置面板 */
    if (document.body.classList.contains('exam')) { return; }
    /* “八点艺术时钟”上滑面板开着时，点考试先把它收起 */
    if (window.__closeAbout) { window.__closeAbout(); }
    if (examPanel.hidden) {
      clearTimeout(examPanelTimer);
      /* 清掉可能残留的收起态，强制 reflow 后下一帧加 .show 触发过渡 */
      examPanel.classList.remove('show');
      examPanel.hidden = false;
      void examPanel.offsetWidth;
      requestAnimationFrame(function () { examPanel.classList.add('show'); });
      setTimeout(function () { examPanel.classList.add('show'); }, 60); /* 后台标签 rAF 兜底 */
    } else {
      closeExamPanel();
    }
  });
  /* 点击考试设置窗口以外的任何地方 → 关闭设置面板（时间/时长滚轮弹层内除外） */
  document.addEventListener('pointerdown', function (e) {
    if (examPanel.hidden || !examPanel.classList.contains('show')) { return; }
    var t = e.target;
    if (t && examPanel.contains(t)) { return; }
    if (t && t.closest) {
      if (t.closest('#btnExam')) { return; }
      if (t.closest('.tp-overlay')) { return; } /* 时间/时长选择弹层：交给弹层自己处理 */
    }
    closeExamPanel();
  }, true);

  /* ---- 主界面上滑呼出“八点艺术时钟”面板 ---- */
  var aboutSheet = document.getElementById('aboutSheet');
  var aboutOpen = false;

  /* 菜单/午睡/个性化/响度计/重要日编辑器模式下底部工具栏切换为：↑返回 + ↓主界面 + 左右关闭
     绿色抽屉模式下：↑返回 + 左右关闭（无↓主界面） */
  function syncSheetMode() {
    var sheet = aboutOpen || napOpen || planOpen || sdOpen || indivOpen || moreOpen || dbOpen || impOpen || widgetOpen || awOpen || drawerOpen || launchOpen || fontMode;
    document.body.classList.toggle('sheet-mode', sheet);
    /* 菜单 / 小组件及其子窗口（响度计、重要日编辑器等）打开期间隐藏中央艺术时钟：
       整屏背景模糊与字形遮罩不参与渲染，回主界面（或只剩绿色抽屉/快捷导航）时恢复 */
    var clockOff = aboutOpen || napOpen || planOpen || sdOpen || indivOpen || moreOpen || dbOpen || impOpen || widgetOpen || awOpen || fontMode;
    document.body.classList.toggle('clock-off', !!clockOff);
    /* 小组件窗口无二级层级：不显示“↑返回”，仅保留 关闭 / 主界面 */
    /* 抽屉全屏模式：返回与房子（主界面）都显示；普通抽屉模式只显示返回 */
    document.getElementById('btnBack').hidden = !sheet || widgetOpen;
    document.getElementById('btnHome').hidden = !sheet || (drawerOpen && !drawerFs);
  }
  function openAbout() {
    if (aboutOpen || impOpen || drawerOpen || document.body.classList.contains('exam')) { return; }
    /* 若考试设置面板开着，先收起，避免叠压 */
    var ep = document.getElementById('examPanel');
    if (ep && !ep.hidden && ep.classList.contains('show')) {
      document.getElementById('btnExam').click();
    }
    aboutOpen = true;
    syncSheetMode();
    aboutSheet.hidden = false;
    aboutSheet.classList.remove('show');
    void aboutSheet.offsetWidth;
    requestAnimationFrame(function () { aboutSheet.classList.add('show'); });
    setTimeout(function () { aboutSheet.classList.add('show'); }, 60); /* 后台标签 rAF 兜底 */
    if (window.__lpOnOpen) { window.__lpOnOpen(); } /* 无障碍：落焦点 + 播报 */
  }
  function closeAbout() {
    if (!aboutOpen) { return; }
    aboutOpen = false;
    if (window.__lpResetFolder) { window.__lpResetFolder(); } /* 复位文件夹展开态 */
    syncSheetMode();
    aboutSheet.classList.remove('show');
    /* 等收起动画播完再真正隐藏 */
    setTimeout(function () { aboutSheet.hidden = true; }, 450);
    if (window.__lpOnClose) { window.__lpOnClose(); } /* 无障碍：播报 + 焦点回到打开前的位置 */
  }
  window.__closeAbout = closeAbout;

  /* ---- 启动台：文件夹（仿苹果 Launchpad）+ 搜索过滤 ---- */
  (function () {
    var lpSearch = document.getElementById('lpSearch');
    var lpGrid = document.getElementById('lpGrid');
    var fView = document.getElementById('lpFolderView');
    var fPanel = document.getElementById('lpFolderPanel');
    var fTitle = document.getElementById('lpFolderTitle');
    if (!lpSearch || !lpGrid || !fView || !fPanel) { return; }

    /* 三个固定文件夹：磁贴按钮 id / 应用磁贴所在的网格容器 id */
    var FOLDERS = [
      { key: 'set',  title: '设置',   btn: 'lpFolderSet',  grid: 'lpGridSet' },
      { key: 'auto', title: '自动化', btn: 'lpFolderAuto', grid: 'lpGridAuto' },
      { key: 'ctl',  title: '控制',   btn: 'lpFolderCtl',  grid: 'lpGridCtl' }
    ];
    var HOME = ['appDb', 'appImp', 'lpFolderSet', 'lpFolderAuto', 'lpFolderCtl'];

    function el(id) { return document.getElementById(id); }

    FOLDERS.forEach(function (f) {
      f.btnEl = el(f.btn);
      f.gridEl = el(f.grid);
      f.tiles = f.gridEl ? Array.prototype.slice.call(f.gridEl.querySelectorAll('.lp-tile')) : [];
    });
    var looseTiles = ['appDb', 'appImp'].map(el).filter(Boolean);
    var allTiles = looseTiles.slice();
    FOLDERS.forEach(function (f) { allTiles = allTiles.concat(f.tiles); });

    /* 文件夹磁贴里的微缩图标：直接取应用磁贴的渐变与 SVG，配色天然一致 */
    FOLDERS.forEach(function (f) {
      if (!f.btnEl) { return; }
      var box = f.btnEl.querySelector('.lp-folder-ico');
      if (!box) { return; }
      f.tiles.forEach(function (t) {
        var ai = t.querySelector('.app-ico');
        if (!ai) { return; }
        var mini = document.createElement('span');
        mini.className = 'lp-mini';
        mini.style.setProperty('--g1', t.style.getPropertyValue('--g1').trim() || '#8A93A6');
        mini.style.setProperty('--g2', t.style.getPropertyValue('--g2').trim() || '#5B6474');
        var src = ai.querySelector('img');
        if (src) {
          var im = document.createElement('img');
          im.src = src.getAttribute('src');
          im.alt = '';
          im.draggable = false;
          mini.appendChild(im);
        }
        box.appendChild(mini);
      });
    });

    function closeFolder(instant) {
      if (fView.hidden) { return; }
      fView.classList.remove('show');
      if (instant) { fView.hidden = true; return; }
      setTimeout(function () {
        if (!fView.classList.contains('show')) { fView.hidden = true; }
      }, 260);
    }

    function openFolder(f) {
      if (!f || fView.classList.contains('show')) { return; }
      FOLDERS.forEach(function (x) {
        if (x.gridEl) { x.gridEl.hidden = (x !== f); }
      });
      fTitle.textContent = f.title;
      fView.hidden = false;
      fView.classList.remove('show');
      /* 展开动画从文件夹磁贴中心放大：用布局坐标换算，避免外层缩放导致起点漂移 */
      var ico = f.btnEl ? f.btnEl.querySelector('.lp-folder-ico') : null;
      if (ico && fPanel.offsetWidth) {
        var vr = fView.getBoundingClientRect();
        var r = ico.getBoundingClientRect();
        var x = (r.left + r.width / 2 - vr.left) / (vr.width / fView.offsetWidth || 1) - fPanel.offsetLeft;
        var y = (r.top + r.height / 2 - vr.top) / (vr.height / fView.offsetHeight || 1) - fPanel.offsetTop;
        fPanel.style.transformOrigin =
          (x / fPanel.offsetWidth * 100).toFixed(1) + '% ' +
          (y / fPanel.offsetHeight * 100).toFixed(1) + '%';
      } else {
        fPanel.style.transformOrigin = '50% 50%';
      }
      void fView.offsetWidth;
      requestAnimationFrame(function () { fView.classList.add('show'); });
      setTimeout(function () { fView.classList.add('show'); }, 60);
    }

    /* 还原为文件夹分组布局（搜索清空时使用） */
    function layoutHome() {
      HOME.forEach(function (id) {
        var node = el(id);
        if (node) { lpGrid.appendChild(node); }
      });
      FOLDERS.forEach(function (f) {
        if (!f.gridEl) { return; }
        f.tiles.forEach(function (t) { f.gridEl.appendChild(t); });
      });
      allTiles.forEach(function (t) { t.style.display = ''; });
      FOLDERS.forEach(function (f) {
        if (f.btnEl) { f.btnEl.style.display = ''; }
      });
    }

    /* 搜索：有查询词时把全部应用平铺过滤（含文件夹内应用），清空后还原分组 */
    lpSearch.addEventListener('input', function () {
      var q = lpSearch.value.trim().toLowerCase();
      closeFolder(true);
      layoutHome();
      if (!q) { return; }
      FOLDERS.forEach(function (f) {
        if (f.btnEl) { f.btnEl.style.display = 'none'; }
      });
      allTiles.forEach(function (t) { lpGrid.appendChild(t); });
      allTiles.forEach(function (t) {
        var nm = t.querySelector('.app-name');
        var name = nm ? nm.textContent.toLowerCase() : '';
        t.style.display = name.indexOf(q) >= 0 ? '' : 'none';
      });
    });

    FOLDERS.forEach(function (f) {
      if (f.btnEl) {
        f.btnEl.addEventListener('click', function () { openFolder(f); });
      }
    });
    /* 点空白处收起；点应用则先让应用自身处理器读完图标位置，再收起文件夹 */
    fView.addEventListener('click', function (e) {
      if (e.target === fView) { closeFolder(); return; }
      if (e.target.closest && e.target.closest('.lp-tile')) { closeFolder(); }
    });
    document.addEventListener('keydown', function (e) {
      if (fView.hidden) { return; }
      if (e.key === 'Escape' || e.key === 'Esc' || e.keyCode === 27) { closeFolder(); }
    });
    /* 启动台整体收起时复位，避免下次打开残留展开态 */
    window.__lpResetFolder = function () { closeFolder(true); };
  })();

  /* ---- 复用桌面 DeskPad 的 Dock：主界面底部 + 启动台底部共用同一份
         图标表 / 波浪放大 / 点击动作，配置与桌面 Dock（deskpad.html）实时同步。
         主界面与启动台内均不显示「时钟」（回到主界面）与「收缩」按钮 ---- */
  (function () {
    var META = {
      clock: { cls: 'desk-t-clock', svg: 'ic_public_clock_filled.svg', title: '时钟', act: 'clock' },
      hw:    { cls: 'desk-t-hw',    svg: 'ic_public_notes_filled.svg', title: '作业', act: 'hw' },
      edit:  { cls: 'desk-t-edit',  svg: 'ic_public_edit_filled.svg',  title: '编辑作业', act: 'hwedit' },
      file:  { cls: 'desk-t-file',  svg: 'img/icon/dock-file.svg',     title: '文件管理', act: 'file' },
      task:  { cls: 'desk-t-task',  svg: 'ic_public_app_filled.svg',   title: '启动台', act: 'task' }
    };
    var DEFAULTS = ['hw', 'edit', 'file', 'task'];
    var MAG = 1.5;

    function dockAct(act) {
      if (act === 'file') {
        if (window.electronAPI && window.electronAPI.openExplorer) { window.electronAPI.openExplorer(); }
        else { showSnack('文件管理，请在桌面版中使用资源管理器'); }
        return;
      }
      if (act === 'task') { /* 启动台 = 启动台开关：点一次进入，再点同一图标退出 */
        beginDockSwitch();
        if (aboutOpen) { closeAbout(); } else { openAbout(); }
        return;
      }
      if (act === 'clock') { return; }
      beginDockSwitch();
      closeAbout();
      if (act === 'hw') { openDrawer(); enterDrawerFs(true); }
      else if (act === 'hwedit') { enterHwEdit(true); }
    }

    function dockCap(appsEl) {
      var n = appsEl.children.length;
      var w = n * 40 * MAG + (n - 1) * 10;
      appsEl.style.setProperty('--desk-cap', (w + 20) + 'px');
      appsEl.style.setProperty('--desk-pt', (40 * (MAG - 1) + 18) + 'px');
      appsEl.style.setProperty('--desk-px', (20 * (MAG - 1) + 10) + 'px');
    }

    function renderDock(appsEl, list) {
      if (!appsEl) { return; }
      appsEl.textContent = '';
      var ids = (list && list.length) ? list : DEFAULTS;
      ids.forEach(function (id) {
        if (id === 'clock') { return; } /* 主界面 / 启动台内不显示「时钟」 */
        var m = META[id];
        if (!m) { return; }
        var b = document.createElement('button');
        b.className = 'desk-item';
        b.type = 'button';
        b.title = m.title;
        var s = document.createElement('span');
        s.className = 'desk-ico ' + m.cls;
        var im = document.createElement('img');
        im.src = m.svg.indexOf('/') >= 0 ? m.svg : 'img/icon/svg/' + m.svg;
        im.alt = m.title;
        im.draggable = false;
        s.appendChild(im);
        b.appendChild(s);
        b.addEventListener('click', function () { dockAct(m.act); });
        appsEl.appendChild(b);
      });
      dockCap(appsEl);
    }

    /* 波浪放大：与桌面 Dock 同款算法（以鼠标为中心按距离余弦衰减、推开邻居） */
    function attachWave(dockEl, appsEl) {
      var centers = null;
      function enter() {
        appsEl.classList.add('desk-waving');
        var r = appsEl.getBoundingClientRect();
        centers = [];
        for (var i = 0; i < appsEl.children.length; i++) {
          centers.push(r.left + 10 + i * 50 + 20);
        }
      }
      function move(e) {
        if (!centers || MAG <= 1) { return; }
        var p = e.clientX, R = 140;
        for (var i = 0; i < appsEl.children.length; i++) {
          var d = Math.abs(p - centers[i]);
          var f = d >= R ? 0 : (1 + Math.cos(Math.PI * d / R)) / 2;
          var s = 1 + (MAG - 1) * f;
          var it = appsEl.children[i];
          it.style.width = (40 * s) + 'px';
          if (it.firstElementChild) { it.firstElementChild.style.transform = 'scale(' + s.toFixed(3) + ')'; }
        }
      }
      function leave() {
        centers = null;
        appsEl.classList.remove('desk-waving');
        for (var i = 0; i < appsEl.children.length; i++) {
          var it = appsEl.children[i];
          it.style.width = '';
          if (it.firstElementChild) { it.firstElementChild.style.transform = ''; }
        }
      }
      dockEl.addEventListener('pointerenter', enter);
      dockEl.addEventListener('pointermove', move);
      dockEl.addEventListener('pointerleave', leave);
    }

    function initDock(dockEl, appsEl) {
      if (!dockEl || !appsEl) { return; }
      renderDock(appsEl, null);
      attachWave(dockEl, appsEl);
      if (window.electronAPI && window.electronAPI.deskGetIcons) {
        electronAPI.deskGetIcons().then(function (list) { renderDock(appsEl, list); }, function () {});
        if (electronAPI.onDeskConfig) { electronAPI.onDeskConfig(function (list) { renderDock(appsEl, list); }); }
      }
    }

    initDock(document.getElementById('dock'), document.getElementById('mainDockApps'));
    initDock(document.getElementById('lpDock'), document.getElementById('lpDockApps'));
  })();

  /* ---- 小组件窗口：主界面向下滑呼出（与菜单同框无标题无二级），面板内上滑收起 ---- */
  var widgetSheet = document.getElementById('widgetSheet');
  var widgetOpen = false;
  function openWidget() {
    if (widgetOpen || aboutOpen || napOpen || sdOpen || indivOpen || moreOpen || dbOpen || impOpen || drawerOpen) { return; }
    if (document.body.classList.contains('exam') || document.body.classList.contains('locked')) { return; }
    if (wheelOverlayOpen()) { return; }
    widgetOpen = true;
    syncSheetMode();
    renderWidgetCalendar(); /* 每次打开刷新到当天，避免跨天后过期 */
    renderHistCards(); /* 打开时重算一次（天数 / 排序 / 过滤失效） */
    widgetSheet.hidden = false;
    widgetSheet.classList.remove('show');
    void widgetSheet.offsetWidth;
    requestAnimationFrame(function () { widgetSheet.classList.add('show'); });
    setTimeout(function () { widgetSheet.classList.add('show'); }, 60);
  }
  function closeWidget() {
    if (!widgetOpen) { return; }
    widgetOpen = false;
    if (window.__impAutoStop) { window.__impAutoStop(); } /* 停止重要日自动轮播 */
    syncSheetMode();
    widgetSheet.classList.remove('show');
    setTimeout(function () { widgetSheet.hidden = true; }, 450);
  }
  window.__closeWidget = closeWidget;

  /* ---- 左侧绿色抽屉：主界面向右滑呼出（实色 #12281C），面板内向左滑收起 ---- */
  var drawerSheet = document.getElementById('drawerSheet');
  var drawerShade = document.getElementById('drawerShade');
  var drawerOpen = false;
  var drawerHideTimer = 0; /* 收起后延迟 hidden 的计时器：重新打开时先取消，避免被旧计时器藏掉 */
  function openDrawer(fromX) {
    if (drawerOpen || aboutOpen || napOpen || sdOpen || indivOpen || moreOpen || dbOpen || impOpen || widgetOpen) { return; }
    if (document.body.classList.contains('exam') || document.body.classList.contains('locked')) { return; }
    if (wheelOverlayOpen()) { return; }
    if (drawerHideTimer) { clearTimeout(drawerHideTimer); drawerHideTimer = 0; }
    drawerOpen = true;
    syncSheetMode();
    hwDateSel = null;           /* 每次打开默认回到今天 */
    renderHwDates();            /* 刷新顶部日期条 */
    renderHw();                 /* 每次打开刷新日期与作业内容 */
    drawerShade.hidden = false;
    drawerSheet.hidden = false;
    drawerSheet.classList.remove('show');
    /* 手势松开时传入跟随胶囊的位置：让胶囊原地"长大"成整个抽屉
       （位置 + 尺寸同时插值，形状从竖胶囊变成大圆角面板） */
    var morph = null;
    if (typeof fromX === 'number' && isFinite(fromX)) {
      var vw = window.innerWidth, vh = window.innerHeight;
      var pw = PEEK_EL.hw.offsetWidth, ph = PEEK_EL.hw.offsetHeight;
      var L = vw * 0.015, T = vh * 0.025;
      var dw = drawerSheet.offsetWidth, dh = drawerSheet.offsetHeight;
      var right = Math.max(0, Math.min(fromX, vw - L)); /* 胶囊右边缘（限制在屏幕内） */
      if (pw > 0 && ph > 0 && dw > 0 && dh > 0) {
        morph = {
          tx: (right - pw) - L,          /* 抽屉左缘 → 胶囊左缘 */
          ty: (vh - ph) / 2 - T,         /* 抽屉上缘 → 胶囊上缘（胶囊垂直居中） */
          sx: pw / dw,
          sy: ph / dh
        };
      }
    }
    if (morph) {
      drawerSheet.classList.add('morphing');
      drawerSheet.style.transformOrigin = '0 0';
      drawerSheet.style.transition = 'none';
      drawerSheet.style.transform = 'translate3d(' + morph.tx.toFixed(1) + 'px,' + morph.ty.toFixed(1) + 'px,0) scale(' +
        morph.sx.toFixed(4) + ',' + morph.sy.toFixed(4) + ')';
      drawerSheet.style.borderRadius = '999px';
      drawerSheet.style.opacity = '1';
    }
    void drawerSheet.offsetWidth;
    function revealDrawer() {
      if (morph) {
        /* 胶囊矩形 → 整块面板：transform-origin 全程保持 0 0，
           终点用 translate(0,0) scale(1) 代替 none，避免 origin 切换造成跳变 */
        drawerSheet.style.transition =
          'transform 0.45s cubic-bezier(0.4, 0, 0.2, 1), border-radius 0.45s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.2s ease';
        drawerSheet.style.transform = 'translate3d(0,0,0) scale(1,1)';
        drawerSheet.style.borderRadius = ''; /* 999px → 26px 平滑收圆角 */
        drawerSheet.style.opacity = '1';
      }
      drawerShade.classList.add('show'); /* 背景压暗（不模糊） */
      drawerSheet.classList.add('show');
      if (morph) {
        /* 形状完全长大后再让内容淡入，避免被压扁的文字在缩放过程中露馅 */
        setTimeout(function () {
          drawerSheet.classList.remove('morphing');
          setTimeout(function () {
            if (!drawerDrag.on) {
              drawerSheet.style.transition = '';
              drawerSheet.style.transform = '';
              drawerSheet.style.transformOrigin = '';
              drawerSheet.style.borderRadius = '';
              drawerSheet.style.opacity = '';
            }
          }, 280);
        }, 450);
      }
    }
    requestAnimationFrame(revealDrawer);
    setTimeout(revealDrawer, 60); /* 后台标签 rAF 兜底 */
  }
  function closeDrawer() {
    if (!drawerOpen) { return; }
    drawerOpen = false;
    if (drawerFs) { exitDrawerFs(); } /* 全屏中直接关闭：连网页全屏一起退出 */
    syncSheetMode();
    /* 清掉 morph/拖动期间的内联样式，让收起过渡从当前位置平滑滑出 */
    drawerSheet.classList.remove('morphing');
    drawerSheet.style.transition = '';
    drawerSheet.style.transform = '';
    drawerSheet.style.transformOrigin = '';
    drawerSheet.style.borderRadius = '';
    drawerSheet.style.opacity = '';
    drawerShade.classList.remove('show');
    drawerSheet.classList.remove('show');
    /* 等收起动画播完再真正隐藏 */
    drawerHideTimer = setTimeout(function () {
      drawerHideTimer = 0;
      drawerShade.hidden = true;
      drawerSheet.hidden = true;
    }, 450);
  }
  window.__closeDrawer = closeDrawer;

  /* ---- 抽屉全屏：绿板铺满整屏 + 网页全屏（requestFullscreen）；底部快捷栏 =
     关闭 / ↑返回 / 房子（主界面） / 关闭 共 4 个，编辑/下载/取消全屏在绿板右上角；
     右上角“取消全屏”仅容器退全屏，保留浏览器全屏 ---- */
  var drawerFs = false;
  function enterDrawerFs(skipBrowserFs) {
    if (!drawerOpen || drawerFs) { return; }
    drawerFs = true;
    document.body.classList.add('drawer-fs');
    syncSheetMode();
    scheduleHwReflow(0); /* 全屏：作业多了先分栏，分栏仍装不下再分页（不改字号） */
    /* 抽屉展开动画（0.45s）结束后再兜底复算一次；尺寸没变时内部会直接跳过 */
    setTimeout(function () { scheduleHwReflow(0); }, 520);
    if (!skipBrowserFs && document.documentElement.requestFullscreen && !document.fullscreenElement) {
      var p = document.documentElement.requestFullscreen();
      if (p && p.catch) { p.catch(function () {}); }
    }
  }
  function exitDrawerFs(keepBrowserFs) {
    if (!drawerFs) { return; }
    drawerFs = false;
    closeHwMore(); /* 退出全屏时收起右上角「更多」菜单 */
    if (hwEditOpen) { exitHwEdit(); } /* 全屏退出时编辑态一并收回 */
    document.body.classList.remove('drawer-fs');
    syncSheetMode();
    scheduleHwReflow(0); /* 退出全屏：还原单栏，隐藏翻页条 */
    /* keepBrowserFs=true：仅容器回普通抽屉模式，浏览器全屏保持不变 */
    if (!keepBrowserFs && document.fullscreenElement && document.exitFullscreen) {
      var p = document.exitFullscreen();
      if (p && p.catch) { p.catch(function () {}); }
    }
  }
  /* 浏览器全屏被外部退出（Esc/F11）时，抽屉同步回到普通模式 */
  document.addEventListener('fullscreenchange', function () {
    if (drawerFs && !document.fullscreenElement) { exitDrawerFs(); }
    else if (fontMode && !document.fullscreenElement) { closeFontScreen(); } /* Esc/F11 退出浏览器全屏：预览界面同步收起 */
    else { scheduleHwReflow(0); if (fontMode && window.__syncFontUI) { window.__syncFontUI(); } } /* 全屏尺寸变化后重排分栏/分页 */
  });

  /* ---- 个性化「字体大小与间距」：全屏预览界面（左绿=作业预览 / 右黑=考试预览） ---- */
  var fontMode = false;
  function buildFontPreview() {
    /* 左侧作业预览：与展示抽屉同款标题 + 科目组（样例数据，仅用于预览样式） */
    document.getElementById('fsHwTitle').innerHTML =
      '<span class="hw-date">8月28日</span><span class="hw-week">周一</span> 作业：';
    var groups = [
      { name: '八点工作室', lines: ['因为热爱 艺绽光彩 所以永不言败'] },
      { name: '语文', lines: ['田字格1页', '困厄亦寻途，勤学而不怠'] }
    ];
    document.getElementById('fsHwBody').innerHTML = groups.map(function (g) {
      return '<div class="hw-grp"><div class="hw-grp-name">' + esc(g.name) + '：</div>' +
             '<div class="hw-grp-items">' + hwItemsHTML(g.lines) + '</div></div>';
    }).join('');
    /* 右侧考试预览：不画时钟，底部直接写剩余时间 */
    document.getElementById('fsExamRemain').innerHTML = '剩余' + cdReadout(13 * 60 + 14);
  }
  function openFontScreen() {
    if (fontMode) { return; }
    /* 个性化窗口保持打开：fontScreen（z62 纯黑全屏）本就盖住设置面板（z50），
       退出预览后自然回到进入前的界面（如全局页），不再直接落回主界面 */
    if (aboutOpen) { closeAbout(); }
    fontMode = true;
    buildFontPreview();
    document.body.classList.add('font-mode');
    syncSheetMode();
    if (window.__syncFontUI) { window.__syncFontUI(); } /* 按缓存渲染两个滑杆 + 量预览弹窗高度 */
    if (document.documentElement.requestFullscreen && !document.fullscreenElement) {
      var p = document.documentElement.requestFullscreen();
      if (p && p.catch) { p.catch(function () {}); }
    }
  }
  function closeFontScreen() {
    if (!fontMode) { return; }
    fontMode = false;
    document.body.classList.remove('font-mode');
    syncSheetMode();
    if (document.fullscreenElement && document.exitFullscreen) {
      var p = document.exitFullscreen();
      if (p && p.catch) { p.catch(function () {}); }
    }
  }
  document.getElementById('fontSizeRow').addEventListener('click', openFontScreen);

  /* ---- 抽屉作业展示：标题 = X月X日(周X) 作业：；内容取自 badian.hw.v2（按日期分科目存条目，展示行现算） ---- */
  /* 转义后把数字段包 span（转义后无标签，正则不会误伤）；回顾与作业展示共用 */
  function escNum(s) { return esc(s).replace(/\d+/g, '<span class="hw-num">$&</span>'); }
  /* 单科条目 DOM：多条自动编号（序号微软雅黑+绿色），单条不编号（同作业清单 PPT 版式） */
  function hwItemsHTML(lines) {
    return lines.map(function (l, i) {
      var idx = lines.length > 1 ? '<span class="hw-idx">' + (i + 1) + '.</span>' : '';
      return '<div class="hw-item">' + idx + '<span class="hw-it">' + escNum(l) + '</span></div>';
    }).join('');
  }
  /* 展示层行（抽屉 / 全屏）：一条作业一行，行内 = 科目名栏 + 条目栏。
     同一科的续行把科目名隐藏（visibility 保留占位，条目栏对齐不变）；
     被栏/页边界断到栏首的续行由 JS 加 .hw-col-top 把科目名重新显示出来 */
  function hwRowsHTML(groups) {
    return groups.map(function (g) {
      return g.lines.map(function (l, i) {
        var idx = g.lines.length > 1 ? '<span class="hw-idx">' + (i + 1) + '.</span>' : '';
        return '<div class="hw-line' + (i ? '' : ' hw-line-start') + '">' +
               '<div class="hw-grp-name' + (i ? ' hw-name-cont' : '') + '">' + esc(g.name) + '：</div>' +
               '<div class="hw-item">' + idx + '<span class="hw-it">' + escNum(l) + '</span></div>' +
               '</div>';
      }).join('');
    }).join('');
  }
  /* 作业科目固定展示顺序（与录入顺序无关）：语数英物化史政地生，其余（含自定义「其他」科目）一律排最后 */
  var HW_SUBJ_ORDER = ['语文', '数学', '英语', '物理', '化学', '历史', '政治', '地理', '生物'];
  function hwSubjRank(name) {
    var i = HW_SUBJ_ORDER.indexOf(name);
    return i < 0 ? HW_SUBJ_ORDER.length : i; /* 未列出=末尾；同秩保持录入顺序（sort 稳定） */
  }
  /* 作业标题纯文本（供下载用；元素已改为含「周几」胶囊的 HTML，不能直接读 textContent） */
  var hwTitlePlain = '';
  function renderHw() {
    var all = loadHw2();
    var key = hwDateKey();
    /* 展示层回退（仅非编辑态）：当「选中日=今天且今天空白」时退回最近一个有内容的日期（通常即昨天）；
       编辑器内一律显示选中日的真实数据（空就是空），不回退 */
    if (!hwEditOpen && key === todayKey() && !hwDayHas(all[key])) {
      var prev = findPrevHwDay(all, key);
      if (prev) { key = prev; }
    }
    hwShownKey = key;
    var n = dateOfKey(key);
    var datePart = (n.getMonth() + 1) + '月' + n.getDate() + '日';
    var wkPart = '周' + IMP_WEEK_CN[n.getDay()];
    document.getElementById('hwTitle').innerHTML =
      '<span class="hw-date">' + esc(datePart) + '</span>' +
      '<span class="hw-week">' + esc(wkPart) + '</span> 作业：';
    hwTitlePlain = datePart + '(' + wkPart + ') 作业：';
    /* badian.hw.v2 按科目分组展示：科目名（粗宋体）+ 条目列表（照片式作业清单版式） */
    var groups = hwGroupsFor(key);
    var bodyEl = document.getElementById('hwBody');
    if (hwEditOpen) {
      /* 编辑态右栏：沿用科目组版式（一科一个 .hw-grp），供框选胶囊对位 */
      bodyEl.innerHTML = groups.length
        ? groups.map(function (g) {
            return '<div class="hw-grp"><div class="hw-grp-name">' + esc(g.name) + '：</div>' +
                   '<div class="hw-grp-items">' + hwItemsHTML(g.lines) + '</div></div>';
          }).join('')
        : '<div class="hw-empty">暂无作业</div>';
    } else {
      /* 展示态：一条作业一行（.hw-line）；行集模板缓存到 hwRowsInner，供重排时分栏/分页复用 */
      hwRowsInner = groups.length ? hwRowsHTML(groups) : '';
      hwRowsVer = (hwRowsVer || 0) + 1; /* 行集变了：允许重排重新计算 */
      bodyEl.innerHTML = groups.length
        ? '<div class="hw-col" id="hwColA">' + hwRowsInner + '</div>' +
          '<div class="hw-col" id="hwColB"></div>'
        : '<div class="hw-empty">暂无作业</div>';
    }
    /* 供下载的纯文本行（科目名：内容） */
    var plain = [];
    groups.forEach(function (g) {
      g.lines.forEach(function (l) { plain.push(g.name + '：' + l); });
    });
    scheduleHwReflow(0); /* 全屏：作业多了先分栏，分栏仍装不下再分页（不改字号） */
    return plain;
  }
  /* 按科目分组（固定科目顺序），供展示与图片导出共用 */
  function hwGroupsFrom(all, key) {
    var day = (all && all[key]) || {};
    return Object.keys(day).map(function (s) {
      return { name: s, lines: hwNormVal(day[s]).map(hwItemLine).filter(Boolean) };
    }).filter(function (g) { return g.lines.length; })
      .sort(function (a, b) { return hwSubjRank(a.name) - hwSubjRank(b.name); });
  }
  function hwGroupsFor(key) { return hwGroupsFrom(loadHw2(), key); }
  /* 全屏展示版式：不改字号，按「先分栏 → 分栏也装不下再分页」处理过多作业。
     第 1 步：整栏宽单栏，装得下就完事；
     第 2 步：切左右两栏（行粒度=条目粒度，允许一科被栏边界断成半截，断到右栏的首行补回科目名）；
     第 3 步：两栏一页仍装不下 → 底部出现「← n / m →」翻页条，逐页显示。
     非全屏 / 编辑态不做分栏分页，保持单栏可滚动。 */
  var hwRowsInner = '';   /* 展示态行的 HTML 模板：每次重排据此重建，避免行在栏/页间移动后丢失 */
  var hwRowsVer = 0;      /* 行集版本号：内容变了才需要重排 */
  var hwRows = [];        /* 当前展示的全部行节点（顺序即阅读顺序） */
  var hwPlan = [];        /* 分页计划：[{ a:[行下标...], b:[行下标...] }, ...] */
  var hwPageIdx = 0;
  var hwSig = '';         /* 上次重排时的「容器尺寸 + 版式 + 行集版本」签名，没变就不重算 */
  function measureRows(rows) { /* 量行高：h=自身高，m=上间距（栏首行会被 .hw-col-top 压成 0） */
    return rows.map(function (r) {
      var cs = getComputedStyle(r);
      return { h: r.offsetHeight, m: parseFloat(cs.marginTop) || 0 };
    });
  }
  /* 贪心分页：每页先尽量填满 A 栏，再填 B 栏；每栏首行不带上间距（.hw-col-top 会压成 0）。
     单行即超一栏时仍放入，保证推进（不会死循环） */
  function paginateHw(metas, H) {
    var pages = [], i = 0, n = metas.length;
    while (i < n) {
      var page = { a: [], b: [] };
      var colIdx = 0, used = 0, first = true, k = i;
      while (k < n) {
        var cost = first ? metas[k].h : metas[k].h + metas[k].m;
        if (!first && used + cost > H + 2) {
          if (colIdx === 0) { colIdx = 1; used = 0; first = true; continue; } /* A 栏满：转填 B 栏 */
          break;                                                             /* B 栏也满：本页结束 */
        }
        used += cost; first = false;
        (colIdx === 0 ? page.a : page.b).push(k);
        k++;
      }
      pages.push(page);
      i = k;
    }
    return pages;
  }
  function clearHwColTop(rows) {
    rows.forEach(function (r) { r.classList.remove('hw-col-top'); });
  }
  /* 按第 p 页的计划把行铺进 A / B 栏；不属于本页的行移入 holder 暂存 */
  function applyHwPage(p) {
    var body = document.getElementById('hwBody');
    var colA = document.getElementById('hwColA'), colB = document.getElementById('hwColB');
    if (!body || !colA || !colB || !hwPlan.length) { return; }
    if (p < 0) { p = 0; }
    if (p > hwPlan.length - 1) { p = hwPlan.length - 1; }
    hwPageIdx = p;
    var holder = document.createDocumentFragment();
    while (colA.firstChild) { holder.appendChild(colA.firstChild); }
    while (colB.firstChild) { holder.appendChild(colB.firstChild); }
    clearHwColTop(hwRows);
    var plan = hwPlan[p];
    var rowsA = plan.a.map(function (k) { return hwRows[k]; });
    var rowsB = plan.b.map(function (k) { return hwRows[k]; });
    rowsA.forEach(function (r) { colA.appendChild(r); });
    rowsB.forEach(function (r) { colB.appendChild(r); });
    if (rowsA.length) { rowsA[0].classList.add('hw-col-top'); }
    if (rowsB.length) { rowsB[0].classList.add('hw-col-top'); } /* 右栏首行补回科目名 */
    body.classList.toggle('hw-single-col', !rowsB.length);      /* 本页只有左栏：左栏恢复整栏宽 */
  }
  function updateHwPager() {
    var prev = document.getElementById('hwPagePrev');
    var next = document.getElementById('hwPageNext');
    var txt = document.getElementById('hwPageText');
    if (!prev || !next || !txt) { return; }
    txt.textContent = (hwPageIdx + 1) + ' / ' + hwPlan.length;
    prev.classList.toggle('off', hwPageIdx <= 0);
    next.classList.toggle('off', hwPageIdx >= hwPlan.length - 1);
  }
  function gotoHwPage(p) {
    if (p < 0 || p > hwPlan.length - 1 || p === hwPageIdx) { return; }
    applyHwPage(p);
    updateHwPager();
  }
  /* 重排入口：全屏展示态分栏分页；非全屏 / 编辑态 / 空态一律还原单栏。
     判断「装不下」一律用真实滚动高（scrollHeight），不再累加估算，避免边界误判。
     容器尺寸没变（签名一致）就直接跳过：既防止 ResizeObserver 与本函数互相触发，
     也避免把动画中间态反复套用 */
  function hwSizeSig(body, full) {
    var de = document.documentElement;
    return body.clientWidth + 'x' + body.clientHeight + '|' + (full ? 1 : 0) + '|' + (hwRowsVer || 0) +
           '|' + de.style.getPropertyValue('--fsz') + '|' + de.style.getPropertyValue('--lhs'); /* 字号/行距变了也要重排 */
  }
  function reflowHwPages() {
    var body = document.getElementById('hwBody');
    var pager = document.getElementById('hwPager');
    if (!body) { return; }
    var colA = document.getElementById('hwColA'), colB = document.getElementById('hwColB');
    if (!colA || !colB) { /* 编辑态（.hw-grp 版式）或空态（.hw-empty）：无需分栏分页 */
      body.classList.remove('hw-2col', 'hw-single-col');
      if (pager) { pager.hidden = true; }
      hwPlan = []; hwPageIdx = 0; hwRows = []; hwSig = '';
      return;
    }
    var full = drawerFs && !hwEditOpen;
    if (hwSizeSig(body, full) === hwSig) { return; } /* 尺寸/内容都没变：不重排 */
    var keepTop = body.scrollTop;
    /* 依据模板重建单栏结构（此前铺到栏/页里的行会被丢弃，每次重排都从完整行集重算） */
    colA.innerHTML = hwRowsInner;
    colB.innerHTML = '';
    body.classList.remove('hw-2col', 'hw-single-col');
    if (pager) { pager.hidden = true; }
    hwPlan = []; hwPageIdx = 0;
    hwRows = Array.prototype.slice.call(colA.children);
    clearHwColTop(hwRows);
    if (!full || !hwRows.length) {
      body.scrollTop = keepTop;
      hwSig = hwSizeSig(body, full);
      return;
    }
    /* 第 1 步：整栏宽单栏——真实溢出量判断（留 4px 余量吸收亚像素取整） */
    if (body.scrollHeight <= body.clientHeight + 4) {
      body.scrollTop = keepTop;
      hwSig = hwSizeSig(body, full);
      return;
    }
    /* 第 2 步：切两栏（此时 colB 为空，colA 固定占半栏宽，量到的是半栏行高） */
    body.classList.add('hw-2col');
    var metas = measureRows(hwRows);
    var H1 = body.clientHeight;
    var plan = paginateHw(metas, H1);
    if (plan.length > 1) {
      /* 第 3 步：两栏一页也装不下 → 亮出翻页条（成为 flex 项，占掉的高度要重新扣） */
      if (pager) { pager.hidden = false; }
      var H2 = body.clientHeight;
      if (H2 !== H1) { plan = paginateHw(metas, H2); }
    }
    hwPlan = plan;
    applyHwPage(0);
    if (pager) { pager.hidden = plan.length <= 1; }
    updateHwPager();
    body.scrollTop = keepTop;
    hwSig = hwSizeSig(body, full); /* 用最终状态（翻页条显隐已定）记签名 */
  }
  /* 尺寸稳定后才重排：连续两帧量到的尺寸一致才开算（最多等 40 帧 ≈ 0.67s，
     覆盖抽屉 0.45s 动画；期间尺寸仍在变就继续等，不拿中间态尺寸误判） */
  function reflowHwWhenStable(round) {
    var body = document.getElementById('hwBody');
    if (!body) { return; }
    var w = body.clientWidth, h = body.clientHeight;
    requestAnimationFrame(function () {
      var b = document.getElementById('hwBody');
      if (!b) { return; }
      if (b.clientWidth === w && b.clientHeight === h) { reflowHwPages(); return; }
      if (round < 40) { reflowHwWhenStable(round + 1); } else { reflowHwPages(); }
    });
  }
  var hwReflowTimer = 0;
  function scheduleHwReflow(delay) { /* 去抖：连续触发合并成一次 */
    clearTimeout(hwReflowTimer);
    hwReflowTimer = setTimeout(function () {
      hwReflowTimer = 0;
      reflowHwWhenStable(0);
    }, delay == null ? 120 : delay);
  }
  /* 容器尺寸变化（动画、窗口缩放、翻页条显隐）后自动复算；签名一致时内部会直接跳过 */
  if (window.ResizeObserver) {
    new ResizeObserver(function () { scheduleHwReflow(140); })
      .observe(document.getElementById('hwBody'));
  }
  window.addEventListener('resize', function () { scheduleHwReflow(140); });
  /* 导出作业图片：把指定日期的作业绘制成一张 PNG（宽固定 1920，高按内容自适应，上限 8192）
     opts.key 指定日期（自动保存传今天的 key）；opts.auto 自动保存（无内容时静默跳过） */
  function hwExportPng(opts) {
    opts = opts || {};
    var key = opts.key, title = opts.title;
    if (!key) {
      renderHw(); /* 手动下载：刷新 hwShownKey / 标题 */
      key = hwShownKey || todayKey();
      title = hwTitlePlain;
    }
    var groups = hwGroupsFor(key);
    if (!groups.length) {
      if (!opts.auto) { showSnack('下载作业，暂无作业内容', { pos: 'left' }); }
      return;
    }
    var W = 1920, PAD = 110, MAXH = 8192, GAP = 46;
    var cv = document.createElement('canvas');
    var ctx = cv.getContext('2d');
    /* 字号/行高按 scale 缩放：内容超高（>MAXH）时整体缩小，保证全塞进一张图 */
    function mkFonts(sc) {
      return {
        title: 'bold ' + Math.round(74 * sc) + 'px "SimHei","黑体","Microsoft YaHei",sans-serif',
        name: 'bold ' + Math.round(58 * sc) + 'px "SimSun","宋体",serif',
        item: Math.round(52 * sc) + 'px "Times New Roman","SimSun","宋体",serif',
        idx: 'bold ' + Math.round(46 * sc) + 'px "Microsoft YaHei","微软雅黑",sans-serif',
        lhItem: Math.round(84 * sc), lhName: Math.round(78 * sc),
        gap: Math.round(GAP * sc), headGap: Math.round(24 * sc)
      };
    }
    /* 单条作业：序号绿色加粗、正文白色；超宽逐字自动换行。draw=false 仅量高度 */
    function eachLine(F, prefix, text, maxW, draw, x, y) {
      var chars = (prefix + text).split(''), pl = prefix.length;
      var cx = 0, cy = y, lines = 1;
      for (var i = 0; i < chars.length; i++) {
        var isIdx = i < pl;
        ctx.font = isIdx ? F.idx : F.item;
        var w = ctx.measureText(chars[i]).width;
        if (cx + w > maxW && cx > 0) { cy += F.lhItem; cx = 0; lines++; }
        if (draw) { ctx.fillStyle = isIdx ? '#2C9678' : '#FFFFFF'; ctx.fillText(chars[i], x + cx, cy); }
        cx += w;
      }
      return lines * F.lhItem;
    }
    function measure(sc) {
      var F = mkFonts(sc), total = PAD + F.lhName + F.headGap;
      groups.forEach(function (g) {
        ctx.font = F.name;
        var nameW = ctx.measureText(g.name + '：').width;
        var maxW = W - PAD - (PAD + nameW + 26), h = 0;
        g.lines.forEach(function (l, i) {
          h += eachLine(F, g.lines.length > 1 ? (i + 1) + '. ' : '', l, maxW, false, 0, 0);
        });
        total += Math.max(F.lhName, h) + F.gap;
      });
      return total + PAD;
    }
    var scale = 1, totalH = measure(1), guard = 0;
    while (totalH > MAXH && scale > 0.45 && guard++ < 12) {
      scale = Math.max(0.45, scale * (MAXH / totalH) * 0.97);
      totalH = measure(scale);
    }
    var H = Math.min(Math.max(Math.round(totalH), 320), MAXH);
    cv.width = W; cv.height = H;
    ctx = cv.getContext('2d');
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#12281C'; ctx.fillRect(0, 0, W, H);
    var F = mkFonts(scale);
    ctx.font = F.title; ctx.fillStyle = '#FFFFFF';
    ctx.fillText(title || '作业：', PAD, PAD);
    var y = PAD + F.lhName + F.headGap;
    groups.forEach(function (g) {
      ctx.font = F.name;
      var nameW = ctx.measureText(g.name + '：').width;
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(g.name + '：', PAD, y);
      var maxW = W - PAD - (PAD + nameW + 26), iy = y;
      g.lines.forEach(function (l, i) {
        iy += eachLine(F, g.lines.length > 1 ? (i + 1) + '. ' : '', l, maxW, true, PAD + nameW + 26, iy);
      });
      y += Math.max(F.lhName, iy - y) + F.gap;
    });
    var d = dateOfKey(key);
    var fname = '作业-' + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '.png';
    saveHwPng({
      dataUrl: cv.toDataURL('image/png'), name: fname,
      auto: !!opts.auto, quick: !!opts.quick, dir: opts.targetDir || '',
    });
  }

  /* 保存作业图片：优先写入「默认图片保存位置」。
     目录丢失 / 无法写入时弹「另存为（左）+ 重试（右，主按钮）」二选一，不再只丢一条提示 */
  var hseWrap = document.getElementById('hwSaveErr');
  var hseText = document.getElementById('hseText');
  var hseRetryBtn = document.getElementById('hseRetry');
  var hseSaveAsBtn = document.getElementById('hseSaveAs');
  var hseRetryFn = null;
  var hseSaveAsFn = null;
  var hseTimer = 0;
  function hseOpen(text, onRetry, onSaveAs) {
    if (!hseWrap) { return; }
    hseRetryFn = onRetry; hseSaveAsFn = onSaveAs;
    if (hseText) { hseText.textContent = text; }
    clearTimeout(hseTimer);
    hseWrap.hidden = false;
    hseWrap.classList.remove('show');
    void hseWrap.offsetWidth;
    requestAnimationFrame(function () { hseWrap.classList.add('show'); });
    setTimeout(function () { hseWrap.classList.add('show'); }, 60);
  }
  function hseClose() {
    if (!hseWrap || hseWrap.hidden) { return; }
    hseRetryFn = hseSaveAsFn = null;
    hseWrap.classList.remove('show');
    clearTimeout(hseTimer);
    hseTimer = setTimeout(function () { hseWrap.hidden = true; }, 260);
  }
  if (hseWrap) {
    hseRetryBtn.addEventListener('click', function () { var f = hseRetryFn; hseClose(); if (f) { f(); } });
    hseSaveAsBtn.addEventListener('click', function () { var f = hseSaveAsFn; hseClose(); if (f) { f(); } });
    hseWrap.addEventListener('click', function (e) { if (e.target === hseWrap) { hseClose(); } });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !hseWrap.hidden) { hseClose(); }
    });
  }

  function saveHwPng(p) {
    var api = window.electronAPI;
    /* 另存为：主进程弹系统保存对话框并落盘，成功/取消/失败都能区分（成功也放成功音） */
    function saveAs() {
      if (!api || !api.hwSaveImageAs) {
        var a = document.createElement('a');
        a.href = p.dataUrl; a.download = p.name;
        document.body.appendChild(a); a.click(); a.remove();
        return;
      }
      api.hwSaveImageAs({ dataUrl: p.dataUrl, name: p.name }).then(function (r) {
        if (r && r.ok && r.canceled) { return; } /* 用户在系统对话框里取消：不提示、不响 */
        if (r && r.ok) {
          playTip('accomplished07');
          showToast('保存成功', '已另存到 ' + r.path);
          return;
        }
        playTip('failed03');
        showToast('保存失败', '另存到所选位置失败，请重试');
      }, function () {
        playTip('failed03');
        showToast('保存失败', '另存为失败，请重试');
      });
    }
    function attempt() {
      api.hwSaveImage({ dataUrl: p.dataUrl, name: p.name, dir: p.dir || '' }).then(function (r) {
        if (r && r.ok) {
          playTip('accomplished07');
          showToast(p.quick ? '已快速保存' : (p.auto ? '作业已自动保存' : '保存成功'), '已保存到 ' + r.path);
          return;
        }
        playTip('failed03');
        if (p.quick) { showToast('快速保存失败', '外接存储可能已拔出，未能写入'); return; }
        if (p.auto) { showToast('自动保存失败', '默认图片保存位置不可用，请重新选择'); }
        var why = (r && r.reason === 'missing')
          ? '默认图片保存位置不存在' + (r.dir ? '：' + r.dir : '')
          : '无法写入默认图片保存位置' + (r && r.dir ? '：' + r.dir : '');
        hseOpen(why + '。可重试，或另存到其他文件夹。', attempt, saveAs);
      }, function () {
        playTip('failed03');
        if (p.quick) { showToast('快速保存失败', '外接存储写入失败'); return; }
        if (p.auto) { showToast('自动保存失败', '作业图片写入失败，请重试'); }
        hseOpen('作业图片写入失败。可重试，或另存到其他文件夹。', attempt, saveAs);
      });
    }
    if (!api || !api.hwSaveImage) { saveAs(); return; }
    attempt();
  }

  function downloadHw() { hwExportPng(); }
  document.getElementById('hwFsBtn').addEventListener('click', function () {
    /* 普通模式=进入全屏；全屏模式=仅容器退全屏（浏览器全屏保持不变） */
    if (drawerFs) { exitDrawerFs(true); } else { enterDrawerFs(); }
  });
  /* 选择科目页专属：双击右侧作业预览 → 退出编辑，直接看全屏作业展示 */
  var hwPreviewWrap = document.querySelector('#drawerSheet .hw-wrap');
  if (hwPreviewWrap) {
    hwPreviewWrap.addEventListener('dblclick', function (e) {
      if (!hwEditOpen || hwStep !== 1) { return; }
      e.preventDefault();
      exitHwEdit();
      if (!drawerFs) { enterDrawerFs(true); }
    });
  }
  document.getElementById('hwDlBtn').addEventListener('click', downloadHw);
  document.getElementById('hwEditBtn').addEventListener('click', enterHwEdit);
  /* Dock 切换期间切到「只淡入淡出」：去掉滑动/缩放/过场动画，减少等待感 */
  var dockSwitchTimer = 0;
  function beginDockSwitch() {
    document.body.classList.add('dock-switch');
    clearTimeout(dockSwitchTimer);
    dockSwitchTimer = setTimeout(function () {
      document.body.classList.remove('dock-switch');
    }, 700);
  }
  /* 桌面 Dock / 托盘动作前，先把所有设置层收干净。
     否则 openDrawer() 会被 aboutOpen/napOpen/indivOpen 等守卫拦下，点击看起来“没反应”。 */
  function dismissSheetsForDock(keepAbout) {
    if (!examPanel.hidden) { closeExamPanel(); }
    if (window.__closeAwTp) { window.__closeAwTp(); }
    if (dbOpen) { closeDb(); }
    if (impOpen) { closeImp(false); }
    if (awOpen) { closeAutoShow(); }
    if (planOpen) { closePlan(); }
    if (sdOpen) { closeSd(); }
    if (widgetOpen) { closeWidget(); }
    if (moreOpen) { closeMore(); }
    if (napOpen) { closeNap(); }
    if (indivOpen) { closeIndiv(); }
    if (fontMode) { closeFontScreen(); }
    if (!keepAbout && aboutOpen) { closeAbout(); }
    /* closeXxx 都带 0.45s 收起动画；Dock 是即时切换入口，这里立即落下 hidden，
       否则设置层虽然逻辑上关了，视觉/层级还会压住刚打开的作业编辑 0.5 秒。 */
    ['indivWrap', 'napWrap', 'moreWrap', 'planWrap', 'sdWrap', 'awWrap', 'widgetSheet', 'dbWrap', 'impWrap'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) { el.classList.remove('show'); el.hidden = true; }
    });
    ['dbShade', 'impShade'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) { el.classList.remove('show'); el.hidden = true; }
    });
    if (!keepAbout) {
      var ab = document.getElementById('aboutSheet');
      if (ab) { ab.classList.remove('show'); ab.hidden = true; }
    }
    if (examPanel) { examPanel.classList.remove('show'); examPanel.hidden = true; }
  }
  /* 托盘菜单「编辑作业」：主进程发来 tray-action=edit 时进入编辑态（enterHwEdit 已做防重复）；
     桌面层小窗「作业」按钮：tray-action=hwfs 时打开抽屉并直接进入全屏展示作业 */
  if (window.electronAPI && window.electronAPI.onTrayAction) {
    window.electronAPI.onTrayAction(function (action) {
      beginDockSwitch(); /* Dock 切换只走基础渐变 */
      /* Dock 是全局入口：无论当前停在哪个设置页，都要能直接切过去 */
      if (action === 'edit') { dismissSheetsForDock(); enterHwEdit(true); }
      if (action === 'hwfs') { dismissSheetsForDock(); openDrawer(); enterDrawerFs(true); }
      /* 桌面 Dock「时钟」：退回时钟主界面——先收作业全屏/编辑态，再收起作业抽屉 */
      if (action === 'clock') { dismissSheetsForDock(); exitDrawerFs(false); if (drawerOpen) { closeDrawer(); } }
      /* 桌面 Dock「多任务」：唤出启动台（上滑菜单） */
      if (action === 'launchpad') {
        if (drawerOpen) { closeDrawer(); }
        dismissSheetsForDock(true); /* 保留 existing 启动台；其它设置层全部收起 */
        openAbout();
      }
    });
  }
  /* 全屏展示翻页条：左右切换（到头不循环，箭头置灰） */
  document.getElementById('hwPagePrev').addEventListener('click', function () { gotoHwPage(hwPageIdx - 1); });
  document.getElementById('hwPageNext').addEventListener('click', function () { gotoHwPage(hwPageIdx + 1); });

  /* ---- 编辑作业：编辑按钮 / H 键进入 → 网页+绿板全屏，左半编辑（步骤1 选择科目）
     右半展示；科目鼠标点选或数字键 1-0 快选（下一步待实现） ---- */
  var hwEditOpen = false;
  /* 编辑作业进行中：刷新/关闭页面时弹出浏览器原生「离开此网站？」确认，挽留一次 */
  window.addEventListener('beforeunload', function (e) {
    if (!hwEditOpen) { return; }
    e.preventDefault();
    e.returnValue = ''; /* 旧内核兜底：置空字符串同样触发确认 */
  });
  var hwStep = 1;      /* 1=选择科目 2=选择方式 3/4=详情 */
  var hwSelSubj = '';
  var hwSelType = '';
  var hwFixNum = null; /* 改正：错一练几（0=只改正不练习） */
  var hwNote = '';      /* 当前条目备注（写入时附在作业后括号内） */
  var hwNoteMode = false;/* 是否处于备注输入子状态 */
  var hwQuickMode = false;/* 备注里的「快捷」子状态：文本框只读，小键盘全部搬出 */
  var hwQuickBusy = false;/* 快捷/收回动画播放中：暂不接受键位 */
  var hwQuickOrigin = null;/* 快捷态动画的起点/终点：Ctrl 键中心（屏幕坐标） */
  var hwQuickTags = [];   /* 快捷态词组（白框胶囊），按输入顺序存放，同一词只允许出现一次 */
  var hwQuickFocus = -1;  /* 焦点胶囊索引（-1=无）：左右键/点击切换，退格删焦点词 */
  var hwNoteOrig = '';    /* 进备注态时的原备注文本：实时同步预览后，取消时用它还原 */
  var HW_QTAGS = ['自批改', '自愿', '周作业', '检查', '不收', '发群']; /* 快捷词组表 */
  var hwSwapBusy = false;
  var hwNavSrc = null; /* 触发本次换步的键帽：用于「键帽放大成下一页」的轻量过场 */
  var hwNavOrigin = {}; /* 第 N 步是从哪个键帽进去的（rect）：返回时缩回原来的键，而不是返回键 */
  function enterHwEdit(fast) {
    if (hwEditOpen) { return; }
    if (!drawerOpen) { openDrawer(); }
    closeHwMore(); /* 进入编辑态时收起右上角「更多」菜单（编辑态不显示该按钮条） */
    hwEditOpen = true;
    document.body.classList.add('hw-edit');
    if (!drawerFs) { enterDrawerFs(fast === true); }
    hwStep = 1; hwSelSubj = ''; hwSelType = ''; hwFixNum = null;
    hwNote = ''; hwNoteMode = false; hwPending = []; hwSelItem = null;
    hwQuickMode = false;
    hwSubjSel = -1; hwEditTarget = null; hwBackToReview = false;
    hwMoreSnap = null;
    document.getElementById('hwInput').value = '';
    document.getElementById('hwPgA').value = '';
    document.getElementById('hwPgB').value = '';
    document.getElementById('hwPgTitle').value = '';
    hwPgMode = 'pg';
    hwPaperMode = loadPaperMode(); /* 量词模式按科目记忆：此处科目未选，落到默认智能 */
    document.getElementById('hwInputT').value = '';
    document.getElementById('hwInputC').value = '';
    applyStepLabels(1);
    applyStepMeta();
    renderHwDates(); /* 编辑器内的应急日期条 */
    renderHw(); /* 右侧回到整科预览 */
    syncNumLock();
    syncSheetMode();
  }
  function exitHwEdit() {
    if (!hwEditOpen) { return; }
    if (hwWipeOpen) { closeWipeConfirm(); } /* 退出编辑时收起清空确认 */
    if (hwResetOpen) { closeResetConfirm(); } /* 退出编辑时收起重置确认 */
    if (hwDateAskOpen) { closeDateAsk(); } /* 退出编辑时收起日期确认 */
    hwEditOpen = false;
    hwStep = 1;
    hwPend = null; /* 退出编辑：残留的按键现场作废 */
    hwBackToReview = false; /* 退出编辑=丢弃本次录入，清掉回顾回跳标志 */
    hwMoreSnap = null;
    applyStepLabels(1);
    applyStepMeta();
    document.body.classList.remove('hw-edit');
    syncSheetMode();
    renderHw(); /* 右栏由编辑版式切回展示版式（行式，支持全屏分栏） */
    /* 右栏从半屏滑回整屏（0.45s）：等动画结束再按最终宽度复算分栏/分页 */
    if (drawerFs) {
      setTimeout(function () { scheduleHwReflow(0); }, 480);
    }
  }
  /* 作业编辑是否有未保存数据：已「再加」暂存 / 已写备注 / 详情或回顾步有内容 */
  function hwHasUnsaved() {
    if (hwPending.length || hwNote) { return true; }
    if (hwStep < 3) { return false; }
    return isReviewStep() ? !!currentReviewLine() : step3HasContent();
  }
  /* 左下角退出确认弹窗 */
  var hwQuitOpen = false, hwQuitCb = null, hwQuitBypass = false;
  function askHwQuit(onYes) {
    if (hwQuitOpen) { return; }
    hwQuitOpen = true; hwQuitCb = onYes;
    var box = document.getElementById('hwQuitConfirm');
    box.hidden = false;
    requestAnimationFrame(function () { box.classList.add('show'); });
  }
  function closeHwQuit() {
    var box = document.getElementById('hwQuitConfirm');
    box.classList.remove('show');
    hwQuitOpen = false; hwQuitCb = null;
    setTimeout(function () { box.hidden = true; }, 450);
  }
  /* 快捷按钮守卫：有未保存数据时先弹确认；确认后带旁路标志重新触发原点击 */
  function interceptHwQuit(el) {
    if (hwEditOpen && !hwQuitBypass && hwHasUnsaved()) {
      askHwQuit(function () {
        hwQuitBypass = true;
        el.click();
        hwQuitBypass = false;
      });
      return true;
    }
    return false;
  }
  document.getElementById('hwQcStay').addEventListener('click', closeHwQuit);
  document.getElementById('hwQcOk').addEventListener('click', function () {
    var cb = hwQuitCb;
    closeHwQuit();
    if (cb) { cb(); }
  });
  document.addEventListener('keydown', function (e) {
    if (hwQuitOpen && e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation(); /* Esc=不退出，并拦下其他 Esc 处理 */
      closeHwQuit();
    }
  }, true);
  /* NumLock 状态跟踪：页面加载时无法直接查询，默认视为开启（桌面常态），由按键事件校正。
     注意：按下 NumLock 键本身的 keydown 里，getModifierState('NumLock') 返回的是「切换前」的旧值，
     直接用它会慢一拍（锁着不显示、再按一下才显示）。所以对这个键直接手动翻转，其余按键仍用
     getModifierState 作为漂移校正。 */
  var numLockOn = true;
  function syncNumLock() {
    var el = document.getElementById('npTop');
    if (el) { el.classList.toggle('on', numLockOn); }
  }
  function trackNumLock(e) {
    if (e.repeat) { return; } /* 长按 NumLock 会连发 keydown，避免被连续翻转 */
    if (e.code === 'NumLock' || e.key === 'NumLock') {
      numLockOn = !numLockOn; /* 该键 keydown 时 modifier 状态尚未更新，手动翻转才准 */
      syncNumLock();
      return;
    }
    if (e.getModifierState) {
      var v = e.getModifierState('NumLock');
      if (v !== numLockOn) { numLockOn = v; syncNumLock(); }
    }
  }
  document.addEventListener('keydown', trackNumLock, true);
  /* ---- 步骤定义：1=选择科目 → 2=选择方式 → 3/4=详情。
     详情步键位：+（Enter 上方，1宽×2高）=返回（所有科目/类型统一）；
     Enter=下一步；改正第1步为 0~9 数字键帽（0=只改正不练习；改正次数不可能是小数/超过9） ---- */
  var NP_STEPS = {
    1: {
      '7': { act: 'subj', name: '历史' }, '8': { act: 'subj', name: '生物' }, '9': { act: 'subj', name: '地理' },
      '4': { act: 'subj', name: '物理', b: 1 }, '5': { act: 'subj', name: '化学', b: 1 }, '6': { act: 'subj', name: '政治' },
      '1': { act: 'subj', name: '语文', b: 1 }, '2': { act: 'subj', name: '数学', b: 1 }, '3': { act: 'subj', name: '英语', b: 1 },
      '0': { act: 'subj', name: '其他' }
    },
    2: {
      '7': { act: 'editLine', name: '修改', b: 1 },  /* 作用于右侧预览框选的那一条 */
      '8': { act: 'delLine', name: '删除', b: 1 },
      '9': { act: 'wipe', name: '清空', b: 1 }, /* 两段式：首点弹确认，弹窗开着再点=清空本科目全部 */
      '4': { act: 'type', name: '背诵' }, '5': { act: 'type', name: '改正' }, '6': { off: true },
      '1': { act: 'type', name: '卷纸', b: 1 }, '2': { act: 'type', name: '练习册', b: 1 }, '3': { act: 'type', name: '作业本', b: 1 },
      '0': { act: 'type', name: '其他' },
      '.': { act: 'back', name: '上一项', legend: '.' }
    }
  };
  /* 详情步的 返回/下一步 改用上下箭头（其他步骤仍用左右箭头）：
     返回=向上箭头；下一步=同一图标旋转 180° 的向下箭头。 */
  var HW_PLUS_BACK = { act: 'back', name: '返回', legend: '+', ico: 'img/icon/svg/ic_public_arrow_up_0.svg' };  /* 功能=返回，本义=加号：所有详情步统一 */
  var HW_DONE = { act: 'done', name: '下一步', legend: 'Enter', ico: 'img/icon/svg/ic_public_arrow_up_0.svg', icoFlip: true }; /* 功能=下一步，本义=Enter */
  function fixNumDef(n) { return { act: 'num', name: String(n), hd: 1 }; }
  function stepDefs(step) {
    if (step === 2 && hwSelSubj === '其他') {
      /* 科目「其他」：条目自由命名，一律归「其他」管理。
         第2步=条目管理页：右侧预览已有条目，↑↓ 框选；删除用退格键（数字键在此可能被占用）；
         0=添加（进「名称/内容」双框），1-6 灰置不用 */
      return {
        '7': { act: 'editLine', name: '修改', b: 1 },
        '8': { act: 'delLine', name: '删除', b: 1 },
        '9': { act: 'wipe', name: '清空', b: 1 },
        '4': { off: true }, '5': { off: true }, '6': { off: true },
        '1': { off: true }, '2': { off: true }, '3': { off: true },
        '0': { act: 'otherAdd', name: '添加' },
        '.': { act: 'back', name: '上一项', legend: '.' }
      };
    }
    if (step === 3 && hwSelType === '改正') {
      return {
        '7': fixNumDef(7), '8': fixNumDef(8), '9': fixNumDef(9),
        '4': fixNumDef(4), '5': fixNumDef(5), '6': fixNumDef(6),
        '1': fixNumDef(1), '2': fixNumDef(2), '3': fixNumDef(3),
        '0': fixNumDef(0), /* 0=只改正不练习；改正次数不可能是小数，小数点键帽不出现 */
        '+': HW_PLUS_BACK, 'Enter': HW_DONE
      };
    }
    if (step === 5 || (step === 4 && hwSelType !== '改正')) {
      if (hwQuickMode) {
        /* 备注「快捷」态：文本框转无边框展示（文字+白框胶囊词组）。
           1=自愿 2=周作业 3=检查 4=不收 5=发群 0=自批改：同词只出现一次，
           重复按=移到末尾；+=退格（先删焦点胶囊词组，再删文本字符）；6 备用；
           7/8/9 不出现；快捷键(=Ctrl)此时滑到「上一步」的位置，代表 Ctrl 的反向；
           Enter=下一步（保存备注返回顾） */
        return {
          '4': { act: 'quickTag', name: '不收', legend: '4' },
          '5': { act: 'quickTag', name: '发群', legend: '5' },
          '6': { name: '', legend: '6' },
          '1': { act: 'quickTag', name: '自愿', legend: '1' },
          '2': { act: 'quickTag', name: '周作业', legend: '2' },
          '3': { act: 'quickTag', name: '检查', legend: '3' },
          '0': { act: 'quickTag', name: '自批改', legend: '0' },
          'Ctrl': { act: 'quickBack', name: '上一步', legend: '.' },
          '+': { act: 'quickDel', name: '退格', legend: '+' },
          'Enter': { act: 'noteOk', name: '下一步', legend: 'Enter' }
        };
      }
      if (hwNoteMode) {
        /* 备注输入态：+=取消（放弃返回顾）；Ctrl=快捷（下一步左侧第1列）；Enter=下一步（确认备注返回顾） */
        return {
          '+': { act: 'noteCancel', name: '取消', legend: '+' },
          'Ctrl': { act: 'quick', name: '快捷', legend: 'CTRL' },
          'Enter': { act: 'noteOk', name: '下一步', legend: 'Enter' }
        };
      }
      /* 回顾步：0=备注（作用于选中胶囊）；+=修改（回选中项的详情）；.=再加；Enter=完成 */
      return {
        '0': { act: 'revNote', name: '备注', legend: '0' }, /* 与其余键帽一致：灰字标注键盘本义（小键盘 0） */
        '+': { act: 'revPrev', name: '修改', legend: '+' },
        '.': { act: 'revMore', name: '再加', legend: '.' },
        'Enter': { act: 'revDone', name: '完成', legend: 'Enter' }
      };
    }
    if (step >= 3) { /* 文本详情步（改正来源步）：仅 返回/下一步 */
      return { '+': HW_PLUS_BACK, 'Enter': HW_DONE };
    }
    return NP_STEPS[step] || {};
  }
  /* 操作键帽改用 icon 文件夹里的 SVG 图标（科目名 / 作业方式名仍保留文字）。
     「上一步/返回/上一项」= 左箭头，「下一步」= 右箭头，「完成」= 对号，
     「再加/添加」= 加号，「取消」= ×，「修改」= 铅笔，「删除」= 垃圾桶，
     「清空」= 扫除，「重置」= 重置箭头，「备注」= 便签，「退格」= 键盘删除。 */
  var HW_KEY_ICON = {
    '上一项': 'img/icon/svg/ic_public_arrow_left.svg',
    '上一步': 'img/icon/svg/ic_public_arrow_left.svg',
    '返回': 'img/icon/svg/ic_public_arrow_left.svg',
    '下一步': 'img/icon/svg/ic_public_arrow_right.svg',
    '完成': 'img/icon/svg/ic_public_ok.svg',
    '取消': 'img/icon/svg/ic_public_cancel.svg',
    '修改': 'img/icon/svg/ic_public_edit.svg',
    '删除': 'img/icon/svg/ic_public_delete.svg',
    '清空': 'img/icon/svg/ic_public_clean.svg',
    '重置': 'img/icon/svg/ic_public_reset.svg',
    '再加': 'img/icon/svg/ic_public_add.svg',
    '添加': 'img/icon/svg/ic_public_add.svg',
    '备注': 'img/icon/svg/ic_public_notes.svg',
    '快捷': 'img/icon/svg/ic_public_quickstart.svg',
    '退格': 'img/icon/svg/ic_celiakeyboard_delete.svg'
  };
  function applyKeyLabel(btn, def) {
    if (!def) { btn.hidden = true; btn.classList.remove('on'); btn.classList.remove('np-ghost'); return; } /* 本步不用的键直接隐藏 */
    btn.hidden = false;
    btn.classList.toggle('np-ghost', !!def.ghost); /* 空白占位键帽：自下而上渐隐 */
    var nameEl = btn.querySelector('.np-name');
    nameEl.textContent = def.name || '';
    nameEl.classList.toggle('np-sm', (def.name || '').length >= 3); /* 三字缩小防出格 */
    nameEl.classList.toggle('np-reg', !def.b); /* 粗体仅限主科/主要方式 */
    /* 操作键：文字换成 SVG 图标；科目 / 方式 / 改正数字仍显示文字。
       def.ico 优先（详情步的上下箭头），否则按操作名取默认图标。 */
    var iconSrc = def.ico || HW_KEY_ICON[def.name];
    var icoEl = btn.querySelector('.np-ico');
    if (iconSrc) {
      if (!icoEl) {
        icoEl = document.createElement('img');
        icoEl.className = 'np-ico';
        icoEl.alt = '';
        icoEl.draggable = false;
        btn.insertBefore(icoEl, nameEl);
      }
      icoEl.src = iconSrc;
      icoEl.classList.toggle('np-ico-ud', !!def.ico); /* 上下箭头图标更宽，单独放大 */
      icoEl.classList.toggle('np-ico-flip', !!def.icoFlip);
      icoEl.hidden = false;
      nameEl.hidden = true;
      btn.title = def.name;
      btn.setAttribute('aria-label', def.name);
    } else {
      if (icoEl) { icoEl.hidden = true; }
      nameEl.hidden = false;
      btn.removeAttribute('title');
      btn.removeAttribute('aria-label');
    }
    var digitEl = btn.querySelector('.np-digit');
    if (!btn.dataset.leg) { btn.dataset.leg = digitEl.textContent; } /* 记住键帽在键盘上的本义 */
    digitEl.textContent = def.legend !== undefined ? def.legend : btn.dataset.leg;
    digitEl.classList.toggle('np-hide', !!def.hd); /* 数字输入步用大名字替代小数字 */
    btn.classList.toggle('np-off', !!def.off);
    btn.classList.remove('on');
  }
  function applyStepLabels(step) {
    var defs = stepDefs(step);
    /* 从回顾「再加」回到选择方式：右下角 . 键改成「取消」（放弃继续添加，回回顾） */
    if (step === 2 && hwBackToReview) {
      defs['.'] = { act: 'back', name: '取消', legend: '.' };
    }
    var btns = document.querySelectorAll('#subjGrid .np-key');
    for (var i = 0; i < btns.length; i++) {
      applyKeyLabel(btns[i], defs[btns[i].getAttribute('data-digit')] || null);
    }
    document.getElementById('subjGrid').classList.toggle('np-4col', step >= 3);
    document.getElementById('subjGrid').classList.toggle('np-quick', !!hwQuickMode); /* 快捷态专用排布 */
    document.getElementById('hwNoteZone').classList.toggle('qn-drop', !!hwQuickMode); /* 文本块随键帽下沉一格 */
  }
  /* 详情步的标题/提示/文本框 */
  var HW_PROMPTS = { '卷纸': '输入卷号或标题', '练习册': '输入页码范围', '作业本': '写在作业本上的内容', '背诵': '背诵的内容', '其他': '输入内容' };
  function updateFixPrompt() {
    var p = document.getElementById('hwPrompt');
    p.textContent = '输入错一练几' + (hwFixNum != null
      ? '（已选：' + (hwFixNum === 0 ? '只改正不练习' : hwFixNum) + '）' : '');
  }
  /* 回顾步：改正的第 5 步 / 其余类型的第 4 步。只读展示，输入值保留（返回可改） */
  function isReviewStep() { return hwStep === 5 || (hwStep === 4 && hwSelType !== '改正'); }
  /* 回顾第 2 行的规范化文案（用户 2026-10-11 定稿，卷纸与改正共用 formatPaper）：
     卷纸= 纯数字→「N号卷纸」，文本→「卷纸…」，留空→「1张卷纸」
     练习册=「练习册pA～pB」；作业本=「…在作业本」；背诵=「背诵…」
     改正=「{来源}{错1练N|只改正}」，如「12号卷纸错1练3」
     2.3 卷纸量词模式（pm 字段）：张→「N张卷纸」、套→「N套卷纸」（留空=1张/1套），
     号=卷号标题（规则同智能、不允许留空） */
  function formatPaper(v) { return /^\d+$/.test(v) ? v + '号卷纸' : '卷纸' + v; }
  /* 当前输入框各分区块变量 → 规范化文本行（与落库后的 entryLine 同一套规则） */
  function currentEntry() {
    return {
      type: hwSelType, fixNum: hwFixNum, note: hwNote || '', pm: hwPaperMode,
      v: document.getElementById('hwInput').value.trim(),
      a: document.getElementById('hwPgA').value.trim(),
      b: document.getElementById('hwPgB').value.trim(),
      pt: document.getElementById('hwPgTitle').value.trim(),
      t: document.getElementById('hwInputT').value.trim(),
      c: document.getElementById('hwInputC').value.trim()
    };
  }
  function buildReviewLine() { return entryLine(currentEntry()); }
  /* 当前条目完整行（规范化内容 + 备注括号）；备注仅作用于当前正在录的这条 */
  function currentReviewLine() {
    var line = buildReviewLine();
    return (line && hwNote) ? line + '（' + hwNote + '）' : line;
  }
  /* 把当前条目（输入值/类型/改正数/备注）冻结成快照，供「再加」暂存与「修改」还原 */
  var hwUidSeq = 1;
  function snapshotCurrent() {
    return {
      uid: hwUidSeq++, type: hwSelType, fixNum: hwFixNum, pm: hwPaperMode,
      v: document.getElementById('hwInput').value,
      a: document.getElementById('hwPgA').value,
      b: document.getElementById('hwPgB').value,
      pt: document.getElementById('hwPgTitle').value,
      t: document.getElementById('hwInputT').value,
      c: document.getElementById('hwInputC').value,
      line: buildReviewLine(), note: hwNote
    };
  }
  function restoreSnapshot(s) {
    hwSelType = s.type; hwFixNum = s.fixNum; hwNote = s.note || '';
    document.getElementById('hwInput').value = s.v || '';
    document.getElementById('hwPgA').value = s.a || '';
    document.getElementById('hwPgB').value = s.b || '';
    document.getElementById('hwPgTitle').value = s.pt || '';
    hwPgMode = (s.pt || '').trim() ? 'title' : 'pg';
    syncPgMode();
    hwPaperMode = s.pm || 'smart'; /* 卷纸量词模式随快照还原（进详情步时由 syncPaperMode 同步界面） */
    document.getElementById('hwInputT').value = s.t || '';
    document.getElementById('hwInputC').value = s.c || '';
  }
  function clearHwInputs() {
    document.getElementById('hwInput').value = '';
    document.getElementById('hwPgA').value = '';
    document.getElementById('hwPgB').value = '';
    document.getElementById('hwPgTitle').value = '';
    hwPgMode = 'pg';
    hwPaperMode = loadPaperMode(); /* 清空输入不重置量词模式：沿用该科目上次的选择 */
    document.getElementById('hwInputT').value = '';
    document.getElementById('hwInputC').value = '';
    hwNote = '';
    hideReqHint();
  }
  /* 回顾列表：已「再加」的暂存快照 + 当前条目；动作时按 uid 解析，避免索引漂移。
     附带 type/t/c：科目「其他」写入时需要按 标题=科目名、内容=作业行 拆分落库 */
  function allReviewItems() {
    var items = hwPending.map(function (p) {
      return { uid: p.uid, line: p.line, note: p.note || '', kind: 'pending',
               type: p.type, fixNum: p.fixNum, pm: p.pm || '', v: (p.v || '').trim(),
               a: (p.a || '').trim(), b: (p.b || '').trim(), pt: (p.pt || '').trim(),
               t: (p.t || '').trim(), c: (p.c || '').trim() };
    });
    var cur = currentEntry();
    var cl = entryLine(cur);
    if (cl) {
      items.push({ uid: 0, line: cl, note: cur.note, kind: 'current',
                   type: cur.type, fixNum: cur.fixNum, pm: cur.pm, v: cur.v, a: cur.a, b: cur.b, pt: cur.pt, t: cur.t, c: cur.c });
    }
    return items;
  }
  /* 当前选中胶囊序号；默认/越界时落到最后一项（最近添加的作业） */
  var hwSelItem = null;
  function clampSelItem(items) {
    if (!items.length) { hwSelItem = null; return; }
    if (hwSelItem == null || hwSelItem < 0 || hwSelItem >= items.length) {
      hwSelItem = items.length - 1;
    }
  }
  /* 浮动框选胶囊：把自己的位置/尺寸对齐到某个条目（切换=平移+伸缩，无渐变；fresh=首个直接就位） */
  function placeFloatPill(body, pillId, item, fresh) {
    var pill = document.getElementById(pillId);
    var made = false;
    if (!pill) {
      pill = document.createElement('div');
      pill.id = pillId; pill.className = 'hw-float-pill';
      body.appendChild(pill);
      made = true;
    }
    pill.style.display = 'block';
    if (fresh || made) { pill.style.transition = 'none'; } /* 首次出现直接就位，不做入场动画 */
    pill.style.width = item.offsetWidth + 'px';
    pill.style.height = item.offsetHeight + 'px';
    pill.style.translate = item.offsetLeft + 'px ' + item.offsetTop + 'px';
    if (fresh || made) { void pill.offsetWidth; pill.style.transition = ''; }
  }
  /* 已到头：轻微上下晃动提示没有下一项 */
  function shakePill(pillId) {
    var pill = document.getElementById(pillId);
    if (!pill) { return; }
    if (!pill.dataset.shakeBound) {
      pill.dataset.shakeBound = '1';
      pill.addEventListener('animationend', function () { pill.classList.remove('shake'); });
    }
    pill.classList.remove('shake');
    void pill.offsetWidth; /* 重启动画 */
    pill.classList.add('shake');
  }
  /* 渲染回顾：科目行 + 编号条目列表（白色外框由浮动胶囊负责，序号绿色；正文数字用新罗马体） */
  function renderReview() {
    document.getElementById('hwRevSubj').textContent = hwSelSubj + '作业：';
    var items = allReviewItems();
    clampSelItem(items);
    document.getElementById('hwRevLine').innerHTML = items.map(function (it, i) {
      var full = it.note ? it.line + '（' + it.note + '）' : it.line;
      return '<button type="button" class="hw-rev-item' +
             '" data-rev="' + i + '"><span class="hw-rev-idx">' +
             (i + 1) + '</span>' + escNum(full) + '</button>';
    }).join('');
    paintRevSel();
  }
  /* 把浮动胶囊移到当前选中条目（列表重建后调用=直接就位） */
  function paintRevSel() {
    var line = document.getElementById('hwRevLine');
    var pill = document.getElementById('hwRevPill');
    var els = line.querySelectorAll('.hw-rev-item');
    var it = (hwSelItem != null && els[hwSelItem]) ? els[hwSelItem] : null;
    if (!it) { if (pill) { pill.style.display = 'none'; } return; }
    var fresh = !pill; /* 列表刚重建：胶囊直接就位，不做过场 */
    placeFloatPill(line, 'hwRevPill', it, fresh);
  }
  /* 上下键移动选中胶囊（不轮回；到头轻微晃动）——只重绘胶囊，保持平移/伸缩动画 */
  function moveRevSel(delta) {
    var items = allReviewItems();
    if (!items.length) { return; }
    clampSelItem(items);
    var next = hwSelItem + delta;
    if (next < 0 || next >= items.length) { shakePill('hwRevPill'); return; } /* 到头：不轮回 */
    hwSelItem = next;
    paintRevSel();
  }
  /* 点击胶囊=选中（动作时再按当前列表解析，避免陈旧索引） */
  document.getElementById('hwRevLine').addEventListener('click', function (e) {
    var btn = e.target.closest ? e.target.closest('.hw-rev-item') : null;
    if (!btn || hwNoteMode) { return; }
    hwSelItem = parseInt(btn.getAttribute('data-rev'), 10) || 0;
    paintRevSel();
  });
  function applyStepMeta() {
    var title = document.getElementById('hwStepTitle');
    var prompt = document.getElementById('hwPrompt');
    var input = document.getElementById('hwInput');
    var inputRow = document.getElementById('hwPaperRow'); /* 单框所在行（框 + 张/套量词） */
    var pgA = document.getElementById('hwPgA');
    var textZone = document.getElementById('hwTextZone');
    var pmUp = document.getElementById('hwPmUp');     /* 卷纸量词模式：↑ 上一档模式 */
    var pmDown = document.getElementById('hwPmDown'); /* 卷纸量词模式：↓ 下一档模式 */
    var practice = document.getElementById('hwPractice');
    var review = document.getElementById('hwReview');
    var tc = document.getElementById('hwTitleContent');   /* 其他类型：标题+内容双框 */
    var flowZone = document.getElementById('hwFlowZone'); /* 改正步提示槽（NumLock 与网格之间） */
    var absZone = document.getElementById('hwAbsZone');   /* 文本步悬浮区（网格左上角） */
    var noteZone = document.getElementById('hwNoteZone'); /* 备注输入区 */
    var grid = document.getElementById('subjGrid');
    /* 应急日期条只在第 1 步（选择科目）显示 */
    document.getElementById('hwDates').hidden = (hwStep !== 1);
    /* 「重置」按钮同样只在第 1 步显示（点击弹滑动重置确认窗） */
    document.getElementById('hwResetBtn').hidden = (hwStep !== 1);
    if (hwStep <= 2) {
      title.textContent = hwStep === 1 ? '1. 选择科目'
        : (hwSelSubj === '其他' ? '2. 其他作业' : '2. 选择方式');
      prompt.hidden = true; input.hidden = true; flowZone.hidden = true;
      practice.hidden = true; tc.hidden = true; review.hidden = true;
      pmUp.hidden = true; pmDown.hidden = true; /* 量词箭头仅卷纸详情步显示 */
      noteZone.hidden = true; hwNoteMode = false; hwQuickMode = false;
      document.getElementById('hwNoteInput').readOnly = false;
      grid.classList.remove('np-review');
      return;
    }
    title.textContent = hwStep + '. ' + (isReviewStep() ? '回顾' : '详情');
    flowZone.hidden = true; practice.hidden = true; tc.hidden = true; review.hidden = true;
    pmUp.hidden = true; pmDown.hidden = true; /* 默认收起，仅卷纸详情步由 syncPaperMode 展开 */
    noteZone.hidden = true; grid.classList.remove('np-review');
    if (isReviewStep()) {
      /* 回顾步：科目行 + 编号列表（多条），只读，隐藏所有输入 */
      textZone.insertBefore(prompt, inputRow); /* prompt 可能被改正数字步挪去了 flowZone，先归位 */
      absZone.insertBefore(textZone, absZone.firstChild); /* 文本区固定最前 */
      prompt.hidden = true; input.hidden = true;
      review.hidden = false;
      grid.classList.add('np-review'); /* 0 键收为单格、定位到再加左侧作「备注」 */
      renderReview();
      return;
    }
    if (hwStep === 3 && hwSelType === '改正') {
      hwFixNum = null;
      flowZone.hidden = false; flowZone.appendChild(prompt); /* 提示走流式槽，避免压住数字键帽 */
      prompt.hidden = false; updateFixPrompt();
      input.hidden = true; input.value = '';
      return;
    }
    /* 文本详情步：提示（标题，永远在最上）+ 单框 / 其他科目双框 / 练习册双框，悬浮在网格左上角 */
    if (hwSelType === '其他科目') {
      /* 其他科目：名称 + 内容 两个带标签文本框（键位仍为 返回/下一步），名称框在最上 */
      prompt.hidden = true; input.hidden = true;
      tc.hidden = false;
      setTimeout(function () { document.getElementById('hwInputT').focus(); }, 60);
      return;
    }
    absZone.insertBefore(textZone, absZone.firstChild); /* 文本区固定最前，标题在框上面 */
    textZone.insertBefore(prompt, inputRow);
    prompt.textContent = hwSelType === '改正' ? '输入改正卷子或小考'
      : (hwSelType === '卷纸' ? HW_PM_PROMPTS[hwPaperMode] /* 卷纸提示语随量词模式变化 */
      : (hwSelType === '练习册' && hwPgMode === 'title' ? '输入标题' : (HW_PROMPTS[hwSelType] || '')));
    prompt.hidden = false;
    if (hwSelType === '练习册') {
      /* 练习册：页码范围 P[框]～P[框]（Tab 切换焦点）或标题单框，↓/↑ 或按钮切换模式 */
      input.hidden = true;
      practice.hidden = false;
      syncPgMode();
      setTimeout(function () {
        document.getElementById(hwPgMode === 'title' ? 'hwPgTitle' : 'hwPgA').focus();
      }, 60);
      return;
    }
    input.hidden = false;
    syncPaperMode(); /* 卷纸：同步量词模式 ↑↓ 箭头与提示语；其他类型只收起箭头 */
    setTimeout(function () { input.focus(); }, 60);
  }
  /* ---- 作业步骤级撤销/重做历史（Ctrl+Z / Ctrl+Y）----
     一步 = 一次确定/下一步/Enter 等会换屏或改数据的按键（快捷词组、备注打字等
     细粒度操作不算步）。每条历史 = 动作前的完整现场：数据快照 + 界面状态快照
     （第几步、科目、方式、各输入框内容、暂存批次等）。
     撤销 = 回到上一步那一屏，文本框里恢复当时输入的内容方便继续改；
     恢复 = 前进回对应界面。最多保留 64 条，操作结果用同一条胶囊提示（key 去重） */
  var HW_HIST_MAX = 64;
  var hwUndoStack = []; /* {label, state}：state = 该步动作前的现场 */
  var hwRedoStack = [];
  var hwPend = null;    /* 按键按下瞬间抓的"动作前现场"，由换屏/写入点消费 */

  function hwCaptureUI() {
    var v = function (id) { var el = document.getElementById(id); return el ? el.value : ''; };
    return {
      step: hwStep, selSubj: hwSelSubj, selType: hwSelType, fixNum: hwFixNum,
      pending: JSON.parse(JSON.stringify(hwPending)), selItem: hwSelItem,
      backToReview: hwBackToReview,
      editTarget: hwEditTarget ? JSON.parse(JSON.stringify(hwEditTarget)) : null,
      subjSel: hwSubjSel, pgMode: hwPgMode, paperMode: hwPaperMode, note: hwNote,
      in1: v('hwInput'), pgA: v('hwPgA'), pgB: v('hwPgB'), pgTitle: v('hwPgTitle'),
      inT: v('hwInputT'), inC: v('hwInputC'), noteIn: v('hwNoteInput')
    };
  }
  function hwCaptureState() {
    var data = null;
    try { data = localStorage.getItem(HW_KEY_V2); } catch (e) {}
    return { data: data, ui: hwCaptureUI() };
  }
  /* 按键语义标签（快捷子状态返回 null=不算步） */
  function hwActLabel(def) {
    if (!def) { return null; }
    if (hwQuickMode) { return null; }
    var a = def.act;
    if (a === 'quick' || a === 'quickBack' || a === 'quickDel' || a === 'quickTag') { return null; }
    if (a == null) { return hwStep === 1 ? ('选择科目，' + def.name) : ('选择方式，' + def.name); }
    if (a === 'back') { return '返回上一步'; }
    if (a === 'wipe') { return '清空作业，' + hwSelSubj; }
    if (a === 'editLine' || a === 'revPrev') { return '修改条目，' + hwSelSubj; }
    if (a === 'delLine') { return '删除单条作业'; }
    if (a === 'otherAdd') { return '选择方式，其他科目'; }
    if (a === 'num') { return '改正，错一练' + def.name; }
    if (a === 'revNote') { return '添加备注'; }
    if (a === 'noteCancel') { return '取消备注'; }
    if (a === 'noteOk') { return '保存备注'; }
    if (a === 'revMore') { return '再加一条'; }
    if (a === 'revDone') { return '完成写入'; }
    if (a === 'done') { return '输入完成'; }
    return null;
  }
  /* 把现场入栈（动作前快照），重做链作废 */
  function hwPushHist(state, label) {
    hwUndoStack.push({ label: label || '操作', state: state });
    if (hwUndoStack.length > HW_HIST_MAX) { hwUndoStack.shift(); }
    hwRedoStack.length = 0;
  }
  /* 数据写入点调用：优先消费按键瞬间的现场，否则现抓（此时数据尚未改动） */
  function hwConsumeHist(label) {
    hwPushHist(hwPend ? hwPend.state : hwCaptureState(), label);
    hwPend = null;
  }
  /* 无过场直接跳到指定步（撤销/重做还原界面用） */
  function hwJumpStep(target) {
    var grid = document.getElementById('subjGrid');
    grid.classList.toggle('np-4col', target >= 3);
    hwStep = target;
    applyStepLabels(target);
    applyStepMeta();
    if (target === 1) { renderHw(); }
    else if (target === 2) { renderSubjectHw(hwSelSubj); paintSubjSel(); }
    applyHwPrevItem();
  }
  function hwRestoreState(s) {
    try {
      if (s.data == null) { localStorage.removeItem(HW_KEY_V2); }
      else { localStorage.setItem(HW_KEY_V2, s.data); }
    } catch (e) {}
    /* 滑动确认窗/备注快捷子状态不属于"步"：还原一律先收干净 */
    if (hwWipeOpen) { closeWipeConfirm(); }
    if (hwResetOpen) { closeResetConfirm(); }
    if (hwDateAskOpen) { closeDateAsk(); }
    if (hwImpOpen) { closeImpConfirm(); }
    var u = s.ui;
    hwSelSubj = u.selSubj; hwSelType = u.selType; hwFixNum = u.fixNum;
    hwPending = JSON.parse(JSON.stringify(u.pending)); hwSelItem = u.selItem;
    hwBackToReview = u.backToReview;
    hwMoreSnap = null;
    hwEditTarget = u.editTarget ? JSON.parse(JSON.stringify(u.editTarget)) : null;
    hwSubjSel = u.subjSel; hwPgMode = u.pgMode; hwPaperMode = u.paperMode || 'smart'; hwNote = u.note;
    hwNoteMode = false; hwQuickMode = false; hwQuickTags = []; hwQuickFocus = -1;
    var put = function (id, val) { var el = document.getElementById(id); if (el) { el.value = val; } };
    put('hwInput', u.in1); put('hwPgA', u.pgA); put('hwPgB', u.pgB);
    put('hwPgTitle', u.pgTitle); put('hwInputT', u.inT); put('hwInputC', u.inC);
    put('hwNoteInput', u.noteIn);
    hwJumpStep(u.step);
  }
  /* ---- 声音设置：编辑作业提示音（开关/音量）+ 午睡唤醒音乐音量劫持 ----
     存 localStorage；默认提示音开启、音量 50%，音量劫持默认关闭（避免默认改动系统音量） */
  var SOUND_KEY = 'badian.sound.v1';
  var soundCfg = { tip: true, tipVol: 50, hijack: false };
  (function loadSoundCfg() {
    try {
      var j = JSON.parse(localStorage.getItem(SOUND_KEY) || 'null');
      if (j && typeof j === 'object') {
        if (typeof j.tip === 'boolean') { soundCfg.tip = j.tip; }
        var v = Number(j.tipVol);
        if (isFinite(v)) { soundCfg.tipVol = Math.min(100, Math.max(0, Math.round(v))); }
        if (typeof j.hijack === 'boolean') { soundCfg.hijack = j.hijack; }
      }
    } catch (e) {}
  })();
  function saveSoundCfg() {
    try { localStorage.setItem(SOUND_KEY, JSON.stringify(soundCfg)); } catch (e) {}
  }
  /* 音量劫持：只给午睡「结束/唤醒」音乐用。start 等待系统音量真的拉到 80% 后再放音乐；
     中断、播完、页面卸载都会 end 恢复旧音量（主进程另有退出/超时兜底） */
  var soundHijackActive = false;
  function soundHijackStart() {
    if (!soundCfg.tip || !soundCfg.hijack || soundHijackActive) { return Promise.resolve(false); }
    if (!window.electronAPI || !window.electronAPI.volumeHijack) { return Promise.resolve(false); }
    soundHijackActive = true;
    return window.electronAPI.volumeHijack('start').then(function (r) {
      if (!r || !r.ok) { soundHijackActive = false; return false; }
      return true;
    }, function () { soundHijackActive = false; return false; });
  }
  function soundHijackEnd() {
    if (!soundHijackActive) { return; }
    soundHijackActive = false;
    if (window.electronAPI && window.electronAPI.volumeHijack) {
      window.electronAPI.volumeHijack('end').catch(function () {});
    }
  }
  window.addEventListener('beforeunload', soundHijackEnd);
  /* 提示音：作业编辑流程的 下一步/上一步/撤销/失败/成功 反馈。
     缓存 Audio 实例，重复触发时从头播放；加载/播放失败静默吞掉（不阻断流程） */
  var TIP_SRC = {
    click02:   'aud/tip/ui_click_02.wav',
    delete05:  'aud/tip/ui_delete_05.wav',
    succeed03: 'aud/tip/notification_operation_succeed_03.wav',
    failed05:  'aud/tip/notification_operation_failed_05.wav',
    accomplished07: 'aud/tip/notification_accomplished_07.wav',   /* 作业图片保存成功 */
    failed03:       'aud/tip/notification_operation_failed_03.wav' /* 作业图片保存失败 */
  };
  var tipCache = {};
  function playTip(name) {
    var src = TIP_SRC[name];
    if (!src || !soundCfg.tip) { return; } /* 声音页关闭「编辑作业提示音」后全部静音 */
    try {
      var a = tipCache[name];
      if (!a) { a = new Audio(src); tipCache[name] = a; }
      a.currentTime = 0;
      a.volume = Math.min(1, Math.max(0, soundCfg.tipVol / 100));
      var p = a.play();
      if (p && p.catch) { p.catch(function () {}); }
    } catch (e) {}
  }
  /* 声音页控件：关闭总开关时，音量与唤醒音乐联动项置灰禁用；试听按钮保持可用 */
  (function bindSoundSettings() {
    var enable = document.getElementById('sndEnable');
    var vol = document.getElementById('sndVol');
    var volVal = document.getElementById('sndVolVal');
    var hijack = document.getElementById('sndHijack');
    function applySoundUI() {
      if (vol) { vol.value = String(soundCfg.tipVol); }
      if (volVal) { volVal.textContent = soundCfg.tipVol + '%'; }
      if (enable) {
        enable.classList.toggle('on', !!soundCfg.tip);
        enable.setAttribute('aria-checked', String(!!soundCfg.tip));
      }
      if (hijack) {
        hijack.classList.toggle('on', !!soundCfg.hijack);
        hijack.setAttribute('aria-checked', String(!!soundCfg.hijack));
      }
      var page = document.getElementById('subSound');
      if (page) {
        page.classList.toggle('sound-off', !soundCfg.tip);
        page.querySelectorAll('.snd-ctrl input, .snd-ctrl button').forEach(function (el) {
          el.disabled = !soundCfg.tip;
        });
      }
    }
    /* 试听：不受「启用」开关影响，始终按当前音量播放一次，方便先听再决定开关 */
    function previewTip(name) {
      var src = TIP_SRC[name];
      if (!src) { return; }
      try {
        var a = new Audio(src);
        a.volume = Math.min(1, Math.max(0, soundCfg.tipVol / 100));
        var p = a.play();
        if (p && p.catch) { p.catch(function () {}); }
      } catch (e) {}
    }
    var tryOk = document.getElementById('sndTryOk');
    var tryFail = document.getElementById('sndTryFail');
    if (tryOk) { tryOk.addEventListener('click', function () { previewTip('accomplished07'); }); }
    if (tryFail) { tryFail.addEventListener('click', function () { previewTip('failed03'); }); }
    if (enable) {
      enable.addEventListener('click', function () {
        soundCfg.tip = !soundCfg.tip;
        saveSoundCfg();
        applySoundUI();
      });
    }
    if (vol) {
      vol.addEventListener('input', function () {
        var v = Number(vol.value);
        if (!isFinite(v)) { return; }
        soundCfg.tipVol = Math.min(100, Math.max(0, Math.round(v)));
        if (volVal) { volVal.textContent = soundCfg.tipVol + '%'; }
        saveSoundCfg();
      });
    }
    if (hijack) {
      hijack.addEventListener('click', function () {
        if (!soundCfg.tip) { return; }
        soundCfg.hijack = !soundCfg.hijack;
        saveSoundCfg();
        applySoundUI();
      });
    }
    applySoundUI();
    window.__applySoundUI = applySoundUI; /* 进入声音页时由页面切换逻辑兜底刷新 */
  })();

  function hwUndo() {
    if (!hwUndoStack.length) { playTip('failed05'); showSnack('没有可撤销的记录', { pos: 'left', key: 'hwHist' }); return; }
    var cur = hwCaptureState();
    hwPend = null;
    var e = hwUndoStack.pop();
    hwRedoStack.push({ label: e.label, state: cur });
    if (hwRedoStack.length > HW_HIST_MAX) { hwRedoStack.shift(); }
    hwRestoreState(e.state);
    playTip('delete05');
    showSnack('已撤销，' + e.label, { pos: 'left', key: 'hwHist' });
  }
  function hwRedo() {
    if (!hwRedoStack.length) { playTip('failed05'); showSnack('没有可恢复的记录', { pos: 'left', key: 'hwHist' }); return; }
    var cur = hwCaptureState();
    hwPend = null;
    var e = hwRedoStack.pop();
    hwUndoStack.push({ label: e.label, state: cur });
    if (hwUndoStack.length > HW_HIST_MAX) { hwUndoStack.shift(); }
    hwRestoreState(e.state);
    playTip('click02');
    showSnack('已恢复，' + e.label, { pos: 'left', key: 'hwHist' });
  }
  /* Ctrl+Z 撤销 / Ctrl+Y 恢复：仅作业编辑界面生效；
     文本框内让位原生撤销；滑动确认窗开着时不劫键（那些窗有自己的按键规则） */
  document.addEventListener('keydown', function (e) {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) { return; }
    var k = (e.key || '').toLowerCase();
    if (k !== 'z' && k !== 'y') { return; }
    var t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) { return; }
    if (!hwEditOpen) { return; }
    if (hwWipeOpen || hwResetOpen || hwDateAskOpen || hwImpOpen) { return; }
    e.preventDefault(); e.stopPropagation();
    if (k === 'z') { hwUndo(); } else { hwRedo(); }
  }, true);

  /* 纯数据写入（历史由按键现场统一记录，这里不再管） */
  function hwSaveHw(all) {
    try { localStorage.setItem(HW_KEY_V2, JSON.stringify(all)); } catch (e) {}
    hwPushDesktopSnapshot(all); /* 桌面作业小组件实时跟随 */
  }
  /* 桌面作业小组件快照：始终取「今天（今天空则最近一天）」，不跟随用户在抽屉里浏览的历史日期 */
  function hwPushDesktopSnapshot(all) {
    if (!window.electronAPI || !window.electronAPI.hwSnapshot) { return; }
    all = all || loadHw2();
    var key = todayKey();
    if (!hwDayHas(all[key])) {
      var prev = findPrevHwDay(all, key);
      if (prev) { key = prev; }
    }
    var d = dateOfKey(key);
    var groups = hwGroupsFrom(all, key);
    window.electronAPI.hwSnapshot({
      key: key,
      date: (d.getMonth() + 1) + '月' + d.getDate() + '日',
      week: '周' + IMP_WEEK_CN[d.getDay()],
      groups: groups.map(function (g) { return { name: g.name, lines: g.lines.slice() }; })
    });
  }
  /* 完成：把结构化条目追加到科目（badian.hw.v2，追加不覆盖），右侧单科预览即时刷新 */
  function appendSubjectItems(subj, items) {
    var all = loadHw2(); var dk = hwDateKey();
    var day = all[dk] || (all[dk] = {});
    var cur = hwNormVal(day[subj]).concat(items);
    if (cur.length) { day[subj] = hwSerializeItems(cur); } else { delete day[subj]; }
    hwSaveHw(all);
  }
  /* 批次暂存：点「再加」时当前条目快照先进内存缓冲区（右侧作业栏暂不显示）；
     点「完成」才把整批（含各条备注）一次性写入作业栏。换科目/退出即清空，防止串科 */
  var hwPending = [];
  /* 「再加」进第2步后按「上一项」应回到刚才的回顾界面（而不是跳回选科），用此标志短路 */
  var hwBackToReview = false;
  var hwMoreSnap = null; /* 「再加」刚暂存的那一条：取消时从 pending 取回并还原成当前条目 */
  function flushHw() {
    var items = allReviewItems();
    var normal = [];   /* 普通科目条目：整批以结构化条目写入当前科目 */
    var bySubj = {};   /* 自定义科目名（其他科目类型）：按标题归并（同名归并） */
    items.forEach(function (it) {
      var e = { type: it.type, pm: (it.type === '卷纸' ? (it.pm || '') : ''),
                v: it.v || '', a: it.a || '', b: it.b || '', pt: it.pt || '',
                t: it.t || '', c: it.c || '',
                fixNum: (it.fixNum == null ? null : it.fixNum), note: it.note || '' };
      /* 科目「其他」在编：所有条目（无论名称叫什么）统一归入其标题对应科目，与展示一致 */
      if (it.type === '其他科目' && hwSelSubj !== '其他') {
        var key = e.t || '其他';
        bySubj[key] = (bySubj[key] || []).concat({ entry: e });
      } else {
        normal.push({ entry: e });
      }
    });
    if (hwEditTarget && hwEditTarget.subj === hwSelSubj) {
      /* 「修改」：用新内容原位替换原条目（不完成也不动原数据，绝不会丢） */
      var cur = hwSubjectItems(hwSelSubj);
      cur.splice.apply(cur, [hwEditTarget.index, 1].concat(normal));
      writeSubjectItems(hwSelSubj, cur);
    } else if (normal.length) {
      appendSubjectItems(hwSelSubj, normal);
    }
    hwEditTarget = null;
    Object.keys(bySubj).forEach(function (s) { appendSubjectItems(s, bySubj[s]); });
    hwPending = [];
  }
  function markKey(digit) {
    var btns = document.querySelectorAll('#subjGrid .np-key');
    for (var i = 0; i < btns.length; i++) {
      var on = digit !== null && btns[i].getAttribute('data-digit') === digit;
      btns[i].classList.toggle('on', on);
    }
  }
  /* ---- 换步过场：不克隆整页，只让键帽自己动 ----
     前进：被点的键轻微放大，下一页的键从它所在的位置放大/渐显进入；
     返回：当前页的键缩小并渐隐，收进“进入这一步时点的那个键”里
           （例如从语文进的方式页，返回就缩回语文，而不是缩回返回键），
           上一菜单再从略大缩回原尺寸并渐显。
     全程只动 transform / opacity，键帽数量有限，开销很小。 ---- */
  function hwKeyMotionClear(grid) {
    var keys = grid.querySelectorAll('.np-key');
    for (var i = 0; i < keys.length; i++) {
      keys[i].style.transition = '';
      keys[i].style.transform = '';
      keys[i].style.transformOrigin = '';
      keys[i].style.opacity = '';
      keys[i].style.zIndex = '';
      keys[i].style.willChange = '';
    }
  }
  /* 按下瞬间：
     前进：被点的键轻微放大，其余键渐隐；
     返回：当前页所有键一起缩回“进入这一步时点的那个键”（hwNavOrigin），不是返回键。 */
  function hwStepOut(src, from, forward) {
    var keys = document.querySelectorAll('#subjGrid .np-key');
    if (forward) {
      if (!src) { return; }
      src.style.transformOrigin = '50% 50%';
      src.style.transition = 'transform 150ms cubic-bezier(.2,.8,.25,1), opacity 150ms ease';
      src.style.transform = 'scale(1.06)';
      src.style.opacity = '1'; /* 盖住 np-dim 的渐隐，让被点的键留在原地轻微放大 */
      src.style.zIndex = '2';
      src.style.willChange = 'transform, opacity';
      return;
    }
    if (!from) { return; }
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k.hidden || k.offsetParent === null) { continue; }
      var r = k.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) { continue; }
      var sx = (from.width / r.width) * 0.9, sy = (from.height / r.height) * 0.9;
      var dx = from.left + (from.width - r.width * sx) / 2 - r.left;
      var dy = from.top + (from.height - r.height * sy) / 2 - r.top;
      k.style.transformOrigin = '0 0';
      k.style.transition = 'transform 170ms cubic-bezier(.4,0,.6,1), opacity 150ms ease';
      k.style.transform = 'translate(' + dx + 'px,' + dy + 'px) scale(' + sx + ',' + sy + ')';
      k.style.opacity = '0';
      k.style.willChange = 'transform, opacity';
    }
  }
  /* 换页后：前进时新键从被点键的位置放大进入；
     返回时上一菜单从略大缩回原尺寸并渐显（“缩小回来”）。 */
  function hwStepIn(grid, from, back) {
    var keys = grid.querySelectorAll('.np-key');
    var list = [];
    var i;
    for (i = 0; i < keys.length; i++) {
      if (!keys[i].hidden && keys[i].offsetParent !== null) { list.push(keys[i]); }
    }
    if (!back && !from) { return; } /* 无来源（撤销/程序跳步）：走原来的整体渐显 */
    for (i = 0; i < list.length; i++) {
      var k = list[i];
      k.style.transition = 'none';
      k.style.opacity = '0';
      k.style.willChange = 'transform, opacity';
      if (back) {
        k.style.transformOrigin = '50% 50%';
        k.style.transform = 'scale(1.06)';
      } else {
        var r = k.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) { continue; }
        var sx = (from.width / r.width) * 0.9, sy = (from.height / r.height) * 0.9;
        var dx = from.left + (from.width - r.width * sx) / 2 - r.left;
        var dy = from.top + (from.height - r.height * sy) / 2 - r.top;
        k.style.transformOrigin = '0 0';
        k.style.transform = 'translate(' + dx + 'px,' + dy + 'px) scale(' + sx + ',' + sy + ')';
      }
    }
    void grid.offsetWidth; /* 锁定起始帧 */
    for (i = 0; i < list.length; i++) {
      if (back) {
        list[i].style.transition = 'transform 240ms cubic-bezier(.2,.8,.25,1), opacity 220ms ease';
        list[i].style.transform = 'scale(1)';
      } else {
        list[i].style.transition = 'transform 260ms cubic-bezier(.2,.8,.25,1), opacity 230ms ease';
        list[i].style.transform = 'translate(0, 0) scale(1)';
      }
      list[i].style.opacity = '1';
    }
    setTimeout(function () { hwKeyMotionClear(grid); }, back ? 280 : 300);
  }
  /* 步骤过场：所有键帽一起快速淡出 → 完全不可见时才切列数/换键位/换提示 → 一起快速淡入。
     一切布局与内容变化都发生在不可见期间，键帽绝不中途跳动（杜绝闪烁/抽搐） */
  function swapNumpad(target) {
    if (hwSwapBusy || hwStep === target) { hwNavSrc = null; return; }
    /* 换屏即一步：把按键瞬间（或弹窗确认前）抓的动作前现场入栈 */
    if (hwPend) { hwPushHist(hwPend.state, hwPend.label); hwPend = null; }
    else { hwPushHist(hwCaptureState(), '切换界面'); }
    if (hwWipeOpen) { closeWipeConfirm(); } /* 离开第2步时收起清空确认 */
    if (hwResetOpen) { closeResetConfirm(); } /* 离开第1步时收起重置确认 */
    hideReqHint(); /* 切步即收起文本框为空提示 */
    hwSwapBusy = true;
    var grid = document.getElementById('subjGrid');
    var navFrom = hwNavSrc; hwNavSrc = null;
    var prevStep = hwStep;
    var navForward = target > prevStep; /* 前进=从按键里长出来；返回=缩回原先进来的那个键 */
    var navRect = null, navOrigin = null;
    if (navFrom && document.body.classList.contains('hw-edit') &&
        !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)) {
      navRect = navFrom.getBoundingClientRect();
      if (navRect.width < 2 || navRect.height < 2) { navRect = null; }
    }
    if (navRect) {
      if (navForward) {
        hwNavOrigin[target] = navRect; /* 记住这一步是从哪个键进去的（返回时缩回它） */
        hwStepOut(navFrom, navRect, true);
      } else {
        navOrigin = hwNavOrigin[prevStep] || navRect; /* 返回：优先缩回进入本步时的键，而不是返回键 */
        hwStepOut(navFrom, navOrigin, false);
      }
    }
    grid.classList.add('np-dim');
    setTimeout(function () {
      if (!hwEditOpen) { grid.classList.remove('np-dim'); hwKeyMotionClear(grid); hwSwapBusy = false; return; } /* 过场中退出了编辑 */
      grid.classList.remove('np-dim');
      hwKeyMotionClear(grid); /* 清掉放大/缩小残留，下面按新步骤重新布局 */
      grid.classList.toggle('np-4col', target >= 3); /* 列数/键帽尺寸也在不可见时切换 */
      hwStep = target;
      applyStepLabels(target);
      applyStepMeta();
      if (target === 2) { hwSubjSel = -1; renderSubjectHw(hwSelSubj); paintSubjSel(); } /* 进第2步：默认框住最后一项 */
      else if (target === 1) { renderHw(); }
      applyHwPrevItem(); /* 详情/回顾步：右栏末尾虚线预览；回顾步转为实线框选 */
      if (navForward && navRect) { hwStepIn(grid, navRect, false); } /* 下一页的键从被点键的位置放大进入 */
      else if (!navForward && navOrigin) { hwStepIn(grid, null, true); } /* 上一菜单从略大缩回原尺寸并渐显 */
      setTimeout(function () { hwSwapBusy = false; }, navRect ? (navForward ? 300 : (navOrigin ? 280 : 170)) : 170);
    }, 170);
  }
  /* 找到当前屏幕上对应的键帽（键盘按键/无鼠标来源时，让过场从屏幕键帽位置出发） */
  function hwKeyEl(digit) {
    var keys = document.querySelectorAll('#subjGrid .np-key');
    for (var i = 0; i < keys.length; i++) {
      if (!keys[i].hidden && keys[i].getAttribute('data-digit') === digit) { return keys[i]; }
    }
    return null;
  }
  function activateKey(digit, srcEl) {
    if (!hwEditOpen || hwSwapBusy || hwDateAskOpen || hwQuickBusy) { return; } /* 日期确认弹窗/快捷动画期间底层键位一律不响应 */
    var def = stepDefs(hwStep)[digit];
    if (hwStep === 2 && digit === '.' && hwBackToReview) {
      def = { act: 'back', name: '取消', legend: '.' };
    }
    if (!def || def.off) { return; }
    hwNavSrc = srcEl || hwKeyEl(digit); /* 仅换步时消费；不换步的分支末尾会清掉 */
    /* 按键瞬间抓"动作前现场"（含输入框内容），供换屏/写入点入栈；快捷子状态不算步 */
    var lbl = hwActLabel(def);
    if (lbl) { hwPend = { state: hwCaptureState(), label: lbl }; }
    if (hwStep === 1) {
      playTip('click02'); /* 选择科目 = 前进到选择方式 */
      hwSelSubj = def.name;
      hwPending = []; /* 选定科目=新批次，丢弃上一科的暂存，防止串科 */
      hwSelItem = null;
      hwBackToReview = false; /* 换科目=全新录入，清掉回顾回跳标志 */
      hwMoreSnap = null;
      hwEditTarget = null; /* 换科目=放弃上一次「修改」的替换记账，原条目保持不动 */
      markKey(digit);
      if (hwDateKey() !== todayKey()) {
        openDateAsk(); /* 选中的不是今天：先弹窗确认是补录还是切回今日，再进第2步 */
      } else {
        swapNumpad(2); /* 科目「其他」也进第2步：条目管理页（预览 + ↑↓ 选择 + 退格删除 + 0 添加） */
      }
    } else if (hwStep === 2) {
      if (def.act === 'back') {
        playTip('delete05');
        markKey(null);
        if (hwBackToReview) {
          /* 由回顾步「再加」进来：取消这次添加。把刚暂存进 pending 的那条取回，
             还原成“当前条目”，否则每点一次再加→取消都会多出一条重复作业。 */
          if (hwMoreSnap) {
            for (var mi = 0; mi < hwPending.length; mi++) {
              if (hwPending[mi].uid === hwMoreSnap.uid) { hwPending.splice(mi, 1); break; }
            }
            restoreSnapshot(hwMoreSnap);
            hwMoreSnap = null;
          }
          hwBackToReview = false;
          swapNumpad(hwSelType === '改正' ? 5 : 4);
        } else {
          swapNumpad(1);
        }
      } else if (def.act === 'wipe') { /* 9=清空：两段式删除本科目全部（不走类型选择） */
        if (hwWipeOpen) { wipeSubjectHw(); } else { openWipeConfirm(); }
      } else if (def.act === 'editLine') { /* 7=修改：把框选的条目反解析回编辑器 */
        markKey(digit);
        editSubjLine();
      } else if (def.act === 'delLine') { /* 8=删除：删掉框选的那一条 */
        markKey(digit);
        deleteSubjLine();
        markKey(null); /* 删除不换屏：操作完成后立即熄灭 8 的绿色高亮 */
      } else if (def.act === 'otherAdd') { /* 0=添加：其他科目=「名称/内容」双框 */
        playTip('click02');
        hwSelType = '其他科目';
        hwFixNum = null;
        hwBackToReview = false; /* 真正开始录新条目 → 与回顾回跳脱钩 */
        hwMoreSnap = null;
        document.getElementById('hwInput').value = '';
        document.getElementById('hwPgA').value = '';
        document.getElementById('hwPgB').value = '';
        document.getElementById('hwInputT').value = '';
        document.getElementById('hwInputC').value = '';
        markKey(digit);
        swapNumpad(3);
      } else {
        playTip('click02'); /* 选择方式 = 前进到详情 */
        hwSelType = def.name;
        hwFixNum = null;
        hwPaperMode = loadPaperMode(); /* 换方式=干净进入详情：卷纸沿用该科目上次的量词模式 */
        hwBackToReview = false; /* 真正开始录新条目 → 与回顾回跳脱钩 */
        hwMoreSnap = null;
        document.getElementById('hwInput').value = '';   /* 换类型总是干净进入详情 */
        document.getElementById('hwPgA').value = '';
        document.getElementById('hwPgB').value = '';
        document.getElementById('hwInputT').value = '';
        document.getElementById('hwInputC').value = '';
        markKey(digit);
        swapNumpad(3);
      }
    } else if (def.act === 'back') { /* 详情步 + 键：返回 */
      playTip('delete05');
      if (hwBackToReview) {
        /* 由回顾步「修改」进来：返回应回到回顾界面，而不是退回选方式（否则已录内容会丢） */
        hwBackToReview = false;
        swapNumpad(hwSelType === '改正' ? 5 : 4);
      } else {
        swapNumpad(hwStep === 5 ? 4 : (hwStep === 4 ? 3 : 2)); /* 其他科目同样回第2步（条目管理页） */
      }
    } else if (def.act === 'num') { /* 改正：选「错一练几」后直接进来源步（不再手按 Enter） */
      hwFixNum = parseInt(def.name, 10);
      markKey(digit);
      swapNumpad(4);
    } else if (def.act === 'revPrev') { /* 回顾步「修改」：选中暂存项=取出快照还原回详情；当前项=回详情 */
      var itemsM = allReviewItems();
      clampSelItem(itemsM);
      var itM = itemsM[hwSelItem];
      if (itM && itM.kind === 'pending') {
        var pi = -1;
        for (var k = 0; k < hwPending.length; k++) { if (hwPending[k].uid === itM.uid) { pi = k; } }
        var snap = pi >= 0 ? hwPending.splice(pi, 1)[0] : null;
        if (snap) { restoreSnapshot(snap); }
        hwSelItem = null;
        hwBackToReview = true; /* 从回顾进详情修改：详情步按「返回」应回回顾，不能退回选方式 */
        swapNumpad((snap ? snap.type : hwSelType) === '改正' ? 4 : 3);
      } else {
        hwBackToReview = true; /* 同上：返回回到回顾界面 */
        swapNumpad(hwStep === 5 ? 4 : 3);
      }
    } else if (def.act === 'revNote') { /* 回顾步「备注」：给选中胶囊加备注 */
      enterNoteMode();
    } else if (def.act === 'quick') { /* 备注「快捷」：文本框转只读、小键盘全部搬出 */
      enterQuickMode();
    } else if (def.act === 'quickBack') { /* 快捷态「上一步」：回备注输入态 */
      playTip('delete05');
      exitQuickMode();
    } else if (def.act === 'quickDel') { /* 快捷态「退格」：先删词组胶囊（一次一个），再删文本字符 */
      if (hwQuickTags.length) { /* 有词组：一次删一个词组（删焦点胶囊） */
        var qf = (hwQuickFocus >= 0 && hwQuickFocus < hwQuickTags.length) ? hwQuickFocus : hwQuickTags.length - 1;
        hwQuickTags.splice(qf, 1);
        hwQuickFocus = hwQuickTags.length ? Math.min(qf, hwQuickTags.length - 1) : -1;
        renderQuickNote();
        syncNotePreview();
      } else { /* 无词组：删文本末尾一个字符 */
        var qni = document.getElementById('hwNoteInput');
        qni.value = Array.from(qni.value).slice(0, -1).join('');
        syncNotePreview();
      }
    } else if (def.act === 'quickTag') { /* 快捷词组：同一词只出现一次；已存在则删掉旧的、追加到末尾；焦点跟到最后一个 */
      var qtn = def.name;
      var qti = hwQuickTags.indexOf(qtn);
      if (qti >= 0) { hwQuickTags.splice(qti, 1); }
      hwQuickTags.push(qtn);
      hwQuickFocus = hwQuickTags.length - 1;
      renderQuickNote();
      syncNotePreview();
    } else if (def.act === 'noteCancel') { /* 备注态「取消」：不保存，回回顾 */
      exitNoteMode(false);
    } else if (def.act === 'noteOk') { /* 备注态「下一步」：保存备注，回回顾 */
      playTip('click02');
      exitNoteMode(true);
    } else if (def.act === 'revMore') { /* 回顾步「再加」：当前条目快照（含备注）进暂存，回选择方式 */
      var snapMore = snapshotCurrent();
      hwMoreSnap = null;
      if (snapMore.line) { hwPending.push(snapMore); hwMoreSnap = snapMore; }
      clearHwInputs();
      hwSelItem = null;
      hwBackToReview = true; /* 若此时按「上一项」应回到刚才的回顾界面（而不是跳回选科） */
      swapNumpad(2); /* 回第2步：其他科目同样有方式步（条目管理页） */
    } else if (def.act === 'revDone') { /* 回顾步「完成」：整批（含各条备注）一次性写入作业栏 */
      playTip('succeed03');
      flushHw();
      clearHwInputs();
      hwSelItem = null;
      hwBackToReview = false; /* 完成写入，清掉回顾回跳标志 */
      hwMoreSnap = null;
      swapNumpad(1); /* 写入完成 → 回到第1步「选择科目」，方便继续录下一科 */
    } else if (def.act === 'done') { /* Enter=下一步 */
      if (hwStep === 3) {
        if (hwSelType === '改正') {
          if (hwFixNum != null) { playTip('click02'); hwBackToReview = false; swapNumpad(4); }
        } else if ((hwSelType === '卷纸' && (hwPaperMode === 'smart' || paperNumOnly())) || step3HasContent()) { /* 卷纸智能/张/套模式允许留空：即「1张/1套卷纸」；卷号标题必须有内容 */
          playTip('click02');
          hwBackToReview = false; /* 修改的内容已进入回顾：回跳标志到此为止 */
          hideReqHint();
          swapNumpad(4); /* 进入回顾步 */
        } else if (hwSelType === '练习册') {
          showPgHint(); /* 页码范围为空：不允许进入回顾，P 行下方提示（popHint 内已响 failed05） */
        } else {
          showReqHint(); /* 其他类型文本框为空：文本框下方提示，不允许进入回顾 */
        }
      } else if (hwStep === 4 && hwSelType === '改正') {
        if (document.getElementById('hwInput').value.trim() === '') {
          showReqHint(); /* 改正来源为空：同样拦下 */
        } else {
          playTip('click02');
          hwBackToReview = false;
          hideReqHint();
          swapNumpad(5); /* 改正：第4步来源 → 第5步回顾（hwCommitFix 暂停调用） */
        }
      }
      /* 回顾步（第4步/第5步）的 Enter 动作待编 */
    }
    hwNavSrc = null; /* 非换步分支（备注/快捷等）不播过场，清掉来源 */
  }
  /* 进入备注输入态：预填「选中胶囊」原有备注，隐藏回顾列表，键帽换 取消/下一步 */
  var hwNoteTarget = null; /* {uid, kind} */
  function enterNoteMode() {
    var items = allReviewItems();
    clampSelItem(items);
    var it = items[hwSelItem];
    if (!it) { return; }
    hwNoteTarget = { uid: it.uid, kind: it.kind };
    hwNoteMode = true;
    hwQuickMode = false;
    var ni = document.getElementById('hwNoteInput');
    ni.readOnly = false;
    ni.value = it.note || '';
    hwNoteOrig = it.note || '';
    hwQuickTags = []; hwQuickFocus = -1;
    renderQuickNote();
    document.getElementById('hwReview').hidden = true;
    document.getElementById('hwNoteZone').hidden = false;
    applyStepLabels(hwStep);
    setTimeout(function () { ni.focus(); }, 30);
  }
  /* 备注「快捷」态：文本框只读（只显示文字），小键盘全部搬出 */
  function enterQuickMode() {
    if (hwQuickMode || hwQuickBusy) { return; }
    /* 记住 Ctrl 键当前的中心：快捷态所有键帽都从这里飞出去 */
    var ctrlBtn = document.querySelector('.np-ctrl');
    var r = ctrlBtn.getBoundingClientRect();
    hwQuickOrigin = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    hwQuickMode = true;
    var ni = document.getElementById('hwNoteInput');
    /* 文本末尾已知的词组解析回胶囊（上次快捷输入过、退出时并回文本的词恢复形态） */
    hwQuickTags = [];
    var grew = true;
    while (grew) {
      grew = false;
      for (var t = 0; t < HW_QTAGS.length; t++) {
        var tg = HW_QTAGS[t];
        if (ni.value.length >= tg.length && ni.value.slice(-tg.length) === tg) {
          ni.value = ni.value.slice(0, -tg.length);
          hwQuickTags.unshift(tg);
          grew = true;
        }
      }
    }
    hwQuickFocus = hwQuickTags.length ? hwQuickTags.length - 1 : -1;
    ni.readOnly = true;
    ni.blur(); /* 收起软键盘/光标，只做展示 */
    applyStepLabels(hwStep);
    renderQuickNote();
    flyQuickKeys(false); /* 从 Ctrl 散开到各自键位并渐显 */
  }
  /* 快捷态「上一步」：词组并回文本，键帽收回 Ctrl 并渐隐，再回备注输入态（文本框恢复可编辑） */
  function exitQuickMode() {
    if (!hwQuickMode || hwQuickBusy) { return; }
    var ni = document.getElementById('hwNoteInput');
    ni.value = ni.value + hwQuickTags.join('');
    hwQuickTags = []; hwQuickFocus = -1;
    renderQuickNote();
    flyQuickKeys(true);
  }
  /* 快捷态展示行：无边框纯文字 + 白框胶囊词组；焦点胶囊绿描边框住 */
  function renderQuickNote() {
    var show = document.getElementById('hwNoteShow');
    if (!hwQuickMode) { show.hidden = true; show.innerHTML = ''; return; }
    var ni = document.getElementById('hwNoteInput');
    var html = '<span class="hn-text">' + escNum(ni.value) + '</span>';
    for (var i = 0; i < hwQuickTags.length; i++) {
      html += '<span class="hn-tag' + (i === hwQuickFocus ? ' hn-on' : '') + '" data-tag="' + i + '">' + escNum(hwQuickTags[i]) + '</span>';
    }
    show.innerHTML = html;
    show.hidden = false;
  }
  /* 当前备注全文 = 文本 + 词组（预览同步与保存都用它） */
  function quickNoteVal() {
    return document.getElementById('hwNoteInput').value + hwQuickTags.join('');
  }
  /* 把备注写回目标条目（暂存项按 uid / 当前项走 hwNote） */
  function writeNoteVal(val) {
    if (!hwNoteTarget) { return; }
    if (hwNoteTarget.kind === 'current') {
      hwNote = val;
    } else {
      for (var i = 0; i < hwPending.length; i++) {
        if (hwPending[i].uid === hwNoteTarget.uid) { hwPending[i].note = val; }
      }
    }
  }
  /* 备注输入/词组增删时实时同步右侧虚线预览 */
  function syncNotePreview() {
    writeNoteVal(quickNoteVal());
    applyHwPrevItem();
  }
  /* 左右方向键在胶囊间移动焦点（到头停住） */
  function moveQuickFocus(d) {
    if (!hwQuickTags.length) { return; }
    hwQuickFocus = Math.max(0, Math.min(hwQuickTags.length - 1, hwQuickFocus + d));
    renderQuickNote();
  }
  /* 备注输入实时同步右侧虚线预览 */
  document.getElementById('hwNoteInput').addEventListener('input', function () {
    stripHwNewlines(this);
    syncNotePreview();
  });
  /* 点击胶囊 = 把焦点框移到该词组 */
  document.getElementById('hwNoteShow').addEventListener('click', function (e) {
    var c = e.target.closest ? e.target.closest('.hn-tag') : null;
    if (!c) { return; }
    hwQuickFocus = Number(c.getAttribute('data-tag'));
    renderQuickNote();
  });
  /* 快捷键帽动画：back=false 从 Ctrl 飞到各自位置并渐显；back=true 收回 Ctrl 并渐隐 */
  function flyQuickKeys(back) {
    if (!hwQuickOrigin) { return; }
    var grid = document.getElementById('subjGrid');
    var all = grid.querySelectorAll('.np-key');
    var keys = [];
    for (var i = 0; i < all.length; i++) {
      if (!all[i].hidden) { keys.push(all[i]); }
    }
    var ox = hwQuickOrigin.x, oy = hwQuickOrigin.y;
    var atOrigin = function (k) {
      var rc = k.getBoundingClientRect();
      var dx = ox - (rc.left + rc.width / 2);
      var dy = oy - (rc.top + rc.height / 2);
      return 'translate(' + dx + 'px,' + dy + 'px) scale(.32)';
    };
    var j;
    hwQuickBusy = true;
    for (j = 0; j < keys.length; j++) {
      keys[j].style.transition = 'none';
      if (back) {
        keys[j].style.transform = ''; /* 从各自键位出发 */
      } else {
        keys[j].style.transform = atOrigin(keys[j]); /* 先叠到 Ctrl 处 */
        keys[j].style.opacity = '0';
      }
    }
    void grid.offsetWidth; /* 强制先生成「叠在 Ctrl 处」的起始帧，再做位移动画 */
    requestAnimationFrame(function () {
      for (var n = 0; n < keys.length; n++) {
        keys[n].style.transition = 'transform .34s cubic-bezier(.22,.9,.28,1), opacity .3s ease';
        keys[n].style.transform = back ? atOrigin(keys[n]) : '';
        keys[n].style.opacity = back ? '0' : '';
      }
    });
    setTimeout(function () {
      if (!back) {
        for (var n = 0; n < keys.length; n++) {
          keys[n].style.transition = '';
          keys[n].style.transform = '';
          keys[n].style.opacity = '';
        }
        hwQuickBusy = false;
        return;
      }
      /* 收回动画结束：恢复备注态键位，只做一次快速渐显（隐藏的键已随 label 直接消失） */
      hwQuickMode = false;
      var ni = document.getElementById('hwNoteInput');
      ni.readOnly = false;
      applyStepLabels(hwStep);
      renderQuickNote(); /* 收起胶囊展示行，恢复输入框 */
      requestAnimationFrame(function () {
        var now = grid.querySelectorAll('.np-key');
        for (var n = 0; n < now.length; n++) {
          if (now[n].hidden) { continue; }
          now[n].style.transition = 'opacity .18s ease';
          now[n].style.transform = '';
          now[n].style.opacity = '';
        }
        setTimeout(function () {
          /* 兜底：对全部键帽（含本步已隐藏的）清干净动画残留的 transform/opacity，
             否则 0 等键帽下次显示时会带着旧的位移+缩放，位置和大小都错 */
          var fin = grid.querySelectorAll('.np-key');
          for (var m = 0; m < fin.length; m++) { fin[m].style.transition = ''; fin[m].style.transform = ''; fin[m].style.opacity = ''; }
          hwQuickBusy = false;
        }, 220);
      });
      ni.focus();
    }, 360);
  }
  /* 退出备注态：save=true 按 uid 写回对应条目（暂存项/当前项）；save=false 还原进入时的原文（输入已实时同步过预览） */
  function exitNoteMode(save) {
    /* 保存/取消备注各算一步：消费备注键按下时抓的现场（此时尚未写回） */
    if (hwNoteMode && hwPend) { hwPushHist(hwPend.state, hwPend.label); hwPend = null; }
    if (hwNoteTarget) {
      writeNoteVal(save ? quickNoteVal().trim() : hwNoteOrig);
    }
    hwNoteTarget = null;
    hwNoteMode = false;
    hwQuickMode = false; /* 无论取消/保存，都退出快捷态并恢复文本框可编辑 */
    hwQuickTags = []; hwQuickFocus = -1;
    renderQuickNote();
    /* 兜底清掉快捷动画可能残留的 inline 样式，防止键帽下次显示时位置/大小错 */
    var nk = document.querySelectorAll('#subjGrid .np-key');
    for (var nki = 0; nki < nk.length; nki++) { nk[nki].style.transition = ''; nk[nki].style.transform = ''; nk[nki].style.opacity = ''; }
    document.getElementById('hwNoteInput').readOnly = false;
    document.getElementById('hwNoteZone').hidden = true;
    document.getElementById('hwReview').hidden = false;
    applyStepLabels(hwStep);
    renderReview();
    applyHwPrevItem(); /* 备注变化后右栏预览同步 */
  }
  /* 详情步是否有内容可进入回顾：卷纸/作业本/背诵看单框，练习册看任一页码框 */
  function step3HasContent() {
    if (hwSelType === '练习册') {
      return document.getElementById('hwPgA').value.trim() !== '' ||
             document.getElementById('hwPgB').value.trim() !== '' ||
             document.getElementById('hwPgTitle').value.trim() !== '';
    }
    if (hwSelType === '其他科目') {
      return document.getElementById('hwInputT').value.trim() !== '' ||
             document.getElementById('hwInputC').value.trim() !== '';
    }
    return document.getElementById('hwInput').value.trim() !== '';
  }
  /* 键帽点击（委托；灰键 pointer-events:none、隐藏键 display:none 都不会命中） */
  document.getElementById('subjGrid').addEventListener('click', function (e) {
    var key = e.target.closest ? e.target.closest('.np-key') : null;
    if (!key || key.hidden) { return; }
    activateKey(key.getAttribute('data-digit'), key);
  });

  /* 练习册双页码框：Tab（键盘/Tab 键帽）在两框之间切换焦点 */
  var hwPgLast = null;
  function cycleHwPgFocus() {
    if (!hwEditOpen || hwStep !== 3) { return; }
    if (hwSelType === '练习册') {
      var a = document.getElementById('hwPgA'), b = document.getElementById('hwPgB');
      if (hwPgLast === a) { b.focus(); } else { a.focus(); }
      return;
    }
    if (hwSelType === '其他科目') { /* 其他科目：Tab 在 名称/内容 间切换焦点 */
      var t = document.getElementById('hwInputT'), c = document.getElementById('hwInputC');
      if (document.activeElement === t) { c.focus(); } else { t.focus(); }
    }
  }
  document.getElementById('hwPgA').addEventListener('focus', function () { hwPgLast = this; });
  document.getElementById('hwPgB').addEventListener('focus', function () { hwPgLast = this; });
  /* ---- 练习册两种输入方式：'pg'=页码范围（默认）/ 'title'=标题 ----
     切换动画：旧文本框缩小上飞渐隐成文字，文字从下方飞上来放大成文本框（反向同理） */
  var hwPgMode = 'pg';   /* 当前练习册详情步模式 */
  var hwPgBusy = false;  /* 形变动画播放中：暂不重复切换 */
  function updateModeBtn() {
    var btn = document.getElementById('hwModeBtn');
    btn.innerHTML = hwPgMode === 'title'
      ? '<span class="mb-sym">↑</span><span class="mb-name">启用页码范围</span>'
      : '<span class="mb-sym">↓</span><span class="mb-name">启用标题模式</span>';
  }
  /* 无动画地同步两行/按钮/提示语到 hwPgMode（进入界面、还原快照时用） */
  function syncPgMode() {
    var pgRow = document.getElementById('hwPgRow'), tRow = document.getElementById('hwTitleRow');
    pgRow.classList.remove('hw-morph-out', 'hw-morph-in0');
    tRow.classList.remove('hw-morph-out', 'hw-morph-in0');
    pgRow.hidden = hwPgMode === 'title';
    tRow.hidden = hwPgMode !== 'title';
    updateModeBtn();
  }
  function setPgMode(toTitle) {
    if (hwPgBusy || !hwEditOpen || hwStep !== 3 || hwSelType !== '练习册') { return; }
    if (toTitle ? hwPgMode === 'title' : hwPgMode === 'pg') { return; }
    var pgRow = document.getElementById('hwPgRow'), tRow = document.getElementById('hwTitleRow');
    var out = toTitle ? pgRow : tRow, inn = toTitle ? tRow : pgRow;
    hwPgBusy = true;
    hwPgMode = toTitle ? 'title' : 'pg';
    updateModeBtn();
    hideReqHint();
    var pr = document.getElementById('hwPrompt');
    if (!pr.hidden) { pr.textContent = hwPgMode === 'title' ? '输入标题' : HW_PROMPTS['练习册']; }
    out.classList.remove('hw-morph-in0');
    out.classList.add('hw-morph-out'); /* 文本框缩小上飞，渐变成按钮文字 */
    inn.hidden = false;
    inn.classList.add('hw-morph-in0'); /* 从下方一个小单位处起步 */
    void inn.offsetWidth;
    requestAnimationFrame(function () { inn.classList.remove('hw-morph-in0'); }); /* 飞上来放大成文本框 */
    setTimeout(function () {
      out.hidden = true;
      out.classList.remove('hw-morph-out');
      hwPgBusy = false;
      document.getElementById(toTitle ? 'hwPgTitle' : 'hwPgA').focus();
    }, 320);
    applyHwPrevItem(); /* 右栏预览即时切到新模式文本 */
  }
  document.getElementById('hwModeBtn').addEventListener('click', function () { setPgMode(hwPgMode !== 'title'); });
  /* ---- 卷纸量词模式：'smart'=智能（默认）/ '张' / '套' / '号'（卷号标题） ----
     切换方式同练习册页码范围⇄标题：键盘 ↑↓ 或点箭头行；顺序 智能 ⇄ 张 ⇄ 套 ⇄ 卷号标题，
     每档只显示相邻的下一档（智能只有 ↓，卷号标题只有 ↑）。
     张/套= 纯数字框（允许小数点与横杠），不显示上方标题，量词直接跟在框后（「3 张卷纸」），
            留空即「1张卷纸」/「1套卷纸」；
     号= 输数字→「N号卷纸」、输文本→「卷纸…」（规则同智能，但不允许留空）；
     智能= 留空即「1张卷纸」。模式随条目 pm 字段落库，并按科目记住用户上次选的那一档。 */
  var HW_PM_ORDER = ['smart', '张', '套', '号'];
  var HW_PM_KEY = 'badian.hw.papermode.v2'; /* 按科目记住上次用过的量词模式：{ 科目: '张' | '套' | '号' | 'smart' } */
  var HW_PM_NAMES = { smart: '智能模式', '张': '张模式', '套': '套模式', '号': '卷号标题' };
  var HW_PM_PROMPTS = { smart: '输入卷号或标题', '张': '输入多少张卷纸', '套': '输入多少套卷纸', '号': '输入卷号或标题' };
  var HW_PM_UNITS = { '张': '张卷纸', '套': '套卷纸' }; /* 张/套模式跟在文本框后的量词 */
  var hwPaperMode = 'smart';
  function loadPaperModes() {
    try {
      var v = JSON.parse(localStorage.getItem(HW_PM_KEY));
      return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
    } catch (e) { return {}; }
  }
  /* 取该科目上次用的模式（缺省=智能）；不传科目则用当前选中的科目 */
  function loadPaperMode(subj) {
    var m = loadPaperModes()[subj || hwSelSubj];
    return HW_PM_ORDER.indexOf(m) >= 0 ? m : 'smart';
  }
  function savePaperMode(subj) {
    var all = loadPaperModes();
    all[subj || hwSelSubj] = hwPaperMode;
    try { localStorage.setItem(HW_PM_KEY, JSON.stringify(all)); } catch (e) {}
  }
  function paperNumOnly() { return hwPaperMode === '张' || hwPaperMode === '套'; }
  /* 张/套模式：过滤数字/小数点/横杠以外的字符，光标位置尽量不动 */
  function sanitizePaperInput() {
    var el = document.getElementById('hwInput');
    var raw = el.value, clean = raw.replace(/[^0-9.\-]/g, '');
    if (clean === raw) { return; }
    var pos = el.selectionStart == null ? raw.length : el.selectionStart;
    var removed = 0;
    for (var i = 0; i < pos && i < raw.length; i++) { if (!/[0-9.\-]/.test(raw.charAt(i))) { removed++; } }
    el.value = clean;
    var np = Math.max(0, pos - removed);
    try { el.setSelectionRange(np, np); } catch (e) {}
  }
  /* 张/套模式打字时先过滤，后面统一监听到手的就是干净值（注册顺序先于下方 forEach） */
  document.getElementById('hwInput').addEventListener('input', function () {
    if (hwSelType === '卷纸' && paperNumOnly()) { sanitizePaperInput(); }
  });
  /* 无动画地把箭头行/提示语/量词后缀/过滤同步到 hwPaperMode（进入界面、还原快照时用） */
  function syncPaperMode() {
    var active = hwEditOpen && hwStep === 3 && hwSelType === '卷纸';
    var up = document.getElementById('hwPmUp'), down = document.getElementById('hwPmDown');
    var idx = HW_PM_ORDER.indexOf(hwPaperMode);
    var upM = idx > 0 ? HW_PM_ORDER[idx - 1] : null;
    var dnM = idx < HW_PM_ORDER.length - 1 ? HW_PM_ORDER[idx + 1] : null;
    if (upM) { up.querySelector('.mb-name').textContent = HW_PM_NAMES[upM]; }
    if (dnM) { down.querySelector('.mb-name').textContent = HW_PM_NAMES[dnM]; }
    up.hidden = !(active && upM);
    down.hidden = !(active && dnM);
    var pr = document.getElementById('hwPrompt');
    var unit = document.getElementById('hwPaperUnit');
    var numOnly = paperNumOnly();
    if (active) {
      pr.textContent = HW_PM_PROMPTS[hwPaperMode];
      pr.hidden = numOnly; /* 张/套模式：不显示上方标题，量词直接跟在框后 */
    }
    unit.hidden = !(active && numOnly);
    if (active && numOnly) {
      unit.textContent = HW_PM_UNITS[hwPaperMode];
      sanitizePaperInput();
    }
  }
  function setPaperMode(next) {
    if (!hwEditOpen || hwStep !== 3 || hwSelType !== '卷纸') { return; }
    if (next === hwPaperMode || HW_PM_ORDER.indexOf(next) < 0) { return; }
    var dirDown = HW_PM_ORDER.indexOf(next) > HW_PM_ORDER.indexOf(hwPaperMode);
    hwPaperMode = next;
    savePaperMode(); /* 记住本次选择：按科目记住，下次该科目进详情步仍用这一档 */
    hideReqHint();
    syncPaperMode();
    /* 轻量方向过场：向下切=内容从下方浮上，向上切=从上方落下（干净不回弹） */
    var zone = document.getElementById('hwTextZone');
    zone.classList.remove('hw-pm-in-up', 'hw-pm-in-down');
    void zone.offsetWidth;
    zone.classList.add(dirDown ? 'hw-pm-in-down' : 'hw-pm-in-up');
    applyHwPrevItem(); /* 预览随模式即时更新（留空规则随模式不同） */
    var inp = document.getElementById('hwInput');
    if (!inp.hidden) { inp.focus(); }
  }
  function stepPaperMode(dir) {
    var i = HW_PM_ORDER.indexOf(hwPaperMode);
    var n = Math.min(HW_PM_ORDER.length - 1, Math.max(0, i + dir));
    setPaperMode(HW_PM_ORDER[n]);
  }
  document.getElementById('hwPmUp').addEventListener('click', function () { stepPaperMode(-1); });
  document.getElementById('hwPmDown').addEventListener('click', function () { stepPaperMode(1); });
  /* 文本为空提示：除卷纸智能/张/套模式（允许留空=1张/1套卷纸）外，按「下一步」一律拦下；
     练习册提示挂在 P[框] 行下方，其余类型挂在文本框下方，出现时从框底滑出 */
  function popHint(el) {
    playTip('failed05'); /* 被拦下（文本/页码为空）：失败提示音 */
    el.hidden = false;
    /* 重复按「下一步」也重新播放一次滑出动画 */
    el.style.animation = 'none';
    void el.offsetWidth; /* 强制重排 */
    el.style.animation = '';
  }
  function showPgHint() { popHint(document.getElementById('hwPgHint')); }
  function showReqHint() { popHint(document.getElementById('hwReqHint')); }
  function hideReqHint() {
    document.getElementById('hwPgHint').hidden = true;
    document.getElementById('hwReqHint').hidden = true;
  }
  /* 文本框一律多行显示（一行放不下自动折行），但不允许手动换行：
     粘贴 / 输入法带入的 \r\n 在这里清掉，光标按删除数回退 */
  function stripHwNewlines(el) {
    var raw = el.value;
    if (raw.indexOf('\n') < 0 && raw.indexOf('\r') < 0) { return; }
    var pos = el.selectionStart == null ? raw.length : el.selectionStart;
    var head = raw.slice(0, pos).replace(/[\r\n]/g, '');
    el.value = raw.replace(/[\r\n]/g, '');
    try { el.setSelectionRange(head.length, head.length); } catch (e) {}
  }
  /* 开始输入即收起提示；打字时右栏预览实时跟随 */
  ['hwInput', 'hwPgA', 'hwPgB', 'hwPgTitle', 'hwInputT', 'hwInputC'].forEach(function (id) {
    document.getElementById(id).addEventListener('input', function () {
      stripHwNewlines(this);
      hideReqHint();
      applyHwPrevItem();
    });
  });

  /* ---- 单科作业缓存：badian.hw.v2 = { 'YYYY-MM-DD': { 科目: 旧多行文本 | 结构化条目数组 } }，
     之后添加作业向科目末尾追加，不覆盖（格式详见下方「资源版本 2.1」说明） ---- */
  var HW_KEY_V2 = 'badian.hw.v2';
  function loadHw2() {
    try {
      var v = JSON.parse(localStorage.getItem(HW_KEY_V2));
      return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
    } catch (e) { return {}; }
  }
  /* ---- 资源版本 2.1：作业条目结构化存储 ----
     科目值两种形态（读取时自动归一）：
     · 旧版多行文本字符串（向下兼容：原样展示，编辑时用 parseHwLine 反解析回填，保存后转为结构化）
     · 新版条目数组：元素 = 结构化条目 { type, v, a, b, t, c, fixNum, note } 或旧行字符串
     展示行一律由 entryLine 从字段现算，备注独立存字段，不再靠括号/关键词反解析文本 */
  var HW_TYPES = ['卷纸', '练习册', '作业本', '背诵', '改正', '其他', '其他科目'];
  function hwValidEntry(e) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) { return false; }
    if (HW_TYPES.indexOf(e.type) < 0) { return false; }
    var ok = ['v', 'a', 'b', 't', 'c', 'note', 'pm'].every(function (k) {
      return e[k] === undefined || typeof e[k] === 'string';
    });
    return ok && (e.fixNum === undefined || e.fixNum === null || typeof e.fixNum === 'number');
  }
  /* 结构化条目 → 规范化文本行（与录入详情步 buildReviewLine 同一套规则，单一事实源） */
  function entryLine(e) {
    var v = e.v || '';
    if (e.type === '卷纸') {
      if (e.pm === '张') { return (v || '1') + '张卷纸'; }   /* 张/套允许留空：留空=1张/1套 */
      if (e.pm === '套') { return (v || '1') + '套卷纸'; }
      if (e.pm === '号') { return v ? formatPaper(v) : ''; } /* 卷号标题：规则同智能，仅不允许留空 */
      return v ? formatPaper(v) : '1张卷纸';                  /* 智能（默认）：数字→号、文本→卷纸…、留空→1张 */
    }
    if (e.type === '练习册') {
      if (e.pt) { return '练习册《' + e.pt + '》'; }
      var a = e.a || '', b = e.b || '';
      if (a && b) { return '练习册p' + a + '～p' + b; }
      if (a || b) { return '练习册p' + (a || b); }
      return '';
    }
    if (e.type === '作业本') { return v ? v + '在作业本' : ''; }
    if (e.type === '背诵') { return v ? '背诵' + v : ''; }
    if (e.type === '改正') {
      var fix = (e.fixNum === 0 || e.fixNum == null) ? '只改正' : '错1练' + e.fixNum;
      return (v ? formatPaper(v) : '') + fix;
    }
    if (e.type === '其他科目') {
      var t = e.t || '', c = e.c || '';
      return (t && c) ? t + '：' + c : (t || c);
    }
    return v;
  }
  /* 归一后的条目 → 展示行：旧行原样；结构化条目 = 规范化行 +（备注） */
  function hwItemLine(it) {
    if (!it.entry) { return it.legacy; }
    var l = entryLine(it.entry);
    return (l && it.entry.note) ? l + '（' + it.entry.note + '）' : l;
  }
  /* 任意科目值（旧字符串 / 新数组）→ 条目数组 [{legacy}|{entry}] */
  function hwNormVal(val) {
    if (typeof val === 'string') {
      return val.split('\n').map(function (s) { return s.trim(); }).filter(Boolean)
        .map(function (s) { return { legacy: s }; });
    }
    if (Array.isArray(val)) {
      var out = [];
      val.forEach(function (el) {
        if (typeof el === 'string') {
          var s = el.trim();
          if (s) { out.push({ legacy: s }); }
        } else if (hwValidEntry(el)) {
          out.push({ entry: el });
        }
      });
      return out;
    }
    return [];
  }
  /* 条目数组 → 落库数组（结构化条目原样存对象，旧行存字符串） */
  function hwSerializeItems(items) {
    return items.map(function (it) { return it.entry ? it.entry : it.legacy; });
  }
  /* 顶部日期条：编辑/展示共用一个「选中日期」，默认今天；改动后二者一起跟随。
     编辑器只读选中日的真实数据（可为空）；展示层才做「今天空 → 回退昨天」。 */
  var hwDateSel = null;   /* 选中的日期 key（YYYY-MM-DD）；null=今天 */
  function keyOfDate(d) {
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function dateOfKey(key) {
    var p = String(key).split('-');
    return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]), 0, 0, 0, 0);
  }
  function todayKey() { return keyOfDate(new Date()); }
  function hwDateKey() { return hwDateSel || todayKey(); }
  function hwDayHas(day) {
    if (!day) { return false; }
    return Object.keys(day).some(function (s) { return hwNormVal(day[s]).length > 0; });
  }
  /* 从选中日往前找最近一个有内容的日期（最多回溯 366 天）；无则返回 null */
  function findPrevHwDay(all, key) {
    var d = dateOfKey(key);
    for (var i = 1; i <= 366; i++) {
      d.setDate(d.getDate() - 1);
      var k = keyOfDate(d);
      if (hwDayHas(all[k])) { return k; }
    }
    return null;
  }
  /* 日期条可回溯的天数：至少 30 天，覆盖到最早一条已录作业（上限 400 天） */
  function hwSpanDays() {
    var span = 30, all = loadHw2(), min = null;
    Object.keys(all).forEach(function (k) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(k) && (!min || k < min)) { min = k; }
    });
    if (min) {
      var t = new Date(); t.setHours(0, 0, 0, 0);
      var n = Math.round((t - dateOfKey(min)) / 86400000) + 2;
      if (n > span) { span = Math.min(n, 400); }
    }
    return span;
  }
  /* 日期条数据：最早在前、今天在最后（左侧=更早，往左边滑还有更早的） */
  function hwDateList() {
    var t = new Date(); t.setHours(0, 0, 0, 0);
    var span = hwSpanDays(), arr = [];
    for (var i = span; i >= 0; i--) {
      var d = new Date(t); d.setDate(d.getDate() - i);
      arr.push(d);
    }
    return arr;
  }
  var hwShownKey = '';   /* 当前展示层实际渲染的日期（含回退），供下载用 */
  function renderHwDates() {
    var box = document.getElementById('hwDates');
    if (!box) { return; }
    var sel = hwDateKey(), tk = todayKey();
    box.innerHTML = hwDateList().map(function (d) {
      var k = keyOfDate(d);
      var cls = 'hw-day' + (k === sel ? ' is-sel' : '') + (k === tk ? ' is-today' : '');
      return '<button type="button" class="' + cls + '" data-dkey="' + k + '">' +
             pad2(d.getDate()) + '</button>';
    }).join('');
    var el = box.querySelector('.is-sel');
    if (el) {
      var target = el.offsetLeft - (box.clientWidth - el.offsetWidth) / 2;
      box.scrollLeft = Math.max(0, Math.min(target, box.scrollWidth - box.clientWidth));
    }
  }
  function setHwDate(key) {
    hwDateSel = key;
    renderHwDates();
    if (hwEditOpen && hwStep >= 3) { return; }  /* 详情步：仅换日期条，不动右侧预览 */
    if (hwEditOpen && hwStep === 2 && hwSelSubj) { hwSubjSel = -1; renderSubjectHw(hwSelSubj); paintSubjSel(); }
    else { renderHw(); }
  }
  /* 日期条点选：切换选中日期（编辑/展示同步跟随） */
  document.getElementById('hwDates').addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('.hw-day') : null;
    if (!b) { return; }
    setHwDate(b.getAttribute('data-dkey'));
  });
  function renderSubjectHw(subj) {
    var day = loadHw2()[hwDateKey()] || {};
    var lines = hwNormVal(day[subj]).map(hwItemLine).filter(Boolean);
    document.getElementById('hwTitle').textContent = subj + '作业';
    hwTitlePlain = subj + '作业';
    /* 与抽屉展示同款版式：多条自动编号，正文数字新罗马体；编辑态可 ↑↓ 框选 */
    document.getElementById('hwBody').innerHTML = lines.length
      ? '<div class="hw-list">' + hwSelItemsHTML(lines) + '</div>'
      : '<div class="hw-empty">暂无' + subj + '作业</div>';
    /* 选择方式页已有「再加」暂存：重绘后把本批次虚线预览接回去 */
    if (hwStep === 2 && hwPending.length) { applyHwPrevItem(); }
  }
  /* 第2步预览：在通用条目版式上加 data-hwsel 便于框选（序号/字体与展示一致） */
  function hwSelItemsHTML(lines) {
    return lines.map(function (l, i) {
      var idx = lines.length > 1 ? '<span class="hw-idx">' + (i + 1) + '.</span>' : '';
      return '<div class="hw-item" data-hwsel="' + i + '">' + idx +
             '<span class="hw-it">' + escNum(l) + '</span></div>';
    }).join('');
  }
  /* ---- 第2步：右侧本科预览的条目框选（↑↓），7=修改 / 8=删除 作用于选中项 ---- */
  var hwSubjSel = -1;   /* 选中条目下标；-1=无 */
  /* 本科目条目数组（旧行/结构化统一归一，下标即编辑/删除定位） */
  function hwSubjectItems(subj) {
    subj = subj || hwSelSubj;
    var day = loadHw2()[hwDateKey()] || {};
    return hwNormVal(day[subj]);
  }
  /* 本科目展示行（与条目数组一一对应） */
  function hwSubjectLines(subj) {
    return hwSubjectItems(subj).map(hwItemLine).filter(Boolean);
  }
  /* 框选胶囊：移到选中条目位置并贴合其尺寸（切换=平移+伸缩，无渐变） */
  function paintSubjSel() {
    clampSubjSel();
    var body = document.getElementById('hwBody');
    var pill = document.getElementById('hwSubjPill');
    var els = body.querySelectorAll('.hw-item[data-hwsel]');
    var it = null;
    for (var i = 0; i < els.length; i++) {
      if (Number(els[i].getAttribute('data-hwsel')) === hwSubjSel) { it = els[i]; break; }
    }
    if (!it) { if (pill) { pill.style.display = 'none'; } return; }
    placeFloatPill(body, 'hwSubjPill', it, !pill);
  }
  function clampSubjSel() {
    var len = hwSubjectItems().length;
    if (!len) { hwSubjSel = -1; return; }
    if (hwSubjSel < 0 || hwSubjSel >= len) { hwSubjSel = len - 1; } /* 越界/未选 → 落在最近添加的一条 */
  }
  function moveSubjSel(delta) {
    var len = hwSubjectItems().length;
    if (!len) { return; }
    clampSubjSel();
    var next = hwSubjSel + delta;
    if (next < 0 || next >= len) { shakePill('hwSubjPill'); return; } /* 到头：不轮回，轻微晃动 */
    hwSubjSel = next;
    paintSubjSel();
  }
  /* ---- 详情/回顾步：右栏的「本批次」实时预览 ----
     批次 = 已「再加」的暂存项 + 当前正在录的这一条：新增时接在本科已写作业之后，
     「修改」时则顶替被改条目所在位置，序号全程与最终写入版式一致。
     还没点「完成」就还没真正写进作业，所以详情/回顾一律虚线：
     单条=虚线胶囊，多条=一个虚线矩形整体框住（不显示实线浮动胶囊）。
     列表整体重绘（序号与最终写入后的版式一致），保留滚动位置；向下超出时才滚到预览 */
  function hwPrevActive() {
    if (!hwEditOpen || !hwSelSubj) { return false; }
    /* 选择方式页：只要已有「再加」暂存，就在右侧继续显示本批次预览，不能清空 */
    if (hwStep === 2) { return hwPending.length > 0; }
    if (hwStep === 3) { return hwSelType !== '改正'; } /* 改正数字步还没有文本，无预览 */
    if (hwStep === 4 && hwSelType === '改正') { return true; } /* 改正来源步：同样实时预览最终行 */
    return isReviewStep();
  }
  function hwPrevLines() {
    var out = [];
    for (var i = 0; i < hwPending.length; i++) {
      var p = hwPending[i];
      out.push(p.note ? p.line + '（' + p.note + '）' : p.line);
    }
    /* 「再加」刚清空输入时，卷纸空输入仍会被算成「1张卷纸」；选择方式页
       只预览已暂存的上一批，不要把这条空 current 也算进去。 */
    if (!(hwStep === 2 && hwMoreSnap)) {
      var cur = currentReviewLine();
      if (cur) { out.push(cur); }
    }
    return out;
  }
  function removeHwPrevItem() {
    /* 本科暂无已写作业时，预览就是列表唯一内容：撤掉后还原空态文案 */
    var body = document.getElementById('hwBody');
    if (body) {
      var prevs = body.querySelectorAll('.hw-prev-box, .hw-item-prev');
      for (var i = prevs.length - 1; i >= 0; i--) {
        if (prevs[i].parentNode) { prevs[i].parentNode.removeChild(prevs[i]); }
      }
      var list = body.querySelector('.hw-list');
      if (list && !list.children.length) {
        list.parentNode.removeChild(list);
        if (!body.querySelector('.hw-empty') && (hwStep === 3 || isReviewStep())) {
          body.innerHTML = '<div class="hw-empty">暂无' + (hwSelSubj || '') + '作业</div>';
        }
      }
    }
    var pill = document.getElementById('hwSubjPill');
    if (pill && hwStep !== 2) { pill.style.display = 'none'; } /* 第2步的框选胶囊由 paintSubjSel 管 */
  }
  function applyHwPrevItem() {
    var body = document.getElementById('hwBody');
    if (!body) { return; }
    if (!hwPrevActive()) { removeHwPrevItem(); return; }
    var prev = hwPrevLines();
    if (!prev.length) { removeHwPrevItem(); return; }
    var lines = hwSubjectLines(hwSelSubj);
    /* 「修改」进行中：虚线预览顶替被改条目的位置（完成时也是原位替换），
       不再在列表末尾凭空多出一条 */
    var at = (hwEditTarget && hwEditTarget.subj === hwSelSubj && hwEditTarget.index < lines.length)
      ? hwEditTarget.index : -1;
    var head = at >= 0 ? lines.slice(0, at) : lines;
    var tail = at >= 0 ? lines.slice(at + 1) : [];
    var total = head.length + prev.length + tail.length;
    var multi = prev.length > 1;
    function row(l, num, isPrev, selIdx) {
      var idx = total > 1 ? '<span class="hw-idx">' + num + '.</span>' : '';
      return '<div class="hw-item' + (isPrev ? ' hw-item-prev' : '') + '"' +
             (isPrev ? '' : ' data-hwsel="' + selIdx + '"') + '>' + idx +
             '<span class="hw-it">' + escNum(l) + '</span></div>';
    }
    var headHTML = head.map(function (l, i) { return row(l, i + 1, false, i); }).join('');
    var prevHTML = prev.map(function (l, i) { return row(l, head.length + i + 1, true); }).join('');
    var tailHTML = tail.map(function (l, i) { return row(l, head.length + prev.length + i + 1, false, at + 1 + i); }).join('');
    var sc = body.scrollTop;
    body.innerHTML = '<div class="hw-list">' + headHTML +
      (multi ? '<div class="hw-prev-box">' + prevHTML + '</div>' : prevHTML) + tailHTML + '</div>';
    body.scrollTop = sc;
    /* 预览一律虚线：实线浮动胶囊在详情/回顾步不出现；选择方式页仍要保留框选胶囊 */
    var pill = document.getElementById('hwSubjPill');
    if (pill) { pill.style.display = hwStep === 2 ? '' : 'none'; }
    if (hwStep === 2) { paintSubjSel(); }
    var els = body.querySelectorAll('.hw-item-prev');
    var lastEl = els.length ? els[els.length - 1] : null;
    if (!lastEl) { return; }
    var bottom = lastEl.offsetTop + lastEl.offsetHeight;
    if (bottom > body.scrollTop + body.clientHeight) { body.scrollTop = bottom - body.clientHeight; }
  }
  document.getElementById('hwBody').addEventListener('click', function (e) {
    if (!hwEditOpen || hwStep !== 2) { return; }
    var it = e.target.closest ? e.target.closest('.hw-item[data-hwsel]') : null;
    if (!it) { return; }
    hwSubjSel = Number(it.getAttribute('data-hwsel'));
    paintSubjSel();
  });
  /* ---- 第2步「删除」：删掉选中那一条且重写该科目；「修改」：反向解析该条填回编辑器，
     原条目以 hwEditTarget 记账，完成时原位替换（不完成则原样保留，绝不丢数据） ---- */
  function writeSubjectItems(subj, items) {
    var all = loadHw2(); var dk = hwDateKey();
    var day = all[dk] || (all[dk] = {});
    if (items.length) { day[subj] = hwSerializeItems(items); } else { delete day[subj]; }
    hwSaveHw(all);
  }
  function deleteSubjLine() {
    var items = hwSubjectItems();
    clampSubjSel();
    if (hwSubjSel < 0) { return; }
    var gone = items.splice(hwSubjSel, 1)[0];
    hwConsumeHist('删除单条作业，' + (hwItemLine(gone) || hwSelSubj));
    writeSubjectItems(hwSelSubj, items);
    hwSubjSel = Math.min(hwSubjSel, items.length - 1);
    renderSubjectHw(hwSelSubj);
    paintSubjSel();
    showSnack('已删除作业，' + (hwItemLine(gone) || hwSelSubj), { pos: 'left', life: 5, action: { onClick: hwUndo } });
  }
  /* 【仅旧版文本行】把展示行反向解析回编辑器状态（最佳努力，覆盖已知格式；带备注的括号先剥离）。
     资源版本 2.1 起新条目为结构化存储，修改时直接取字段、不走本函数；此处保留作向下兼容读取 */
  function parseHwLine(raw) {
    var line = String(raw).trim(), note = '';
    var mn = /（([^）]*)）\s*$/.exec(line);
    if (mn) { note = mn[1]; line = line.slice(0, mn.index).trim(); }
    var r = { note: note, fixNum: null, v: '', a: '', b: '', t: '', c: '', pm: '', type: '其他' };
    if (hwSelSubj === '其他') {
      /* 科目「其他」：条目统一为「名称：内容」，反解析回「名称/内容」双框 */
      var mi = line.indexOf('：');
      r.type = '其他科目';
      if (mi >= 0) { r.t = line.slice(0, mi); r.c = line.slice(mi + 1); } else { r.c = line; }
      return r;
    }
    if (/^练习册《(.+)》$/.test(line)) {
      r.type = '练习册'; r.pt = /^练习册《(.+)》$/.exec(line)[1]; return r;
    }
    if (/^练习册p(.+)～p(.+)$/.test(line)) {
      var mp = /^练习册p(.+)～p(.+)$/.exec(line);
      r.type = '练习册'; r.a = mp[1]; r.b = mp[2]; return r;
    }
    if (line === '1张卷纸') { r.type = '卷纸'; r.v = ''; return r; } /* 留空卷纸的反解析 */
    var mf = /^(.*?)(错1练(\d+)|只改正)$/.exec(line); /* 前缀可为空（只改正单独出现） */
    if (mf) {
      r.type = '改正';
      r.fixNum = mf[3] ? parseInt(mf[3], 10) : 0;
      r.v = parsePaper(mf[1]);
      return r;
    }
    var mz = /^([0-9][0-9.\-]*)张卷纸$/.exec(line); /* 张模式行（「1张卷纸」已在上面按智能留空解析） */
    if (mz) { r.type = '卷纸'; r.pm = '张'; r.v = mz[1]; return r; }
    var mt = /^([0-9][0-9.\-]*)套卷纸$/.exec(line);
    if (mt) { r.type = '卷纸'; r.pm = '套'; r.v = mt[1]; return r; }
    if (/在作业本$/.test(line)) { r.type = '作业本'; r.v = line.replace(/在作业本$/, ''); return r; }
    if (/^背诵/.test(line)) { r.type = '背诵'; r.v = line.replace(/^背诵/, ''); return r; }
    if (/卷纸/.test(line)) { r.type = '卷纸'; r.v = parsePaper(line); return r; }
    r.type = '其他'; r.v = line;
    return r;
  }
  function parsePaper(s) { /* 「12号卷纸」→12；「卷纸《x》」/「卷纸x」→x；「1张卷纸」→''（留空卷纸） */
    if (s === '1张卷纸') { return ''; }
    var m = /^(\d+)号卷纸$/.exec(s);
    if (m) { return m[1]; }
    if (/^卷纸《(.+)》$/.test(s)) { return /^卷纸《(.+)》$/.exec(s)[1]; }
    if (/^卷纸(.+)$/.test(s)) { return /^卷纸(.+)$/.exec(s)[1]; }
    return s;
  }
  var hwEditTarget = null; /* { subj, index } 修改中的原条目：完成时原位替换 */
  function editSubjLine() {
    var items = hwSubjectItems();
    clampSubjSel();
    if (hwSubjSel < 0) { return; }
    var it = items[hwSubjSel], r;
    if (it.entry) {
      /* 结构化条目：点击哪个区块就取回哪个区块的变量，零反解析 */
      var e = it.entry;
      r = { type: e.type, fixNum: (e.fixNum == null ? null : e.fixNum), note: e.note || '', pm: e.pm || '',
            v: e.v || '', a: e.a || '', b: e.b || '', pt: e.pt || '', t: e.t || '', c: e.c || '' };
    } else {
      r = parseHwLine(it.legacy); /* 旧版文本行：保留原反解析逻辑（向下兼容） */
    }
    hwEditTarget = { subj: hwSelSubj, index: hwSubjSel };
    hwBackToReview = false; /* 从选方式页修改已有条目：返回应回选方式页，不回回顾 */
    hwSelType = r.type; hwFixNum = r.fixNum; hwNote = r.note;
    hwPending = []; hwSelItem = null;
    document.getElementById('hwInput').value = r.v;
    document.getElementById('hwPgA').value = r.a;
    document.getElementById('hwPgB').value = r.b;
    document.getElementById('hwPgTitle').value = r.pt || '';
    hwPgMode = (r.pt || '').trim() ? 'title' : 'pg';
    syncPgMode();
    hwPaperMode = r.pm || 'smart'; /* 卷纸量词模式随条目原位还原（进详情步时 syncPaperMode 同步） */
    document.getElementById('hwInputT').value = r.t;
    document.getElementById('hwInputC').value = r.c;
    markKey(null);
    swapNumpad(r.type === '改正' ? 4 : 3); /* 改正已知次数：直接进来源步；其余进详情步 */
  }

  /* ---- 第2步「清空」：两段式删除本科目今日全部作业。
     首次点 9 弹确认窗（点遮罩/取消=退出）；确认窗开着再点 9（或红色「删除」）执行 ---- */
  var hwWipeOpen = false;
  function openWipeConfirm() {
    if (hwWipeOpen) { return; }
    hwWipeOpen = true;
    var box = document.getElementById('hwWipeConfirm');
    box.hidden = false;
    requestAnimationFrame(function () { box.classList.add('show'); });
  }
  function closeWipeConfirm() {
    var box = document.getElementById('hwWipeConfirm');
    box.classList.remove('show');
    hwWipeOpen = false;
    setTimeout(function () { box.hidden = true; }, 300);
  }
  function wipeSubjectHw() {
    hwConsumeHist('清空作业，' + hwSelSubj);
    var all = loadHw2(); var dk = hwDateKey();
    if (all[dk]) { delete all[dk][hwSelSubj]; }
    hwSaveHw(all);
    hwEditTarget = null; /* 数据已清，替换记账作废 */
    renderSubjectHw(hwSelSubj); /* 右侧预览立即变「暂无」 */
    closeWipeConfirm();
    showSnack('已清空作业，' + hwSelSubj, { pos: 'left', life: 5, action: { onClick: hwUndo } });
  }
  document.getElementById('hwWipeCancel').addEventListener('click', closeWipeConfirm);
  document.getElementById('hwWipeOk').addEventListener('click', wipeSubjectHw);
  document.getElementById('hwWipeConfirm').addEventListener('click', function (e) {
    if (e.target === this) { closeWipeConfirm(); } /* 点弹窗以外（遮罩）=退出 */
  });
  /* 确认窗开着时按任意键：9=执行清空，其余键一律取消（捕获阶段拦截，不透传） */
  document.addEventListener('keydown', function (e) {
    if (!hwWipeOpen) { return; }
    e.preventDefault(); e.stopPropagation();
    if (e.key === '9' || e.code === 'Numpad9') { wipeSubjectHw(); } else { closeWipeConfirm(); }
  }, true);

  /* ---- 第1步「重置」：重置今天全部科目作业。
     点击「重置」按钮打开确认窗，仅把滑杆拖到尽头松手才执行；任意按键/点遮罩=取消 ---- */
  var hwResetOpen = false;
  function openResetConfirm() {
    if (hwResetOpen) { return; }
    hwResetOpen = true;
    resetSlideVisual();
    var box = document.getElementById('hwResetConfirm');
    box.hidden = false;
    requestAnimationFrame(function () { box.classList.add('show'); });
  }
  function closeResetConfirm() {
    var box = document.getElementById('hwResetConfirm');
    box.classList.remove('show');
    hwResetOpen = false;
    setTimeout(function () { box.hidden = true; }, 300);
  }
  function executeResetHw() {
    hwConsumeHist('重置今日作业');
    var all = loadHw2(); var dk = hwDateKey();
    delete all[dk]; /* 重置今天全部科目 */
    hwSaveHw(all);
    hwPending = []; hwSelItem = null; /* 内存暂存一并丢弃，防止写回已删数据 */
    hwEditTarget = null; /* 数据已重置，替换记账作废 */
    if (hwStep === 1) { renderHw(); } /* 第1步右栏=整科预览 */
    else if (hwSelSubj) { renderSubjectHw(hwSelSubj); }
    closeResetConfirm();
    showSnack('已重置今日作业', { pos: 'left', life: 5, action: { onClick: hwUndo } });
  }
  document.getElementById('hwResetConfirm').addEventListener('click', function (e) {
    if (e.target === this) { closeResetConfirm(); } /* 点弹窗以外（遮罩）=取消 */
  });
  document.getElementById('hwResetBtn').addEventListener('click', openResetConfirm); /* 触摸按钮：直接弹滑动重置确认窗 */
  /* 确认窗开着时按任意键：一律取消（捕获阶段拦截，不透传）——重置只能靠滑动，无按键路径 */
  document.addEventListener('keydown', function (e) {
    if (!hwResetOpen) { return; }
    e.preventDefault(); e.stopPropagation();
    closeResetConfirm();
  }, true);
  /* 滑杆：拖到尽头=执行重置；中途松手回弹（取消本次滑动，弹窗保持） */
  var slideTrack = document.getElementById('hwSlide');
  var slideThumb = document.getElementById('hwSlideThumb');
  var slideFill = document.getElementById('hwSlideFill');
  var slideText = document.getElementById('hwSlideText');
  var slideDrag = null; /* {startX, startOff} */
  function slideMaxOff() { return Math.max(0, slideTrack.clientWidth - slideThumb.offsetWidth); }
  function slideCurOff() {
    var m = /translate\(([-\d.]+)px/.exec(slideThumb.style.transform || '');
    return m ? parseFloat(m[1]) : 0;
  }
  function slidePaint(off, anim) {
    slideThumb.style.transition = anim ? 'transform 0.3s cubic-bezier(0.4, 0, 0.2, 1)' : 'none';
    slideFill.style.transition = anim ? 'width 0.3s cubic-bezier(0.4, 0, 0.2, 1)' : 'none';
    slideThumb.style.transform = 'translate(' + off + 'px, -50%)';
    slideFill.style.width = (off + slideThumb.offsetWidth / 2) + 'px';
    var max = slideMaxOff();
    var arrived = max && off >= max - 6;
    slideText.textContent = arrived ? '松手来重置' : '滑动以重置';
    slideText.classList.toggle('arrived', !!arrived);
    slideText.style.opacity = arrived ? '1' : (max ? String(Math.max(0, 1 - off / max)) : '');
  }
  function resetSlideVisual() { slidePaint(0, true); }
  slideThumb.addEventListener('pointerdown', function (e) {
    if (!hwResetOpen) { return; }
    slideDrag = { startX: e.clientX, startOff: slideCurOff() };
    try { slideThumb.setPointerCapture(e.pointerId); } catch (err) {}
    slidePaint(slideDrag.startOff, false);
    e.preventDefault();
  });
  slideThumb.addEventListener('pointermove', function (e) {
    if (!slideDrag) { return; }
    var off = slideDrag.startOff + (e.clientX - slideDrag.startX);
    slidePaint(Math.min(slideMaxOff(), Math.max(0, off)), false);
  });
  function slideRelease(e) {
    if (!slideDrag) { return; }
    var off = slideDrag.startOff + (e.clientX - slideDrag.startX);
    slideDrag = null;
    if (off >= slideMaxOff() - 6) { slidePaint(slideMaxOff(), false); executeResetHw(); } /* 到位松手=执行 */
    else { closeResetConfirm(); } /* 未到位松手=取消，直接隐藏弹窗 */
  }
  slideThumb.addEventListener('pointerup', slideRelease);
  slideThumb.addEventListener('pointercancel', slideRelease);

  /* ---- 非今日日期补录确认：选完科目但选中日不是今天时弹出提醒。
     左灰「继续补录」=保留选中日继续；右绿「返回今日」=切回今天再继续 ---- */
  var hwDateAskOpen = false;
  function cnMonthDayWeek(key) { /* YYYY-MM-DD → 「8月28日（周一）」 */
    var d = dateOfKey(key);
    return (d.getMonth() + 1) + '月' + d.getDate() + '日（周' + IMP_WEEK_CN[d.getDay()] + '）';
  }
  function openDateAsk() {
    if (hwDateAskOpen) { return; }
    hwDateAskOpen = true;
    document.getElementById('hwDateAskMsg').textContent =
      '你所录入的是' + cnMonthDayWeek(hwDateKey()) + '的作业，今天是' + cnMonthDayWeek(todayKey()) +
      '，你编辑的并不是今天的作业(￣ω￣;)';
    var box = document.getElementById('hwDateAsk');
    box.hidden = false;
    requestAnimationFrame(function () { box.classList.add('show'); });
  }
  function closeDateAsk() {
    var box = document.getElementById('hwDateAsk');
    box.classList.remove('show');
    hwDateAskOpen = false;
    setTimeout(function () { box.hidden = true; }, 300);
  }
  function dateAskChoose(goToday) { /* true=返回今日（切回今天） / false=继续补录（保留选中日） */
    closeDateAsk();
    if (goToday) { setHwDate(todayKey()); } /* 第1步：setHwDate 会刷新右栏预览 */
    swapNumpad(2);
  }
  document.getElementById('hwDateAskKeep').addEventListener('click', function () { dateAskChoose(false); });
  document.getElementById('hwDateAskToday').addEventListener('click', function () { dateAskChoose(true); });
  document.getElementById('hwDateAsk').addEventListener('click', function (e) {
    if (e.target === this) { dateAskChoose(false); } /* 点弹窗以外=默认按「继续补录」放行 */
  });
  /* 弹窗开着时按键一律拦截（避免误触底层键位），Esc=按「继续补录」放行 */
  document.addEventListener('keydown', function (e) {
    if (!hwDateAskOpen) { return; }
    e.preventDefault(); e.stopPropagation();
    if (e.key === 'Escape') { dateAskChoose(false); }
  }, true);

  /* ---- 全屏作业右上角「更多」下拉菜单：点图标竖向弹出「自动展示 / 导出数据」，
     点选项 / 点别处 / Esc 均收起（两个选项的具体功能后续接入，本轮先做菜单本体） ---- */
  var hwMoreOpen = false;
  function openHwMore() {
    if (hwMoreOpen) { return; }
    hwMoreOpen = true;
    var menu = document.getElementById('hwMoreMenu');
    menu.hidden = false;
    requestAnimationFrame(function () { menu.classList.add('show'); });
    document.getElementById('hwMoreBtn').setAttribute('aria-expanded', 'true');
  }
  function closeHwMore() {
    if (!hwMoreOpen) { return; }
    hwMoreOpen = false;
    var menu = document.getElementById('hwMoreMenu');
    menu.classList.remove('show');
    document.getElementById('hwMoreBtn').setAttribute('aria-expanded', 'false');
    setTimeout(function () { menu.hidden = true; }, 320);
  }
  document.getElementById('hwMoreBtn').addEventListener('click', function (e) {
    e.stopPropagation(); /* 别让冒泡到文档的 click 把刚打开的菜单立刻收掉 */
    if (hwMoreOpen) { closeHwMore(); } else { openHwMore(); }
  });
  /* 点菜单以外任意处收起 */
  document.addEventListener('click', function (e) {
    if (!hwMoreOpen) { return; }
    if (document.getElementById('hwMoreWrap').contains(e.target)) { return; }
    closeHwMore();
  });
  /* Esc 收起（capture 阶段优先拦截，避免同时触发退出全屏等其他 Esc 逻辑） */
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || !hwMoreOpen) { return; }
    e.preventDefault(); e.stopPropagation();
    closeHwMore();
  }, true);
  document.getElementById('hwMoreAuto').addEventListener('click', function () {
    closeHwMore();
    openAutoShow(); /* 全屏作业「更多 → 自动展示」：打开时段设置窗口 */
  });
  document.getElementById('hwMoreExport').addEventListener('click', function () {
    closeHwMore();
    exportHwFile(); /* 导出作业缓存为 UTF-8 的 .hm8 文本文件 */
  });
  document.getElementById('hwMoreImport').addEventListener('click', function () {
    closeHwMore();
    document.getElementById('hwImpFile').click(); /* 选 .hm8 → 解析 → 慎重确认后覆盖 */
  });

  /* ---- 作业数据导出 / 导入 ----
     导出：把 badian.hw.v2 的全部缓存（近几天所有已录作业）写成 UTF-8 的 .hm8 文本文件；
     导入：解析 .hm8 → 警告确认后整体覆盖作业缓存，随后立刻可继续进单科编辑 ---- */
  function exportHwFile() {
    var all = loadHw2();
    var days = Object.keys(all).filter(function (k) { return /^\d{4}-\d{2}-\d{2}$/.test(k); });
    if (!days.length) { showToast('暂无可导出作业', '作业缓存是空的，先录入再导出'); return; }
    var out = {
      format: 'hm8', app: 'badian', type: 'homework', ver: 1, resVer: RES_VERSION,
      time: new Date().toISOString(), hw: all
    };
    /* 带 BOM：Windows 记事本等编辑器也能正确识别为 UTF-8 */
    var blob = new Blob(['\uFEFF' + JSON.stringify(out, null, 2)], { type: 'text/plain;charset=utf-8' });
    var d = new Date();
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'badian-homework-' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '.hm8';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 400);
    showSnack('导出成功，已导出 ' + days.length + ' 天作业', { pos: 'left' });
  }

  /* 只保留合法日期键与可识别的科目值（旧版字符串 / 新版条目数组），避免脏数据写进缓存 */
  function sanitizeHwPack(raw) {
    var out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return out; }
    Object.keys(raw).forEach(function (k) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) { return; }
      var day = raw[k];
      if (!day || typeof day !== 'object' || Array.isArray(day)) { return; }
      var clean = {};
      Object.keys(day).forEach(function (s) {
        var v = day[s];
        if (typeof v === 'string' || typeof v === 'number') {
          var t = String(v).trim();
          if (t) { clean[s] = t; } /* 旧版多行文本：原样保留，读取时自动归一 */
        } else if (Array.isArray(v)) {
          var items = [];
          v.forEach(function (el) {
            if (typeof el === 'string') {
              var s2 = el.trim();
              if (s2) { items.push(s2); }
            } else if (hwValidEntry(el)) {
              items.push(el);
            }
          });
          if (items.length) { clean[s] = items; }
        }
      });
      if (Object.keys(clean).length) { out[k] = clean; }
    });
    return out;
  }

  /* 资源版本核对：文件 resVer 与当前 RES_VERSION 不一致 → 弹窗提示可能解码错误（仍尝试读取） */
  function resVerWarnText(fileVer) {
    if (String(fileVer) === RES_VERSION) { return ''; }
    return '文件资源版本为 ' + (fileVer == null ? '未知（旧版）' : fileVer) +
      '，与当前 ' + RES_VERSION + ' 不一致，可能出现解码错误，仍会尝试读取。';
  }
  var hwImpPending = null;
  var hwImpOpen = false;
  function openImpConfirm(hw, fileVer) {
    if (hwImpOpen) { return; }
    hwImpOpen = true;
    hwImpPending = hw;
    document.getElementById('hwImpMsg').textContent = resVerWarnText(fileVer) +
      '导入将用该文件（' + Object.keys(hw).length + ' 天作业）覆盖当前全部作业缓存，' +
      '覆盖后按 Ctrl+Z 可撤销。请慎重操作(๑•̀ㅂ•́)و';
    var box = document.getElementById('hwImpConfirm');
    box.hidden = false;
    requestAnimationFrame(function () { box.classList.add('show'); });
  }
  function closeImpConfirm() {
    var box = document.getElementById('hwImpConfirm');
    box.classList.remove('show');
    hwImpOpen = false;
    hwImpPending = null;
    setTimeout(function () { box.hidden = true; }, 300);
  }
  function doImportHw() {
    var hw = hwImpPending;
    if (!hw) { closeImpConfirm(); return; }
    hwConsumeHist('导入作业数据');
    try {
      localStorage.setItem(HW_KEY_V2, JSON.stringify(hw));
    } catch (e) {
      closeImpConfirm();
      showToast('导入失败', '本地存储写入失败');
      return;
    }
    hwPushDesktopSnapshot(hw); /* 导入覆盖后桌面作业小组件同步刷新 */
    /* 覆盖后立刻恢复可编辑：清掉内存暂存，刷新当前预览（编辑态则刷新所在单科预览） */
    hwPending = []; hwSelItem = null; hwEditTarget = null;
    if (hwEditOpen) {
      if (hwStep === 1) { renderHw(); } else if (hwSelSubj) { renderSubjectHw(hwSelSubj); }
    } else if (drawerOpen) { renderHw(); }
    var n = Object.keys(hw).length;
    closeImpConfirm();
    showSnack('导入成功，已覆盖导入 ' + n + ' 天作业，可直接进单科继续编辑', { pos: 'left' });
  }
  document.getElementById('hwImpCancel').addEventListener('click', closeImpConfirm);
  document.getElementById('hwImpOk').addEventListener('click', doImportHw);
  document.getElementById('hwImpConfirm').addEventListener('click', function (e) {
    if (e.target === this) { closeImpConfirm(); } /* 点弹窗以外=取消 */
  });
  /* 确认窗开着时按键全部吃掉：只有 Esc 取消，回车/空格不会误触发覆盖 */
  document.addEventListener('keydown', function (e) {
    if (!hwImpOpen) { return; }
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.key === 'Escape') { closeImpConfirm(); }
  }, true);

  var hwImpFile = document.getElementById('hwImpFile');
  hwImpFile.addEventListener('change', function () {
    var f = hwImpFile.files && hwImpFile.files[0];
    hwImpFile.value = ''; /* 允许重复选择同一文件 */
    if (!f) { return; }
    var fr = new FileReader();
    fr.onload = function () {
      var pack = null;
      try { pack = JSON.parse(String(fr.result).replace(/^\uFEFF/, '')); } catch (e) { pack = null; }
      if (!pack || pack.format !== 'hm8' || !pack.hw) {
        showToast('导入失败', '不是有效的 .hm8 作业文件');
        return;
      }
      var hw = sanitizeHwPack(pack.hw);
      if (!Object.keys(hw).length) { showToast('导入失败', '该文件里的作业数据无法解码'); return; }
      openImpConfirm(hw, pack.resVer);
    };
    fr.readAsText(f, 'utf-8');
  });

  /* 键盘：H 直接进入作业编辑；编辑中数字键 1-0 按当前步骤选择 */
  var HW_KEY_ORDER = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'];
  document.addEventListener('keydown', function (e) {
    /* 备注输入态：物理 Ctrl = 点击「快捷」键帽（按下 Ctrl 时 ctrlKey 本身为 true，
       必须先于下面的修饰键拦截处理，否则永远走不到） */
    if (hwEditOpen && hwNoteMode && (e.key === 'Control' || e.code === 'ControlLeft' || e.code === 'ControlRight')) {
      e.preventDefault(); activateKey('Ctrl'); return;
    }
    if (e.ctrlKey || e.altKey || e.metaKey) { return; }
    var t = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '';
    if (hwEditOpen && hwStep >= 3) {
      /* 详情步：Enter=下一步、加号（主键盘/小键盘）=返回；
         小数点不再占用——文本框里正常输入（课时如 15.4，含中文输入法）；
         改正数字步数字键直选 */
      if (e.key === 'Enter' || e.code === 'NumpadEnter') { e.preventDefault(); activateKey('Enter'); return; }
      if (e.key === '+' || e.code === 'NumpadAdd') { e.preventDefault(); activateKey('+'); return; }
      /* 回顾步：↑↓=切换胶囊；0=备注；小数点（主键盘 . / 小键盘 Del）=再加 */
      if (isReviewStep() && !hwNoteMode) {
        if (e.key === 'ArrowUp') { e.preventDefault(); moveRevSel(-1); return; }
        if (e.key === 'ArrowDown') { e.preventDefault(); moveRevSel(1); return; }
        if (e.key === '0' || e.code === 'Numpad0') { e.preventDefault(); activateKey('0'); return; }
        if (e.key === '.' || e.code === 'NumpadDecimal') { e.preventDefault(); activateKey('.'); return; }
      }
      /* 备注快捷态：1-5=各标签、0=自批改、小数点=上一步、左右=切胶囊焦点、退格=删词组（+ / Enter 走上面的通用分支） */
      if (hwQuickMode) {
        if (e.key === 'ArrowLeft') { e.preventDefault(); moveQuickFocus(-1); return; }
        if (e.key === 'ArrowRight') { e.preventDefault(); moveQuickFocus(1); return; }
        if (e.key === 'Backspace') { e.preventDefault(); activateKey('+'); return; }
        var qk = /^[0-9]$/.test(e.key) ? e.key : '';
        if (!qk) { var qm = /^Numpad([0-9])$/.exec(e.code || ''); if (qm) { qk = qm[1]; } }
        if (/^[0-5]$/.test(qk)) { e.preventDefault(); activateKey(qk); return; }
        if (e.key === '.' || e.code === 'NumpadDecimal') { e.preventDefault(); activateKey('Ctrl'); return; }
      }
      /* 练习册详情步：Tab 在双页码框间切换；↓=启用标题模式、↑=启用页码范围 */
      if (e.key === 'Tab' && hwStep === 3 && hwSelType === '练习册' && hwPgMode === 'pg') {
        e.preventDefault(); cycleHwPgFocus(); return;
      }
      if (hwStep === 3 && hwSelType === '练习册' && !hwNoteMode && !hwQuickMode) {
        if (e.key === 'ArrowDown') { e.preventDefault(); setPgMode(true); return; }
        if (e.key === 'ArrowUp') { e.preventDefault(); setPgMode(false); return; }
      }
      /* 卷纸详情步：↑↓ 切换量词模式（智能/张/套/卷号标题，切换方式同练习册页码⇄标题） */
      if (hwStep === 3 && hwSelType === '卷纸' && !hwNoteMode && !hwQuickMode) {
        if (e.key === 'ArrowDown') { e.preventDefault(); stepPaperMode(1); return; }
        if (e.key === 'ArrowUp') { e.preventDefault(); stepPaperMode(-1); return; }
      }
      if (hwStep === 3 && hwSelType === '改正') {
        var idx3 = HW_KEY_ORDER.indexOf(e.key);
        if (idx3 < 0) {
          var m3 = /^Numpad([0-9])$/.exec(e.code || '');
          if (m3) { idx3 = HW_KEY_ORDER.indexOf(m3[1]); }
        }
        if (idx3 >= 0) { e.preventDefault(); activateKey(HW_KEY_ORDER[idx3]); }
      }
      return;
    }
    if (hwEditOpen && hwStep === 1 && (e.key === 'Enter' || e.code === 'NumpadEnter')) {
      e.preventDefault(); exitHwEdit(); return; /* 第1步 Enter=直接进入全屏展示（不设键帽） */
    }
    if (t === 'input' || t === 'textarea' || t === 'select') { return; }
    if (document.body.classList.contains('exam') || document.body.classList.contains('locked')) { return; }
    if ((e.key || '').toLowerCase() === 'h') {
      if (launchOpen || aboutOpen || napOpen || sdOpen || indivOpen || moreOpen || dbOpen || impOpen ||
          widgetOpen || wheelOverlayOpen()) { return; }
      var ep = document.getElementById('examPanel');
      if (ep && !ep.hidden) { return; }
      e.preventDefault();
      enterHwEdit();
      return;
    }
    if (hwEditOpen) {
      /* 第2步：↑↓ 在右侧本科预览里框选作业条目（7=修改 / 8=删除 作用于选中项）；
         退格键同样是删除（「其他」科目数字键可能被占用，删除统一走退格键） */
      if (hwStep === 2 && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault(); moveSubjSel(e.key === 'ArrowUp' ? -1 : 1); return;
      }
      if (hwStep === 2 && e.key === 'Backspace') {
        e.preventDefault(); deleteSubjLine(); return;
      }
      /* 主键盘 1-0 与数字小键盘（Numpad，含未开 NumLock 时的 e.code）按当前步骤选择；
         小数点键=步骤2的「上一项」（键帽在经典小键盘 . 键位） */
      if (e.key === '.' || e.code === 'NumpadDecimal') { e.preventDefault(); activateKey('.'); return; }
      var idx = HW_KEY_ORDER.indexOf(e.key);
      if (idx < 0) {
        var m = /^Numpad([0-9])$/.exec(e.code || '');
        if (m) { idx = HW_KEY_ORDER.indexOf(m[1]); }
      }
      if (idx >= 0) { e.preventDefault(); activateKey(HW_KEY_ORDER[idx]); }
    }
  });

  /* ---- 长按主界面 1 秒：快捷导航。时钟缩小居中，四个容器从四边滑出
     左=作业 / 上=卡片 / 下=菜单 / 右=小黑板（占位，暂无功能）；
     点容器跳转对应功能，点时钟/空白/返回/Esc 回主界面 ---- */
  var launchOpen = false;
  var lpTimer = null, lpX = 0, lpY = 0;
  function lpCancel() { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } }
  function lpArmed() {
    /* 仅限纯净主界面：任何窗口（sheet-mode）/考试/锁定/沉浸/滚轮弹层/考试面板打开时不长按 */
    if (launchOpen) { return false; }
    if (document.body.classList.contains('sheet-mode') ||
        document.body.classList.contains('exam') ||
        document.body.classList.contains('locked') ||
        document.body.classList.contains('imm')) { return false; }
    if (wheelOverlayOpen()) { return false; }
    var ep = document.getElementById('examPanel');
    if (ep && !ep.hidden) { return false; }
    return true;
  }
  document.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'mouse' && e.button !== 0) { return; }
    lpCancel();
    if (!lpArmed()) { return; }
    if (e.target.closest && e.target.closest('button, input, select, textarea, a, .btn-cluster')) { return; }
    lpX = e.clientX; lpY = e.clientY;
    lpTimer = setTimeout(function () { lpTimer = null; enterLaunch(); }, 1000);
  });
  document.addEventListener('pointermove', function (e) {
    if (!lpTimer) { return; }
    if (Math.abs(e.clientX - lpX) > 12 || Math.abs(e.clientY - lpY) > 12) { lpCancel(); }
  });
  document.addEventListener('pointerup', lpCancel);
  document.addEventListener('pointercancel', lpCancel);
  window.addEventListener('blur', lpCancel);

  function enterLaunch() {
    if (launchOpen) { return; }
    launchOpen = true;
    syncSheetMode();
    var l = document.getElementById('launchLayer');
    l.hidden = false;
    void l.offsetWidth; /* 强制 reflow 后再加类，保证滑出过渡生效 */
    document.body.classList.add('launcher');
  }
  function exitLaunch() {
    if (!launchOpen) { return; }
    launchOpen = false;
    document.body.classList.remove('launcher');
    syncSheetMode();
    setTimeout(function () { document.getElementById('launchLayer').hidden = true; }, 460);
  }
  document.getElementById('launchLayer').addEventListener('click', function (e) {
    var panel = (e.target.closest && e.target.closest('.ln-panel')) || null;
    if (!panel) { exitLaunch(); return; } /* 点时钟/空白回主界面 */
    if (panel.dataset.act === 'none') { return; } /* 小黑板：占位，暂无功能 */
    var act = panel.dataset.act;
    exitLaunch();
    if (act === 'hw') { openDrawer(); }
    else if (act === 'widget') { openWidget(); }
    else if (act === 'menu') { openAbout(); }
  });

  /* ---- 重要日编辑器：与响度计同款容器（从入口图标放大展开） ----
     两个入口：菜单“重要日”应用 / 小组件重要日区域的编辑按钮；关闭后返回来源层 */
  var impWrap = document.getElementById('impWrap');
  var impOpen = false;
  var impFrom = 'menu'; /* 'menu' = 菜单应用进入 / 'widget' = 小组件编辑按钮进入 */
  function openImp(from, originEl) {
    if (impOpen || (from === 'menu' && !aboutOpen) || (from === 'widget' && !widgetOpen)) { return; }
    impOpen = true;
    impFrom = from;
    if (window.__impAutoStop) { window.__impAutoStop(); } /* 编辑器浮层打开时暂停小组件轮播 */
    syncSheetMode();
    renderImpList(); /* 每次进入刷新列表 */
    impWrap.hidden = false;
    document.getElementById('impShade').hidden = false;
    requestAnimationFrame(function () {
      document.getElementById('impShade').classList.add('show');
    });
    /* transform-origin 对准入口图标中心：从图标原位放大展开（同响度计做法） */
    var wX = impWrap.offsetLeft, wY = impWrap.offsetTop;
    var wW = impWrap.offsetWidth, wH = impWrap.offsetHeight;
    if (originEl) {
      var r = originEl.getBoundingClientRect();
      impWrap.style.transformOrigin =
        ((r.left + r.width / 2 - wX) / wW * 100).toFixed(1) + '% ' +
        ((r.top + r.height / 2 - wY) / wH * 100).toFixed(1) + '%';
    } else {
      impWrap.style.transformOrigin = '50% 50%';
    }
    if (from === 'menu') { closeAbout(); } else { closeWidget(); } /* 来源层隐藏，展开动画同时进行 */
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { impWrap.classList.add('show'); });
    });
  }
  function closeImp(returnToSource) {
    if (!impOpen) { return; }
    impOpen = false;
    syncSheetMode();
    document.getElementById('impShade').classList.remove('show');
    setTimeout(function () { document.getElementById('impShade').hidden = true; }, 400);
    impWrap.classList.remove('show');
    setTimeout(function () { impWrap.hidden = true; }, 520);
    /* 返回来源层（↑返回/Esc 时回菜单或小组件；↓主界面时不回） */
    if (returnToSource) {
      if (impFrom === 'widget') { openWidget(); if (window.__impAutoRestart) { window.__impAutoRestart(); } } /* 小组件仍开着：重启轮播 */
      else { openAbout(); }
    }
  }
  document.getElementById('appImp').addEventListener('click', function () {
    openImp('menu', document.querySelector('#appImp .app-ico'));
  });
  document.getElementById('impEditBtn').addEventListener('click', function () {
    openImp('widget', document.getElementById('impEditBtn'));
  });
  document.getElementById('impX').addEventListener('click', function () { closeImp(true); });

  /* ---- 重要日数据 v2（localStorage: badian.imp.v2，v1 一次性自动迁移） ---- */
  var IMP_KEY = 'badian.imp.v2';
  function migrateImpV1() {
    var old;
    try { old = JSON.parse(localStorage.getItem('badian.imp.v1')); } catch (e) { old = null; }
    if (!Array.isArray(old) || !old.length) {
      if (old !== null) { try { localStorage.removeItem('badian.imp.v1'); } catch (e) {} }
      return;
    }
    var base = Date.now();
    var list = old.map(function (it, i) {
      return {
        id: base + '-' + i + '-' + Math.random().toString(36).slice(2, 6), /* 唯一 ID */
        name: it.name || '未命名',
        mode: it.mode === 'cd' ? 'down' : 'up', /* v1: zheng→up / cd→down */
        start: it.start, end: it.end,
        style: 1, pin: false, ct: base + i
      };
    });
    try { localStorage.setItem(IMP_KEY, JSON.stringify(list)); } catch (e) {}
    try { localStorage.removeItem('badian.imp.v1'); } catch (e) {}
  }
  migrateImpV1();

  function loadImpList() {
    try { var v = JSON.parse(localStorage.getItem(IMP_KEY)); return Array.isArray(v) ? v : []; }
    catch (e) { return []; }
  }
  function saveImpList(list) {
    try { localStorage.setItem(IMP_KEY, JSON.stringify(list)); } catch (e) {}
  }

  /* ---- 工具（日期 / 转义 / 中文日期） ---- */
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function todayStr() {
    var n = new Date();
    return n.getFullYear() + '-' + pad2(n.getMonth() + 1) + '-' + pad2(n.getDate());
  }
  function parseDay(s) { /* 'YYYY-MM-DD' → 本地零点 Date */
    var p = s.split('-');
    return new Date(parseInt(p[0], 10), parseInt(p[1], 10) - 1, parseInt(p[2], 10));
  }
  function addDaysStr(s, n) {
    var d = parseDay(s);
    d.setDate(d.getDate() + n);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }
  function addYearsStr(s, n) {
    var p = s.split('-');
    return (parseInt(p[0], 10) + n) + '-' + p[1] + '-' + p[2];
  }
  function cnDate(s) { /* YYYY-MM-DD → 2026年10月4日 */
    var p = s.split('-');
    return parseInt(p[0], 10) + '年' + parseInt(p[1], 10) + '月' + parseInt(p[2], 10) + '日';
  }
  var IMP_WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];
  function cnDateFull(s) { /* YYYY-MM-DD → 2027年6月7日 星期日 */
    var p = s.split('-');
    var d = parseDay(s);
    return parseInt(p[0], 10) + '年' + parseInt(p[1], 10) + '月' + parseInt(p[2], 10) +
           '日 星期' + IMP_WEEK_CN[d.getDay()];
  }

  /* ---- 统一天数计算（编辑器列表 / 小组件 / 预览三处共用） ----
   * down 倒计时：d = 目标日 − 今天 → >0 还有 d 天 / =0 就是今天 / <0 已失效（仅倒计时存在失效）
   * up 正计时：d = 今天 − 事件日 → ≥0 已经 d 天（0 显示第 0 天）
   * pct = clamp((今天 − start) / (end − start), 0, 1)，供进度条 / 圆环
   */
  function impCalc(it) {
    var t = parseDay(todayStr()).getTime();
    var days, state, text, pct = null;
    if (it.mode === 'down') {
      days = Math.round((parseDay(it.end).getTime() - t) / 86400000);
      if (days > 0) { state = 'ok'; text = '还有 ' + days + ' 天'; }
      else if (days === 0) { state = 'today'; text = '就是今天'; }
      else { state = 'expired'; text = '已失效'; }
    } else {
      days = Math.round((t - parseDay(it.start).getTime()) / 86400000);
      state = 'ok';
      text = days === 0 ? '第 0 天' : '已经 ' + days + ' 天';
    }
    var span = Math.round((parseDay(it.end) - parseDay(it.start)) / 86400000);
    if (span > 0) {
      pct = Math.max(0, Math.min(1, Math.round((t - parseDay(it.start).getTime()) / 86400000) / span));
    }
    return { days: days, state: state, text: text, pct: pct };
  }
  function impExpired(it) { return impCalc(it).state === 'expired'; }

  /* ---- 卡片渲染（一套函数四处共用：添加窗预览 / 缩略图 / 编辑器右栏 / 小组件） ----
   * 样式 1 经典大数字款 / 2 右置大数字紧凑横条款 / 3 进度条款 / 4 圆环款
   * opts.sm = 小尺寸版（小组件页与缩略图）
   */
  function impRingSVG(pct) {
    var C = 2 * Math.PI * 42; /* r=42 周长 */
    var off = C * (1 - (pct == null ? 0 : pct));
    /* 先渲染满圈偏移，再由 impAnimRings 过渡到目标值（0.45s Material 缓动） */
    return '<svg class="ic-ring" viewBox="0 0 100 100">' +
      '<circle class="ring-bg" cx="50" cy="50" r="42" stroke-width="10"/>' +
      '<circle class="ring-fg" cx="50" cy="50" r="42" stroke-width="10" ' +
      'stroke-dasharray="' + C.toFixed(1) + '" stroke-dashoffset="' + C.toFixed(1) + '" data-off="' + off.toFixed(1) + '"/>' +
      '</svg>';
  }
  function impAnimRings(root) {
    if (!root) { return; }
    root.querySelectorAll('.ring-fg').forEach(function (el) {
      requestAnimationFrame(function () {
        requestAnimationFrame(function () { el.style.strokeDashoffset = el.getAttribute('data-off'); });
      });
    });
  }
  function impCardHTML(it, opts) {
    var c = impCalc(it);
    if (c.state === 'expired') { return ''; } /* 失效项任何地方都不渲染卡片 */
    opts = opts || {};
    var style = Math.min(4, Math.max(1, parseInt(it.style, 10) || 1));
    var name = esc(it.name || '未命名');
    var mainDate = cnDateFull(it.mode === 'down' ? it.end : it.start);
    var modeLabel = it.mode === 'down' ? '倒计时' : '正计时';
    var cls = 'imp-card s' + style + (opts.sm ? ' sm' : '');
    var idAttr = it.id ? ' data-id="' + esc(it.id) + '"' : '';
    /* 大数字（样式 1/2/4）：倒计时当天显「就是今天」，正计时第 0 天显「第 0 天」 */
    var bigNum;
    if (it.mode === 'down' && c.state === 'today') { bigNum = '<span class="ic-today">就是今天</span>'; }
    else if (it.mode === 'up' && c.days === 0) { bigNum = '<span class="ic-today">第 0 天</span>'; }
    else { bigNum = '<span class="ic-num">' + c.days + '</span><span class="ic-unit">天</span>'; }

    if (style === 1) {
      return '<div class="' + cls + '"' + idAttr + '>' +
        '<span class="ic-label"><i class="ic-dot"></i>' + modeLabel + '</span>' +
        bigNum +
        '<div class="ic-name">' + name + '</div>' +
        '<div class="ic-date">' + esc(mainDate) + '</div>' +
        '</div>';
    }
    if (style === 2) {
      return '<div class="' + cls + '"' + idAttr + '>' +
        '<div class="ic-left"><div class="ic-name">' + name + '</div>' +
        '<div class="ic-date">' + esc(mainDate) + '</div></div>' +
        '<div class="ic-right">' + bigNum + '</div>' +
        '</div>';
    }
    if (style === 3) {
      var passed = Math.max(0, Math.round((parseDay(todayStr()) - parseDay(it.start)) / 86400000));
      var total = Math.round((parseDay(it.end) - parseDay(it.start)) / 86400000);
      var pctTxt = c.pct == null ? '—' : Math.round(c.pct * 100) + '%';
      return '<div class="' + cls + '"' + idAttr + '>' +
        '<div class="ic-top"><span class="ic-name">' + name + '</span>' +
        '<span class="ic-pct">' + pctTxt + '</span></div>' +
        '<div class="ic-mid"><span class="ic-pre">' + esc(c.text) + '</span></div>' +
        '<div class="ic-bar"><div class="ic-bar-fill" style="width:' + (c.pct == null ? 0 : Math.round(c.pct * 100)) + '%"></div></div>' +
        '<div class="ic-sub"><span>已过 ' + passed + ' 天</span><span>共 ' + total + ' 天</span></div>' +
        '</div>';
    }
    /* 样式 4 · 圆环款 */
    return '<div class="' + cls + '"' + idAttr + '>' +
      '<div class="ic-ringwrap">' + impRingSVG(c.pct) +
      '<div class="ic-ringcenter">' + bigNum + '</div></div>' +
      '<div class="ic-right"><div class="ic-name">' + name + '</div>' +
      '<div class="ic-date">' + esc(mainDate) + '</div></div>' +
      '</div>';
  }

  /* 圆环渐变 stroke 引用（一次性注入隐藏 defs） */
  (function () {
    if (document.getElementById('impRingGrad')) { return; }
    var defs = '<svg width="0" height="0" style="position:absolute"><defs>' +
      '<linearGradient id="impRingGrad" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0" stop-color="rgba(44,150,120,0.65)"/>' +
      '<stop offset="1" stop-color="#2C9678"/>' +
      '</linearGradient></defs></svg>';
    document.body.insertAdjacentHTML('beforeend', defs);
  })();

  /* ---- 小组件可见项排序：置顶 → 倒计时剩余天数升序 → 正计时事件日降序 → 创建时间 ---- */
  function impSortVisible(list) {
    return list.filter(function (it) { return !impExpired(it); }).sort(function (a, b) {
      if (a.pin !== b.pin) { return a.pin ? -1 : 1; }
      if (a.mode === 'down' && b.mode === 'down') {
        var d = parseDay(a.end) - parseDay(b.end);
        if (d) { return d; }
      }
      if (a.mode === 'up' && b.mode === 'up') {
        var d2 = parseDay(b.start) - parseDay(a.start);
        if (d2) { return d2; }
      }
      return (a.ct || 0) - (b.ct || 0);
    });
  }

  /* ---- 分页填充：一页 2 张 + scroll-snap 横滑 + 底部圆点（小组件页与编辑器预览共用） ---- */
  function fillPager(pager, dots, items) {
    var html = '';
    for (var i = 0; i < items.length; i += 2) {
      html += '<div class="hist-page">' + impCardHTML(items[i], { sm: true }) +
              (items[i + 1] ? impCardHTML(items[i + 1], { sm: true }) : '') + '</div>';
    }
    pager.innerHTML = html;
    pager.hidden = false;
    var n = Math.ceil(items.length / 2);
    if (dots) {
      dots.hidden = n <= 1; /* 1 页时隐藏圆点 */
      var dh = '';
      for (var j = 0; j < n; j++) { dh += '<span class="dot' + (j === 0 ? ' on' : '') + '"></span>'; }
      dots.innerHTML = dh;
      pager.onscroll = function () {
        var idx = Math.max(0, Math.min(n - 1, Math.round(pager.scrollLeft / Math.max(1, pager.clientWidth))));
        for (var k = 0; k < dots.children.length; k++) { dots.children[k].classList.toggle('on', k === idx); }
      };
    }
    impAnimRings(pager); /* 圆环款入场动画：从满圈过渡到目标值 */
  }
  function clearPager(pager, dots, emptyEl) {
    if (emptyEl) { emptyEl.hidden = false; }
    pager.hidden = true; pager.innerHTML = '';
    if (dots) { dots.hidden = true; dots.innerHTML = ''; }
  }

  /* ---- 小组件重要日容器：排序 + 过滤失效 + 两卡/页翻页 ---- */
  function renderHistCards() {
    var pager = document.getElementById('histPager');
    var dots = document.getElementById('histDots');
    var empty = document.getElementById('histEmpty');
    var vis = impSortVisible(loadImpList());
    if (!vis.length) { clearPager(pager, dots, empty); window.__impAutoStop(); return; }
    empty.hidden = true;
    fillPager(pager, dots, vis);
    window.__impAutoRestart(); /* 渲染后按缓存间隔启动自动轮播 */
  }

  /* ---- 重要日自动轮播：每隔 indivCfg.impAuto 秒平滑滚动到下一页（循环），手动滑动重置计时 ---- */
  (function () {
    var timer = 0, idx = 0;
    function intervalSec() {
      return (indivCfg.impAuto >= 2 && indivCfg.impAuto <= 60 ? indivCfg.impAuto : 5) * 1000;
    }
    function stop() { if (timer) { clearInterval(timer); timer = 0; } }
    function start() {
      stop();
      var pager = document.getElementById('histPager');
      if (!widgetOpen || pager.hidden) { return; }
      var pages = pager.querySelectorAll('.hist-page').length;
      if (pages <= 1) { return; } /* 单页无需轮播 */
      idx = Math.round(pager.scrollLeft / Math.max(1, pager.clientWidth)) % pages; /* 从当前页续播 */
      timer = setInterval(function () {
        idx = (idx + 1) % pages;
        pager.scrollTo({ left: idx * pager.clientWidth, behavior: 'smooth' }); /* 平滑切换动画 */
      }, intervalSec());
    }
    document.getElementById('histPager').addEventListener('pointerdown', function () {
      if (timer) { start(); } /* 用户手动滑动：立即重置计时，从当前位置续播 */
    });
    window.__impAutoRestart = start;
    window.__impAutoStop = stop;
  })();
  window.__impAutoStop = window.__impAutoStop || function () {}; /* 轮播 IIFE 之前的调用兜底 */
  document.getElementById('histPager').addEventListener('click', function (e) {
    var card = e.target.closest('.imp-card');
    if (!card || !widgetOpen || impOpen) { return; }
    impSelId = card.getAttribute('data-id') || null;
    renderImpList(); /* 先选中再开编辑器 */
    openImp('widget', card); /* 点卡片：关小组件并打开编辑器（自动选中该条） */
  });
  /* 午夜零点由时钟 tick 触发：重算小组件天数 + 编辑器列表（若开着） */
  window.__onDayChange = function () {
    renderHistCards();
    if (impOpen) { renderImpList(); }
  };
  renderHistCards(); /* 首次渲染 */

  /* ---- 重要日编辑器列表：左栏（有效项 + 已失效灰化分组 + 删除）+ 右栏预览 ---- */
  var impSelId = null;
  function impRowHTML(it, c) {
    var sel = it.id === impSelId ? ' sel' : '';
    return '<div class="field-card imp-item' + sel + '" data-id="' + esc(it.id) + '">' +
      '<span class="imp-item-name">' + esc(it.name) + '</span>' +
      '<span class="imp-item-date">' + esc(cnDate(it.mode === 'down' ? it.end : it.start)) + '</span>' +
      '<span class="imp-tag">' + (it.mode === 'down' ? '倒计时' : '正计时') + '</span>' +
      '<span class="imp-days-pill">' + esc(c.text) + '</span>' +
      '<button class="imp-del" data-del="' + esc(it.id) + '" title="删除">' +
      '<img src="img/icon/svg/ic_public_delete.svg" alt="" draggable="false"></button>' +
      '</div>';
  }
  function renderImpList() {
    var el = document.getElementById('impList');
    var list = loadImpList();
    if (!list.length) {
      el.innerHTML = '<div class="imp-empty">没有</div>';
      refreshImpPreview();
      return;
    }
    var valid = impSortVisible(list);
    var expired = list.filter(impExpired);
    var html = '';
    valid.forEach(function (it) { html += impRowHTML(it, impCalc(it)); });
    if (expired.length) {
      html += '<div class="imp-exp-head">已失效</div>';
      expired.forEach(function (it) {
        html += '<div class="field-card imp-item expired">' +
          '<span class="imp-item-name">' + esc(it.name) + '</span>' +
          '<span class="imp-item-date">' + esc(cnDate(it.mode === 'down' ? it.end : it.start)) + '</span>' +
          '<span class="imp-days-pill">已失效</span>' +
          '<button class="imp-del" data-del="' + esc(it.id) + '" title="删除">' +
          '<img src="img/icon/svg/ic_public_delete.svg" alt="" draggable="false"></button>' +
          '</div>';
      });
    }
    el.innerHTML = html;
    refreshImpPreview();
  }
  function refreshImpPreview() {
    var hint = document.getElementById('impPrevHint');
    var pager = document.getElementById('impPrevPager');
    var dots = document.getElementById('impPrevDots');
    if (!impSelId) { clearPager(pager, dots, hint); return; }
    var vis = impSortVisible(loadImpList());
    var idx = -1;
    for (var i = 0; i < vis.length; i++) { if (vis[i].id === impSelId) { idx = i; break; } }
    if (idx < 0) { clearPager(pager, dots, hint); return; } /* 选中项已失效/被删 */
    hint.hidden = true;
    var pg = Math.floor(idx / 2); /* 选中项所在页（含一页两张的真实排版） */
    fillPager(pager, dots, vis.slice(pg * 2, pg * 2 + 2));
  }
  document.getElementById('impList').addEventListener('click', function (e) {
    var del = e.target.closest('.imp-del');
    if (del) { impDelete(del.getAttribute('data-del')); return; }
    var row = e.target.closest('.imp-item');
    if (!row || row.classList.contains('expired')) { return; } /* 失效行不可选中 */
    var id = row.getAttribute('data-id');
    if (id === impSelId) { openImpEdit(id); return; } /* 再次点击已选中行：进编辑窗 */
    impSelId = id;
    renderImpList();
  });
  function impDelete(id) {
    var list = loadImpList();
    var idx = -1;
    for (var i = 0; i < list.length; i++) { if (list[i].id === id) { idx = i; break; } }
    if (idx < 0) { return; }
    var it = list[idx];
    list.splice(idx, 1);
    saveImpList(list);
    if (impSelId === id) { impSelId = null; }
    renderImpList();
    renderHistCards();
    /* 直接删 + 5 秒撤销：点通知本体恢复到原位置 */
    showToast('已删除', it.name, 5, function () {
      var l = loadImpList();
      l.splice(Math.min(idx, l.length), 0, it);
      saveImpList(l);
      renderImpList();
      renderHistCards();
    });
  }

  /* ---- 添加 / 编辑重要日窗口（共用同一窄窗口） ---- */
  var impAddWrap = document.getElementById('impAddWrap');
  var impAddOpen = false;
  var impForm = { editing: null, mode: 'down', name: '', start: '', end: '', style: 1, pin: false };

  function impFormItem() { /* 当前表单对应的临时 item（预览 / 缩略图渲染用） */
    return {
      id: '', name: impForm.name || '事件名称',
      mode: impForm.mode, start: impForm.start, end: impForm.end,
      style: impForm.style, pin: impForm.pin, ct: 0
    };
  }
  function refreshImpForm() {
    document.getElementById('impAddTitle').textContent = impForm.editing ? '编辑' : '添加';
    document.getElementById('impNameInput').value = impForm.name;
    document.querySelectorAll('#impModeSeg .cs-seg-btn').forEach(function (b) {
      b.classList.toggle('on', b.getAttribute('data-v') === impForm.mode);
    });
    /* 主日期行：倒计时选目标日 / 正计时选事件日 */
    var mainDate = impForm.mode === 'down' ? impForm.end : impForm.start;
    document.getElementById('impDateLabel').textContent = impForm.mode === 'down' ? '目标日' : '事件日';
    document.getElementById('impDateBtn').querySelector('.rv').textContent = mainDate ? cnDateFull(mainDate) : '--';
    /* 高级区：区间另一日期 + 置顶 */
    var advDate = impForm.mode === 'down' ? impForm.start : impForm.end;
    document.getElementById('impAdvDateLabel').textContent = impForm.mode === 'down' ? '开始日' : '截止日';
    document.getElementById('impAdvDateBtn').querySelector('.rv').textContent = advDate ? cnDateFull(advDate) : '--';
    var pin = document.getElementById('impPin');
    pin.classList.toggle('on', !!impForm.pin);
    pin.setAttribute('aria-pressed', impForm.pin ? 'true' : 'false');
    /* 样式缩略图 + 预览 */
    var validSpan = (parseDay(impForm.end) - parseDay(impForm.start)) > 0;
    var row = document.getElementById('impStyleRow');
    var html = '';
    for (var s = 1; s <= 4; s++) {
      var tmp = impFormItem(); tmp.style = s;
      html += '<button type="button" class="imp-thumb' + (impForm.style === s ? ' sel' : '') + '" data-style="' + s + '"' +
        (!validSpan && s >= 3 ? ' disabled title="设置截止日后可用"' : '') + '>' +
        impCardHTML(tmp, { sm: true }) + '</button>';
    }
    row.innerHTML = html;
    document.getElementById('impPreview').innerHTML = impCardHTML(impFormItem());
    impAnimRings(document.getElementById('impPreview'));
    impAnimRings(row);
  }
  function showImpAddWindow() {
    impAddWrap.hidden = false;
    requestAnimationFrame(function () { impAddWrap.classList.add('show'); });
    setTimeout(function () { impAddWrap.classList.add('show'); }, 60);
  }
  function openImpAdd() {
    if (impAddOpen || !impOpen) { return; } /* 只能从编辑器进入 */
    impAddOpen = true;
    var t = todayStr();
    /* 智能默认：倒计时只选目标日（默认 30 天后），开始日默认今天；正计时只选事件日（默认今天），截止默认 +1 年 */
    impForm = { editing: null, mode: 'down', name: '', start: t, end: addDaysStr(t, 30), style: 1, pin: false };
    refreshImpForm();
    showImpAddWindow();
  }
  function openImpEdit(id) {
    if (impAddOpen || !impOpen) { return; }
    var list = loadImpList();
    var it = null;
    for (var i = 0; i < list.length; i++) { if (list[i].id === id) { it = list[i]; break; } }
    if (!it || impExpired(it)) { return; } /* 已失效项 v1 版本不支持点开编辑 */
    impAddOpen = true;
    impForm = { editing: it.id, mode: it.mode, name: it.name, start: it.start, end: it.end, style: it.style || 1, pin: !!it.pin };
    refreshImpForm();
    showImpAddWindow();
  }
  function closeImpAdd() {
    if (!impAddOpen) { return; }
    impAddOpen = false;
    impAddWrap.classList.remove('show');
    setTimeout(function () { impAddWrap.hidden = true; }, 300);
  }
  document.getElementById('impAddBtn').addEventListener('click', openImpAdd);
  document.getElementById('impAddX').addEventListener('click', closeImpAdd);
  document.getElementById('impAddCancel').addEventListener('click', closeImpAdd);
  document.getElementById('impNameInput').addEventListener('input', function () {
    impForm.name = this.value;
    document.getElementById('impPreview').innerHTML = impCardHTML(impFormItem());
  });
  /* 类型分段：点选即时切换预览与表单文案 */
  document.querySelectorAll('#impModeSeg .cs-seg-btn').forEach(function (b) {
    b.addEventListener('click', function () {
      var v = b.getAttribute('data-v');
      if (v === impForm.mode) { return; }
      impForm.mode = v;
      refreshImpForm();
    });
  });
  /* 样式缩略图：横滑选择 */
  document.getElementById('impStyleRow').addEventListener('click', function (e) {
    var th = e.target.closest('.imp-thumb');
    if (!th || th.disabled) { return; }
    impForm.style = parseInt(th.getAttribute('data-style'), 10) || 1;
    refreshImpForm();
  });
  /* 主日期：倒计时只暴露「截止」卡页 / 正计时只暴露「开始」卡页 */
  document.getElementById('impDateBtn').addEventListener('click', function () {
    var who = impForm.mode === 'down' ? 'end' : 'start';
    window.__openImpDate(who, function (s, e) {
      impForm.start = s;
      impForm.end = e;
      refreshImpForm();
    }, who);
  });
  /* 高级折叠 */
  document.getElementById('impAdvToggle').addEventListener('click', function () {
    var adv = this.parentElement;
    var body = document.getElementById('impAdvBody');
    var openNow = body.hidden;
    body.hidden = !openNow;
    adv.classList.toggle('open', openNow);
  });
  /* 高级里的另一日期：完整两卡页滚轮（区间语义，保留校验） */
  document.getElementById('impAdvDateBtn').addEventListener('click', function () {
    window.__openImpDate(impForm.mode === 'down' ? 'start' : 'end', function (s, e) {
      impForm.start = s;
      impForm.end = e;
      refreshImpForm();
    });
  });
  document.getElementById('impPin').addEventListener('click', function () {
    impForm.pin = !impForm.pin;
    this.classList.toggle('on', impForm.pin);
    this.setAttribute('aria-pressed', impForm.pin ? 'true' : 'false');
  });
  document.getElementById('impAddOk').addEventListener('click', function () {
    var name = impForm.name.trim();
    if (!name) {
      showToast('请填写事件名称', '先给这个重要日起个名字');
      var sh = document.getElementById('impAddSheet');
      sh.classList.remove('shake'); void sh.offsetWidth; sh.classList.add('shake');
      return;
    }
    if (impForm.mode === 'up' && impForm.start > todayStr()) {
      showToast('正计时的日期不能晚于今天', '请修改事件日后再保存');
      var sh2 = document.getElementById('impAddSheet');
      sh2.classList.remove('shake'); void sh2.offsetWidth; sh2.classList.add('shake');
      return;
    }
    var span = Math.round((parseDay(impForm.end) - parseDay(impForm.start)) / 86400000);
    if (span < 0 || span > 3650) {
      showToast(span < 0 ? '日期无效' : '跨度超限', span < 0 ? '截止日不能早于开始日' : '开始到截止不能超过 3650 天');
      var sh3 = document.getElementById('impAddSheet');
      sh3.classList.remove('shake'); void sh3.offsetWidth; sh3.classList.add('shake');
      return;
    }
    var list = loadImpList();
    /* 倒计时目标日早于今天：允许保存，保存即失效（主流 App 允许补录过去日期） */
    var saveExpired = impForm.mode === 'down' && impForm.end < todayStr();
    if (impForm.editing) {
      for (var i = 0; i < list.length; i++) {
        if (list[i].id === impForm.editing) {
          list[i].name = name; list[i].mode = impForm.mode;
          list[i].start = impForm.start; list[i].end = impForm.end;
          list[i].style = impForm.style; list[i].pin = impForm.pin;
          break;
        }
      }
      saveImpList(list);
      renderImpList();
      renderHistCards();
      closeImpAdd();
      showSnack('已保存，' + name + (saveExpired ? '（已失效）' : ''));
    } else {
      var id = Date.now() + '-' + Math.random().toString(36).slice(2, 6);
      list.push({
        id: id, name: name, mode: impForm.mode,
        start: impForm.start, end: impForm.end,
        style: impForm.style, pin: impForm.pin, ct: Date.now()
      });
      saveImpList(list);
      impSelId = id; /* 新增项自动选中并预览 */
      renderImpList();
      renderHistCards();
      closeImpAdd();
      showSnack((saveExpired ? '已添加（已失效）' : '已添加') + '，' + name);
    }
  });
  /* Esc：日期滚轮开着时由它自己处理（其 IIFE 内已监听），此处跳过 */
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') { return; }
    if (!document.getElementById('impDateOverlay').hidden) { return; }
    if (impAddOpen) { closeImpAdd(); }
  });

  /* ---- 重要日日期滚轮：年 / 月 / 日 三列，开始/截止两卡页 ----
   * 闰年无需手写判断：daysIn 用 new Date(y, m, 0).getDate()，
   * 2 月 29 日在闰年自动出现、平年自动消失；日列随年/月联动重建。
   * 跨度限制：开始到截止不超过 3650 天（约 10 年），超出弹提示并抖动。
   */
  (function () {
    var overlay = document.getElementById('impDateOverlay');
    var dlg = overlay.querySelector('.tp-dialog');
    var yearCol = document.getElementById('iDpYear');
    var monthCol = document.getElementById('iDpMonth');
    var dayCol = document.getElementById('iDpDay');
    var segStart = document.getElementById('iDpSegStart');
    var segEnd = document.getElementById('iDpSegEnd');
    var segBtns = overlay.querySelectorAll('.tp-seg-btn');
    var Y0 = new Date().getFullYear();
    var YEAR_N = 13; /* 今年起共 13 个年份（跨度上限 3650 天 ≈ 10 年，留余量） */
    var dpTemp = { start: [Y0, 1, 1], end: [Y0, 1, 1] }; /* [年, 月1-12, 日1-31] */
    var dpWho = 'start';
    var itemH = 52;
    var closing = false, closeTimer = 0;
    var onOk = null; /* 确定回调：function(startStr, endStr) */
    /* 正计时的「开始」卡页只允许选此刻以前（今天及更早），年列向过去扩展 10 年 */
    var maxV = null; /* [y,m,d] 上限，null = 不限制 */
    function cmpV(a, b) { return (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]); }
    function rebuildYearCol() {
      buildColNum(yearCol, maxV ? Y0 - 10 : Y0, maxV ? 11 : YEAR_N, false);
    }
    function applyMax(k) {
      maxV = (k === 'start' && impForm.mode === 'up') ? parseYMD(todayStr()) : null;
      rebuildYearCol();
    }
    function clampToMax(v) {
      if (maxV && cmpV(v, maxV) > 0) {
        v[0] = maxV[0]; v[1] = maxV[1]; v[2] = maxV[2];
        return true;
      }
      return false;
    }
    function locateCols(k) {
      var v = dpTemp[k];
      yearCol.scrollTop = (v[0] - yearCol._from) * itemH;
      monthCol.scrollTop = (v[1] - monthCol._from) * itemH;
      buildDayCol();
      dayCol.scrollTop = (v[2] - 1) * itemH;
    }

    function daysIn(y, m) { return new Date(y, m, 0).getDate(); } /* m 传 1-12，Date 自动归一化 */
    function fmt(v) { return v[0] + '-' + pad2(v[1]) + '-' + pad2(v[2]); }

    function buildColNum(col, from, count, pad) {
      var html = '';
      for (var i = 0; i < count; i++) {
        var v = from + i;
        html += '<div class="wp-item" data-i="' + i + '">' + (pad ? pad2(v) : v) + '</div>';
      }
      col.innerHTML = html;
      col._items = Array.prototype.slice.call(col.children);
      col._from = from;
    }
    buildColNum(yearCol, Y0, YEAR_N, false);
    buildColNum(monthCol, 1, 12, true);

    function buildDayCol() {
      var v = dpTemp[dpWho];
      var n = daysIn(v[0], v[1]); /* 闰年 2 月 29 日由 Date 引擎自动算出 */
      if (v[2] > n) { v[2] = n; }
      buildColNum(dayCol, 1, n, true);
      dayCol._n = n;
      dayCol.scrollTop = (v[2] - 1) * itemH;
    }

    function colVal(col) {
      var i = Math.round(col.scrollTop / itemH);
      i = Math.max(0, Math.min(col._items.length - 1, i));
      return col._from + i;
    }
    function paintCol(col, val) {
      var idx = val - col._from;
      for (var i = 0; i < col._items.length; i++) {
        var d = Math.abs(i - idx);
        col._items[i].classList.toggle('sel', i === idx);
        col._items[i].classList.toggle('near', d === 1);
      }
    }
    function paintAll() {
      paintCol(yearCol, dpTemp[dpWho][0]);
      paintCol(monthCol, dpTemp[dpWho][1]);
      paintCol(dayCol, dpTemp[dpWho][2]);
    }
    function refreshSeg() {
      segStart.textContent = fmt(dpTemp.start);
      segEnd.textContent = fmt(dpTemp.end);
    }
    function syncFromCols() {
      buildDayCol(); /* 年/月变化时日列联动重建（天数不变则原样重挂） */
      paintAll();
      refreshSeg();
    }
    function bindCol(col, field) {
      col.addEventListener('scroll', function () {
        var v = dpTemp[dpWho];
        v[field] = colVal(col);
        if (field !== 2) {
          var n = daysIn(v[0], v[1]);
          if (n !== dayCol._n) { buildDayCol(); } /* 仅当天数变化时重建日列（含 2 月 29 日） */
        }
        if (clampToMax(v)) { locateCols(dpWho); } /* 正计时开始页：超出今天弹回 */
        paintAll();
        refreshSeg();
      });
      col.addEventListener('click', function (e) {
        var item = e.target.closest('.wp-item');
        if (!item) { return; }
        var i = parseInt(item.getAttribute('data-i'), 10);
        col.scrollTo({ top: i * itemH, behavior: 'smooth' });
      });
    }
    bindCol(yearCol, 0);
    bindCol(monthCol, 1);
    bindCol(dayCol, 2);

    function switchWho(k) {
      dpWho = k;
      segBtns.forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-who') === k);
      });
      applyMax(k); /* 按卡页重算上限并重建年列（正计时开始页向过去扩展） */
      var v = dpTemp[k];
      if (clampToMax(v)) { /* 从无上限页切回时，若当前值超上限则钳到今天 */
        dpTemp[k] = v = maxV.slice();
      }
      buildDayCol();
      yearCol.scrollTop = (v[0] - yearCol._from) * itemH;
      monthCol.scrollTop = (v[1] - monthCol._from) * itemH;
      paintAll();
      refreshSeg();
    }
    segBtns.forEach(function (btn) {
      btn.addEventListener('click', function () { switchWho(btn.getAttribute('data-who')); });
    });

    function parseYMD(s) {
      var p = s.split('-');
      return [parseInt(p[0], 10), parseInt(p[1], 10), parseInt(p[2], 10)];
    }
    function open(who, cb, only) {
      clearTimeout(closeTimer);
      closing = false;
      onOk = cb || null;
      dpTemp.start = parseYMD(impForm.start);
      dpTemp.end = parseYMD(impForm.end);
      dpWho = who;
      segBtns.forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-who') === who);
        /* only='start'/'end'：单日期主流程只暴露一个卡页，另一页走默认值/高级 */
        b.hidden = only ? (b.getAttribute('data-who') !== only) : false;
      });
      overlay.hidden = false;
      document.body.classList.add('wheeling');
      itemH = monthCol._items[0].offsetHeight ||
              parseFloat(getComputedStyle(document.getElementById('iDpCols')).getPropertyValue('--wp-item')) || 52;
      applyMax(who); /* 正计时开始页：上限=今天，年列向过去扩展 */
      if (maxV && cmpV(dpTemp[who], maxV) > 0) { dpTemp[who] = maxV.slice(); }
      var v = dpTemp[who];
      buildDayCol();
      yearCol.scrollTop = (v[0] - yearCol._from) * itemH;
      monthCol.scrollTop = (v[1] - monthCol._from) * itemH;
      paintAll();
      refreshSeg();
      requestAnimationFrame(function () { overlay.classList.add('show'); });
      setTimeout(function () { overlay.classList.add('show'); }, 60);
    }
    function close() {
      if (overlay.hidden || closing) { return; }
      closing = true;
      document.body.classList.remove('wheeling');
      overlay.classList.remove('show');
      closeTimer = setTimeout(function () {
        overlay.hidden = true;
        closing = false;
      }, 260);
    }
    function commit() {
      /* 列值经 scroll 事件实时同步到 dpTemp[dpWho]，这里直接校验 */
      var s = dpTemp.start, e = dpTemp.end;
      var span = Math.round((new Date(e[0], e[1] - 1, e[2]) - new Date(s[0], s[1] - 1, s[2])) / 86400000);
      if (span < 0) {
        showToast('日期无效', '截止日不能早于开始日');
        dlg.classList.remove('shake'); void dlg.offsetWidth; dlg.classList.add('shake');
        return;
      }
      if (span > 3650) {
        showToast('跨度超限', '开始到截止不能超过 3650 天（约 10 年）');
        dlg.classList.remove('shake'); void dlg.offsetWidth; dlg.classList.add('shake');
        return;
      }
      if (onOk) { onOk(fmt(s), fmt(e)); }
      close();
    }
    document.getElementById('iDpCancel').addEventListener('click', close);
    document.getElementById('iDpOk').addEventListener('click', commit);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !overlay.hidden) { close(); }
    });
    window.__openImpDate = open;
  })();

  /* ---- 小组件：大日期 + 月历（周日开头，6×7 定长网格） ----
   * 最优计算方式（零手写历法表）：
   * 1) new Date(y, m, 1).getDay() 直接得到本月1号是星期几（0=周日），
   *    即网格开头需要补几天上月日期；
   * 2) 网格起点取 new Date(y, m, 1 - offset)。Date 构造器会自动归一化
   *    负数/溢出的“日”：跨月、跨年、闰年（2月28/29天）全部由引擎处理；
   * 3) 固定生成 42 格，首尾自然补齐上月/下月日期，布局不随月份跳动；
   * 4) 每格只需比较 年/月/日 是否等于今天，即可标记当天。
   */
  var WIDGET_WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];
  function renderWidgetCalendar() {
    var now = new Date();
    var y = now.getFullYear(), m = now.getMonth(), d = now.getDate();
    var wk = WIDGET_WEEK_CN[now.getDay()];
    document.getElementById('wdgDateNum').textContent = d;
    document.getElementById('wdgDateYm').textContent = y + '年' + (m + 1) + '月';
    document.getElementById('wdgDateWeek').textContent = '星期' + wk;
    document.getElementById('histDate').textContent =
      (m + 1 < 10 ? '0' : '') + (m + 1) + '月' + (d < 10 ? '0' : '') + d + '日 星期' + wk;

    var offset = new Date(y, m, 1).getDay();
    var html = '';
    for (var i = 0; i < 42; i++) {
      var dt = new Date(y, m, 1 - offset + i);
      var cls = 'cal-cell';
      if (dt.getMonth() !== m) { cls += ' cal-out'; }
      if (dt.getFullYear() === y && dt.getMonth() === m && dt.getDate() === d) { cls += ' cal-today'; }
      html += '<div class="' + cls + '"><span class="cal-d">' + dt.getDate() + '</span></div>';
    }
    document.getElementById('calGrid').innerHTML = html;
  }
  renderWidgetCalendar();

  document.getElementById('aboutX').addEventListener('click', closeAbout);
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') { return; }
    /* 午睡时间选择器开着时由它自己处理 Esc（层级最高） */
    if (!document.getElementById('sdWarn').hidden) { return; } /* 关机警告：只能点按钮处理 */
    if (!document.getElementById('sdTpOverlay').hidden ||
        !document.getElementById('sdRepeatOverlay').hidden ||
        !document.getElementById('sdRemindOverlay').hidden ||
        !document.getElementById('napTpOverlay').hidden ||
        !document.getElementById('awTpOverlay').hidden ||
        !document.getElementById('napMsgOverlay').hidden ||
        !document.getElementById('napRingOverlay').hidden ||
        !document.getElementById('napLifeOverlay').hidden ||
        !document.getElementById('toastLifeOverlay').hidden ||
        !document.getElementById('impAutoOverlay').hidden ||
        !document.getElementById('dataConfirm').hidden ||
        !document.getElementById('alTpOverlay').hidden ||
        !document.getElementById('alRepeatOverlay').hidden ||
        !document.getElementById('alRingOverlay').hidden ||
        !document.getElementById('alInfoOverlay').hidden ||
        !document.getElementById('impDateOverlay').hidden) { return; } /* 子弹窗打开时 Esc 交给子弹窗 */
    if (fontMode) { closeFontScreen(); }
    else if (napOpen) { closeNap(); }
    else if (planOpen) { window.__planBack(); }
    else if (sdOpen) { closeSd(); }
    else if (awOpen) { closeAutoShow(); }
    else if (indivOpen) { if (glCurPage) { glClosePage(); } else if (indivSub) { showIndivSub(''); } else { closeIndiv(); } }
    else if (impAddOpen) { closeImpAdd(); } /* 添加窗口开着：只关添加窗口 */
    else if (impOpen) { closeImp(true); }
    else if (widgetOpen) { closeWidget(); }
    else if (devOpen) { closeDev(); }
    else if (moreOpen) { closeMore(); }
    else if (dbOpen) { closeDb(); openAbout(); }
    else if (aboutOpen) { closeAbout(); }
    else if (launchOpen) { exitLaunch(); }
    else if (drawerOpen && hwEditOpen) { exitHwEdit(); }
    else if (drawerOpen && drawerFs) { exitDrawerFs(); }
    else if (drawerOpen) { closeDrawer(); }
  });

  /* ---- 午睡应用：暗幕模糊压暗菜单，居中窄窗口 ---- */
  var napWrap = document.getElementById('napWrap');
  var napOpen = false;

  function openNap() {
    if (napOpen || !aboutOpen) { return; } /* 只能从菜单进入 */
    napOpen = true;
    refreshNapUI(); /* 显示缓存中的最新配置 */
    syncSheetMode();
    napWrap.hidden = false;
    napWrap.classList.remove('show');
    void napWrap.offsetWidth;
    requestAnimationFrame(function () { napWrap.classList.add('show'); });
    setTimeout(function () { napWrap.classList.add('show'); }, 60);
  }
  function closeNap() {
    if (window.__closeNapMsg) { window.__closeNapMsg(); }
    if (window.__closeNapRing) { window.__closeNapRing(); }
    if (window.__closeNapLife) { window.__closeNapLife(); }
    if (window.__closeNapTp) { window.__closeNapTp(); }
    if (!napOpen) { return; }
    napOpen = false;
    syncSheetMode();
    napWrap.classList.remove('show');
    setTimeout(function () { napWrap.hidden = true; }, 450);
  }
  window.__closeNap = closeNap;

  document.getElementById('appNap').addEventListener('click', openNap);
  document.getElementById('napX').addEventListener('click', closeNap);

  /* ---- 计划应用 = 手机闹钟：单窗口双页（闹钟列表页 / 闹钟编辑页） ----
     说明：不做「响铃时长 / 再响间隔 / 智能跳过节假日」；到点只完整提醒一次（无取消、无稍后提醒）。
     数据：localStorage `badian.alarm.v1` → { list: [{id,h,m,days,name,msg,ring,on,last}] }
     days 为空数组 = 仅一次；ring 为 aud 文件夹下的两个 WAV 之一，或链接本地音频（哨兵值 __link__）。 */
  var AL_KEY = 'badian.alarm.v1';
  var AL_RING = [
    { v: 'aud/Alarm02.wav', name: 'Alarm02' },
    { v: 'aud/Alarm05.wav', name: 'Alarm05' }
  ];
  var AL_LINK_VAL = '__link__';                       /* 链接本地音频的哨兵值 */
  var AL_LINK_META_KEY = 'badian.alLinkMeta.v1';      /* { name: 'xx.mp3' } */
  var AL_LINK_IDB_KEY = 'alarmLink';                  /* IndexedDB 里的存储键 */
  var AL_LINK_FALLBACK = AL_RING[0].v;                /* 链接数据丢失时的兜底铃声 */
  var alLinkMeta = null;
  try { alLinkMeta = JSON.parse(localStorage.getItem(AL_LINK_META_KEY) || 'null'); } catch (e) { alLinkMeta = null; }
  var AL_DAY_WORDS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  var AL_OVERLAY_IDS = ['alRepeatOverlay', 'alRingOverlay', 'alInfoOverlay'];
  var planWrap = document.getElementById('planWrap');
  var planOpen = false;
  var alList = [];
  var alEditId = null;   /* 正在编辑的闹钟 id；null 且 alPage==='edit' 时为新增草稿 */
  var alTemp = null;     /* 编辑副本，只有点 ✓ 才写回 */
  var alPage = '';       /* '' 列表页 / 'edit' 编辑页 */

  /* 时段词：0-4 凌晨 / 5-7 早上 / 8-11 上午 / 12 中午 / 13-17 下午 / 18-23 晚上 */
  function alPeriodWord(h) {
    if (h < 5) { return '凌晨'; }
    if (h < 8) { return '早上'; }
    if (h < 12) { return '上午'; }
    if (h < 13) { return '中午'; }
    if (h < 18) { return '下午'; }
    return '晚上';
  }
  function alH12(h) { var v = h % 12; return v === 0 ? 12 : v; }
  function alTimeText(h, m) { return alPeriodWord(h) + ' ' + alH12(h) + ':' + pad2(m); }
  function alMinute(a) { return a.h * 60 + a.m; }
  function alSortDays(arr) {
    var r = [];
    for (var i = 0; i < 7; i++) { if (arr.indexOf(i) >= 0) { r.push(i); } }
    return r;
  }
  /* 重复摘要：空=仅一次；全选=每天；恰周一~周五=周一至周五；其他按“周一 周三”空格连接 */
  function alRepeatText(days) {
    var d = alSortDays(days);
    if (!d.length) { return '仅一次'; }
    if (d.length === 7) { return '每天'; }
    if (d.length === 5 && d[0] === 1 && d[4] === 5) { return '周一至周五'; }
    return d.map(function (x) { return AL_DAY_WORDS[x]; }).join(' ');
  }
  function alRingName(v) {
    if (v === AL_LINK_VAL) { return (alLinkMeta && alLinkMeta.name) ? alLinkMeta.name : '链接音乐'; }
    for (var i = 0; i < AL_RING.length; i++) { if (AL_RING[i].v === v) { return AL_RING[i].name; } }
    return AL_RING[0].name;
  }
  /* 逐字段净化：越界或类型不符即丢弃该条 */
  function alSanitize(o) {
    if (!o || typeof o !== 'object') { return null; }
    var h = parseInt(o.h, 10), m = parseInt(o.m, 10);
    if (!(h >= 0 && h <= 23) || !(m >= 0 && m <= 59)) { return null; }
    var days = [];
    if (Array.isArray(o.days)) {
      for (var i = 0; i < o.days.length; i++) {
        var x = parseInt(o.days[i], 10);
        if (x >= 0 && x <= 6 && days.indexOf(x) < 0) { days.push(x); }
      }
    }
    var ring = AL_RING[0].v;
    if (o.ring === AL_LINK_VAL) { ring = AL_LINK_VAL; }
    for (var j = 0; j < AL_RING.length; j++) { if (AL_RING[j].v === o.ring) { ring = o.ring; } }
    return {
      id: (typeof o.id === 'number' && isFinite(o.id)) ? o.id : Date.now(),
      h: h, m: m, days: alSortDays(days),
      name: typeof o.name === 'string' ? o.name.slice(0, 20) : '',
      msg: typeof o.msg === 'string' ? o.msg.slice(0, 60) : '',
      ring: ring,
      on: o.on !== false,
      last: typeof o.last === 'string' ? o.last : ''
    };
  }
  function alLoad() {
    var out = [];
    try {
      var o = JSON.parse(localStorage.getItem(AL_KEY) || 'null');
      if (o && Array.isArray(o.list)) {
        for (var i = 0; i < o.list.length; i++) {
          var it = alSanitize(o.list[i]);
          if (!it) { continue; }
          var dup = false;
          for (var k = 0; k < out.length; k++) { if (out[k].id === it.id) { dup = true; } }
          if (!dup) { out.push(it); }
        }
      }
    } catch (e) { out = []; }
    return out;
  }
  alList = alLoad();
  function alSave() {
    try { localStorage.setItem(AL_KEY, JSON.stringify({ list: alList })); } catch (e) {}
  }
  function alFind(id) {
    for (var i = 0; i < alList.length; i++) { if (alList[i].id === id) { return alList[i]; } }
    return null;
  }
  /* 列表排序：启用的在前，各自按时间升序（与手机闹钟列表一致） */
  function alSorted() {
    return alList.slice().sort(function (a, b) {
      if (a.on !== b.on) { return a.on ? -1 : 1; }
      return alMinute(a) - alMinute(b);
    });
  }

  function renderAlList() {
    document.getElementById('alList').innerHTML = alSorted().map(function (a) {
      var sub = (a.name ? a.name + '，' : '') + alRepeatText(a.days);
      return '<div class="field-card al-card' + (a.on ? '' : ' off') + '" data-alid="' + a.id + '" title="点击修改">' +
               '<div class="al-main">' +
                 '<div class="al-hm"><span class="al-period">' + alPeriodWord(a.h) + '</span><span class="al-num">' + alH12(a.h) + ':' + pad2(a.m) + '</span></div>' +
                 '<div class="al-sub">' + esc(sub) + '</div>' +
               '</div>' +
               '<button class="nap-switch' + (a.on ? ' on' : '') + '" type="button" data-altoggle="' + a.id + '" aria-pressed="' + (a.on ? 'true' : 'false') + '"><span class="nap-knob"></span></button>' +
             '</div>';
    }).join('');
    var anyOn = false;
    for (var i = 0; i < alList.length; i++) { if (alList[i].on) { anyOn = true; } }
    document.getElementById('alAllOff').hidden = anyOn;
    document.getElementById('alEmpty').hidden = alList.length > 0;
    /* 菜单“计划”图标右上角状态圆点：存在已启用闹钟时点亮 */
    document.getElementById('planDot').classList.toggle('on', anyOn);
  }

  /* ---- 通用推屏过场：旧页向左滑出、新页自右滑入 ----
     两页用同一份时长、同一条减速曲线同时启动（Web Animations，一次调用即同步，
     不依赖 hidden 切换后的样式重排，因此不会出现「只有一页在动」）。
     lockHeight：两页高度不同时锁定容器高度，底部按钮栏不会跟着跳一下 */
  var PG_DUR = 360;
  var PG_EASE = 'cubic-bezier(0.22, 0.02, 0, 1)';  /* 先快后慢、末端收敛，无回弹 */
  try {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) { PG_DUR = 1; }
  } catch (e) {}
  function pgKill(el) {
    if (el && el.__pgAnim) { try { el.__pgAnim.cancel(); } catch (e) {} el.__pgAnim = null; }
  }
  function pgSlide(host, prevEl, nextEl, fwd, lockHeight) {
    if (!nextEl) { return null; }
    if (!host) { host = nextEl.parentElement; }
    if (!prevEl || prevEl === nextEl || prevEl.hidden) {
      if (prevEl && prevEl !== nextEl) { prevEl.hidden = true; }
      pgKill(prevEl); pgKill(nextEl);
      nextEl.hidden = false;
      if (host) { host.classList.remove('hm-pg-run'); host.style.height = ''; }
      return null;
    }
    pgKill(prevEl); pgKill(nextEl);
    host.classList.add('hm-pg-run');
    var h1 = 0;
    if (lockHeight) { host.style.height = prevEl.getBoundingClientRect().height + 'px'; }
    nextEl.hidden = false;
    if (lockHeight) { h1 = nextEl.getBoundingClientRect().height; }
    var out = fwd ? -1 : 1;   /* 旧页移出方向：进子页向左，返回向右 */
    var inX = fwd ? 1 : -1;   /* 新页进入起点：从右侧或左侧 */
    prevEl.__pgAnim = prevEl.animate([
      { transform: 'translateX(0)', opacity: 1 },
      { transform: 'translateX(' + (out * 102) + '%)', opacity: 0 }
    ], { duration: PG_DUR, easing: PG_EASE, fill: 'both' });
    nextEl.__pgAnim = nextEl.animate([
      { transform: 'translateX(' + (inX * 102) + '%)', opacity: 0 },
      { transform: 'translateX(0)', opacity: 1 }
    ], { duration: PG_DUR, easing: PG_EASE, fill: 'both' });
    if (lockHeight && h1) { host.style.height = h1 + 'px'; }
    return setTimeout(function () {
      prevEl.hidden = true;
      pgKill(prevEl); pgKill(nextEl);   /* 收掉动画，两页回到常态（终态与常态一致，无跳变） */
      host.classList.remove('hm-pg-run');
      host.style.height = '';
    }, PG_DUR + 30);
  }

  /* 双页过场：列表页 ⇄ 编辑页 */
  var alAnimTimer = null;
  function alShowPage(name) {
    alPage = name;
    var isEdit = name === 'edit';
    var prevEl = document.getElementById(isEdit ? 'planListPage' : 'planEditPage');
    var nextEl = document.getElementById(isEdit ? 'planEditPage' : 'planListPage');
    document.getElementById('planX').hidden = isEdit;      /* 列表页：右上 × 关窗 */
    document.getElementById('planBack').hidden = !isEdit;  /* 编辑页：左上 × 取消 */
    document.getElementById('planOk').hidden = !isEdit;    /* 编辑页：右上 ✓ 保存 */
    document.getElementById('planFoot').hidden = isEdit;
    var planTitleEl = document.getElementById('planTitle');
    planTitleEl.textContent = isEdit ? '编辑闹钟' : '闹钟';
    /* 编辑页左上角是「取消 ×」，标题让位，保持与列表页同一条左基准线外推 */
    planTitleEl.classList.toggle('has-back', isEdit);
    if (prevEl === nextEl) { return; }
    if (alAnimTimer) { clearTimeout(alAnimTimer); alAnimTimer = null; }
    alAnimTimer = pgSlide(document.getElementById('planPages'), prevEl, nextEl, isEdit, true);
  }

  /* ---- 闹钟时间选择弹层：复用项目通用滚轮（时 00-23 / 分 00-59），单时间点、无开始结束分段 ---- */
  (function () {
    var overlay = document.getElementById('alTpOverlay');
    var colsWrap = document.getElementById('alTpCols');
    var hourCol = document.getElementById('alTpHour');
    var minCol = document.getElementById('alTpMin');
    var itemH = 52;
    var closing = false;
    var closeTimer = 0;
    var temp = [8, 0];             /* 编辑态副本 [时, 分]，点确定才写回 alTemp */
    var desired = [null, null];    /* 点击项后等待平滑滚动到位期间锁定该列 */

    function buildCol(col, count, step) {
      var html = '';
      for (var i = 0; i < count; i++) { html += '<div class="wp-item" data-i="' + i + '">' + pad2(i * step) + '</div>'; }
      col.innerHTML = html;
      col._items = Array.prototype.slice.call(col.children);
      col._step = step;
    }
    buildCol(hourCol, 24, 1);
    buildCol(minCol, 60, 1);

    function colIndex(col) {
      var i = Math.round(col.scrollTop / itemH);
      return Math.max(0, Math.min(col._items.length - 1, i));
    }
    function colVal(col) { return colIndex(col) * col._step; }
    function paintCol(col, sel) {
      var selIdx = sel / col._step;
      var items = col._items;
      for (var i = 0; i < items.length; i++) {
        var d = Math.abs(i - selIdx);
        items[i].classList.toggle('sel', i === selIdx);
        items[i].classList.toggle('near', d === 1);
      }
    }
    function paintAll() { paintCol(hourCol, temp[0]); paintCol(minCol, temp[1]); }
    function setCol(col, val, smooth) { col.scrollTo({ top: (val / col._step) * itemH, behavior: smooth ? 'smooth' : 'auto' }); }
    function readCols() {
      if (desired[0] === null) { temp[0] = colVal(hourCol); }
      if (desired[1] === null) { temp[1] = colVal(minCol); }
    }
    function bindCol(col, field) {
      col.addEventListener('scroll', function () {
        if (desired[field] !== null) {
          if (colIndex(col) === desired[field]) { desired[field] = null; } else { paintAll(); return; }
        }
        readCols(); paintAll();
      });
      col.addEventListener('pointerdown', function () { desired[field] = null; });
      col.addEventListener('wheel', function () { desired[field] = null; }, { passive: true });
      var downY = null, moved = false;
      col.addEventListener('pointerdown', function (e) { downY = e.clientY; moved = false; });
      col.addEventListener('pointermove', function (e) { if (downY !== null && Math.abs(e.clientY - downY) > 8) { moved = true; } });
      col.addEventListener('click', function (e) {
        var item = e.target.closest ? e.target.closest('.wp-item') : null;
        if (!item || moved) { return; }
        var i = parseInt(item.getAttribute('data-i'), 10);
        desired[field] = i;
        temp[field] = i * col._step;
        paintAll();
        setCol(col, temp[field], true);
      });
    }
    bindCol(hourCol, 0);
    bindCol(minCol, 1);

    function open() {
      clearTimeout(closeTimer);
      closing = false;
      desired = [null, null];
      temp = [(alTemp && alTemp.h) || 8, (alTemp && alTemp.m) || 0];
      overlay.hidden = false;
      document.body.classList.add('wheeling'); /* 恢复触摸滚动（滚轮列 pan-y） */
      itemH = hourCol._items[0].offsetHeight ||
              parseFloat(getComputedStyle(colsWrap).getPropertyValue('--wp-item')) || 52;
      setCol(hourCol, temp[0], false);
      setCol(minCol, temp[1], false);
      paintAll();
      requestAnimationFrame(function () { overlay.classList.add('show'); });
      setTimeout(function () { overlay.classList.add('show'); }, 60);
    }
    function close() {
      if (overlay.hidden || closing) { return; }
      closing = true;
      desired = [null, null];
      document.body.classList.remove('wheeling');
      overlay.classList.remove('show');
      closeTimer = setTimeout(function () { overlay.hidden = true; closing = false; }, 260);
    }
    function commit() {
      setCol(hourCol, temp[0], false);
      setCol(minCol, temp[1], false);
      desired = [null, null];
      readCols();
      if (alTemp) { alTemp.h = temp[0]; alTemp.m = temp[1]; alRefreshEditLabels(); }
      close();
    }
    window.__closeAlTp = close; /* 关窗时统一收回（含清除 body.wheeling） */
    document.getElementById('alTimeBtn').addEventListener('click', function () { if (alTemp) { open(); } });
    document.getElementById('alTpOk').addEventListener('click', commit);
    document.getElementById('alTpCancel').addEventListener('click', close);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) { close(); } });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !overlay.hidden) { close(); } });
  })();

  function alRefreshEditLabels() {
    if (!alTemp) { return; }
    document.querySelector('#alTimeBtn .rv').textContent = pad2(alTemp.h) + ':' + pad2(alTemp.m);
    document.querySelector('#alRepeatBtn .rv').textContent = alRepeatText(alTemp.days);
    document.querySelector('#alRingBtn .rv').textContent = alRingName(alTemp.ring);
    document.querySelector('#alInfoBtn .rv').textContent = alTemp.name ? alTemp.name : '未设置';
  }

  function alOpenEdit(id) {
    var a = alFind(id);
    if (!a) { return; }
    alEditId = id;
    alTemp = { h: a.h, m: a.m, days: a.days.slice(), name: a.name, msg: a.msg, ring: a.ring };
    alShowPage('edit');
    document.getElementById('alDelBtn').hidden = false;
    alRefreshEditLabels();
  }
  function alStartNew() {
    var now = new Date();
    alEditId = null;
    alTemp = { h: (now.getHours() + 1) % 24, m: 0, days: [], name: '', msg: '', ring: AL_RING[0].v };
    alShowPage('edit');
    document.getElementById('alDelBtn').hidden = true; /* 尚未保存的草稿无删除入口 */
    alRefreshEditLabels();
  }
  function alBackToList() {
    alEditId = null;
    alTemp = null;
    alShowPage('');
    renderAlList();
  }
  function alSaveEdit() {
    if (!alTemp) { alBackToList(); return; }
    /* 闹钟名与提示内容都不允许留空：直接拦回内容弹层并抖动提示 */
    if (!alTrim(alTemp.name) || !alTrim(alTemp.msg)) {
      showToast('还不能保存', '闹钟名和提示内容都不能为空');
      alOpenInfo();
      setTimeout(alShakeInfo, 300);
      return;
    }
    var days = alSortDays(alTemp.days);
    if (alEditId === null) {
      var item = { id: Date.now(), h: alTemp.h, m: alTemp.m, days: days, name: alTemp.name, msg: alTemp.msg, ring: alTemp.ring, on: true, last: '' };
      alList.push(item);
      alSave();
      alEditId = null; alTemp = null;
      alShowPage('');
      renderAlList();
      showSnack('已添加闹钟，' + alTimeText(item.h, item.m));
      return;
    }
    var a = alFind(alEditId);
    if (!a) { alBackToList(); return; }
    var changed = (a.h !== alTemp.h || a.m !== alTemp.m || a.days.join(',') !== days.join(','));
    a.h = alTemp.h; a.m = alTemp.m; a.days = days;
    a.name = alTemp.name; a.msg = alTemp.msg; a.ring = alTemp.ring;
    if (changed) { a.last = ''; } /* 时刻/重复改动后，允许当天按新时刻重新提醒 */
    alSave();
    alEditId = null; alTemp = null;
    alShowPage('');
    renderAlList();
    showSnack('已保存，' + alTimeText(a.h, a.m));
  }
  function alDeleteEdit() {
    if (alEditId === null) { alBackToList(); return; }
    var a = alFind(alEditId);
    for (var i = 0; i < alList.length; i++) { if (alList[i].id === alEditId) { alList.splice(i, 1); } }
    alSave();
    alEditId = null; alTemp = null;
    alShowPage('');
    renderAlList();
    if (a) { showSnack('已删除闹钟，' + alTimeText(a.h, a.m)); }
  }

  /* ---- 子弹层（时间选择 / 重复 / 铃声 / 闹钟内容） ---- */
  function alShowOverlay(id) {
    var el = document.getElementById(id);
    el.hidden = false;
    el.classList.remove('show');
    void el.offsetWidth;
    requestAnimationFrame(function () { el.classList.add('show'); });
    setTimeout(function () { el.classList.add('show'); }, 60);
  }
  function alHideOverlay(id) {
    var el = document.getElementById(id);
    if (el.hidden) { return; }
    el.classList.remove('show');
    setTimeout(function () { el.hidden = true; }, 260);
  }
  function alCloseOverlays() {
    if (window.__closeAlTp) { window.__closeAlTp(); } /* 时间滚轮弹层自带关闭逻辑（清除 wheeling） */
    for (var i = 0; i < AL_OVERLAY_IDS.length; i++) { alHideOverlay(AL_OVERLAY_IDS[i]); }
    if (alPrevAudio) { try { alPrevAudio.pause(); } catch (e) {} alPrevAudio = null; }
  }
  window.__closePlanOverlays = alCloseOverlays;
  /* Esc 交给子弹层自己处理（子弹层开着时全局 Esc 已提前 return） */
  AL_OVERLAY_IDS.forEach(function (id) {
    var el = document.getElementById(id);
    el.addEventListener('click', function (e) { if (e.target === el) { alHideOverlay(id); } });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !el.hidden) { alHideOverlay(id); } });
  });

  /* 重复弹层：周一~周日多选 + 仅一次（都不选即仅一次） */
  var alRepTemp = [];
  function renderAlDays() {
    document.getElementById('alDaysWrap').innerHTML =
      AL_DAY_WORDS.map(function (t, i) {
        return '<button class="dp-chip' + (alRepTemp.indexOf(i) >= 0 ? ' on' : '') + '" type="button" data-d="' + i + '">' + t + '</button>';
      }).join('') +
      '<button class="dp-chip' + (alRepTemp.length === 0 ? ' on' : '') + '" type="button" data-d="once">仅一次</button>';
  }
  document.getElementById('alDaysWrap').addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('.dp-chip') : null;
    if (!b) { return; }
    var d = b.getAttribute('data-d');
    if (d === 'once') { alRepTemp = []; }
    else {
      var i = parseInt(d, 10);
      var k = alRepTemp.indexOf(i);
      if (k >= 0) { alRepTemp.splice(k, 1); } else { alRepTemp.push(i); }
    }
    renderAlDays();
  });
  document.getElementById('alRepeatBtn').addEventListener('click', function () {
    if (!alTemp) { return; }
    alRepTemp = alTemp.days.slice();
    renderAlDays();
    alShowOverlay('alRepeatOverlay');
  });
  document.getElementById('alRepOk').addEventListener('click', function () {
    if (alTemp) { alTemp.days = alSortDays(alRepTemp); alRefreshEditLabels(); }
    alHideOverlay('alRepeatOverlay');
  });
  document.getElementById('alRepCancel').addEventListener('click', function () { alHideOverlay('alRepeatOverlay'); });

  /* 铃声弹层：aud 文件夹下两个 WAV + 链接本地音频（MP3/FLAC/WAV，≤20MB，≤1 分钟），单选 + 试听 */
  var alRingTemp = '';
  var alPrevAudio = null;
  function alStopPrev() {
    if (alPrevAudio) { try { alPrevAudio.pause(); } catch (e) {} alPrevAudio = null; }
  }
  /* 播放试听音频（链接音频需先从 IndexedDB 取 blob；丢失则兜底播 Alarm02） */
  function alPlayPrev(src) {
    alStopPrev();
    var au = new Audio(src);
    alPrevAudio = au;
    au.addEventListener('ended', function () { if (alPrevAudio === au) { alPrevAudio = null; } });
    au.play().catch(function () {});
  }
  function alPlayLink() {
    idbGetKey(AL_LINK_IDB_KEY).then(function (blob) {
      if (blob) { alPlayPrev(URL.createObjectURL(blob)); return; }
      alPlayPrev(AL_LINK_FALLBACK);
      showToast('链接的音频文件丢失', '已改用 ' + AL_RING[0].name + ' 播放');
    }, function () {
      alPlayPrev(AL_LINK_FALLBACK);
      showToast('链接的音频文件丢失', '已改用 ' + AL_RING[0].name + ' 播放');
    });
  }
  function alRingListHTML() {
    var html = AL_RING.map(function (r) {
      return '<div class="ring-item' + (r.v === alRingTemp ? ' on' : '') + '" data-v="' + r.v + '">' +
               '<span class="ring-name">' + esc(r.name) + '</span>' +
               '<button class="ring-aud" type="button" data-play="' + r.v + '" title="试听"><i class="bico ico-play"></i></button>' +
             '</div>';
    }).join('');
    /* 链接音乐行：点左半选本地文件；点本地预设行即切回本地 */
    var linkName = (alLinkMeta && alLinkMeta.name) ? alLinkMeta.name : '链接音乐';
    html += '<div class="ring-item ring-split">' +
              '<div class="ring-half' + (alRingTemp === AL_LINK_VAL ? ' on' : '') + '" data-link="1" title="点击选择本地音频（MP3/FLAC/WAV，不超过 20MB 且时长不超过 1 分钟）">' +
                '<img src="img/icon/svg/ic_public_connection.svg" alt=""><span class="rh-name">' + esc(linkName) + '</span>' +
              '</div>' +
              '<button class="ring-aud" type="button" data-play="' + AL_LINK_VAL + '" title="试听"><i class="bico ico-play"></i></button>' +
            '</div>';
    return html;
  }
  function renderAlRing() { document.getElementById('alRingList').innerHTML = alRingListHTML(); }
  document.getElementById('alRingList').addEventListener('click', function (e) {
    var p = e.target.closest ? e.target.closest('.ring-aud') : null;
    if (p) {
      e.stopPropagation();
      if (p.getAttribute('data-play') === AL_LINK_VAL) { alPlayLink(); } else { alPlayPrev(p.getAttribute('data-play')); }
      return;
    }
    /* 点链接行左半：弹出系统文件选择窗口（选完自动选中链接音乐） */
    if (e.target.closest && e.target.closest('.ring-half')) {
      alStopPrev();
      document.getElementById('alLinkFile').click();
      return;
    }
    /* 点两个本地预设行：切回本地（清掉链接行高亮，不会残留） */
    var row = e.target.closest('.ring-item');
    if (!row) { return; }
    var v = row.getAttribute('data-v');
    if (!v) { return; } /* 拆分行没有 data-v，不参与选中 */
    alStopPrev();
    alRingTemp = v;
    renderAlRing();
  });
  document.getElementById('alRingBtn').addEventListener('click', function () {
    if (!alTemp) { return; }
    alRingTemp = alTemp.ring;
    renderAlRing();
    alShowOverlay('alRingOverlay');
  });
  document.getElementById('alRingOk').addEventListener('click', function () {
    if (alTemp) { alTemp.ring = alRingTemp; alRefreshEditLabels(); }
    alStopPrev();
    alHideOverlay('alRingOverlay');
  });
  document.getElementById('alRingCancel').addEventListener('click', function () {
    alStopPrev();
    alHideOverlay('alRingOverlay');
  });

  /* 链接音乐：选文件 → 校验（类型 / ≤20MB / ≤1 分钟）→ 存 IndexedDB + 文件名存缓存 → 选中链接项 */
  (function () {
    var fileInput = document.getElementById('alLinkFile');
    fileInput.addEventListener('change', function () {
      var f = fileInput.files && fileInput.files[0];
      fileInput.value = ''; /* 允许重复选择同一文件 */
      if (!f) { return; }
      if (f.size > 20 * 1024 * 1024) { showToast('文件过大', '链接音乐不能超过 20MB'); return; }
      var url = URL.createObjectURL(f);
      var probe = new Audio();
      var done = false;
      function fail(msg) {
        if (done) { return; }
        done = true;
        URL.revokeObjectURL(url);
        showToast('无法使用该文件', msg);
      }
      probe.addEventListener('loadedmetadata', function () {
        if (done) { return; }
        if (!(probe.duration > 0) || probe.duration === Infinity) { fail('无法读取音频时长'); return; }
        if (probe.duration > 60) { fail('链接音乐时长不能超过 1 分钟'); return; }
        done = true;
        URL.revokeObjectURL(url);
        idbPutKey(AL_LINK_IDB_KEY, f).then(function () {
          alLinkMeta = { name: f.name };
          try { localStorage.setItem(AL_LINK_META_KEY, JSON.stringify(alLinkMeta)); } catch (e) {}
          alRingTemp = AL_LINK_VAL; /* 选完外链即选中 */
          renderAlRing();
          if (alTemp) { alTemp.ring = AL_LINK_VAL; alRefreshEditLabels(); }
          showSnack('已链接，' + f.name);
        }, function () {
          showToast('保存失败', '音频数据无法保存，请重试');
        });
      });
      probe.addEventListener('error', function () { fail('仅支持 mp3 / flac / wav 音频'); });
      probe.src = url;
    });
  })();

  /* 闹钟内容弹层：闹钟名 + 提示内容（两者都不允许留空） */
  var alNameIn = document.getElementById('alNameIn');
  var alMsgIn = document.getElementById('alMsgIn');
  function alTrim(v) { return (v || '').replace(/^\s+|\s+$/g, ''); }
  function alShakeInfo() {
    var dlg = document.querySelector('#alInfoOverlay .tp-dialog');
    dlg.classList.remove('shake');
    void dlg.offsetWidth;
    dlg.classList.add('shake');
  }
  function alOpenInfo() {
    if (!alTemp) { return; }
    alNameIn.value = alTemp.name;
    alMsgIn.value = alTemp.msg;
    alShowOverlay('alInfoOverlay');
    setTimeout(function () { alNameIn.focus(); }, 120);
  }
  document.getElementById('alInfoBtn').addEventListener('click', alOpenInfo);
  document.getElementById('alInfoOk').addEventListener('click', function () {
    if (!alTemp) { alHideOverlay('alInfoOverlay'); return; }
    var name = alTrim(alNameIn.value);
    var msg = alTrim(alMsgIn.value);
    if (!name || !msg) { /* 闹钟名和提示内容都不允许留空：抖动拦回，不关闭弹层 */
      alShakeInfo();
      showToast('不能留空', !name && !msg ? '闹钟名和提示内容都不能为空'
        : (name ? '提示内容不能为空' : '闹钟名不能为空'));
      (name ? alMsgIn : alNameIn).focus();
      return;
    }
    alTemp.name = name.slice(0, 20);
    alTemp.msg = msg.slice(0, 60);
    alRefreshEditLabels();
    alHideOverlay('alInfoOverlay');
  });
  document.getElementById('alInfoCancel').addEventListener('click', function () { alHideOverlay('alInfoOverlay'); });

  /* 编辑页操作与列表交互 */
  document.getElementById('alDelBtn').addEventListener('click', alDeleteEdit);
  document.getElementById('planBack').addEventListener('click', alBackToList);
  document.getElementById('planOk').addEventListener('click', alSaveEdit);
  document.getElementById('alAddBtn').addEventListener('click', alStartNew);
  /* 列表：点开关=单卡开关；点其他位置=进入编辑页 */
  document.getElementById('alList').addEventListener('click', function (e) {
    var sw = e.target.closest ? e.target.closest('.nap-switch') : null;
    if (sw) {
      var id = parseInt(sw.getAttribute('data-altoggle'), 10);
      var a = alFind(id);
      if (!a) { return; }
      a.on = !a.on;
      alSave();
      renderAlList();
      return;
    }
    var card = e.target.closest ? e.target.closest('.al-card') : null;
    if (!card) { return; }
    alOpenEdit(parseInt(card.getAttribute('data-alid'), 10));
  });

  function openPlan() {
    if (planOpen || !aboutOpen) { return; } /* 只能从菜单进入 */
    planOpen = true;
    document.getElementById('alDelBtn').hidden = true;
    renderAlList();
    alShowPage(''); /* 每次进入复位到列表页 */
    syncSheetMode();
    planWrap.hidden = false;
    planWrap.classList.remove('show');
    void planWrap.offsetWidth;
    requestAnimationFrame(function () { planWrap.classList.add('show'); });
    setTimeout(function () { planWrap.classList.add('show'); }, 60);
  }
  function closePlan() {
    alCloseOverlays(); /* 先把三个子弹层收回 */
    if (!planOpen) { return; }
    planOpen = false;
    alEditId = null;
    alTemp = null;
    syncSheetMode();
    planWrap.classList.remove('show');
    setTimeout(function () { planWrap.hidden = true; }, 450);
  }
  window.__closePlan = closePlan;
  /* ↑返回 / Esc：编辑页先回列表页，列表页才关窗 */
  window.__planBack = function () {
    if (!planOpen) { return; }
    if (alPage === 'edit') { alBackToList(); } else { closePlan(); }
  };

  renderAlList(); /* 初始同步缓存值（含菜单状态圆点） */

  /* 到点提醒：每秒检查（同一分钟只判定一次）→ 右上角提示 + 播放音频一次 */
  var alLastMin = '';
  function alTick() {
    var now = new Date();
    var key = now.getHours() + ':' + now.getMinutes();
    if (key === alLastMin) { return; }
    alLastMin = key;
    var today = todayStr();
    var dow = now.getDay();
    var dirty = false;
    for (var i = 0; i < alList.length; i++) {
      var a = alList[i];
      if (!a.on || a.last === today) { continue; }
      if (a.h !== now.getHours() || a.m !== now.getMinutes()) { continue; }
      if (a.days.length && a.days.indexOf(dow) < 0) { continue; }
      a.last = today;
      if (!a.days.length) { a.on = false; } /* 仅一次：响过即自动关闭 */
      dirty = true;
      (function (al) {
        alFire(al);
      })(a);
    }
    if (dirty) { alSave(); renderAlList(); }
  }
  /* 到点提醒一次：右上角提示 + 播放铃声（链接音频需先取 IndexedDB blob，丢失兜底 Alarm02） */
  function alFire(al) {
    showToast(al.name || '闹钟', al.msg || alTimeText(al.h, al.m));
    if (al.ring !== AL_LINK_VAL) { var au = new Audio(al.ring); au.play().catch(function () {}); return; }
    idbGetKey(AL_LINK_IDB_KEY).then(function (blob) {
      if (blob) { var a1 = new Audio(URL.createObjectURL(blob)); a1.play().catch(function () {}); return; }
      var a2 = new Audio(AL_LINK_FALLBACK); a2.play().catch(function () {});
      showToast('链接的音频文件丢失', '已改用 ' + AL_RING[0].name + ' 播放');
    }, function () {
      var a3 = new Audio(AL_LINK_FALLBACK); a3.play().catch(function () {});
      showToast('链接的音频文件丢失', '已改用 ' + AL_RING[0].name + ' 播放');
    });
  }
  onBackendTick(alTick);

  document.getElementById('appPlan').addEventListener('click', openPlan);
  document.getElementById('planX').addEventListener('click', closePlan);

  /* ========== 定时关机 ==========
     数据：localStorage `badian.shutdown.v1` → { enabled, items:[{id,h,m,days,on}], remind:[秒] }
     · 最多 5 个时间点；days 为空 = 每天
     · 提醒为多选（前20/15/10/5/2/1分钟、前30秒），默认前5分钟；到点用主进程原生通知提醒
     · 首次提醒起，右上角胶囊变成关机倒计时；关机前 1 分钟弹出全屏警告
     · 时间到后由主进程执行 shutdown.exe（/s /t 0） */
  var SD_KEY = 'badian.shutdown.v1';
  var SD_MAX = 5;
  var SD_LEADS = [
    { v: 1200, t: '前20分钟' },
    { v: 900,  t: '前15分钟' },
    { v: 600,  t: '前10分钟' },
    { v: 300,  t: '前5分钟' },
    { v: 120,  t: '前2分钟' },
    { v: 60,   t: '前1分钟' },
    { v: 30,   t: '前30秒' }
  ];
  var sdCfg = { enabled: false, items: [], remind: [300] };
  var sdWrap = document.getElementById('sdWrap');
  var sdSheet = document.getElementById('sdSheet');
  var sdOpen = false;
  var sdEditIdx = -1;   /* 时间选择器正在编辑的时间点下标；-1 = 新增 */
  var sdDaysIdx = -1;   /* 周几选择器正在编辑的时间点下标 */
  var sdDaysTemp = [];
  var sdRemindTemp = [];

  function sdSanitizeItem(o) {
    if (!o || typeof o !== 'object') { return null; }
    var h = parseInt(o.h, 10), m = parseInt(o.m, 10);
    if (!(h >= 0 && h <= 23) || !(m >= 0 && m <= 59)) { return null; }
    var days = [];
    if (Array.isArray(o.days)) {
      for (var i = 0; i < o.days.length; i++) {
        var x = parseInt(o.days[i], 10);
        if (x >= 0 && x <= 6 && days.indexOf(x) < 0) { days.push(x); }
      }
    }
    return {
      id: (typeof o.id === 'number' && isFinite(o.id)) ? o.id : Date.now() + Math.random(),
      h: h, m: m, days: days, on: o.on !== false
    };
  }
  function sdLoad() {
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(SD_KEY) || 'null'); } catch (e) { saved = null; }
    if (!saved || typeof saved !== 'object') { return; }
    var items = [];
    if (Array.isArray(saved.items)) {
      for (var i = 0; i < saved.items.length && items.length < SD_MAX; i++) {
        var it = sdSanitizeItem(saved.items[i]);
        if (it) { items.push(it); }
      }
    }
    var remind = [];
    if (Array.isArray(saved.remind)) {
      for (var j = 0; j < saved.remind.length; j++) {
        var v = parseInt(saved.remind[j], 10);
        if (sdLeadAllowed(v) && remind.indexOf(v) < 0) { remind.push(v); }
      }
    } else {
      remind = [300];
    }
    sdCfg = { enabled: saved.enabled === true, items: items, remind: remind };
  }
  function sdLeadAllowed(v) {
    for (var i = 0; i < SD_LEADS.length; i++) { if (SD_LEADS[i].v === v) { return true; } }
    return false;
  }
  function sdLeadLabel(v) {
    for (var i = 0; i < SD_LEADS.length; i++) { if (SD_LEADS[i].v === v) { return SD_LEADS[i].t; } }
    return v + '秒';
  }
  function sdSave() {
    try { localStorage.setItem(SD_KEY, JSON.stringify(sdCfg)); } catch (e) {}
  }
  sdLoad();

  function sdDaysText(days) {
    if (!days || !days.length || days.length === 7) { return '每天'; }
    var out = [];
    for (var i = 0; i < 7; i++) {
      if (days.indexOf(i) >= 0) { out.push(AL_DAY_WORDS[i]); }
    }
    return out.join(' ');
  }
  function sdRemindText(list) {
    if (!list || !list.length) { return '未设置'; }
    var arr = list.slice().sort(function (a, b) { return b - a; });
    return arr.map(sdLeadLabel).join(' ');
  }
  function sdSortItems() {
    sdCfg.items.sort(function (a, b) { return (a.h * 60 + a.m) - (b.h * 60 + b.m); });
  }

  function sdRender() {
    var en = document.getElementById('sdEnable');
    en.classList.toggle('on', sdCfg.enabled);
    en.setAttribute('aria-pressed', sdCfg.enabled ? 'true' : 'false');
    sdSheet.classList.toggle('sd-off', !sdCfg.enabled);
    document.getElementById('sdList').innerHTML = sdCfg.items.map(function (it, i) {
      return '<div class="field-card sd-card' + (it.on ? '' : ' off') + '">' +
               '<div class="sd-main">' +
                 '<button class="sd-time" type="button" data-sdtime="' + i + '" title="点击修改时间">' +
                   pad2(it.h) + ':' + pad2(it.m) + '</button>' +
                 '<button class="sd-days" type="button" data-sddays="' + i + '" title="点击修改每周执行日">' +
                   esc(sdDaysText(it.days)) + '</button>' +
               '</div>' +
               '<button class="nap-switch' + (it.on ? ' on' : '') + '" type="button" data-sdtoggle="' + i + '" aria-pressed="' + (it.on ? 'true' : 'false') + '"><span class="nap-knob"></span></button>' +
               '<button class="imp-del" type="button" data-sddel="' + i + '" title="删除"><img src="img/icon/svg/ic_public_delete.svg" alt="" draggable="false"></button>' +
             '</div>';
    }).join('');
    document.getElementById('sdEmpty').hidden = sdCfg.items.length > 0;
    document.getElementById('sdAddBtn').disabled = sdCfg.items.length >= SD_MAX;
    document.querySelector('#sdRemindBtn .rv').textContent = sdRemindText(sdCfg.remind);
    var any = false;
    for (var k = 0; k < sdCfg.items.length; k++) { if (sdCfg.items[k].on) { any = true; } }
    document.getElementById('sdDot').classList.toggle('on', sdCfg.enabled && any);
  }

  function sdRenderDays() {
    var html = AL_DAY_WORDS.map(function (t, i) {
      return '<button class="dp-chip' + (sdDaysTemp.indexOf(i) >= 0 ? ' on' : '') + '" type="button" data-d="' + i + '">' + t + '</button>';
    }).join('');
    html += '<button class="dp-chip' + (sdDaysTemp.length === 0 ? ' on' : '') + '" type="button" data-d="all">每天</button>';
    document.getElementById('sdDaysWrap').innerHTML = html;
  }
  function sdRenderRemindChips() {
    document.getElementById('sdRemindWrap').innerHTML = SD_LEADS.map(function (x) {
      return '<button class="dp-chip' + (sdRemindTemp.indexOf(x.v) >= 0 ? ' on' : '') + '" type="button" data-lead="' + x.v + '">' + x.t + '</button>';
    }).join('');
  }
  function sdShowOverlay(id) {
    var el = document.getElementById(id);
    el.hidden = false;
    el.classList.remove('show');
    void el.offsetWidth;
    requestAnimationFrame(function () { el.classList.add('show'); });
    setTimeout(function () { el.classList.add('show'); }, 60);
  }
  function sdHideOverlay(id) {
    var el = document.getElementById(id);
    if (el.hidden) { return; }
    el.classList.remove('show');
    setTimeout(function () { el.hidden = true; }, 260);
  }
  function sdCloseOverlays() {
    if (window.__closeSdTp) { window.__closeSdTp(); }
    sdHideOverlay('sdRepeatOverlay');
    sdHideOverlay('sdRemindOverlay');
  }

  function openSd() {
    if (sdOpen || !aboutOpen) { return; } /* 只能从启动台进入 */
    sdOpen = true;
    sdRender();
    syncSheetMode();
    sdWrap.hidden = false;
    sdWrap.classList.remove('show');
    void sdWrap.offsetWidth;
    requestAnimationFrame(function () { sdWrap.classList.add('show'); });
    setTimeout(function () { sdWrap.classList.add('show'); }, 60);
  }
  function closeSd() {
    sdCloseOverlays();
    if (!sdOpen) { return; }
    sdOpen = false;
    syncSheetMode();
    sdWrap.classList.remove('show');
    setTimeout(function () { sdWrap.hidden = true; }, 450);
  }
  window.__closeSd = closeSd;

  document.getElementById('appSd').addEventListener('click', openSd);
  document.getElementById('sdX').addEventListener('click', closeSd);
  document.getElementById('sdEnable').addEventListener('click', function () {
    sdCfg.enabled = !sdCfg.enabled;
    sdSave();
    sdRender();
    sdResetSchedule();
    showSnack(sdCfg.enabled ? '已启用定时关机' : '已关闭定时关机');
  });

  document.getElementById('sdList').addEventListener('click', function (e) {
    if (!e.target.closest) { return; }
    var del = e.target.closest('.imp-del');
    if (del) {
      if (!sdCfg.enabled) { showToast('功能未启用', '请先打开“启用定时关机”开关'); return; }
      var di = parseInt(del.getAttribute('data-sddel'), 10);
      if (!(di >= 0 && di < sdCfg.items.length)) { return; }
      var gone = sdCfg.items.splice(di, 1)[0];
      sdSave();
      sdRender();
      sdResetSchedule();
      showSnack('已删除时间点，' + pad2(gone.h) + ':' + pad2(gone.m));
      return;
    }
    var sw = e.target.closest('.nap-switch');
    if (sw) {
      if (!sdCfg.enabled) { showToast('功能未启用', '请先打开“启用定时关机”开关'); return; }
      var si = parseInt(sw.getAttribute('data-sdtoggle'), 10);
      if (!(si >= 0 && si < sdCfg.items.length)) { return; }
      sdCfg.items[si].on = !sdCfg.items[si].on;
      sdSave();
      sdRender();
      sdResetSchedule();
      return;
    }
    var timeBtn = e.target.closest('.sd-time');
    if (timeBtn) {
      if (!sdCfg.enabled) { showToast('功能未启用', '请先打开“启用定时关机”开关'); return; }
      openSdTp(parseInt(timeBtn.getAttribute('data-sdtime'), 10));
      return;
    }
    var daysBtn = e.target.closest('.sd-days');
    if (daysBtn) {
      if (!sdCfg.enabled) { showToast('功能未启用', '请先打开“启用定时关机”开关'); return; }
      var gi = parseInt(daysBtn.getAttribute('data-sddays'), 10);
      if (!(gi >= 0 && gi < sdCfg.items.length)) { return; }
      sdDaysIdx = gi;
      sdDaysTemp = sdCfg.items[gi].days.slice();
      sdRenderDays();
      sdShowOverlay('sdRepeatOverlay');
    }
  });
  document.getElementById('sdAddBtn').addEventListener('click', function () {
    if (!sdCfg.enabled) { showToast('功能未启用', '请先打开“启用定时关机”开关'); return; }
    if (sdCfg.items.length >= SD_MAX) { showToast('已达上限', '最多只能设置 5 个关机时间点'); return; }
    openSdTp(-1);
  });
  document.getElementById('sdDaysWrap').addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('.dp-chip') : null;
    if (!b) { return; }
    var d = b.getAttribute('data-d');
    if (d === 'all') { sdDaysTemp = []; }
    else {
      var i = parseInt(d, 10);
      var k = sdDaysTemp.indexOf(i);
      if (k >= 0) { sdDaysTemp.splice(k, 1); } else { sdDaysTemp.push(i); }
    }
    sdRenderDays();
  });
  document.getElementById('sdRepOk').addEventListener('click', function () {
    if (sdDaysIdx >= 0 && sdDaysIdx < sdCfg.items.length) {
      sdCfg.items[sdDaysIdx].days = sdDaysTemp.slice().sort(function (a, b) { return a - b; });
      sdSave();
      sdRender();
      sdResetSchedule();
      showSnack('已保存，每周执行日已更新');
    }
    sdDaysIdx = -1;
    sdHideOverlay('sdRepeatOverlay');
  });
  document.getElementById('sdRepCancel').addEventListener('click', function () {
    sdDaysIdx = -1;
    sdHideOverlay('sdRepeatOverlay');
  });

  document.getElementById('sdRemindBtn').addEventListener('click', function () {
    if (!sdCfg.enabled) { showToast('功能未启用', '请先打开“启用定时关机”开关'); return; }
    sdRemindTemp = sdCfg.remind.slice();
    sdRenderRemindChips();
    sdShowOverlay('sdRemindOverlay');
  });
  document.getElementById('sdRemindWrap').addEventListener('click', function (e) {
    var b = e.target.closest ? e.target.closest('.dp-chip') : null;
    if (!b) { return; }
    var v = parseInt(b.getAttribute('data-lead'), 10);
    var k = sdRemindTemp.indexOf(v);
    if (k >= 0) { sdRemindTemp.splice(k, 1); } else { sdRemindTemp.push(v); }
    sdRenderRemindChips();
  });
  document.getElementById('sdRemOk').addEventListener('click', function () {
    sdCfg.remind = sdRemindTemp.slice().sort(function (a, b) { return b - a; });
    sdSave();
    sdRender();
    sdResetSchedule();
    showSnack('已保存，提醒：' + sdRemindText(sdCfg.remind));
    sdHideOverlay('sdRemindOverlay');
  });
  document.getElementById('sdRemCancel').addEventListener('click', function () {
    sdHideOverlay('sdRemindOverlay');
  });
  ['sdRepeatOverlay', 'sdRemindOverlay'].forEach(function (id) {
    var el = document.getElementById(id);
    el.addEventListener('click', function (e) { if (e.target === el) { sdHideOverlay(id); } });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !el.hidden) { sdHideOverlay(id); } });
  });

  /* 时间选择器：项目通用滚轮（单时间点、时/分两列）
     同一个弹层服务两处：'sd' = 定时关机时间 / 'hwauto' = 自动保存时间 */
  var openSdTp = function () {};
  var sdTpMode = 'sd';
  var hwaTpIdx = -1;
  function sdTpList() { return sdTpMode === 'hwauto' ? hwAutoCfg.items : sdCfg.items; }
  function sdTpEditIdx() { return sdTpMode === 'hwauto' ? hwaTpIdx : sdEditIdx; }
  (function () {
    var overlay = document.getElementById('sdTpOverlay');
    var colsWrap = document.getElementById('sdTpCols');
    var hourCol = document.getElementById('sdTpHour');
    var minCol = document.getElementById('sdTpMin');
    var itemH = 52;
    var closing = false;
    var closeTimer = 0;
    var temp = [22, 0];
    var desired = [null, null];

    function buildCol(col, count, step) {
      var html = '';
      for (var i = 0; i < count; i++) { html += '<div class="wp-item" data-i="' + i + '">' + pad2(i * step) + '</div>'; }
      col.innerHTML = html;
      col._items = Array.prototype.slice.call(col.children);
      col._step = step;
    }
    buildCol(hourCol, 24, 1);
    buildCol(minCol, 60, 1);

    function colIndex(col) { return Math.max(0, Math.min(col._items.length - 1, Math.round(col.scrollTop / itemH))); }
    function colVal(col) { return colIndex(col) * col._step; }
    function paintCol(col, sel) {
      var selIdx = sel / col._step;
      var items = col._items;
      for (var i = 0; i < items.length; i++) {
        var d = Math.abs(i - selIdx);
        items[i].classList.toggle('sel', i === selIdx);
        items[i].classList.toggle('near', d === 1);
      }
    }
    function paintAll() { paintCol(hourCol, temp[0]); paintCol(minCol, temp[1]); }
    function setCol(col, val, smooth) { col.scrollTo({ top: (val / col._step) * itemH, behavior: smooth ? 'smooth' : 'auto' }); }
    function readCols() {
      if (desired[0] === null) { temp[0] = colVal(hourCol); }
      if (desired[1] === null) { temp[1] = colVal(minCol); }
    }
    function bindCol(col, field) {
      col.addEventListener('scroll', function () {
        if (desired[field] !== null) {
          if (colIndex(col) === desired[field]) { desired[field] = null; } else { paintAll(); return; }
        }
        readCols(); paintAll();
      });
      col.addEventListener('pointerdown', function () { desired[field] = null; });
      col.addEventListener('wheel', function () { desired[field] = null; }, { passive: true });
      var downY = null, moved = false;
      col.addEventListener('pointerdown', function (e) { downY = e.clientY; moved = false; });
      col.addEventListener('pointermove', function (e) { if (downY !== null && Math.abs(e.clientY - downY) > 8) { moved = true; } });
      col.addEventListener('click', function (e) {
        var item = e.target.closest ? e.target.closest('.wp-item') : null;
        if (!item || moved) { return; }
        var i = parseInt(item.getAttribute('data-i'), 10);
        desired[field] = i;
        temp[field] = i * col._step;
        paintAll();
        setCol(col, temp[field], true);
      });
    }
    bindCol(hourCol, 0);
    bindCol(minCol, 1);

    function open() {
      clearTimeout(closeTimer);
      closing = false;
      desired = [null, null];
      var items = sdTpList(), idx = sdTpEditIdx();
      document.querySelector('#sdTpOverlay .tp-title').textContent = sdTpMode === 'hwauto' ? '保存时间' : '关机时间';
      if (idx >= 0 && idx < items.length) {
        temp = [items[idx].h, items[idx].m];
      } else {
        /* 默认：当前时间向上取整到下一个 10 分钟 */
        var now = new Date();
        var mins = now.getHours() * 60 + now.getMinutes();
        mins = Math.ceil((mins + 1) / 10) * 10;
        if (mins >= 24 * 60) { mins = 23 * 60 + 50; }
        temp = [Math.floor(mins / 60), mins % 60];
      }
      overlay.hidden = false;
      document.body.classList.add('wheeling');
      itemH = hourCol._items[0].offsetHeight ||
              parseFloat(getComputedStyle(colsWrap).getPropertyValue('--wp-item')) || 52;
      setCol(hourCol, temp[0], false);
      setCol(minCol, temp[1], false);
      paintAll();
      requestAnimationFrame(function () { overlay.classList.add('show'); });
      setTimeout(function () { overlay.classList.add('show'); }, 60);
    }
    function close() {
      if (overlay.hidden || closing) { return; }
      closing = true;
      sdEditIdx = -1;
      hwaTpIdx = -1;
      desired = [null, null];
      document.body.classList.remove('wheeling');
      overlay.classList.remove('show');
      closeTimer = setTimeout(function () { overlay.hidden = true; closing = false; }, 260);
    }
    window.__closeSdTp = close;
    openSdTp = function (idx) {
      sdTpMode = 'sd';
      sdEditIdx = (typeof idx === 'number' && idx >= 0 && idx < sdCfg.items.length) ? idx : -1;
      open();
    };
    window.__openHwaTp = function (idx) {
      sdTpMode = 'hwauto';
      hwaTpIdx = (typeof idx === 'number' && idx >= 0 && idx < hwAutoCfg.items.length) ? idx : -1;
      open();
    };
    function commit() {
      setCol(hourCol, temp[0], false);
      setCol(minCol, temp[1], false);
      desired = [null, null];
      readCols();
      if (sdTpMode === 'hwauto') {
        var items = hwAutoCfg.items, idx = hwaTpIdx;
        if (idx >= 0 && idx < items.length) {
          items[idx].h = temp[0];
          items[idx].m = temp[1];
        } else if (items.length < HWA_MAX) {
          items.push({ id: Date.now() + Math.random(), h: temp[0], m: temp[1], on: true, last: '' });
        }
        hwaSort();
        hwaSave();
        hwaRender();
        showSnack((idx >= 0 ? '已修改自动保存时间，' : '已添加自动保存时间，') + pad2(temp[0]) + ':' + pad2(temp[1]));
        close();
        return;
      }
      if (sdEditIdx >= 0 && sdEditIdx < sdCfg.items.length) {
        sdCfg.items[sdEditIdx].h = temp[0];
        sdCfg.items[sdEditIdx].m = temp[1];
        sdSortItems();
        sdSave();
        sdRender();
        sdResetSchedule();
        showSnack('已修改关机时间，' + pad2(temp[0]) + ':' + pad2(temp[1]));
      } else {
        sdCfg.items.push({ id: Date.now() + Math.random(), h: temp[0], m: temp[1], days: [], on: true });
        sdSortItems();
        sdSave();
        sdRender();
        sdResetSchedule();
        showSnack('已添加关机时间，' + pad2(temp[0]) + ':' + pad2(temp[1]));
      }
      close();
    }
    document.getElementById('sdTpOk').addEventListener('click', commit);
    document.getElementById('sdTpCancel').addEventListener('click', close);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) { close(); } });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !overlay.hidden) { close(); }
    });
  })();

  /* ---- 调度：算出下一个最近的时间点 → 多档提醒 / 1 分钟警告 / 到点关机 ---- */
  var sdSession = null;   /* { baseTs, delayMs, warned, capShown, fired:{} } */
  var sdSkip = Object.create(null); /* 已取消 / 已执行的绝对时刻，避免同一目标重复触发 */
  var sdStartupCheck = true;       /* 仅程序启动后的第一次调度检查：处于提醒区间内也要补发提示 */

  function sdTargetTs(it, fromTs) {
    var base = new Date(fromTs);
    for (var add = 0; add <= 7; add++) {
      var c = new Date(base.getFullYear(), base.getMonth(), base.getDate() + add, it.h, it.m, 0, 0);
      var ts = c.getTime();
      if (ts < fromTs - 2000) { continue; }
      if (it.days.length && it.days.indexOf(c.getDay()) < 0) { continue; }
      return ts;
    }
    return 0;
  }
  function sdPickNext(now) {
    var best = 0, bestItem = null;
    for (var i = 0; i < sdCfg.items.length; i++) {
      var it = sdCfg.items[i];
      if (!it.on) { continue; }
      var ts = sdTargetTs(it, now);
      if (!ts) { continue; }
      if (sdSkip[ts]) { ts = sdTargetTs(it, ts + 60000); }
      if (!ts || sdSkip[ts]) { continue; }
      if (!best || ts < best) { best = ts; bestItem = it; }
    }
    return best ? { ts: best, item: bestItem } : null;
  }

  /* 右上角倒计时胶囊：长期驻留，桌面版由主进程的透明通知层绘制
     （与程序内同款 .toast 样式，整窗点击穿透，鼠标碰到时降到 10% 不透明度；
     程序在前台 / 后台表现完全一致）。浏览器预览无 electronAPI 时退回程序内绘制。 */
  var sdCapEl = null;
  var sdCapTotal = 1;
  var sdCapOn = false;
  function sdCapBridge() {
    return (window.electronAPI && window.electronAPI.sdCap) ? window.electronAPI : null;
  }
  function sdCapsuleClear() {
    if (sdCapOn) {
      sdCapOn = false;
      var api = sdCapBridge();
      if (api) { api.sdCap({ op: 'hide' }); }
      toastRoot.classList.remove('cap-space');
    }
    if (sdCapEl && sdCapEl.parentNode) { sdCapEl.parentNode.removeChild(sdCapEl); }
    sdCapEl = null;
    if (typeof relayoutToasts === 'function') { relayoutToasts(); }
  }
  function sdCapsuleEnsure(totalSec) {
    var api = sdCapBridge();
    if (api) {
      if (sdCapOn) { return; }
      sdCapOn = true;
      var total = Math.max(1, Math.round(totalSec));
      var look = overlayLook();
      api.sdCap({ op: 'show', total: total, remain: total, fsz: look.fsz, lhs: look.lhs });
      toastRoot.classList.add('cap-space');   /* 胶囊在通知层上方常驻：程序内通知下移避让 */
      return;
    }
    if (sdCapEl) { return; }
    var el = document.createElement('div');
    el.className = 'toast sd-cap';
    var t = document.createElement('div');
    t.className = 'toast-title';
    t.textContent = '定时关机';
    var b = document.createElement('div');
    b.className = 'toast-body';
    b.innerHTML = '还有 <span class="sd-cap-time">--</span>关机';
    var bar = document.createElement('div');
    bar.className = 'toast-bar';
    el.appendChild(t);
    el.appendChild(b);
    el.appendChild(bar);
    el._titleEl = t;
    el._bodyEl = b;
    toastRoot.appendChild(el);
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { el.classList.add('in'); });
    });
    sdCapEl = el;
    sdCapTotal = Math.max(1, Math.round(totalSec));
    bar.style.transition = 'transform 1s linear';
    bar.style.transform = 'scaleX(1)';
  }
  function sdFmtRemain(sec) {
    sec = Math.max(0, Math.round(sec));
    var m = Math.floor(sec / 60), s = sec % 60;
    if (m > 0) { return m + ' 分' + (s > 0 ? ' ' + s + ' 秒' : ''); }
    return s + ' 秒';
  }
  function sdCapsuleUpdate(remainMs) {
    var sec = Math.max(0, Math.ceil(remainMs / 1000));
    var api = sdCapBridge();
    if (api) {
      if (!sdCapOn) { return; }
      api.sdCap({ op: 'update', remain: sec });
      return;
    }
    if (!sdCapEl) { return; }
    /* 通知过多时 showToast 会裁掉最旧一条：倒计时胶囊被裁走后自动挂回，保证始终可见 */
    if (sdCapEl.parentNode !== toastRoot) { toastRoot.appendChild(sdCapEl); }
    var num = sdCapEl.querySelector('.sd-cap-time');
    if (num) { num.textContent = sdFmtRemain(sec); }
    var bar = sdCapEl.querySelector('.toast-bar');
    if (bar) {
      var r = Math.max(0, Math.min(1, sec / sdCapTotal));
      bar.style.transform = 'scaleX(' + r.toFixed(4) + ')';
    }
  }
  function sdSendNotice(body) {
    /* 与程序内其它提示同一条通道：前台弹程序内通知，后台交给自绘通知层 */
    showToast('定时关机', body);
  }
  function sdNotify(leadSec) {
    var when = leadSec >= 60 ? Math.round(leadSec / 60) + ' 分钟' : leadSec + ' 秒';
    sdSendNotice('距离关机还有 ' + when + '，请尽快保存工作。');
  }
  /* 启动时已处于提醒区间：沿用提醒档位，但正文提示真实剩余时间 */
  function sdNotifyRemain(remainMs) {
    var sec = Math.max(0, remainMs / 1000);
    var when = sec >= 60 ? Math.ceil(sec / 60) + ' 分钟' : Math.max(1, Math.round(sec)) + ' 秒';
    sdSendNotice('距离关机还有 ' + when + '，请尽快保存工作。');
  }
  var sdWarnTimer = 0;
  function sdWarnShow() {
    var w = document.getElementById('sdWarn');
    clearTimeout(sdWarnTimer);
    if (!w.hidden && w.classList.contains('show')) { return; }
    w.hidden = false;
    w.classList.remove('show');
    /* 主窗口若最小化 / 隐藏到托盘：先唤回前台，否则警告层看不见 */
    if (window.electronAPI && window.electronAPI.systemPower) { window.electronAPI.systemPower('show'); }
    void w.offsetWidth;
    requestAnimationFrame(function () { w.classList.add('show'); });
    setTimeout(function () { w.classList.add('show'); }, 60);
  }
  function sdWarnHide() {
    var w = document.getElementById('sdWarn');
    clearTimeout(sdWarnTimer);
    if (w.hidden) { return; }
    w.classList.remove('show');
    sdWarnTimer = setTimeout(function () { w.hidden = true; }, 450);
  }
  function sdResetSchedule() {
    sdSession = null;
    sdWarnHide();
    sdCapsuleClear();
  }
  function sdDoShutdown() {
    sdWarnHide();
    sdCapsuleClear();
    if (window.electronAPI && window.electronAPI.systemPower) {
      window.electronAPI.systemPower('shutdown');
    }
  }
  document.getElementById('sdWarnDelay').addEventListener('click', function () {
    if (!sdSession) { sdWarnHide(); return; }
    sdSession.delayMs += 10 * 60 * 1000;
    sdSession.warned = false;
    sdSession.fired = {};   /* 延长后重新走一轮提醒 */
    sdWarnHide();
    sdCapsuleClear();
    sdSession.capShown = true;
    sdCapsuleEnsure(10 * 60);
    showSnack('已延长 10 分钟，届时再关机', { key: 'sdDelay', life: 4 });
  });
  document.getElementById('sdWarnCancel').addEventListener('click', function () {
    if (sdSession) {
      sdSkip[sdSession.baseTs] = true;
      sdSkip[sdSession.baseTs + sdSession.delayMs] = true;
    }
    sdResetSchedule();
    showSnack('已取消本次关机任务', { key: 'sdCancel', life: 4 });
  });
  function sdWarnClose() {
    /* 只关掉这层提示，让用户继续保存；关机倒计时与到点关机不受影响 */
    sdWarnHide();
    showSnack('已关闭关机提示，可继续保存；关机倒计时仍在继续', { key: 'sdWarnClose', life: 5 });
  }
  document.getElementById('sdWarnCloseL').addEventListener('click', sdWarnClose);
  document.getElementById('sdWarnCloseR').addEventListener('click', sdWarnClose);

  function sdTick() {
    var now = Date.now();
    var firstTick = sdStartupCheck;
    sdStartupCheck = false;
    for (var k in sdSkip) {
      if (Number(k) < now - 172800000) { delete sdSkip[k]; }
    }
    if (!sdCfg.enabled) {
      if (sdSession) { sdResetSchedule(); }
      return;
    }
    var sessEff = sdSession ? (sdSession.baseTs + sdSession.delayMs) : 0;
    if (!sdSession || sessEff <= now - 2000) {
      if (sdSession) { sdResetSchedule(); }
      var pick = sdPickNext(now);
      if (!pick) { return; }
      sdSession = { baseTs: pick.ts, delayMs: 0, warned: false, capShown: false, fired: {} };
      /* 软件在提醒窗口内启动：亮起倒计时胶囊，并在首次检查时补发一条提醒。
         例如设了前 5 分钟，启动时只剩 3 分钟：仍按提醒档位提示「还有 3 分钟」，随后照常关机。 */
      var catchLead = 0;
      for (var i = 0; i < sdCfg.remind.length; i++) {
        var ld = sdCfg.remind[i];
        var fa = pick.ts - ld * 1000;
        if (now >= fa) {
          sdSession.fired[ld] = true;
          sdSession.capShown = true;
          if (!catchLead || ld < catchLead) { catchLead = ld; }
        }
      }
      if (sdSession.capShown) { sdCapsuleEnsure(Math.max(1, (pick.ts - now) / 1000)); }
      if (firstTick && catchLead) { sdNotifyRemain(pick.ts - now); }
    }
    var target = sdSession.baseTs + sdSession.delayMs;
    for (var j = 0; j < sdCfg.remind.length; j++) {
      var lead = sdCfg.remind[j];
      if (sdSession.fired[lead]) { continue; }
      var fireAt = target - lead * 1000;
      if (now >= fireAt && now < target) {
        sdSession.fired[lead] = true;
        sdNotify(lead);
        if (!sdSession.capShown) {
          sdSession.capShown = true;
          sdCapsuleEnsure(Math.max(1, (target - now) / 1000));
        }
      }
    }
    if (!sdSession.warned && now >= target - 60000 && now < target) {
      sdSession.warned = true;
      if (!sdSession.capShown) {
        sdSession.capShown = true;
        sdCapsuleEnsure(Math.max(1, (target - now) / 1000));
      }
      sdWarnShow();
    }
    if (sdSession.capShown) {
      sdCapsuleUpdate(target - now);
    }
    if (now >= target) {
      sdSkip[sdSession.baseTs] = true;
      sdSkip[target] = true;
      sdSession = null;
      sdDoShutdown();
    }
  }
  onBackendTick(sdTick);
  sdRender(); /* 初始同步状态（含启动台状态圆点） */

  /* ---- 更多应用：关于页（与午睡/个性化同形式的暗幕窄窗口） ---- */
  var moreWrap = document.getElementById('moreWrap');
  var moreOpen = false;
  document.getElementById('moreVer').textContent = APP_VERSION + '(' + RES_VERSION + ')';

  /* 距首个版本：v1 于 2026-09-19 开发完成，按“天数”计算 */
  function calcSinceFirst() {
    var first = new Date(2026, 8, 19); /* 2026-09-19 */
    var now = new Date();
    var days = Math.floor((now.getTime() - first.getTime()) / 86400000);
    if (days < 0) { days = 0; }
    return days + '天';
  }
  document.getElementById('moreSince').textContent = calcSinceFirst();

  function openMore() {
    if (moreOpen || !aboutOpen) { return; } /* 只能从菜单进入 */
    moreOpen = true;
    syncSheetMode();
    moreWrap.hidden = false;
    moreWrap.classList.remove('show');
    void moreWrap.offsetWidth;
    requestAnimationFrame(function () { moreWrap.classList.add('show'); });
    setTimeout(function () { moreWrap.classList.add('show'); }, 60);
  }
  function closeMore() {
    if (devOpen) { closeDev(); }
    if (!moreOpen) { return; }
    moreOpen = false;
    syncSheetMode();
    moreWrap.classList.remove('show');
    setTimeout(function () { moreWrap.hidden = true; }, 450);
  }

  document.getElementById('appMore').addEventListener('click', openMore);
  document.getElementById('moreX').addEventListener('click', closeMore);

  /* 开发者：弹出联系方式窗口（左 B 站主页、右 QQ 群），点击图片分别跳转 */
  var devWrap = document.getElementById('devWrap');
  var devOpen = false;
  var MORE_BILIBILI_URL = 'https://space.bilibili.com/3546744239426061?spm_id_from=333.1007.0.0';
  var MORE_QQ_URL = 'https://qun.qq.com/universal-share/share?ac=1&authKey=TwXcQPHabpFWl6OX1UZDDV%2BXUhCnX6uN2TBzSNc3GaWMgcuD%2BYC8YtfM2nc2uQNl&busi_data=eyJncm91cENvZGUiOiIxMDU2MDgwMTQ3IiwidG9rZW4iOiIyemdCaFlJajErRkhUY0pkcXNNY0J0OEkxdEM4WExraGZwVVZCbVNneHp0SUNHTmwrL0VHdG1rNStkNkJCRmd1IiwidWluIjoiMzg3MDA5Mjk3NiJ9&data=goLNFNJKjY0lPQXN_fh9oqLampETj4ELpbsuqECoY2tb_a0DnvMfQctbmNQ16yYtFdyr1_7OZz70T76Jq3GXnTlFsFMADIQizL1fSKZA1I4&svctype=5&tempid=h5_group_info';
  var MORE_GITHUB_URL = 'https://github.com/BadianStudio-WangTongZhi/BaDianChronoArt';
  function openDev() {
    if (devOpen || !moreOpen) { return; }
    devOpen = true;
    devWrap.hidden = false;
    devWrap.classList.remove('show');
    void devWrap.offsetWidth;
    requestAnimationFrame(function () { devWrap.classList.add('show'); });
    setTimeout(function () { devWrap.classList.add('show'); }, 60); /* 后台标签 rAF 兜底 */
  }
  function closeDev() {
    if (!devOpen) { return; }
    devOpen = false;
    devWrap.classList.remove('show');
    setTimeout(function () { devWrap.hidden = true; }, 340);
  }
  function devJump(url) {
    window.open(url, '_blank');
    closeDev();
  }
  document.getElementById('moreDev').addEventListener('click', openDev);
  document.getElementById('devX').addEventListener('click', closeDev);
  document.getElementById('devBili').addEventListener('click', function (e) {
    e.preventDefault();
    devJump(MORE_BILIBILI_URL);
  });
  document.getElementById('devQq').addEventListener('click', function (e) {
    e.preventDefault();
    devJump(MORE_QQ_URL);
  });
  document.getElementById('devGh').addEventListener('click', function (e) {
    e.preventDefault();
    devJump(MORE_GITHUB_URL);
  });
  /* 邮箱一行：Electron 里 window.open('mailto:') 会被安全策略拦下（非 http(s) 协议），
     本地页面也拿不到 clipboard-write 权限，故统一走 textarea + execCommand 复制 */
  var DEV_MAIL = 'badiangongzuoshidh@163.com';
  document.getElementById('devMail').addEventListener('click', function () {
    var ok = false;
    var ta = document.createElement('textarea');
    ta.value = DEV_MAIL;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
    try {
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, DEV_MAIL.length);
      ok = document.execCommand('copy');
    } catch (err) { ok = false; }
    ta.remove();
    if (!ok) { showSnack('复制失败，请手动记下：' + DEV_MAIL, { life: 6 }); return; }
    var act = document.getElementById('devMailAct');
    act.textContent = '已复制';
    act.classList.add('ok');
    clearTimeout(act._t);
    act._t = setTimeout(function () {
      act.textContent = '复制';
      act.classList.remove('ok');
    }, 1800);
    showSnack('已复制邮箱，' + DEV_MAIL);
  });
  /* 说明书一项：主进程开原生 Windows 窗口展示随包 HTML 说明书（非 Electron 环境忽略） */
  document.getElementById('moreManual').addEventListener('click', function () {
    if (window.electronAPI && window.electronAPI.openManual) { window.electronAPI.openManual(); }
  });
  /* 更新与支持一项：交系统默认浏览器打开金山文档（各版本更新与下载链接汇总） */
  document.getElementById('moreUpdate').addEventListener('click', function () {
    window.open('https://www.kdocs.cn/l/cevQtp52A2Iu', '_blank');
  });

  /* ↑返回：编辑作业中=上一项（逐级回退，第1步再按才退出编辑）；
     个性化子页先回一级页；午睡/个性化/响度计窗口先回菜单界面，否则收起菜单回主界面 */
  document.getElementById('btnBack').addEventListener('click', function () {
    if (drawerOpen && hwEditOpen && hwStep > 1) {
      /* 与键帽「上一项/返回」同一条回退路径；备注快捷态下「返回」=上一步（回备注输入），
         不能走 +（快捷态 + 是退格） */
      activateKey(hwQuickMode ? 'Ctrl' : (hwStep === 2 ? '.' : '+'));
      return;
    }
    if (interceptHwQuit(this)) { return; } /* 作业编辑有未保存数据：先弹左下角确认 */
    if (fontMode) { closeFontScreen(); }
    else if (napOpen) { closeNap(); }
    else if (planOpen) { window.__planBack(); }
    else if (sdOpen) { closeSd(); }
    else if (awOpen) { closeAutoShow(); }
    else if (indivOpen) { if (glCurPage) { glClosePage(); } else if (indivSub) { showIndivSub(''); } else { closeIndiv(); } }
    else if (impOpen) { closeImp(true); }
    else if (widgetOpen) { closeWidget(); }
    else if (devOpen) { closeDev(); }
    else if (moreOpen) { closeMore(); }
    else if (dbOpen) { closeDb(); openAbout(); }
    else if (aboutOpen) { closeAbout(); }
    else if (launchOpen) { exitLaunch(); }
    else if (drawerOpen) { if (hwEditOpen) { exitHwEdit(); } closeDrawer(); }
  });

  /* ↓主界面：一键收起所有层（子弹窗→午睡/个性化/响度计/重要日编辑器→菜单），直接回主界面 */
  document.getElementById('btnHome').addEventListener('click', function () {
    if (interceptHwQuit(this)) { return; } /* 作业编辑有未保存数据：先弹左下角确认 */
    if (fontMode) { closeFontScreen(); }
    if (napOpen) { closeNap(); }
    if (planOpen) { closePlan(); }
    if (sdOpen) { closeSd(); }
    if (awOpen) { closeAutoShow(); }
    if (indivOpen) { closeIndiv(); }
    if (impAddOpen) { closeImpAdd(); }
    if (impOpen) { closeImp(); }
    if (widgetOpen) { closeWidget(); }
    if (moreOpen) { closeMore(); }
    if (dbOpen) { closeDb(); }
    if (aboutOpen) { closeAbout(); }
    if (hwEditOpen) { exitHwEdit(); }
    if (drawerOpen) { closeDrawer(); }
    if (launchOpen) { exitLaunch(); }
  });

  /* ---- 个性化应用：与午睡同形式的暗幕窄窗口（手机设置式两级导航） ---- */
  var indivWrap = document.getElementById('indivWrap');
  var indivOpen = false;
  var indivSub = ''; /* 当前子页：''=分类一级页 / 'appearance' / 'sound' / 'global' 等 */
  var INDIV_PAGES = { '': 'indivRoot', music: 'subMusic', gallery: 'subGallery', appearance: 'subGlobal', deskpad: 'subDeskpad', sound: 'subSound', global: 'subGlobalNew', clock: 'subClock', mode: 'subMode', bg: 'subBg', toast: 'subToast', font: 'subFont', data: 'subData', a11y: 'subA11y', hw: 'subHw', hwauto: 'subHwAuto', hwquick: 'subHwQuick', hwquickdev: 'subHwQuickDev' };
  /* 页中页的上一级：返回按钮据此逐级退回（其余子页直接回个性化一级） */
  var INDIV_PARENT = { hwauto: 'hw', hwquick: 'hw', hwquickdev: 'hwquick' };
  var indivAnimTimer = null;

  /* ---- 全局：软件启动行为（软件自启动 / 启动时显示主界面，默认都开启）。
     自启动由主进程写当前用户 Run 项（setLoginItemSettings），不用 shell:startup 启动文件夹 ---- */
  (function bindStartupSettings() {
    var page = document.getElementById('subGlobalNew');
    var enBtn = document.getElementById('startEnabled');
    var showBtn = document.getElementById('startShowMain');
    var pureBtn = document.getElementById('startPure');
    if (!page || !enBtn || !showBtn || !pureBtn) { return; }
    var START_KEY = 'badian.startup.v1';
    var cfg = { enabled: true, showMain: true, pure: false };
    var api = window.electronAPI;
    function applyUI() {
      enBtn.classList.toggle('on', !!cfg.enabled);
      enBtn.setAttribute('aria-checked', String(!!cfg.enabled));
      showBtn.classList.toggle('on', !!cfg.showMain);
      showBtn.setAttribute('aria-checked', String(!!cfg.showMain));
      pureBtn.classList.toggle('on', !!cfg.pure);
      pureBtn.setAttribute('aria-checked', String(!!cfg.pure));
      /* 三个开关完全独立：enabled 管"要不要开机自启"，showMain 管"自启时要不要显示主界面"，
         pure 管"启动图是否固定只显示第 1 张" */
    }
    function persist() {
      if (api && api.startupSet) {
        api.startupSet({ enabled: cfg.enabled, showMain: cfg.showMain, pure: cfg.pure }).then(function (r) {
          if (r) {
            cfg.enabled = r.enabled !== false;
            cfg.showMain = r.showMain !== false;
            cfg.pure = r.pure === true;
          }
          applyUI();
        }, function () {});
      } else {
        try { localStorage.setItem(START_KEY, JSON.stringify(cfg)); } catch (e) {}
      }
    }
    if (api && api.startupGet) {
      api.startupGet().then(function (r) {
        if (r) {
          cfg.enabled = r.enabled !== false;
          cfg.showMain = r.showMain !== false;
          cfg.pure = r.pure === true;
        }
        applyUI();
      }, function () { applyUI(); });
    } else {
      try {
        var j = JSON.parse(localStorage.getItem(START_KEY) || 'null');
        if (j && typeof j === 'object') {
          cfg.enabled = j.enabled !== false;
          cfg.showMain = j.showMain !== false;
          cfg.pure = j.pure === true;
        }
      } catch (e) {}
      applyUI();
    }
    enBtn.addEventListener('click', function () { cfg.enabled = !cfg.enabled; applyUI(); persist(); });
    showBtn.addEventListener('click', function () {
      cfg.showMain = !cfg.showMain;
      applyUI();
      persist();
    });
    pureBtn.addEventListener('click', function () {
      cfg.pure = !cfg.pure;
      applyUI();
      persist();
    });
    window.__applyStartupUI = applyUI; /* 进入全局页时由页面切换逻辑兜底刷新 */
  })();

  /* ---- 作业相关 → 存储：默认图片保存位置（主进程持久化，下载作业图片时直接写入该目录） ---- */
  (function bindHwSaveDir() {
    var row = document.getElementById('hwSaveDirRow');
    var val = document.getElementById('hwSaveDirVal');
    if (!row || !val) { return; }
    var api = window.electronAPI;
    var dir = '';
    function applyUI() {
      val.textContent = dir || '';
      val.title = dir || '';
    }
    function refresh() {
      if (!api || !api.hwSaveGet) { applyUI(); return; }
      api.hwSaveGet().then(function (r) {
        if (r) { dir = r.effective || r.defaultDir || ''; }
        applyUI();
      }, function () { applyUI(); });
    }
    window.__applyHwSaveUI = refresh;
    refresh();
    if (!api || !api.hwSavePick) { return; }
    row.addEventListener('click', function () {
      api.hwSavePick().then(function (r) {
        if (!r || r.canceled) { return; }
        if (!r.ok) {
          showToast('设置失败', '这个文件夹无法写入，请换一个位置');
          return;
        }
        dir = r.effective || r.dir || dir;
        applyUI();
        showToast('已更新', '作业图片将保存到 ' + dir);
      }, function () { showToast('设置失败', '无法打开文件夹选择窗口'); });
    });
  })();

  /* ---- 作业相关 → 自动化 → 自动保存（每天多个时间点，到点把当天作业导出 PNG；
     仿定时关机：启用开关 + 时间点列表（开关 / 删除 / 点时间修改）+ 添加行） ---- */
  var HWA_KEY = 'badian.hwauto.v1';
  var HWA_MAX = 5;
  var hwAutoCfg = { enabled: false, items: [] };

  function hwaSanitize(o) {
    if (!o || typeof o !== 'object') { return null; }
    var h = parseInt(o.h, 10), m = parseInt(o.m, 10);
    if (!(h >= 0 && h <= 23) || !(m >= 0 && m <= 59)) { return null; }
    return {
      id: (typeof o.id === 'number' && isFinite(o.id)) ? o.id : Date.now() + Math.random(),
      h: h, m: m, on: o.on !== false,
      last: typeof o.last === 'string' ? o.last : ''
    };
  }
  function hwaLoad() {
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(HWA_KEY) || 'null'); } catch (e) { saved = null; }
    if (!saved || typeof saved !== 'object') { return; }
    var items = [];
    if (Array.isArray(saved.items)) {
      for (var i = 0; i < saved.items.length && items.length < HWA_MAX; i++) {
        var it = hwaSanitize(saved.items[i]);
        if (it) { items.push(it); }
      }
    }
    hwAutoCfg = { enabled: saved.enabled === true, items: items };
  }
  function hwaSave() { try { localStorage.setItem(HWA_KEY, JSON.stringify(hwAutoCfg)); } catch (e) {} }
  function hwaSort() { hwAutoCfg.items.sort(function (a, b) { return (a.h * 60 + a.m) - (b.h * 60 + b.m); }); }
  hwaLoad();
  hwaSort();

  function hwaRender() {
    var en = document.getElementById('hwaEnable');
    if (!en) { return; }
    en.classList.toggle('on', hwAutoCfg.enabled);
    en.setAttribute('aria-pressed', hwAutoCfg.enabled ? 'true' : 'false');
    document.getElementById('hwaList').innerHTML = hwAutoCfg.items.map(function (it, i) {
      return '<div class="field-card sd-card' + (it.on ? '' : ' off') + '">' +
               '<div class="sd-main">' +
                 '<button class="sd-time" type="button" data-hwatime="' + i + '" title="点击修改时间">' +
                   pad2(it.h) + ':' + pad2(it.m) + '</button>' +
               '</div>' +
               '<button class="nap-switch' + (it.on ? ' on' : '') + '" type="button" data-hwatoggle="' + i + '" aria-pressed="' + (it.on ? 'true' : 'false') + '"><span class="nap-knob"></span></button>' +
               '<button class="imp-del" type="button" data-hwadel="' + i + '" title="删除"><img src="img/icon/svg/ic_public_delete.svg" alt="" draggable="false"></button>' +
             '</div>';
    }).join('');
    document.getElementById('hwaEmpty').hidden = hwAutoCfg.items.length > 0;
  }
  window.__applyHwAutoUI = hwaRender;
  hwaRender();

  document.getElementById('hwaEnable').addEventListener('click', function () {
    hwAutoCfg.enabled = !hwAutoCfg.enabled;
    hwaSave();
    hwaRender();
    showSnack(hwAutoCfg.enabled ? '已启用自动保存' : '已关闭自动保存');
  });
  document.getElementById('hwaAddRow').addEventListener('click', function () {
    if (!hwAutoCfg.enabled) { showToast('功能未启用', '请先打开“启用自动保存”开关'); return; }
    if (hwAutoCfg.items.length >= HWA_MAX) { showSnack('最多设置 ' + HWA_MAX + ' 个时间点'); return; }
    if (window.__openHwaTp) { window.__openHwaTp(-1); }
  });
  document.getElementById('hwaList').addEventListener('click', function (e) {
    if (!e.target.closest) { return; }
    var del = e.target.closest('.imp-del');
    if (del) {
      if (!hwAutoCfg.enabled) { showToast('功能未启用', '请先打开“启用自动保存”开关'); return; }
      var di = parseInt(del.getAttribute('data-hwadel'), 10);
      if (!(di >= 0 && di < hwAutoCfg.items.length)) { return; }
      var gone = hwAutoCfg.items.splice(di, 1)[0];
      hwaSave();
      hwaRender();
      showSnack('已删除时间点，' + pad2(gone.h) + ':' + pad2(gone.m));
      return;
    }
    var sw = e.target.closest('.nap-switch');
    if (sw) {
      if (!hwAutoCfg.enabled) { showToast('功能未启用', '请先打开“启用自动保存”开关'); return; }
      var si = parseInt(sw.getAttribute('data-hwatoggle'), 10);
      if (!(si >= 0 && si < hwAutoCfg.items.length)) { return; }
      hwAutoCfg.items[si].on = !hwAutoCfg.items[si].on;
      hwaSave();
      hwaRender();
      return;
    }
    var tb = e.target.closest('.sd-time');
    if (tb) {
      if (!hwAutoCfg.enabled) { showToast('功能未启用', '请先打开“启用自动保存”开关'); return; }
      if (window.__openHwaTp) { window.__openHwaTp(parseInt(tb.getAttribute('data-hwatime'), 10)); }
    }
  });

  /* 到点保存：同一分钟无论命中几个时间点，只导出一张；每天每个时间点只触发一次 */
  var hwaLastMin = '';
  function hwaTick() {
    if (!hwAutoCfg.enabled) { return; }
    var now = new Date();
    var mk = now.getHours() + ':' + now.getMinutes();
    if (mk === hwaLastMin) { return; }
    hwaLastMin = mk;
    var today = todayStr();
    var hit = false;
    for (var i = 0; i < hwAutoCfg.items.length; i++) {
      var it = hwAutoCfg.items[i];
      if (!it.on || it.last === today) { continue; }
      if (it.h !== now.getHours() || it.m !== now.getMinutes()) { continue; }
      it.last = today;
      hit = true;
    }
    if (!hit) { return; }
    hwaSave();
    var key = todayKey();
    var d = dateOfKey(key);
    hwExportPng({
      auto: true, key: key,
      title: (d.getMonth() + 1) + '月' + d.getDate() + '日(周' + IMP_WEEK_CN[d.getDay()] + ') 作业：'
    });
  }
  onBackendTick(hwaTick);

  /* ---- 作业相关 → 自动化 → 快速保存（唯一外接存储，插入即把当天作业写进设备根目录）----
     识别与检测都在主进程（卷序列号）；这里只负责选择界面，以及收到插入事件后导出 */
  var hqCfg = { enabled: false, serial: '', label: '', letter: '' };
  var hqDevices = [];

  function hqDevText() {
    if (!hqCfg.serial) { return '未选择'; }
    return (hqCfg.label || '外接存储') + (hqCfg.letter ? '（' + hqCfg.letter + '）' : '');
  }
  function hqRender() {
    var en = document.getElementById('hqEnable');
    if (!en) { return; }
    en.classList.toggle('on', !!hqCfg.enabled);
    en.setAttribute('aria-pressed', hqCfg.enabled ? 'true' : 'false');
    var val = document.getElementById('hqDevVal');
    if (val) { val.textContent = hqDevText(); }
  }
  function hqLoad() {
    var api = window.electronAPI;
    if (!api || !api.hwQuickGet) { hqRender(); return; }
    api.hwQuickGet().then(function (r) {
      if (r) {
        hqCfg = { enabled: !!r.enabled, serial: String(r.serial || ''), label: String(r.label || ''), letter: String(r.letter || '') };
      }
      hqRender();
    }, function () { hqRender(); });
  }
  window.__applyHwQuickUI = hqLoad;
  hqLoad();

  var hqEnableBtn = document.getElementById('hqEnable');
  if (hqEnableBtn) {
    hqEnableBtn.addEventListener('click', function () {
      var api = window.electronAPI;
      if (!hqCfg.serial) { showToast('请先选择设备', '插入外接存储后，在“选择设备”里选一个'); return; }
      if (!api || !api.hwQuickEnable) { return; }
      var next = !hqCfg.enabled;
      api.hwQuickEnable(next).then(function (r) {
        if (!r || !r.ok) { showToast('设置失败', r && r.reason === 'no-device' ? '请先选择目标设备' : '无法保存设置'); return; }
        hqCfg = Object.assign(hqCfg, r.quick || {});
        hqRender();
        showSnack(next ? '已启用快速保存' : '已关闭快速保存');
      }, function () { showToast('设置失败', '无法保存设置'); });
    });
  }

  /* 选择设备页：进入时枚举一次（可移动盘 + 系统盘以外的外接卷） */
  window.__applyHwQuickDevUI = function () {
    var api = window.electronAPI;
    var empty = document.getElementById('hqDevEmpty');
    var list = document.getElementById('hqDevList');
    if (!list) { return; }
    if (!api || !api.hwQuickList) {
      list.innerHTML = '';
      if (empty) { empty.hidden = false; }
      return;
    }
    api.hwQuickList().then(function (vols) {
      hqDevices = Array.isArray(vols) ? vols : [];
      list.innerHTML = hqDevices.map(function (v, i) {
        var picked = v.serial && v.serial === hqCfg.serial;
        return '<div class="field-card nap-row indiv-nav hq-dev" data-hqidx="' + i + '" role="button" tabindex="0">' +
                 '<i class="hm-ico" style="--hm:#4A7DFF"><img src="img/icon/svg/ic_public_storage.svg" alt=""></i>' +
                 '<span class="nap-label">' + esc(v.name || '外接存储') + '（' + esc(v.letter) + '）</span>' +
                 '<span class="indiv-sub">' + (picked ? '已选择' : ('SN ' + esc(v.serial || '—'))) + '</span>' +
               '</div>';
      }).join('');
      if (empty) { empty.hidden = hqDevices.length > 0; }
    }, function () {
      list.innerHTML = '';
      if (empty) { empty.hidden = false; }
    });
  };
  document.getElementById('hqDevList').addEventListener('click', function (e) {
    if (!e.target.closest) { return; }
    var row = e.target.closest('.hq-dev');
    if (!row) { return; }
    var idx = parseInt(row.getAttribute('data-hqidx'), 10);
    var v = hqDevices[idx];
    var api = window.electronAPI;
    if (!v || !api || !api.hwQuickSet) { return; }
    api.hwQuickSet({ serial: v.serial, name: v.name, letter: v.letter }).then(function (r) {
      if (!r || !r.ok) { showToast('设置失败', '无法记住该设备'); return; }
      hqCfg = Object.assign(hqCfg, r.quick || {});
      hqRender();
      showSnack('已选择设备，' + hqDevText());
      showIndivSub('hwquick', { back: true });
    }, function () { showToast('设置失败', '无法记住该设备'); });
  });

  /* 插入指定设备：主进程通知 → 导出当天作业到设备根目录（成功/失败都有音效与提示） */
  if (window.electronAPI && window.electronAPI.onHwQuickInserted) {
    window.electronAPI.onHwQuickInserted(function (p) {
      if (!p || !p.dir) { return; }
      var key = todayKey();
      var d = dateOfKey(key);
      /* 今天没录作业时以前是静默跳过，用户插盘后完全没反应；明确提示，并告知最近有作业的日期 */
      if (!hwGroupsFor(key).length) {
        var prev = findPrevHwDay(loadHw2(), key);
        showSnack('今日暂无作业，未写入 U 盘' + (prev ? '；最近有作业：' + prev : ''), { key: 'hw-quick-empty' });
        return;
      }
      hwExportPng({
        auto: true, quick: true, targetDir: p.dir, key: key,
        title: (d.getMonth() + 1) + '月' + d.getDate() + '日(周' + IMP_WEEK_CN[d.getDay()] + ') 作业：'
      });
    });
  }
  /* 切换一级/子页：两页同场叠化（旧页淡出、新页淡入，各带 26px 推挤；返回时反向），标题与返回按钮联动 */

  function showIndivSub(name, opts) {
    opts = opts || {};
    var prevName = indivSub;
    indivSub = name;
    var prevEl = document.getElementById(INDIV_PAGES[prevName]);
    var nextEl = document.getElementById(INDIV_PAGES[name]);
    document.getElementById('indivBack').hidden = !name; /* 返回箭头仅子页显示 */
    document.getElementById('indivTitle').classList.toggle('has-back', !!name); /* 子页标题给返回箭头让位 */
    document.getElementById('indivTitle').textContent =
      name === 'appearance' ? '外观' : name === 'global' ? '全局' : name === 'sound' ? '声音' : name === 'deskpad' ? '桌面常驻' : name === 'music' ? '媒体库' : name === 'gallery' ? '图库' : name === 'clock' ? '时钟' : name === 'mode' ? '模式' : name === 'bg' ? '画报背景' : name === 'toast' ? '提示' : name === 'font' ? '字体' : name === 'data' ? '数据' : name === 'a11y' ? '无障碍' : name === 'hw' ? '作业相关' : name === 'hwauto' ? '自动保存' : name === 'hwquick' ? '快速保存' : name === 'hwquickdev' ? '选择设备' : '个性化';
    /* 外观/DeskPad 页：进出时切换窗口宽窄并启停各自预览（宽窄按最终态统一判定，避免进出调用先后顺序互相覆盖） */
    if (name === 'appearance') { glEnter(); } else { glLeave(); }
    if (name === 'deskpad') { dpEnter(); } else { dpLeave(); }
    if (name === 'music' || name === 'gallery') {
      indivSheet.classList.add('lm-wide');
      window.__lmActive = name;
      if (window.__lmEnter) { window.__lmEnter(name); }
    } else {
      indivSheet.classList.remove('lm-wide');
      if (window.__lmActive) {
        window.__lmActive = null;
        if (window.__lmLeave) { window.__lmLeave(); }
      }
    }
    glSheet.classList.toggle('gl-wide', name === 'appearance' || name === 'deskpad');
    if (name === 'sound' && window.__applySoundUI) { window.__applySoundUI(); } /* 进入声音页：按缓存刷新开关/灰度 */
    if (name === 'global' && window.__applyStartupUI) { window.__applyStartupUI(); } /* 进入全局页：对齐主进程的自启动状态 */
    if (name === 'hwauto' && window.__applyHwAutoUI) { window.__applyHwAutoUI(); } /* 进入自动保存页：刷新时间点列表 */
    if (name === 'hwquick' && window.__applyHwQuickUI) { window.__applyHwQuickUI(); } /* 进入快速保存页：刷新开关与目标设备 */
    if (name === 'hwquickdev' && window.__applyHwQuickDevUI) { window.__applyHwQuickDevUI(); } /* 进入选择设备页：重新枚举外接存储 */
    if (name === 'hw' && window.__applyHwSaveUI) { window.__applyHwSaveUI(); } /* 进入作业相关页：刷新默认图片保存位置 */

    if (prevEl === nextEl) { return; }
    if (indivAnimTimer) { clearTimeout(indivAnimTimer); indivAnimTimer = null; }
    var all = Object.keys(INDIV_PAGES).map(function (k) { return document.getElementById(INDIV_PAGES[k]); });
    all.forEach(function (el) {
      el.classList.remove('page-in-l', 'page-in-r', 'page-out-l', 'page-out-r',
                          'hm-pg-in-l', 'hm-pg-in-r', 'hm-pg-out-l', 'hm-pg-out-r'); /* 清掉上次动画残留 */
    });

    if (opts.instant || !prevEl || prevEl.hidden) {
      all.forEach(function (el) { el.hidden = el !== nextEl; });
      return;
    }
    /* 进子页：新页自右滑入、旧页向左滑出；返回时反向。
       两页同一时刻出发、同一条减速曲线，中间没有等待空档，也没有回弹 */
    indivAnimTimer = pgSlide(document.getElementById('indivPages'), prevEl, nextEl, name !== '' && !opts.back, false);
  }

  function openIndiv() {
    if (indivOpen || !aboutOpen) { return; } /* 只能从菜单进入 */
    indivOpen = true;
    showIndivSub(''); /* 每次进入回到一级分类页 */
    syncSheetMode();
    indivWrap.hidden = false;
    indivWrap.classList.remove('show');
    void indivWrap.offsetWidth;
    requestAnimationFrame(function () {
      indivWrap.classList.add('show');
      if (window.__lockClockWidth) window.__lockClockWidth(); /* 面板显现后，预览时钟已可见，补测宽度 */
    });
    setTimeout(function () { indivWrap.classList.add('show'); }, 60);
  }
  function closeIndiv() {
    if (!indivOpen) { return; }
    if (window.__closeToastLife) { window.__closeToastLife(); }
    indivOpen = false;
    showIndivSub('', { instant: true }); /* 窗口本身在收起，页面切换不再动画 */
    syncSheetMode();
    indivWrap.classList.remove('show');
    setTimeout(function () { indivWrap.hidden = true; }, 450);
  }
  window.__closeIndiv = closeIndiv;

  document.getElementById('appIndiv').addEventListener('click', openIndiv);
  /* 启动台「设置」里的「无障碍」：直接进个性化的无障碍页（总开关 + 六项单独控制） */
  document.getElementById('appA11y').addEventListener('click', function () {
    openIndiv();
    showIndivSub('a11y');
  });
  document.getElementById('indivX').addEventListener('click', closeIndiv);
  document.querySelectorAll('#indivWrap .indiv-nav').forEach(function (row) {
    row.addEventListener('click', function () {
      var sub = row.getAttribute('data-sub');
      /* 右列入口 .gl-entry 也带 .indiv-nav，但由 glOpenPage/openIndivChoice 处理；
         若这里再拿 null 调 showIndivSub，会立刻执行 glLeave() 把窗口缩回窄条。 */
      if (!sub) { return; }
      showIndivSub(sub);
    });
  });
  /* 唯一的返回按钮：逐级退（页中页 → 全局/DeskPad 入口列表 → 个性化一级），不直跳最上级 */
  document.getElementById('indivBack').addEventListener('click', function () {
    if (glCurPage) { glClosePage(); return; }
    showIndivSub(INDIV_PARENT[indivSub] || '', { back: true });
  });

  /* ===== 媒体库 / 图库 =====
     共用 window.__lm* 接口，按 data-lm=music|gallery 区分。
     数据存储：IndexedDB（媒体二进制存 Blob，元数据存对象），localStorage 放不下 */
  (function () {
    var DB_NAME = 'badian_media_v1';
    var DB_VERSION = 1;
    var STORE = 'media';
    var dbPromise = null;

    function openDB() {
      if (dbPromise) { return dbPromise; }
      dbPromise = new Promise(function (resolve, reject) {
        var req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = function (e) {
          var db = e.target.result;
          if (!db.objectStoreNames.contains(STORE)) {
            db.createObjectStore(STORE, { keyPath: 'id' }).createIndex('byType', 'type', { unique: false });
          }
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { reject(req.error); };
      });
      return dbPromise;
    }

    function dbOp(mode, fn) {
      return openDB().then(function (db) {
        return new Promise(function (resolve, reject) {
          var tx = db.transaction(STORE, mode);
          var store = tx.objectStore(STORE);
          var r = fn(store);
          tx.oncomplete = function () { resolve(r && r.result); };
          tx.onerror = function () { reject(tx.error); };
        });
      });
    }

    function listByType(type) {
      return dbOp('readonly', function (store) {
        var idx = store.index('byType');
        return idx.getAll(type);
      });
    }

    /* 媒体库 = 音频 + 视频（旧数据 type='music'，新视频 type='video'） */
    function listMedia() {
      return dbOp('readonly', function (store) { return store.getAll(); }).then(function (all) {
        return (all || []).filter(function (it) { return it.type === 'music' || it.type === 'video'; })
          .sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
      });
    }
    function loadItems() { return activeType === 'music' ? listMedia() : listByType('gallery'); }

    function putItem(item) { return dbOp('readwrite', function (s) { return s.put(item); }); }
    function deleteItem(id) { return dbOp('readwrite', function (s) { return s.delete(id); }); }

    // ---- 通用工具 ----
    function uid() { return 'm_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
    function fmtSize(n) {
      if (n < 1024) return n + ' B';
      if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
      if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
      return (n / 1073741824).toFixed(2) + ' GB';
    }
    function extOf(name) {
      var m = (name || '').match(/\.([^.]+)$/);
      return m ? m[1].toUpperCase() : 'FILE';
    }
    function baseName(name) {
      return (name || '').replace(/\.[^.]+$/, '') || '未命名';
    }
    function fmtTime(sec) {
      sec = Math.max(0, Math.round(+sec || 0));
      var m = Math.floor(sec / 60);
      var s = sec % 60;
      return m + ':' + (s < 10 ? '0' + s : s);
    }
    function slug(n) { return (n || '').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120); }

    // 用格式 SVG 图标本身做封面（用户明确要求：没封面时直接把角标 SVG 放大当封面）
    // 直接 <img> 加载 SVG（和 PNG/JPG 一样），避免 fetch 在 Electron file:// 协议下 CORS 被拒
    function svgCoverDataURL(fmt, size) {
      size = size || 256;
      return new Promise(function (resolve) {
        var iconPath = fmtIconPath(fmt);
        var img = new Image();
        img.onload = function () {
          var c = document.createElement('canvas');
          c.width = size; c.height = size;
          var ctx = c.getContext('2d');
          // 让浅色 SVG 图标清晰
          ctx.fillStyle = '#f4f5f7';
          ctx.fillRect(0, 0, size, size);
          var pad = size * 0.08;
          ctx.drawImage(img, pad, pad, size - pad * 2, size - pad * 2);
          resolve(c.toDataURL('image/png'));
        };
        img.onerror = function () { resolve(bareCoverDataURL(fmt, size)); };
        img.src = iconPath + '?v=' + Date.now(); // 防缓存
      });
    }
    // 终极 fallback：渐变 + 格式字母（SVG 文件也加载失败时用）
    function bareCoverDataURL(fmt, size) {
      size = size || 120;
      var c = document.createElement('canvas');
      c.width = size; c.height = size;
      var ctx = c.getContext('2d');
      var g = ctx.createLinearGradient(0, 0, size, size);
      g.addColorStop(0, '#4a5568'); g.addColorStop(1, '#1a1d24');
      ctx.fillStyle = g; ctx.fillRect(0, 0, size, size);
      ctx.fillStyle = 'rgba(255,255,255,0.18)';
      ctx.beginPath(); ctx.arc(size * 0.82, size * 0.82, size * 0.22, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.92)';
      ctx.font = 'bold ' + (size * 0.45) + 'px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText((fmt || '?').slice(0, 4).toUpperCase(), size / 2, size / 2);
      return c.toDataURL('image/jpeg', 0.7);
    }

    // ---- 页面状态 ----
    var activeType = null;   // 'music' | 'gallery'
    var state = { music: { items: [], selectedId: null, selection: {}, selectMode: false },
                  gallery: { items: [], selectedId: null, selection: {}, selectMode: false } };
    var audioEl = null;      // 音乐页复用的 audio（切换 item 时换新 src）
    var currentPlayingId = null;
    var currentBlobUrl = null;       // 音乐/图片详情当前 URL.createObjectURL，切换前 revoke
    var currentGalleryBlobUrl = null;
    var currentVideoBlobUrl = null;  // 视频详情当前 URL，切换前 revoke

    // ---- 渲染：列表 ----
    function fmtIconPath(fmt) {
      var f = (fmt || '').toLowerCase();
      var video = ['mp4', 'webm', 'mov', 'm4v', 'mkv', 'avi'];
      if (video.indexOf(f) >= 0) { return 'img/icon/svg/ic_normal_white_grid_video.svg'; }
      var known = ['mp3', 'flac', 'wav', 'wma', 'ape', 'amr', 'm4a', 'ogg', 'aac'];
      if (known.indexOf(f) < 0) { return 'img/icon/svg/ic_normal_white_grid_unknown.svg'; }
      return 'img/icon/svg/ic_normal_white_grid_' + f + '.svg';
    }
    function isVideoExt(fmt) {
      return ['mp4', 'webm', 'mov', 'm4v', 'mkv', 'avi'].indexOf((fmt || '').toLowerCase()) >= 0;
    }
    function isVideoFile(file) {
      return isVideoExt(extOf(file && file.name)) || (file && file.type || '').indexOf('video/') === 0;
    }
    function isVideoItem(it) {
      return it && (it.type === 'video' || isVideoExt(it.fmt || extOf(it.name)));
    }

    function renderList() {
      var st = state[activeType];
      var body = document.getElementById(activeType === 'music' ? 'subMusic' : 'subGallery');
      var list = body.querySelector('.lm-list');
      var empty = list.querySelector('.lm-empty');
      list.querySelectorAll('.lm-item').forEach(function (n) { n.remove(); });
      if (!st.items.length) { empty.hidden = false; return; }
      empty.hidden = true;
      st.items.forEach(function (it) {
        var row = document.createElement('div');
        row.className = 'lm-item' + (st.selectedId === it.id ? ' active' : '') + (st.selection[it.id] ? ' selected' : '');
        row.dataset.id = it.id;
        var fmt = (it.fmt || extOf(it.name)).toLowerCase();
        var fmtIcon = fmtIconPath(fmt);
        var vid = isVideoItem(it);
        var thumbBg = it.thumb ? ('background-image:url("' + it.thumb + '");background-size:cover;') : '';
        var phBg = '';
        if (!it.thumb) {
          if (activeType === 'music') { phBg = vid ? 'background:linear-gradient(135deg,#3b2f55,#1e2a4a);' : 'background:linear-gradient(135deg,#4a3655,#1e2a3f);'; }
          else { phBg = 'background:linear-gradient(135deg,#3f4a3e,#24301e);'; }
        }
        var phText = '';
        if (!it.thumb) { phText = activeType === 'music' ? (vid ? '▶' : '♪') : '🖼'; }
        var sizeOrDur = (it.meta && it.meta.duration) ? fmtTime(it.meta.duration) : fmtSize(it.size);
        row.innerHTML =
          '<div class="lm-ico" style="' + (thumbBg || phBg) + '">' +
            (it.thumb ? '' : '<div class="lm-ico-placeholder">' + phText + '</div>') +
            '<img class="lm-fmt-icon" src="' + fmtIcon + '" alt="' + fmt + '">' +
          '</div>' +
          '<div class="lm-name" title="' + it.name.replace(/"/g, '&quot;') + '">' + baseName(it.name) + '</div>' +
          '<div class="lm-fmt">' + fmt + '</div>' +
          '<div class="lm-size">' + sizeOrDur + '</div>' +
          '<div class="lm-ck"></div>';
        row.addEventListener('click', function () { onItemClick(it.id); });
        row.addEventListener('dblclick', function () { onItemDblClick(it.id); });
        list.appendChild(row);
      });
      body.classList.toggle('sel', !!st.selectMode);
      updateTopBar();
    }

    function updateTopBar() {
      var st = state[activeType];
      var bar = document.getElementById('lmActionsBar');
      var selBtn = bar.querySelector('[data-lm-cmd="select"]');
      var delBtn = bar.querySelector('[data-lm-cmd="delete"]');
      var renBtn = bar.querySelector('[data-lm-cmd="rename"]');
      selBtn.hidden = false;
      selBtn.querySelector('span').textContent = st.selectMode ? '取消' : '多选';
      delBtn.hidden = !st.selectMode || !Object.keys(st.selection).length;
      renBtn.hidden = st.selectMode || !st.selectedId;
      // 多选模式下给 body 加 class 控制复选框显隐
      var body = document.getElementById(activeType === 'music' ? 'subMusic' : 'subGallery');
      body.classList.toggle('sel', !!st.selectMode);
    }

    function onItemClick(id) {
      var st = state[activeType];
      if (st.selectMode) {
        st.selection[id] = !st.selection[id];
        renderList(); // 仅刷新行样式，但 active 还得保留
        // 保留 active
        var row = document.querySelector('.lm-item[data-id="' + id + '"]');
        if (row) { row.classList.add('active'); }
        return;
      }
      st.selectedId = id;
      renderList();
      renderDetail();
    }

    function onItemDblClick(id) {
      if (activeType === 'music') {
        var st = state.music;
        var it = st.items.find(function (x) { return x.id === id; });
        if (!it) { return; }
        // 先选中并渲染详情（会自动设置播放源）
        st.selectedId = id;
        renderList();
        renderDetail();
        if (isVideoItem(it)) {
          var v = document.getElementById('mVideo');
          if (v) { v.play().catch(function () {}); }
          return;
        }
        ensureAudio();
        audioEl.play().catch(function () {});
      }
    }

    // ---- 渲染：详情 ----
    function renderDetail() {
      var st = state[activeType];
      var body = document.getElementById(activeType === 'music' ? 'subMusic' : 'subGallery');
      var empty = body.querySelector('.lm-d-empty');
      var card = body.querySelector('.lm-d-card');
      var it = st.items.find(function (x) { return x.id === st.selectedId; });
      if (!it) { empty.hidden = false; card.hidden = true; return; }
      empty.hidden = true; card.hidden = false;
      if (activeType === 'music') {
        if (isVideoItem(it)) { renderVideoDetail(it); }
        else { renderMusicDetail(it); }
      } else {
        renderGalleryDetail(it);
      }
    }

    function renderMusicDetail(it) {
      var body = document.getElementById('subMusic');
      var cover = document.getElementById('mCover');
      var fmt = document.getElementById('mFmt');
      var player = body.querySelector('.lm-d-player');
      var meta = document.getElementById('mMeta');
      var videoWrap = document.getElementById('mVideoWrap');
      var videoEl = document.getElementById('mVideo');
      if (videoWrap) { videoWrap.hidden = true; }
      if (videoEl) { videoEl.pause(); videoEl.removeAttribute('src'); videoEl.load(); }
      if (currentVideoBlobUrl) { URL.revokeObjectURL(currentVideoBlobUrl); currentVideoBlobUrl = null; }
      fmt.textContent = it.fmt || extOf(it.name);
      // 封面：优先用完整封面（APIC/METADATA_BLOCK_PICTURE 原图），退到 thumb
      var fullCover = it.cover || it.thumb;
      if (fullCover) {
        cover.style.backgroundImage = 'url("' + fullCover + '")';
        cover.classList.remove('bare');
        cover.textContent = '';
      } else {
        cover.style.backgroundImage = '';
        cover.classList.add('bare');
        cover.textContent = '♪';
      }
      // 播放器 src（先 revoke 旧 URL）
      ensureAudio();
      if (currentBlobUrl) { URL.revokeObjectURL(currentBlobUrl); currentBlobUrl = null; }
      currentBlobUrl = URL.createObjectURL(it.data);
      audioEl.src = currentBlobUrl;
      player.hidden = false;
      document.getElementById('mDur').textContent = fmtTime(it.meta && it.meta.duration || 0);
      document.getElementById('mCur').textContent = '0:00';
      document.getElementById('mBar').style.width = '0';
      syncPlayBtn();
      // 属性
      var title = (it.meta && it.meta.title) || baseName(it.name);
      var rows = [
        { label: '标题', value: title, title: true },
        { label: '格式', value: (it.fmt || extOf(it.name)) + ' · ' + (it.meta && it.meta.mime || it.mime || '—') },
        { label: '大小', value: fmtSize(it.size) },
      ];
      if (it.meta) {
        if (it.meta.artist) rows.push({ label: '作者', value: it.meta.artist });
        if (it.meta.album)  rows.push({ label: '专辑', value: it.meta.album });
        if (it.meta.duration) rows.push({ label: '时长', value: fmtTime(it.meta.duration) });
      }
      rows.push({ label: '添加时间', value: new Date(it.createdAt || Date.now()).toLocaleString() });
      meta.innerHTML = rows.map(function (r) {
        return r.title
          ? '<div class="lm-meta-row"><div class="lm-meta-title">' + escapeHtml(r.value) + '</div></div>'
          : '<div class="lm-meta-row"><div class="lm-meta-label">' + r.label + '</div><div class="lm-meta-val">' + escapeHtml(r.value) + '</div></div>';
      }).join('');
      currentPlayingId = it.id;
    }

    function renderVideoDetail(it) {
      var body = document.getElementById('subMusic');
      var cover = document.getElementById('mCover');
      var fmt = document.getElementById('mFmt');
      var player = body.querySelector('.lm-d-player');
      var videoWrap = document.getElementById('mVideoWrap');
      var videoEl = document.getElementById('mVideo');
      var meta = document.getElementById('mMeta');
      fmt.textContent = it.fmt || extOf(it.name);
      // 封面：视频截帧缩略图，没有则显示格式图标 / 播放符号
      var fullCover = it.thumb;
      if (fullCover) {
        cover.style.backgroundImage = 'url("' + fullCover + '")';
        cover.classList.remove('bare');
        cover.textContent = '';
      } else {
        cover.style.backgroundImage = '';
        cover.classList.add('bare');
        cover.textContent = '▶';
      }
      if (player) { player.hidden = true; }
      if (audioEl) { audioEl.pause(); }
      if (currentVideoBlobUrl) { URL.revokeObjectURL(currentVideoBlobUrl); currentVideoBlobUrl = null; }
      currentVideoBlobUrl = URL.createObjectURL(it.data);
      videoEl.src = currentVideoBlobUrl;
      videoWrap.hidden = false;
      var rows = [
        { label: '名称', value: baseName(it.name), title: true },
        { label: '格式', value: (it.fmt || extOf(it.name)) + ' · ' + (it.meta && it.meta.mime || it.mime || '—') },
        { label: '大小', value: fmtSize(it.size) },
      ];
      if (it.meta) {
        if (it.meta.width && it.meta.height) rows.push({ label: '分辨率', value: it.meta.width + ' × ' + it.meta.height });
        if (it.meta.duration) rows.push({ label: '时长', value: fmtTime(it.meta.duration) });
      }
      rows.push({ label: '添加时间', value: new Date(it.createdAt || Date.now()).toLocaleString() });
      meta.innerHTML = rows.map(function (r) {
        return r.title
          ? '<div class="lm-meta-row"><div class="lm-meta-title">' + escapeHtml(r.value) + '</div></div>'
          : '<div class="lm-meta-row"><div class="lm-meta-label">' + r.label + '</div><div class="lm-meta-val">' + escapeHtml(r.value) + '</div></div>';
      }).join('');
    }

    function renderGalleryDetail(it) {
      var fmt = document.getElementById('gFmt');
      var img = document.getElementById('gImg');
      var meta = document.getElementById('gMeta');
      fmt.textContent = it.fmt || extOf(it.name);
      if (currentGalleryBlobUrl) { URL.revokeObjectURL(currentGalleryBlobUrl); currentGalleryBlobUrl = null; }
      currentGalleryBlobUrl = URL.createObjectURL(it.data);
      img.src = currentGalleryBlobUrl;
      var rows = [
        { label: '名称', value: baseName(it.name), title: true },
        { label: '格式', value: (it.fmt || extOf(it.name)) + ' · ' + (it.meta && it.meta.mime || it.mime || '—') },
        { label: '大小', value: fmtSize(it.size) },
      ];
      if (it.meta) {
        if (it.meta.width && it.meta.height) rows.push({ label: '尺寸', value: it.meta.width + ' × ' + it.meta.height });
        if (it.meta.make) rows.push({ label: '设备', value: (it.meta.make || '') + (it.meta.model ? ' ' + it.meta.model : '') });
        if (it.meta.date) rows.push({ label: '拍摄时间', value: it.meta.date });
        if (it.meta.artist) rows.push({ label: '作者', value: it.meta.artist });
      }
      rows.push({ label: '添加时间', value: new Date(it.createdAt || Date.now()).toLocaleString() });
      meta.innerHTML = rows.map(function (r) {
        return r.title
          ? '<div class="lm-meta-row"><div class="lm-meta-title">' + escapeHtml(r.value) + '</div></div>'
          : '<div class="lm-meta-row"><div class="lm-meta-label">' + r.label + '</div><div class="lm-meta-val">' + escapeHtml(r.value) + '</div></div>';
      }).join('');
    }

    function escapeHtml(s) {
      return String(s || '').replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    }

    // ---- 播放器 ----
    function ensureAudio() {
      if (audioEl) { return; }
      audioEl = document.getElementById('mAudio');
      var btn = document.getElementById('mPlay');
      var cur = document.getElementById('mCur');
      var dur = document.getElementById('mDur');
      var bar = document.getElementById('mBar');
      audioEl.addEventListener('timeupdate', function () {
        cur.textContent = fmtTime(audioEl.currentTime);
        if (audioEl.duration) { bar.style.width = (audioEl.currentTime / audioEl.duration * 100) + '%'; }
      });
      audioEl.addEventListener('loadedmetadata', function () {
        dur.textContent = fmtTime(audioEl.duration);
        // 把 duration 写回 meta 以便列表/详情显示
        var st = state.music;
        var it = st.items.find(function (x) { return x.id === currentPlayingId; });
        if (it && (!it.meta || !it.meta.duration)) {
          it.meta = it.meta || {}; it.meta.duration = audioEl.duration;
          putItem(it).catch(function () {});
          renderList();
        }
      });
      audioEl.addEventListener('play', syncPlayBtn);
      audioEl.addEventListener('pause', syncPlayBtn);
      audioEl.addEventListener('ended', syncPlayBtn);
      btn.addEventListener('click', function () {
        if (!audioEl.src) { return; }
        if (audioEl.paused) { audioEl.play().catch(function () {}); }
        else { audioEl.pause(); }
      });
      // 进度条点击跳转
      var barWrap = document.querySelector('#subMusic .lm-ctl-bar');
      barWrap.addEventListener('click', function (e) {
        if (!audioEl.src || !audioEl.duration) { return; }
        var r = barWrap.getBoundingClientRect();
        var pct = (e.clientX - r.left) / r.width;
        audioEl.currentTime = pct * audioEl.duration;
      });
    }
    function syncPlayBtn() {
      var btn = document.getElementById('mPlay');
      if (!btn) { return; }
      btn.innerHTML = audioEl && !audioEl.paused
        ? '<i class="bico ico-pause"></i>'
        : '<i class="bico ico-play-s"></i>';
    }

    // ---- 上传 + 解析 ----
    function fileToItem(file, type, destPath) {
      return new Promise(function (resolve) {
        var fmt = extOf(file.name);
        var item = {
          id: uid(), type: type,
          name: slug(file.name),
          size: file.size,
          mime: file.type,
          fmt: fmt,
          data: file,
          path: destPath || null,   // 主进程 copy 到磁盘的真实路径（可外部访问）
          thumb: null,
          meta: {},
          createdAt: Date.now()
        };
        if (type === 'gallery') {
          // 读图片尺寸 + 缩略图
          var reader = new FileReader();
          reader.onload = function () {
            var img = new Image();
            img.onload = function () {
              item.meta.width = img.naturalWidth;
              item.meta.height = img.naturalHeight;
              item.thumb = makeThumb(img, 120);
              img.src = ''; // 释放
              resolve(item);
            };
            img.onerror = function () { resolve(item); };
            img.src = reader.result;
          };
          reader.readAsDataURL(file);
          return;
        }
        if (isVideoFile(file)) {
          // 视频：读时长/分辨率 + 截一帧当封面，失败回退格式图标
          item.type = 'video';
          videoMetaAndThumb(file).then(function (res) {
            if (res.meta) { item.meta = res.meta; }
            if (res.thumb) { item.thumb = res.thumb; resolve(item); return; }
            svgCoverDataURL(fmt.toLowerCase(), 256).then(function (thumb) {
              item.thumb = thumb; resolve(item);
            });
          });
          return;
        }
        // 音乐：解析元数据+封面，没封面则用格式 SVG 图标本身当封面
        var fmtLower = fmt.toLowerCase();
        parseAudioTags(file).then(function (tags) {
          if (tags) {
            if (tags.title) item.meta.title = tags.title;
            if (tags.artist) item.meta.artist = tags.artist;
            if (tags.album) item.meta.album = tags.album;
            if (tags.cover)  { item.cover = tags.cover; }
          }
          var promise;
          if (tags && tags.thumb) {
            promise = Promise.resolve(tags.thumb);
          } else {
            promise = svgCoverDataURL(fmtLower, 256);
          }
          return promise.then(function (thumb) {
            item.thumb = thumb;
            resolve(item);
          });
        }).catch(function () {
          svgCoverDataURL(fmtLower, 256).then(function (thumb) {
            item.thumb = thumb; resolve(item);
          });
        });
      });
    }

    /* 视频元数据 + 首帧缩略图（截 1 秒处或一半时长处） */
    function videoMetaAndThumb(file) {
      return new Promise(function (resolve) {
        var url = URL.createObjectURL(file);
        var v = document.createElement('video');
        var done = false;
        v.preload = 'metadata';
        v.muted = true;
        v.playsInline = true;
        function finish(meta, thumb) {
          if (done) { return; }
          done = true;
          try { v.removeAttribute('src'); v.load(); } catch (e) {}
          URL.revokeObjectURL(url);
          resolve({ meta: meta || {}, thumb: thumb || null });
        }
        v.addEventListener('loadedmetadata', function () {
          var meta = {
            duration: v.duration || 0,
            width: v.videoWidth || 0,
            height: v.videoHeight || 0,
            mime: file.type || ''
          };
          var dur = v.duration || 0;
          if (!dur || !isFinite(dur)) { finish(meta, null); return; }
          var capture = function () {
            try {
              var w = v.videoWidth, h = v.videoHeight;
              if (!w || !h) { finish(meta, null); return; }
              var size = 320;
              var r = w / h;
              var c = document.createElement('canvas');
              if (r > 1) { c.width = size; c.height = Math.round(size / r); }
              else { c.height = size; c.width = Math.round(size * r); }
              c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
              finish(meta, c.toDataURL('image/jpeg', 0.75));
            } catch (e) { finish(meta, null); }
          };
          v.addEventListener('seeked', capture, { once: true });
          try { v.currentTime = Math.min(1, dur / 2); } catch (e) { finish(meta, null); }
        });
        v.addEventListener('error', function () { finish(null, null); });
        setTimeout(function () { finish({}, null); }, 6000);
        v.src = url;
      });
    }

    function makeThumb(img, size) {
      var c = document.createElement('canvas');
      var r = img.naturalWidth / img.naturalHeight;
      if (r > 1) { c.width = size; c.height = Math.round(size / r); }
      else { c.height = size; c.width = Math.round(size * r); }
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', 0.75);
    }

    // 通用音频元数据 + 封面解析：按扩展名分派
    function parseAudioTags(file) {
      var lower = (file.name || '').toLowerCase();
      if (lower.endsWith('.mp3') || lower.endsWith('.m4a') || lower.endsWith('.aac')) {
        return parseMP3Tags(file);
      }
      if (lower.endsWith('.flac')) {
        return parseFLACTags(file);
      }
      // FLAC/OGG/WAV/其他 暂用占位封面
      return Promise.resolve(null);
    }

    // FLAC 解析：遍历 METADATA BLOCK，找 type=4（METADATA_BLOCK_PICTURE）抽封面，
    // 找 type=3（VORBIS_COMMENT）抽 title/artist/album
    function parseFLACTags(file) {
      return new Promise(function (resolve) {
        var reader = new FileReader();
        reader.onload = function () {
          try {
            var buf = reader.result;
            if (buf.byteLength < 8 || dvString(buf, 0, 4) !== 'fLaC') { resolve(null); return; }
            var dv = new DataView(buf);
            var pos = 4;
            var tags = {};
            var coverData = null;
            var last, type, blkLen;
            while (pos + 4 <= buf.byteLength) {
              last = dv.getUint8(pos) & 0x80;
              type = dv.getUint8(pos) & 0x7f;
              blkLen = ((dv.getUint8(pos + 1) & 0xff) << 16) | ((dv.getUint8(pos + 2) & 0xff) << 8) | (dv.getUint8(pos + 3) & 0xff);
              pos += 4;
              if (pos + blkLen > buf.byteLength) { break; }

              if (type === 3) {
                // VORBIS_COMMENT: vendorLen(4) + vendor + userCommentListLen(4) + comments + padding(0)
                var vp = pos;
                var vendorLen = dv.getUint32(vp, true); vp += 4 + vendorLen;
                var listLen = dv.getUint32(vp, true); vp += 4;
                for (var ci = 0; ci < listLen; ci++) {
                  var cLen = dv.getUint32(vp, true); vp += 4;
                  var ce = dvString(buf, vp, cLen); vp += cLen;
                  var eq = ce.indexOf('=');
                  if (eq > 0) {
                    var key = ce.slice(0, eq).toUpperCase();
                    var val = ce.slice(eq + 1);
                    if (key === 'TITLE') tags.title = val;
                    else if (key === 'ARTIST') tags.artist = val;
                    else if (key === 'ALBUM') tags.album = val;
                    else if (key === 'ALBUMARTIST') { if (!tags.artist) tags.artist = val; }
                  }
                }
              } else if (type === 4) {
                // METADATA_BLOCK_PICTURE: type(4) + mimeLen(4) + mime + descLen(4) + desc + w(4)h(4)colorDepth(4)colors(4) + picLen(4) + pic
                var pp = pos;
                pp += 4; // type 跳过
                var mimeLen = dv.getUint32(pp, false); pp += 4;
                var mime = dvString(buf, pp, mimeLen); pp += mimeLen;
                var descLen = dv.getUint32(pp, false); pp += 4 + descLen;
                pp += 4 + 4 + 4 + 4 + 4; // w, h, colorDepth, colors, picLen
                var picLen = dv.getUint32(pp - 4, false);
                pp += 4;
                coverData = { mime: mime || 'image/jpeg', bytes: new Uint8Array(buf, pp, picLen) };
              }

              pos += blkLen;
              if (last) { break; }
            }

            if (coverData) {
              var coverB64 = uint8ToB64(coverData.bytes);
              tags.cover = 'data:' + coverData.mime + ';base64,' + coverB64;
              makeThumbFromDataURL(tags.cover, 180).then(function (thumb) {
                if (thumb) { tags.thumb = thumb; }
                resolve(Object.keys(tags).length ? tags : null);
              });
              return;
            }
            resolve(Object.keys(tags).length ? tags : null);
          } catch (e) { resolve(null); }
        };
        reader.onerror = function () { resolve(null); };
        reader.readAsArrayBuffer(file.slice(0, Math.min(file.size, 4 * 1024 * 1024)));
      });
    }

    function dvString(buf, offset, len) {
      var u8 = new Uint8Array(buf, offset, len);
      try { return String.fromCharCode.apply(null, u8); } catch (e) { return ''; }
    }

    // 极简 MP3 ID3v2 读取：抽 title / artist / album + APIC 封面（遇错静默返回 null）
    function parseMP3Tags(file) {
      return new Promise(function (resolve) {
        var reader = new FileReader();
        reader.onload = function () {
          try {
            var buf = reader.result;
            if (buf.byteLength < 10) { resolve(null); return; }
            var dv = new DataView(buf);
            // ID3v2 头："ID3" + version(2) + flags(1) + size(4, syncsafe)
            if (dv.getUint8(0) !== 0x49 || dv.getUint8(1) !== 0x44 || dv.getUint8(2) !== 0x33) {
              resolve(null); return;
            }
            var size = ((dv.getUint8(6) & 0x7f) << 21) | ((dv.getUint8(7) & 0x7f) << 14) | ((dv.getUint8(8) & 0x7f) << 7) | (dv.getUint8(9) & 0x7f);
            var pos = 10;
            var end = 10 + size;
            if (end > buf.byteLength) { end = buf.byteLength; }
            var tags = {};
            var coverData = null;  // { mime: string, bytes: Uint8Array }
            var frameSize, id;
            while (pos + 10 <= end) {
              id = String.fromCharCode(dv.getUint8(pos), dv.getUint8(pos + 1), dv.getUint8(pos + 2), dv.getUint8(pos + 3));
              frameSize = dv.getUint32(pos + 4, false);  // 大端序
              pos += 10;
              if (!id || id === '\0\0\0\0' || pos + frameSize > end) { break; }

              // APIC 封面帧：text encoding(1) + MIME(0结尾) + desc(0结尾) + picType(1) + data(rest)
              if (id === 'APIC') {
                var ap = pos + 1; // 跳过 text encoding byte
                var mimeStart = ap;
                while (ap < pos + frameSize && dv.getUint8(ap) !== 0) { ap++; }
                var mimeBytes = new Uint8Array(buf, mimeStart, ap - mimeStart);
                var mime = String.fromCharCode.apply(null, mimeBytes);
                ap++; // 跳 MIME 的 0 结尾
                while (ap < pos + frameSize && dv.getUint8(ap) !== 0) { ap++; } // 跳过 description
                ap++; // 跳 desc 的 0 结尾
                ap++; // 跳 picture type (1 byte)
                var picStart = ap;
                var picLen = pos + frameSize - picStart;
                if (picLen > 0) {
                  var picBytes = new Uint8Array(buf, picStart, picLen);
                  if (!coverData || mime.indexOf('image') >= 0) {
                    coverData = { mime: mime || 'image/jpeg', bytes: picBytes };
                  }
                }
                pos += frameSize;
                continue;
              }

              // 文本帧：跳过 text encoding byte
              var chunk = new Uint8Array(buf, pos + 1, frameSize - 1);
              var str;
              try { str = String.fromCharCode.apply(null, chunk); } catch (e) { str = ''; }
              if (id === 'TIT2') tags.title = str;
              else if (id === 'TPE1') tags.artist = str;
              else if (id === 'TALB') tags.album = str;
              pos += frameSize;
            }

            // 组装返回
            if (coverData) {
              var coverB64 = uint8ToB64(coverData.bytes);
              tags.cover = 'data:' + coverData.mime + ';base64,' + coverB64;
              // 用 cover 生成缩略图（封面往往很大，做一个小图当 thumb）
              makeThumbFromDataURL(tags.cover, 180).then(function (thumb) {
                if (thumb) { tags.thumb = thumb; }
                resolve(Object.keys(tags).length ? tags : null);
              });
              return;
            }
            resolve(Object.keys(tags).length ? tags : null);
          } catch (e) { resolve(null); }
        };
        reader.onerror = function () { resolve(null); };
        // 只读前 2MB：ID3v2 头不会超过这个（包含封面的大 FLAC 也才几 MB 头）
        var sliceEnd = Math.min(file.size, 4 * 1024 * 1024);
        reader.readAsArrayBuffer(file.slice(0, sliceEnd));
      });
    }
    function uint8ToB64(u8) {
      var s = '';
      var chunk = 0x8000;
      for (var i = 0; i < u8.length; i += chunk) {
        s += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
      }
      return btoa(s);
    }
    function makeThumbFromDataURL(dataURL, size) {
      return new Promise(function (resolve) {
        var img = new Image();
        img.onload = function () {
          var c = document.createElement('canvas');
          var r = img.naturalWidth / img.naturalHeight;
          if (r > 1) { c.width = size; c.height = Math.round(size / r); }
          else { c.height = size; c.width = Math.round(size * r); }
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          img.src = '';
          resolve(c.toDataURL('image/jpeg', 0.8));
        };
        img.onerror = function () { resolve(null); };
        img.src = dataURL;
      });
    }

    // ---- 添加 / 删除 / 重命名 ----
    function addFiles(files, type) {
      return Promise.all(Array.from(files).map(function (f) { return fileToItem(f, type); }))
        .then(function (items) {
          return Promise.all(items.map(function (it) { return putItem(it); }));
        })
        .then(function () { return refresh(); });
    }

    function refresh() {
      /* 未在媒体库页面（例如从午睡选择器上传）时只刷新缓存，不碰页面 DOM */
      if (!activeType) {
        return listMedia().then(function (items) {
          window.__lmMediaCache = items;
          window.__lmMediaCacheReady = true;
          if (window.__refreshNapUI) { window.__refreshNapUI(); }
          return items;
        });
      }
      return loadItems().then(function (arr) {
        state[activeType].items = arr.sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
        // 校验 selectedId 还在
        var st = state[activeType];
        if (st.selectedId && !st.items.some(function (x) { return x.id === st.selectedId; })) {
          st.selectedId = null;
          if (activeType === 'music' && audioEl) { audioEl.pause(); audioEl.src = ''; syncPlayBtn(); }
          var vidEl = document.getElementById('mVideo');
          if (vidEl) { vidEl.pause(); }
        }
        // 媒体库缓存：供午睡唤醒列表同步
        if (activeType === 'music') {
          window.__lmMediaCache = state.music.items.slice();
          window.__lmMediaCacheReady = true;
          if (window.__refreshNapUI) { window.__refreshNapUI(); }
        }
        // migration：音乐 thumb 是旧占位（不含 fmt 图标路径、也不是 cover 缩略图）→ 用 SVG 图标重生成
        if (activeType === 'music') {
          state.music.items.forEach(function (it) {
            if (isVideoItem(it)) { return; }
            var needsFix = !it.cover && (!it.thumb || it.thumb.indexOf('hsl(') >= 0 || it.thumb.indexOf('♪') >= 0);
            if (needsFix) {
              var fmt = (it.fmt || extOf(it.name)).toLowerCase();
              svgCoverDataURL(fmt, 256).then(function (thumb) {
                it.thumb = thumb;
                putItem(it).catch(function () {});
                if (st.selectedId === it.id) { renderMusicDetail(it); }
                renderList();
              });
            }
          });
        }
        // migration：图片 thumb 丢失 → 用渐变色+格式字母占位（正常 Image 上传都有 thumb，这里兜底）
        if (activeType === 'gallery') {
          state.gallery.items.forEach(function (it) {
            if (!it.thumb) {
              var fmt = (it.fmt || extOf(it.name)).toLowerCase();
              it.thumb = bareCoverDataURL(fmt, 256);
              putItem(it).catch(function () {});
              renderList();
            }
          });
        }
        renderList();
        renderDetail();
      });
    }

    function confirm(msg) {
      try { return window.confirm(msg); } catch (e) { return false; }
    }

    function doDelete() {
      var st = state[activeType];
      var ids = st.selectMode ? Object.keys(st.selection).filter(function (k) { return st.selection[k]; })
                               : (st.selectedId ? [st.selectedId] : []);
      if (!ids.length) { return; }
      if (!confirm('确定删除选中的 ' + ids.length + ' 项吗？此操作不可恢复。')) { return; }
      Promise.all(ids.map(function (id) { return deleteItem(id); })).then(function () {
        if (st.selectedId && ids.indexOf(st.selectedId) >= 0) { st.selectedId = null; }
        st.selection = {};
        st.selectMode = false;
        if (activeType === 'music' && audioEl) { audioEl.pause(); audioEl.src = ''; syncPlayBtn(); }
        var videoEl = document.getElementById('mVideo');
        if (videoEl) { videoEl.pause(); videoEl.removeAttribute('src'); videoEl.load(); }
        refresh();
      });
    }

    function doRename() {
      var st = state[activeType];
      if (!st.selectedId) { return; }
      var it = st.items.find(function (x) { return x.id === st.selectedId; });
      if (!it) { return; }
      var newName = prompt('重命名为（不含扩展名）:', baseName(it.name));
      if (newName == null) { return; }
      newName = slug(newName.trim());
      if (!newName) { return; }
      it.name = newName + '.' + (activeType === 'music' ? (it.fmt || 'mp3') : (it.fmt || 'png')).toLowerCase();
      putItem(it).then(refresh);
    }

    function toggleSelectMode() {
      var st = state[activeType];
      st.selectMode = !st.selectMode;
      st.selection = {};
      renderList();
    }

    // ---- 进度浮层（absolute 贴在 .lm-body 顶部，跨文件批量导入时持续显示） ----
    var uploadUI = null;
    var uploadState = { active: false, total: 0, done: 0, speed: 0, startedAt: 0, lastBytes: 0, lastTs: 0, currentName: '' };
    function ensureUploadFloat() {
      /* 媒体库页面内挂在窗口上；从午睡选择器上传时挂在当前弹层上，保证进度可见 */
      var host = activeType ? document.getElementById('indivSheet')
                            : (document.getElementById('napRingOverlay') || document.getElementById('indivSheet'));
      if (uploadUI) {
        if (uploadUI.parentNode !== host) { host.appendChild(uploadUI); }
        return uploadUI;
      }
      uploadUI = document.createElement('div');
      uploadUI.className = 'lm-upload';
      uploadUI.innerHTML =
        '<div class="lm-u-row">' +
          '<div class="lm-u-title">正在导入</div>' +
          '<div class="lm-u-sub">初始化中...</div>' +
        '</div>' +
        '<div class="lm-u-bar"><div class="lm-u-fill" id="lmUFill"></div></div>' +
        '<div class="lm-u-meta">' +
          '<span id="lmUMain">0%</span>' +
          '<span class="lm-u-sp">·</span>' +
          '<span id="lmUSpeed">0 KB/s</span>' +
          '<span class="lm-u-sp">·</span>' +
          '<span id="lmUEta">剩余 —</span>' +
          '<span class="lm-u-sp">·</span>' +
          '<span id="lmUCount">0 / 0</span>' +
        '</div>';
      host.appendChild(uploadUI);
      uploadUI.hidden = true;
      return uploadUI;
    }
    function fmtBytes(n) {
      if (n < 1024) return n + ' B';
      if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
      if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
      return (n / 1073741824).toFixed(2) + ' GB';
    }
    function fmtEta(sec) {
      if (!isFinite(sec) || sec <= 0) return '剩余 —';
      if (sec < 60) return '剩余 ' + Math.round(sec) + 's';
      var m = Math.floor(sec / 60), s = Math.round(sec % 60);
      return '剩余 ' + m + '分' + (s > 0 ? s + '秒' : '');
    }
    function updateUploadUI(payload) {
      var ui = ensureUploadFloat();
      ui.hidden = false;
      var fill = ui.querySelector('#lmUFill');
      var main = ui.querySelector('#lmUMain');
      var speed = ui.querySelector('#lmUSpeed');
      var eta = ui.querySelector('#lmUEta');
      var count = ui.querySelector('#lmUCount');
      var sub = ui.querySelector('.lm-u-sub');
      // 速率计算（每 300ms 重算一次）
      var now = payload.ts || Date.now();
      if (uploadState.lastTs && now - uploadState.lastTs > 250) {
        var deltaDone = payload.done - uploadState.lastBytes;
        var deltaTs = (now - uploadState.lastTs) / 1000;
        uploadState.speed = deltaDone / Math.max(deltaTs, 0.001);
      }
      uploadState.lastBytes = payload.done; uploadState.lastTs = now;
      var pct = payload.total ? Math.min(100, (payload.done / payload.total * 100)) : 0;
      fill.style.width = pct + '%';
      main.textContent = fmtBytes(payload.done) + ' / ' + fmtBytes(payload.total) + '  (' + pct.toFixed(0) + '%)';
      speed.textContent = fmtBytes(uploadState.speed || 0) + '/s';
      var remain = uploadState.speed > 0 && payload.total ? (payload.total - payload.done) / uploadState.speed : NaN;
      eta.textContent = fmtEta(remain);
      count.textContent = (payload.index || 1) + ' / ' + (payload.totalCount || 1);
      sub.textContent = payload.fileName || '';
    }
    function closeUploadFloat() {
      if (uploadUI) { uploadUI.hidden = true; }
      uploadState.active = false;
    }

    // ---- 从磁盘路径读文件（给 main.js copy 完后的路径用） ----
    function readFileFromPath(fsPath) {
      // Electron renderer 端可直接 new File，但 file:// 协议下需要 file:// 前缀
      var url = fsPath.replace(/\\/g, '/');
      if (!/^[a-z]:/i.test(url)) { return Promise.reject(new Error('unsupported path')); }
      var fileURL = 'file:///' + url;
      return fetch(fileURL).then(function (r) { return r.ok ? r.arrayBuffer() : Promise.reject(new Error('fetch failed ' + r.status)); });
    }

    // ---- 主流程：原生 dialog 选 → 流式 copy → 解析 → IndexedDB put（带进度 + ETA + 完成提醒） ----
    var _mediaProgressBound = false;
    function bindMediaProgress() {
      if (_mediaProgressBound) { return; }
      _mediaProgressBound = true;
      if (!window.electronAPI?.mediaOnProgress) { return; }
      window.electronAPI.mediaOnProgress(function (payload) {
        if (!uploadState.active || !payload) { return; }
        if (payload.done === -1) {
          // 批量完成回推
          closeUploadFloat();
          return;
        }
        uploadState.total = payload.total;
        uploadState.done = payload.done;
        uploadState.currentName = payload.fileName;
        updateUploadUI(payload);
      });
    }

    async function pickAndCopyFlow(type) {
      bindMediaProgress();
      var destSub = type === 'music' ? 'music' : 'gallery';
      try {
        var result = await window.electronAPI.mediaPickAndCopy(destSub);
        if (!result || result.canceled || !result.results) { return []; }
        var successes = result.results.filter(function (r) { return r.ok; });
        if (!successes.length) { return []; }
        // 有文件被复制 → 逐个从磁盘读 → 解析 → IndexedDB put
        var items = [];
        for (var i = 0; i < successes.length; i++) {
          var r = successes[i];
          try {
            var buf = await readFileFromPath(r.dest);
            // 从文件名推断 mime（音频/视频元素依赖正确的 type 才能识别）
            var ext = extOf(r.name).toLowerCase();
            var blob = new Blob([buf], { type: guessMime(ext) });
            blob.name = r.name;
            var item = await fileToItem(blob, type, r.dest);
            items.push(item);
          } catch (err) { console.warn('lm: parse failed', r.src, err); }
        }
        await Promise.all(items.map(function (it) { return putItem(it); }));
        await refresh();
        // 完成提醒：showToast 自己判断前台/后台（后台交给自绘通知层）
        try {
          var label = type === 'music' ? '媒体库' : '图库';
          if (items.length) { showToast(label + ' · 导入完成', items.length + ' 项已添加'); }
        } catch (_) {}
        return items;
      } catch (e) {
        console.warn('lm: pick failed', e);
        return [];
      }
    }
    function guessMime(ext) {
      var map = {
        mp3: 'audio/mpeg', flac: 'audio/flac', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', aac: 'audio/aac', ape: 'audio/ape', amr: 'audio/amr',
        mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/x-m4v', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
        jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', bmp: 'image/bmp', gif: 'image/gif'
      };
      return map[ext] || 'application/octet-stream';
    }

    // ---- 按钮绑定（顶栏胶囊按钮组只有一份 DOM，统一绑定一次即可） ----
    function bindButtons() {
      document.querySelectorAll('#lmActionsBar .lm-btn[data-lm-cmd]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var cmd = btn.getAttribute('data-lm-cmd');
          if (cmd === 'add') {
            if (uploadState.active) { return; } /* 防重复 */
            if (!window.electronAPI?.mediaPickAndCopy) {
              // 纯浏览器 fallback：走原来的 <input type=file>
              var input = document.getElementById(activeType === 'music' ? 'musicFileInput' : 'galleryFileInput');
              input.click();
              return;
            }
            // Electron：启动批量导入（带进度条、ETA、后台、完成提醒）
            uploadState = { active: true, total: 0, done: 0, speed: 0, startedAt: Date.now(), lastBytes: 0, lastTs: 0, currentName: '', taskId: 'batch-' + Date.now() };
            pickAndCopyFlow(activeType).finally(function () { uploadState.active = false; });
          } else if (cmd === 'delete') { doDelete(); }
          else if (cmd === 'rename') { doRename(); }
          else if (cmd === 'select') { toggleSelectMode(); }
        });
      });
      var mfi = document.getElementById('musicFileInput');
      var gfi = document.getElementById('galleryFileInput');
      mfi.addEventListener('change', function () {
        var files = mfi.files;
        mfi.value = '';
        if (!files || !files.length) { return; }
        addFiles(files, 'music').then(function () {
          if (window.__lmUploadCb) { var cb = window.__lmUploadCb; window.__lmUploadCb = null; cb(); }
        });
      });
      gfi.addEventListener('change', function () {
        var files = gfi.files;
        gfi.value = '';
        if (!files || !files.length) { return; }
        addFiles(files, 'gallery');
      });
    }

    // ---- 对外接口（午睡唤醒选择器复用） ----
    window.__lmMediaCache = [];
    window.__lmEnsureCache = function () {
      return listMedia().then(function (items) {
        window.__lmMediaCache = items;
        window.__lmMediaCacheReady = true;
        if (window.__refreshNapUI) { window.__refreshNapUI(); }
        return items;
      });
    };
    window.__lmFindItem = function (id) {
      return dbOp('readonly', function (store) { return store.get(id); });
    };
    /* 上传到媒体库（午睡选择器里的「上传到媒体库」按钮）：优先走主进程流式导入 */
    window.__lmPickUpload = function (cb) {
      if (window.electronAPI?.mediaPickAndCopy) {
        if (uploadState.active) { return; }
        uploadState = { active: true, total: 0, done: 0, speed: 0, startedAt: Date.now(), lastBytes: 0, lastTs: 0, currentName: '', taskId: 'batch-' + Date.now() };
        pickAndCopyFlow('music').then(function () {
          if (cb) { cb(); }
        }).finally(function () { uploadState.active = false; });
      } else {
        // 纯浏览器 fallback：走 <input type=file>
        window.__lmUploadCb = cb || null;
        document.getElementById('musicFileInput').click();
      }
    };

    // ---- 进入 / 离开 ----
    window.__lmEnter = function (type) {
      activeType = type;
      openDB(); // 预热
      var bar = document.getElementById('lmActionsBar');
      bar.classList.add('lm-show');
      bar.querySelectorAll('.lm-btn[data-lm-cmd="add"] span').forEach(function (s) {
        s.textContent = type === 'music' ? '添加媒体' : '添加图片';
      });
      refresh();
    };
    window.__lmLeave = function () {
      activeType = null;
      document.getElementById('lmActionsBar').classList.remove('lm-show');
      if (audioEl) { audioEl.pause(); audioEl.src = ''; syncPlayBtn(); }
      if (currentBlobUrl) { URL.revokeObjectURL(currentBlobUrl); currentBlobUrl = null; }
      if (currentGalleryBlobUrl) { URL.revokeObjectURL(currentGalleryBlobUrl); currentGalleryBlobUrl = null; }
      var videoEl = document.getElementById('mVideo');
      if (videoEl) { videoEl.pause(); videoEl.removeAttribute('src'); videoEl.load(); }
      if (currentVideoBlobUrl) { URL.revokeObjectURL(currentVideoBlobUrl); currentVideoBlobUrl = null; }
    };

    // 初始化绑定
    bindButtons();
  })();


  /* ---- 个性化设置（localStorage 缓存，关机重启不丢） ---- */
  var INDIV_KEY = 'badian.indiv.v1';
  var indivCfg = { immClock: 'digital', toastLife: 5, impAuto: 5, fontSize: 3, lineGap: 3, fx: 'art' }; /* 沉浸时钟样式 + 提示生命周期 + 重要日轮播间隔 + 字体大小/行间距档位（各 5 档，默认第 3 档）+ 渲染模式（art=艺术 / fast=极速） */
  try {
    var _indivSaved = JSON.parse(localStorage.getItem(INDIV_KEY) || 'null');
    if (_indivSaved && (_indivSaved.immClock === 'analog' || _indivSaved.immClock === 'digital')) {
      indivCfg = _indivSaved;
    }
  } catch (e) {}
  if (!(indivCfg.toastLife >= 1 && indivCfg.toastLife <= 15)) { indivCfg.toastLife = 5; } /* 1~15 整秒，越界回退默认 */
  if (!(indivCfg.impAuto >= 2 && indivCfg.impAuto <= 60)) { indivCfg.impAuto = 5; } /* 2~60 整秒，越界回退默认 */
  if (!(indivCfg.fontSize >= 1 && indivCfg.fontSize <= 5)) { indivCfg.fontSize = 3; } /* 字号 1~5 档，越界回退默认 */
  if (!(indivCfg.lineGap >= 1 && indivCfg.lineGap <= 5)) { indivCfg.lineGap = 3; } /* 行距 1~5 档，越界回退默认 */
  if (indivCfg.fx !== 'fast') { indivCfg.fx = 'art'; } /* 渲染模式：fast=极速（无模糊、近不透明）/ art=艺术（玻璃模糊），非法值一律回退艺术 */
  function saveIndivCfg() {
    try { localStorage.setItem(INDIV_KEY, JSON.stringify(indivCfg)); } catch (e) {}
  }
  function refreshIndivUI() {
    var analog = indivCfg.immClock === 'analog';
    document.querySelectorAll('#csSeg .cs-seg-btn').forEach(function (b) {
      var on = (b.getAttribute('data-v') === 'analog') === analog;
      b.classList.toggle('on', on);
    });
    document.body.classList.toggle('clock-analog', analog);
    document.querySelector('#toastLifeBtn .rv').textContent = indivCfg.toastLife + '秒';
    var impAutoVal = document.getElementById('impAutoVal');
    if (impAutoVal) { impAutoVal.textContent = indivCfg.impAuto + '秒'; } /* 编辑器轮播按钮上的当前间隔 */
    /* 渲染模式：极速 = body.fx-fast（窗口/弹窗改近不透明实底、去掉自身模糊，背景图模糊半径减半），
       艺术 = 不加类，走原版玻璃模糊；切换即时生效，无需刷新 */
    var fastFx = indivCfg.fx === 'fast';
    document.body.classList.toggle('fx-fast', fastFx);
    var fxApi = window.electronAPI; /* 极速模式同步给桌面常驻层（后台运行时的 Dock/小组件） */
    if (fxApi && fxApi.fxSetMode) { fxApi.fxSetMode(fastFx ? 'fast' : 'art'); }
    var artRow = document.getElementById('fxArtRow');
    var fastRow = document.getElementById('fxFastRow');
    if (artRow) { artRow.classList.toggle('on', !fastFx); }
    if (fastRow) { fastRow.classList.toggle('on', fastFx); }
  }
  document.querySelectorAll('#csSeg .cs-seg-btn').forEach(function (b) {
    b.addEventListener('click', function () {
      indivCfg.immClock = b.getAttribute('data-v');
      saveIndivCfg();
      refreshIndivUI();
    });
  });
  /* 模式：点选即写缓存并立即应用（绿灯描边即时联动，无需刷新页面） */
  function setFxMode(v) {
    /* 无障碍模式固定极速渲染：不允许切回艺术模式（重模糊 + 动效对读屏/低视力用户不友好） */
    if (v !== 'fast' && document.documentElement.classList.contains('a11y')) {
      if (window.__a11ySay) { window.__a11ySay('无障碍模式下固定使用极速模式'); }
      return;
    }
    indivCfg.fx = v === 'fast' ? 'fast' : 'art';
    saveIndivCfg();
    refreshIndivUI();
  }
  document.getElementById('fxArtRow').addEventListener('click', function () { setFxMode('art'); });
  document.getElementById('fxFastRow').addEventListener('click', function () { setFxMode('fast'); });
  refreshIndivUI(); /* 初始应用缓存中的样式 */

  /* ---- 全局页：左 3/4 纯预览屏（与主界面同款管线，只读不可交互） + 右 1/4 设置入口 ---- */
  var glSheet = document.getElementById('indivSheet');
  var glScreen = document.getElementById('glScreen');
  var glBg = document.getElementById('glBg');
  var glBgImage = document.getElementById('glBgImage');
  var glClockSvg = document.getElementById('glClock');
  var glAnalogMount = document.getElementById('glAnalogMount');
  var glImmView = false; /* 预览沉浸态：仅进入「时钟样式」入口时开启，返回全局列表即恢复画报态 */
  var glTimer = null;
  var glAnalogCtl = null; /* 复用主界面 createAnalogClock 构建器，保证表盘与真实一致 */
  function gpad2(n) { return (n < 10 ? '0' : '') + n; }
  /* 背景与主界面同源：主背景为四时壁纸 4 层堆叠，预览屏首次渲染时复刻同构帧组，
     之后逐帧同步内联样式（1s 心跳兜底，渐变过程也跟随）；字形内模糊图取 #bgImage 的 href；
     字号/模糊半径按预览屏与真实屏幕的比例换算，保证观感一一对应 */
  var glBgFrames = null;
  function glRenderBg() {
    if (!glBgFrames) {
      glBg.innerHTML = '<div class="gl-bg-f"></div><div class="gl-bg-f"></div><div class="gl-bg-f"></div><div class="gl-bg-f"></div>';
      glBgFrames = glBg.children;
    }
    var main = window.__bgFrames;
    for (var i = 0; i < 4; i++) {
      if (main && main[i]) {
        glBgFrames[i].style.backgroundImage = main[i].style.backgroundImage;
        glBgFrames[i].style.opacity = main[i].style.opacity;
      }
    }
    glBg.style.backgroundImage = document.getElementById('bgLayer').style.backgroundImage; /* 兜底渐变层（仅四图全丢时非空） */
    glBgImage.setAttribute('href', document.getElementById('bgImage').getAttribute('href') || '');
    var k = glScreen.clientHeight / Math.max(1, window.innerHeight);
    var blur = Math.max(3, Math.round((indivCfg.fx === 'fast' ? 20 : 40) * k));
    glBgImage.style.filter = 'blur(' + blur + 'px) brightness(1.8) saturate(0.6)';
    var fs = Math.min(glScreen.clientHeight * 0.38, glScreen.clientWidth * 0.30);
    document.getElementById('glMaskText').style.fontSize = fs + 'px';
    document.getElementById('glStrokeText').style.fontSize = fs + 'px';
  }
  /* 预览时钟：画报态=玻璃遮罩数字；沉浸态=轮廓数字或真实指针表盘（同主界面显隐规则） */
  function glTickClock() {
    var d = new Date();
    var hm = gpad2(d.getHours()) + ':' + gpad2(d.getMinutes());
    var ss = ':' + gpad2(d.getSeconds());
    document.getElementById('glMhm').textContent = hm;
    document.getElementById('glMsec').textContent = ss;
    document.getElementById('glShm').textContent = hm;
    document.getElementById('glSsec').textContent = ss;
    var analog = glImmView && indivCfg.immClock === 'analog';
    /* SVGElement 没有 hidden IDL 属性，必须显式增删属性才能触发 .gl-clock[hidden] 隐藏 */
    if (analog) { glClockSvg.setAttribute('hidden', ''); } else { glClockSvg.removeAttribute('hidden'); }
    glAnalogMount.hidden = !analog;
    if (analog) {
      if (!glAnalogCtl) { glAnalogCtl = createAnalogClock(glAnalogMount); }
      glAnalogCtl.set(
        (d.getHours() % 12) + d.getMinutes() / 60 + d.getSeconds() / 3600,
        d.getMinutes() + d.getSeconds() / 60,
        d.getSeconds()
      );
    }
  }
  function glSetImm(on) {
    glImmView = on;
    glScreen.classList.toggle('gl-imm', on);
    glTickClock();
  }
  /* ---- 右侧入口：把原生子页临时搬进页内 gl-page-host（控件/逻辑单源复用），返回时搬回 indivPages。
     外观页与 DeskPad 页共用同一套机制，按当前所在页取各自的入口列/宿主/返回钮 ---- */
  var GL_PAGES = { clock: 'subClock', mode: 'subMode', bg: 'subBg', toast: 'subToast', font: 'subFont', dock: 'subDock', widgets: 'subWidgets', widgetEdit: 'subWidgetEdit', dpPos: 'subDpPos', dpIcons: 'subDpIcons', dpLook: 'subDpLook', dpGrid: 'subDpGrid' };
  var GL_PAGE_TITLES = { clock: '时钟样式', mode: '模式', bg: '画报背景', toast: '提示', font: '字体', dock: 'Dock', widgets: '小组件', widgetEdit: '小组件设置', dpPos: '地位', dpIcons: '图标管理', dpLook: '外观', dpGrid: '显示位置' };
  var glHost = document.getElementById('glPageHost');
  var glEntries = document.getElementById('glEntries');
  var dpHost = document.getElementById('dpPageHost');
  var dpEntries = document.getElementById('dpEntries');
  var glCurPage = null; /* 当前搬入右列的原生子页元素（null=入口列表态） */
  var glCurKey = null;
  var glStack = []; /* 多级嵌套栈（目前仅 外观→显示位置 用到第二级），返回/逐级 Esc 弹回上一级 */
  function glCtx() {
    return indivSub === 'deskpad'
      ? { host: dpHost, entries: dpEntries, home: '桌面常驻' }
      : { host: glHost, entries: glEntries, home: '外观' };
  }
  /* 左列换页推屏：入口列 ⇄ 子页、子页 ⇄ 子页，与主页面同一时长曲线。
     host 为列容器（.gl-side）或子页宿主（.gl-page-host），动画期间两页叠放 */
  var glAnimLock = false;
  function glSlideAnim(host, prevEl, nextEl, fwd, done) {
    if (!host || !prevEl || !nextEl || prevEl === nextEl) { if (done) { done(); } return; }
    glAnimLock = true;
    pgKill(prevEl); pgKill(nextEl);
    host.classList.add('hm-pg-run');
    nextEl.hidden = false;
    var out = fwd ? -1 : 1, inX = fwd ? 1 : -1;
    prevEl.__pgAnim = prevEl.animate([
      { transform: 'translateX(0)', opacity: 1 },
      { transform: 'translateX(' + (out * 102) + '%)', opacity: 0 }
    ], { duration: PG_DUR, easing: PG_EASE, fill: 'both' });
    nextEl.__pgAnim = nextEl.animate([
      { transform: 'translateX(' + (inX * 102) + '%)', opacity: 0 },
      { transform: 'translateX(0)', opacity: 1 }
    ], { duration: PG_DUR, easing: PG_EASE, fill: 'both' });
    setTimeout(function () {
      prevEl.hidden = true;
      pgKill(prevEl); pgKill(nextEl);
      host.classList.remove('hm-pg-run');
      glAnimLock = false;
      if (done) { done(); }
    }, PG_DUR + 30);
  }
  function glOpenPage(key) {
    var el = document.getElementById(GL_PAGES[key]);
    if (!el) { return; }
    var ctx = glCtx();
    if (glAnimLock) { return; } /* 过场中不接第二次点击，避免两页错位 */
    var prevEl = glCurPage || ctx.entries;
    var nextEl = (prevEl === ctx.entries) ? ctx.host : el;
    var host = (prevEl === ctx.entries) ? ctx.entries.parentElement : ctx.host;
    if (glCurPage) { /* 页中页：当前页压栈隐藏，返回时弹回 */
      glStack.push({ el: glCurPage, key: glCurKey });
    }
    glCurPage = el; glCurKey = key;
    if (indivSub === 'appearance' || indivSub === 'deskpad') { glSheet.classList.add('gl-wide'); }
    ctx.host.appendChild(el);
    ctx.host.hidden = false;
    el.hidden = false;
    glSlideAnim(host, prevEl, nextEl, true);
    document.getElementById('indivTitle').textContent = GL_PAGE_TITLES[key] || ctx.home;
    if (key === 'clock') { glSetImm(true); } /* 时钟样式只在沉浸态有意义：预览随之切沉浸 */
    else { glSetImm(false); }
    if (key === 'widgets') { wgLoad(); } /* 进入小组件页：拉取配置并渲染编辑网格 */
    dpSyncEdit(); /* 按当前子页切 DeskPad 预览推近/编辑态 */
  }
  function glClosePage(instant) {
    if (glAnimLock && !instant) { return; }
    if (indivSub === 'appearance' || indivSub === 'deskpad') { glSheet.classList.add('gl-wide'); }
    var ctx = glCtx();
    var prev = glStack.pop();
    if (prev) { /* 弹回上一级页（显示位置→外观），不落到入口列表 */
      var leaving = glCurPage;
      glCurPage = prev.el; glCurKey = prev.key;
      ctx.host.appendChild(prev.el);
      prev.el.hidden = false;
      ctx.host.hidden = false;
      if (instant) {
        if (leaving) { leaving.hidden = true; pgKill(leaving); }
        ctx.host.classList.remove('hm-pg-run');
        glAnimLock = false;
      } else if (leaving) {
        glSlideAnim(ctx.host, leaving, prev.el, false);
      }
      document.getElementById('indivTitle').textContent = GL_PAGE_TITLES[prev.key] || ctx.home;
      dpSyncEdit();
      return;
    }
    /* 回到本页入口列表态：子页向左滑出、入口列自右滑回 */
    var leaving2 = glCurPage;
    glCurPage = null; glCurKey = null;
    var goHome = function () {
      if (leaving2) { leaving2.hidden = true; document.getElementById('indivPages').appendChild(leaving2); }
      ctx.entries.hidden = false;
      ctx.host.hidden = true;
    };
    if (!leaving2) {
      goHome();
    } else if (instant) {
      pgKill(leaving2);
      ctx.entries.parentElement.classList.remove('hm-pg-run');
      glAnimLock = false;
      goHome();
    } else {
      glSlideAnim(ctx.entries.parentElement, leaving2, ctx.entries, false, goHome);
    }
    /* 未使用的那一侧（DeskPad / 全局）一并复位：closeIndiv 退出时 indivSub 已变 ''，
       若只复位当前 ctx 一侧，另一侧会停在子页态，再次进入就成空白 */
    var otherHost = (ctx.host === glHost) ? dpHost : glHost;
    var otherEntries = (ctx.entries === glEntries) ? dpEntries : glEntries;
    otherHost.hidden = true;
    otherEntries.hidden = false;
    /* 回到本页入口列表态；离开本页时标题由 showIndivSub 负责，不抢写 */
    if (indivSub === 'appearance' || indivSub === 'deskpad') { document.getElementById('indivTitle').textContent = glCtx().home; }
    glSetImm(false); /* 回到入口列表：预览恢复普通画报态 */
    dpSyncEdit(); /* 离开图标管理页：DeskPad 预览恢复普通态 */
  }
  function glCloseAll() { /* 整树复位：进出页面时用，把栈里所有层级子页都搬回 indivPages（立即，不做动画） */
    glStack.forEach(function (p) { p.el.hidden = true; pgKill(p.el); document.getElementById('indivPages').appendChild(p.el); });
    glStack = [];
    glClosePage(true);
  }
  document.querySelectorAll('.gl-entry').forEach(function (row) {
    row.addEventListener('click', function () {
      var key = row.getAttribute('data-choice');
      if (key) { openIndivChoice(key, row); return; } /* 当前值旁就地展开，不跳页 */
      glOpenPage(row.getAttribute('data-gl'));
    });
  });
  function glEnter() {
    glSheet.classList.add('gl-wide');
    glCloseAll(); /* 每次进入全局都从入口列表开始，预览恢复普通态 */
    glRenderBg(); glTickClock();
    setTimeout(glRenderBg, 500); /* 加宽动画结束后重测一次：刚切入时屏尺寸还量不到 */
    if (!glTimer) {
      /* 1s 心跳：走针 + 兜底同步背景/链接图片等异步变化 */
      glTimer = setInterval(function () { glTickClock(); glRenderBg(); }, 1000);
    }
  }
  function glLeave() {
    glSheet.classList.remove('gl-wide');
    glCloseAll(); /* 离开全局页：把搬出的子页（含嵌套层级）放回 indivPages，避免两级导航找不到它 */
    if (glTimer) { clearInterval(glTimer); glTimer = null; }
  }

  /* ---- DeskPad 页：左 Windows 桌面预览（壁纸由主进程读注册表/缓存），右设置列暂空。
     预览允许互动：图标悬停放大（CSS）、收缩钮点击折叠成小条；其余点击不触发任何功能 ---- */
  var dpWallEl = document.getElementById('dpWall');
  var dpScreenEl = document.getElementById('dpScreen');
  var wgWallEl = document.getElementById('wgWall');
  var wgScreenEl = document.getElementById('wgScreen');
  function dpLoadWallpaper() {
    if (!window.electronAPI || !electronAPI.getWallpaper) { return; }
    electronAPI.getWallpaper().then(function (r) {
      if (r && r.dataUrl) { dpWallEl.style.backgroundImage = 'url("' + r.dataUrl + '")'; }
    }, function () {});
  }
  document.getElementById('dpFold').addEventListener('click', function () {
    if (dpScreenEl.classList.contains('dp-icon-edit')) { return; } /* 图标管理态禁止点击 */
    dpScreenEl.classList.toggle('dp-folded');
  });
  /* 「地位」三档：与任务栏共存（默认）/ 代替任务栏 / 不显示。
     切换走主进程立即生效并持久化（userData/deskpad-mode.json），预览同步联动 */
  var DP_POS_ROWS = [['dpPosCoexist', 'coexist'], ['dpPosReplace', 'replace'], ['dpPosHidden', 'hidden']];
  var curDpPos = 'coexist'; /* 当前 DeskPad 地位，供就地选择面板预选 */
  function dpApplyPos(mode) {
    curDpPos = mode;
    DP_POS_ROWS.forEach(function (p) { document.getElementById(p[0]).classList.toggle('on', p[1] === mode); });
    dpScreenEl.classList.toggle('dp-pos-replace', mode === 'replace');
    dpScreenEl.classList.toggle('dp-pos-hidden', mode === 'hidden');
    if (typeof syncChoiceEntry === 'function') { syncChoiceEntry('dpPos'); }
  }
  DP_POS_ROWS.forEach(function (p) {
    document.getElementById(p[0]).addEventListener('click', function () {
      if (!window.electronAPI || !electronAPI.deskSetMode) { dpApplyPos(p[1]); return; } /* 非桌面环境仅切预览 */
      electronAPI.deskSetMode(p[1]).then(dpApplyPos, function () {});
    });
  });
  function pickDpPos(v) {
    if (!window.electronAPI || !electronAPI.deskSetMode) { dpApplyPos(v); return; }
    electronAPI.deskSetMode(v).then(function () { dpApplyPos(v); }, function () {});
  }

  /* ---- 锚定式就地选择：模式 / 地位 在当前行右侧展开，不跳页、不压暗背景 ---- */
  var hmChoiceMask = document.createElement('div');
  hmChoiceMask.className = 'hm-choice-mask';
  hmChoiceMask.id = 'hmChoiceMask';
  hmChoiceMask.hidden = true;
  hmChoiceMask.innerHTML = '<div class="hm-choice" role="listbox">' +
    '<div class="hm-choice-title" id="hmChoiceTitle"></div>' +
    '<div class="hm-choice-list" id="hmChoiceList"></div></div>';
  if (glSheet) { glSheet.appendChild(hmChoiceMask); }
  var hmChoicePanel = hmChoiceMask.querySelector('.hm-choice');
  var hmChoiceTitle = hmChoiceMask.querySelector('#hmChoiceTitle');
  var hmChoiceList = hmChoiceMask.querySelector('#hmChoiceList');
  var hmChoiceKey = '';
  var hmChoiceRow = null;

  var CHOICE_CFG = {
    mode: {
      title: '模式',
      get: function () { return indivCfg.fx === 'fast' ? 'fast' : 'art'; },
      apply: function (v) { setFxMode(v); },
      opts: [
        { value: 'art', label: '艺术模式', icon: 'ic_public_themes' },
        { value: 'fast', label: '极速模式', icon: 'ic_public_fast' }
      ]
    },
    dpPos: {
      title: '地位',
      get: function () { return curDpPos; },
      apply: function (v) { pickDpPos(v); },
      opts: [
        { value: 'coexist', label: '与任务栏共存', icon: 'ic_public_multiscreen' },
        { value: 'replace', label: '代替任务栏', icon: 'ic_public_drag_handle_filled' },
        { value: 'hidden', label: '不显示', icon: 'ic_public_password_unvisible' }
      ]
    }
  };
  function syncChoiceEntry(key) {
    var row = document.querySelector('.gl-entry[data-choice="' + key + '"]');
    if (!row) { return; }
    var cfg = CHOICE_CFG[key];
    var cur = cfg.get();
    var o = cfg.opts.filter(function (x) { return x.value === cur; })[0];
    var sub = row.querySelector('.indiv-sub');
    if (!sub) { sub = document.createElement('span'); sub.className = 'indiv-sub'; row.appendChild(sub); }
    sub.classList.add('hm-value-pill');
    sub.innerHTML = '<span class="hm-choice-value">' + (o ? o.label : '') + '</span>' +
      '<svg class="hm-choice-caret" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 6l4.5 4.5L12.5 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    row.setAttribute('aria-expanded', 'false');
  }
  function openIndivChoice(key, row) {
    var cfg = CHOICE_CFG[key];
    if (!cfg || !glSheet) { return; }
    if (!row) { row = document.querySelector('.gl-entry[data-choice="' + key + '"]'); }
    if (!row) { return; }
    if (!hmChoiceMask.hidden && hmChoiceKey === key) { closeIndivChoice(); return; }
    closeIndivChoice();
    hmChoiceKey = key;
    hmChoiceRow = row;
    row.classList.add('hm-choice-open');
    row.setAttribute('aria-expanded', 'true');
    hmChoiceTitle.textContent = cfg.title;
    hmChoicePanel.setAttribute('aria-label', cfg.title);
    var cur = cfg.get();
    hmChoiceList.innerHTML = '';
    cfg.opts.forEach(function (o) {
      var item = document.createElement('div');
      item.className = 'hm-choice-item' + (o.value === cur ? ' on' : '');
      item.setAttribute('role', 'option');
      item.setAttribute('aria-selected', o.value === cur ? 'true' : 'false');
      item.tabIndex = 0;
      item.innerHTML = '<span class="hm-ci-label">' + o.label + '</span>';
      function pick() { cfg.apply(o.value); setTimeout(function () { syncChoiceEntry(key); }, 80); closeIndivChoice(); }
      item.addEventListener('click', pick);
      item.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
      hmChoiceList.appendChild(item);
    });
    hmChoiceMask.hidden = false;
    /* 先显示再测量：右对齐触发条目；下方空间不足时翻到条目上方 */
    var sheetRect = glSheet.getBoundingClientRect();
    var rowRect = row.getBoundingClientRect();
    var panelWidth = Math.min(238, sheetRect.width - 24);
    hmChoicePanel.style.width = panelWidth + 'px';
    var left = rowRect.right - sheetRect.left - panelWidth;
    var top = rowRect.bottom - sheetRect.top + 6;
    var panelHeight = hmChoicePanel.offsetHeight;
    if (top + panelHeight > sheetRect.height - 12) { top = rowRect.top - sheetRect.top - panelHeight - 6; }
    left = Math.max(12, Math.min(left, sheetRect.width - panelWidth - 12));
    top = Math.max(12, top);
    hmChoicePanel.style.left = left + 'px';
    hmChoicePanel.style.top = top + 'px';
    hmChoiceMask.classList.add('show'); /* 同步加类：窗口隐藏时 rAF 不触发会导致浮层一直透明 */
  }
  function closeIndivChoice() {
    hmChoiceMask.classList.remove('show');
    hmChoiceMask.hidden = true;
    if (hmChoiceRow) {
      hmChoiceRow.classList.remove('hm-choice-open');
      hmChoiceRow.setAttribute('aria-expanded', 'false');
    }
    hmChoiceRow = null;
    hmChoiceKey = '';
  }
  hmChoiceMask.addEventListener('click', function (e) { if (e.target === hmChoiceMask) { closeIndivChoice(); } });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !hmChoiceMask.hidden) { closeIndivChoice(); } });
  window.addEventListener('resize', function () { if (!hmChoiceMask.hidden) { closeIndivChoice(); } });
  document.querySelectorAll('.gl-side').forEach(function (side) {
    side.addEventListener('scroll', function () { if (!hmChoiceMask.hidden) { closeIndivChoice(); } });
  });
  syncChoiceEntry('mode');
  syncChoiceEntry('dpPos');
  function dpEnter() {
    glSheet.classList.add('gl-wide');
    glCloseAll(); /* 每次进入 DeskPad 都从入口列表开始 */
    dpSyncEdit();
    dpLoadWallpaper();
    wgLoad(); /* 桌面常驻入口页：同时展示小组件与 Dock（wgScreen 自带参考 Dock） */
    if (window.electronAPI && electronAPI.deskGetMode) {
      electronAPI.deskGetMode().then(dpApplyPos, function () {});
    }
    /* 外观两项（大小/位置）从主进程对齐 */
    if (window.electronAPI && electronAPI.deskGetLook) {
      electronAPI.deskGetLook().then(function (l) {
        if (!l) { return; }
        dpLook = { scale: l.scale, pos: l.pos, offset: (typeof l.offset === 'number') ? l.offset : 0 };
        dpApplyLook(dpLook);
      }, function () {});
    }
    /* 预览与真实桌面 Dock 对齐：按已存配置重排 Dock 图标，未启用的放回托盘 */
    if (window.electronAPI && electronAPI.deskGetIcons) {
      electronAPI.deskGetIcons().then(function (list) {
        if (!list || !list.length) { return; }
        list.forEach(function (id) {
          var el = document.querySelector('.dp-ico[data-dp="' + id + '"]');
          if (el) { dpAppsEl.appendChild(el); }
        });
        document.querySelectorAll('.dp-ico[data-dp]').forEach(function (el) {
          if (list.indexOf(el.getAttribute('data-dp')) < 0) { dpTrayBox.appendChild(el); }
        });
      }, function () {});
    }
  }
  function dpLeave() {
    glSheet.classList.remove('gl-wide');
    glCloseAll(); /* 离开 DeskPad：把搬出的子页（含嵌套层级）放回 indivPages */
    dpSyncEdit();
  }

  /* ---- 图标管理：入口页打开后预览切编辑态（画面原封不动、Dock 带过渡动画移到中央放大聚焦、禁点击）。
     时钟永远第一位、不可删不可移；其余图标可点叉删除到右侧托盘等待，或拖拽在 Dock/托盘间与 Dock 内换位。
     状态即 DOM：Dock 顺序 = .dp-apps 子元素顺序，托盘 = #dpTrayBox 子元素顺序。
     暂不做自由添加，支持作业/编辑作业/文件管理三个图标的删增（文件管理=打开此电脑，同主界面 Dock） ---- */
  var dpAppsEl = dpScreenEl.querySelector('.dp-apps');
  var dpDockEl = dpScreenEl.querySelector('.dp-dock');
  var dpTrayBox = document.getElementById('dpTrayBox');
  var dpDragEl = null, dpGhost = null, dpDragMoved = false, dpStartPt = null, dpHome = null;
  function dpInEdit() { return dpScreenEl.classList.contains('dp-icon-edit'); }
  /* 相机推近：缩放原点/位移按 Dock 实际中心动态算（位置可被外观改到八宫格任意处），
     先摘 zoom 量一次无缩放矩形，写入 --cam-* 后再加回，保证动画从原位平滑推近 */
  function dpSetZoom(on) {
    if (!on) { dpScreenEl.classList.remove('dp-zoom'); return; }
    /* 测量前先临时关掉场景/Dock 过渡：刚改过停靠位置时 Dock 还在 0.5s 动画途中，
       量到中间态中心会让相机聚焦跑歪（尤其贴边位置） */
    dpScreenEl.classList.add('dp-noanim');
    dpScreenEl.classList.remove('dp-zoom');
    var sr = dpScreenEl.getBoundingClientRect();
    var dr = dpDockEl.getBoundingClientRect();
    if (sr.width && dr.width) {
      var oy = (dr.top + dr.bottom) / 2;
      dpScreenEl.style.setProperty('--cam-ox', (((dr.left + dr.right) / 2 - sr.left) / sr.width * 100).toFixed(1) + '%');
      dpScreenEl.style.setProperty('--cam-oy', ((oy - sr.top) / sr.height * 100).toFixed(1) + '%');
      dpScreenEl.style.setProperty('--cam-ty', (50 - (oy - sr.top) / sr.height * 100).toFixed(1) + '%');
    }
    void dpScreenEl.offsetWidth;
    dpScreenEl.classList.remove('dp-noanim');
    dpScreenEl.classList.add('dp-zoom');
  }
  function dpSyncEdit() {
    var cur = glCurPage && glCurPage.id;
    /* 地位/图标管理/外观都执行相机推近（整层放大聚焦 Dock）；显示位置宫格页反之看整屏；只有图标管理再叠加编辑互动 */
    dpSetZoom(cur === 'subDpPos' || cur === 'subDpIcons' || cur === 'subDpLook');
    dpScreenEl.classList.toggle('dp-icon-edit', cur === 'subDpIcons');
    /* 小组件页/单个卡片设置页：右屏从 Dock 预览切到小组件预览（壁纸 + 网格）。
       桌面常驻入口页（cur 为空）也显示 wgScreen：它自带参考 Dock，能同时看到小组件和 Dock。 */
    var landing = indivSub === 'deskpad' && !cur;
    var inWidget = cur === 'subWidgets' || cur === 'subWidgetEdit' || landing;
    dpScreenEl.hidden = inWidget;
    if (wgScreenEl) {
      wgScreenEl.hidden = !inWidget;
      if (inWidget) { requestAnimationFrame(wgApplyScale); } /* 切入小组件页/设置页/入口页：重算真实比例 */
    }
  }
  /* 同步到真实桌面 Dock：按当前 .dp-apps 子元素顺序上报主进程（持久化 + 转发 deskpad.html 重绘） */
  function dpSyncReal() {
    if (!window.electronAPI || !electronAPI.deskSetIcons) { return; }
    var order = Array.prototype.slice.call(dpAppsEl.querySelectorAll('.dp-ico'))
      .map(function (el) { return el.getAttribute('data-dp'); });
    electronAPI.deskSetIcons(order);
  }
  /* 命中判定：矩形外扩 pad 像素，落点稍微偏出也算命中（不苛求精确压线） */
  function dpHit(el, x, y, pad) {
    var r = el.getBoundingClientRect();
    return x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad;
  }
  /* Dock 投放命中：放大后的 Dock 矩形外扩 40px 宽松判定，再与预览屏可见区取交集 */
  function dpDockHit(x, y) {
    return dpHit(dpDockEl, x, y, 40) && dpHit(dpScreenEl, x, y, 0);
  }
  /* Dock 内插槽：按图标中心就近取位（停在屏幕两侧竖排时改比 y），时钟恒居首、插入位不早于第 2 个图标 */
  function dpDockSlotRef(x, y) {
    var vert = dpScreenEl.classList.contains('dp-at-ml') || dpScreenEl.classList.contains('dp-at-mr');
    var list = Array.prototype.slice.call(dpAppsEl.querySelectorAll('.dp-ico'));
    for (var i = 1; i < list.length; i++) {
      if (list[i] === dpDragEl) { continue; }
      var r = list[i].getBoundingClientRect();
      if ((vert ? y : x) < (vert ? r.top + r.height / 2 : r.left + r.width / 2)) { return list[i]; }
    }
    return null; /* 追加到末尾 */
  }
  /* 指针拖拽（替代 HTML5 DnD，交互更跟手）：按下移动 6px 起拖、浮影跟手；
     拖经 Dock 上方时实时把原图标插到最近插槽——其余图标当场让位，直观呈现落点；
     松手时命中托盘=删除等待，命中 Dock=保持实时插入结果，其余回拖拽前原位。
     注意：不能用 setPointerCapture——实时让位会 insertBefore 移动节点，
     Chromium 视同断开连接并触发 lostpointercapture，捕获一丢 pointermove 停发，
     浮影定死、不再让位（旧 bug 根因）；改为起拖时挂 document 级 move/up/cancel 监听 */
  document.querySelectorAll('.dp-ico[data-dp]').forEach(function (ico) {
    if (ico.getAttribute('data-dp') === 'clock') { return; } /* 时钟不可拖 */
    ico.addEventListener('pointerdown', function (e) {
      if (!dpInEdit() || e.button !== 0 || (e.target && e.target.classList.contains('dp-x'))) { return; }
      dpDragEl = ico; dpDragMoved = false;
      dpHome = { parent: ico.parentElement, next: ico.nextElementSibling };
      dpStartPt = { x: e.clientX, y: e.clientY };
      e.preventDefault();
      document.addEventListener('pointermove', dpDragMove);
      document.addEventListener('pointerup', dpDragEnd);
      document.addEventListener('pointercancel', dpDragEnd);
    });
  });
  function dpDragMove(e) {
    if (!dpDragEl) { return; }
    var ico = dpDragEl;
    if (!dpDragMoved) {
      if (Math.abs(e.clientX - dpStartPt.x) + Math.abs(e.clientY - dpStartPt.y) < 6) { return; }
      dpDragMoved = true;
      dpGhost = ico.cloneNode(true);
      dpGhost.classList.add('dp-ghost');
      var q = dpGhost.querySelector('.dp-x');
      if (q) { q.remove(); }
      /* 浮影尺寸 = 场景推近 2.2 × 外观大小倍率，与眼中原件一致 */
      dpGhost.style.transform = 'translate(-50%, -50%) scale(' + (2.2 * Math.pow(2, (dpLook.scale - 50) / 50)).toFixed(2) + ')';
      document.body.appendChild(dpGhost);
      ico.classList.add('dp-dragging');
    }
    dpGhost.style.left = e.clientX + 'px';
    dpGhost.style.top = e.clientY + 'px';
    dpDockEl.classList.toggle('dp-drop', dpDockHit(e.clientX, e.clientY));
    dpTrayBox.classList.toggle('dp-drop', dpHit(dpTrayBox, e.clientX, e.clientY, 12));
    if (dpDockHit(e.clientX, e.clientY)) { /* 实时让位：原图标当场插到指针落点插槽 */
      dpAppsEl.insertBefore(ico, dpDockSlotRef(e.clientX, e.clientY));
    }
  }
  function dpDragEnd(e) {
    document.removeEventListener('pointermove', dpDragMove);
    document.removeEventListener('pointerup', dpDragEnd);
    document.removeEventListener('pointercancel', dpDragEnd);
    if (!dpDragEl) { return; }
    var ico = dpDragEl;
    dpDragEl = null;
    ico.classList.remove('dp-dragging');
    if (dpGhost) { dpGhost.remove(); dpGhost = null; }
    dpDockEl.classList.remove('dp-drop');
    dpTrayBox.classList.remove('dp-drop');
    if (!dpDragMoved) { return; }
    if (dpHit(dpTrayBox, e.clientX, e.clientY, 12)) { dpTrayBox.appendChild(ico); }
    else if (!dpDockHit(e.clientX, e.clientY) && dpHome && dpHome.parent) { dpHome.parent.insertBefore(ico, dpHome.next); } /* 没落到任何目标：回原位 */
    dpHome = null;
    dpSyncReal();
  }
  /* 叉删：图标从 Dock 移到托盘等待区 */
  dpScreenEl.querySelectorAll('.dp-x').forEach(function (x) {
    x.addEventListener('click', function (e) {
      e.stopPropagation();
      if (!dpInEdit()) { return; }
      dpTrayBox.appendChild(x.parentElement);
      dpSyncReal();
    });
  });

  /* ---- 外观：大小滑杆（50=默认，100=2 倍，0=1/2，倍率=2^((v-50)/50)）/ 显示位置八宫格。
     预览即时生效；150ms 防抖后上报主进程应用到真实桌面窗并持久化（deskpad-look.json）。
     毛玻璃与悬停放大（最大放大滑杆）都已按用户要求删除，Dock 恒为半透明胶囊、只有按压反馈 ---- */
  var dpScaleIn = document.getElementById('dpScale');
  var dpScaleVal = document.getElementById('dpScaleVal');
  var dpOffsetIn = document.getElementById('dpOffset');
  var dpOffsetVal = document.getElementById('dpOffsetVal');
  var dpLook = { scale: 50, pos: 'bc', offset: 0 };
  function dpApplyLook(l) {
    ['tl', 'tc', 'tr', 'ml', 'mr', 'bl', 'bc', 'br'].forEach(function (k) {
      dpScreenEl.classList.toggle('dp-at-' + k, l.pos === k);
    });
    dpDockEl.style.setProperty('--dp-s', Math.pow(2, (l.scale - 50) / 50).toFixed(3));
    dpDockEl.style.setProperty('--dp-off', (l.offset || 0) + 'px');
    dpScaleIn.value = l.scale;
    dpScaleVal.textContent = l.scale + '%';
    dpOffsetIn.value = l.offset || 0;
    dpOffsetVal.textContent = (l.offset || 0) + 'px';
    document.querySelectorAll('#dpGrid .dp-cell[data-pos]').forEach(function (c) {
      c.classList.toggle('on', c.getAttribute('data-pos') === l.pos);
    });
  }
  var dpLookT = null;
  function dpSetLook(patch) {
    for (var k in patch) { dpLook[k] = patch[k]; }
    dpApplyLook(dpLook);
    if (dpLookT) { clearTimeout(dpLookT); }
    dpLookT = setTimeout(function () {
      if (window.electronAPI && electronAPI.deskSetLook) { electronAPI.deskSetLook(dpLook).catch(function () {}); }
    }, 150);
  }
  dpScaleIn.addEventListener('input', function () { dpSetLook({ scale: Number(dpScaleIn.value) }); });
  dpOffsetIn.addEventListener('input', function () { dpSetLook({ offset: Number(dpOffsetIn.value) }); });
  document.querySelectorAll('#dpGrid .dp-cell[data-pos]').forEach(function (c) {
    c.addEventListener('click', function () { dpSetLook({ pos: c.getAttribute('data-pos') }); });
  });
  dpApplyLook(dpLook);

  /* ---- 桌面小组件编辑：左=组件面板（拖到右侧预览网格），右=按真实屏幕等比缩放的壁纸预览 ----
     预览即真实：主进程下发真实屏幕/网格几何（与桌面层窗同一数据源），预览屏按 contain 等比缩放，
     网格/方块尺寸、位置、参考任务栏高度都与真实桌面成同一比例；
     投放/换位/移除实时上报主进程（widgets.json）并转发桌面层窗重绘。
     拖拽仿 Dock 图标管理：pointer 事件 + document 级 move/up，落点按网格就近吸附并夹取到格内 */
  var WG_ECOL = 3, WG_EROW = 4;                 /* 网格列/行数（与真实网格一致 3×4） */
  var WG_ECW = 64, WG_ECH = 64, WG_EGAP = 8;    /* 预览单格像素（由 wgApplyScale 按真实比例覆盖） */
  var WG_EK = 0.5;                              /* 真实屏幕 DIP → 预览 px 的缩放比（落字大小/时钟用） */
  /* 各类型最小尺寸：作业卡最小 2×3；时钟最小 1×1（新建默认 2×1） */
  var WG_MIN = { homework: { w: 2, h: 3 }, clock: { w: 1, h: 1 } };
  function wgMinOf(w) { return WG_MIN[wgKindOf(w)] || { w: 1, h: 1 }; }
  function wgKindOf(w) { return (w && (w.type === 'homework' || w.type === 'clock')) ? w.type : null; }
  function wgDefaultConfig(type) {
    if (type === 'homework') { return { fontSize: 15, carousel: true, carouselInterval: 6 }; }
    return {}; /* 时钟卡不再有可配置项：固定只有时针与分针（秒针会逐秒重绘，拖慢弱核显） */
  }
  var wgGrid = document.getElementById('wgGrid');
  var wgList = [];
  var wgEditId = null; /* 正在编辑设置的小组件 id */
  var wgGeom = null;    /* 主进程下发的真实几何：{cols,rows,cw,ch,gap,screen,margin} */
  var wgDrag = null;    /* 网格内移动：{ el, id, w, h, start, grabX, grabY, ghost, targetEl, target, hit } */
  var wgPalDrag = null; /* 面板拖入：{ w, h, type, start, ghost, moved } */
  var wgResize = null;  /* 右下角胶囊缩放：{ id, el, start, w0, h0, w, h } */
  var wgSyncTimer = 0;  /* 设置滑杆连续 input 时合并上报 */
  var wgLoaded = false; /* 是否已从主进程取到配置：未取到前禁止上报，避免用空列表覆盖用户布局 */

  /* 预览 = 缩小版整屏：真实屏幕按 contain 等比映射进预览框，网格/方块按同一比例缩放，
     做到「所见即真实大小」。参考任务栏固定占预览底部 7%（不随真实任务栏变化，避免自动隐藏时消失）。
     网格下沿必须停在任务栏上沿之上 marginB：否则按真实工作区铺满的格子会压到黑条上。
     优先使用主进程下发的真实格宽/格高，只有放不下时才等比收一格，仍保持 1:1 正方形。 */
  function wgApplyScale() {
    if (!wgGeom || !wgScreenEl || wgScreenEl.hidden) { return; }
    var box = wgScreenEl.getBoundingClientRect();
    if (!box.width || !box.height) { return; }
    var s = wgGeom.screen || {}, m = wgGeom.margin || {};
    var sw = Number(s.w) || 1920, sh = Number(s.h) || 1080;
    var marginR = Number(m.r) || 0, marginT = Number(m.t) || 0, marginB = Number(m.b) || 0;
    var cw = Number(wgGeom.cw) || 116, ch = Number(wgGeom.ch) || 116, gap = Number(wgGeom.gap) || 12;
    var cols = Number(wgGeom.cols) || WG_ECOL, rows = Number(wgGeom.rows) || WG_EROW;
    /* contain 缩放 + 居中偏移：预览框宽高比与真实屏不同时也能严格等比 */
    var k = Math.min(box.width / sw, box.height / sh);
    var offX = (box.width - sw * k) / 2;
    var offY = (box.height - sh * k) / 2;
    /* 预览任务栏上沿（固定 7%），网格下沿留一个 marginB 的缩放距离 */
    var taskbarTop = box.height * 0.93;
    var topPx = offY + marginT * k;
    var availH = taskbarTop - Math.max(marginB * k, 6) - topPx;
    var gapPx = gap * k;
    /* 真实格高优先；空间不足时按可用高度收一格，宽仍等于高（1:1 正方形） */
    var cellH = ch * k;
    if (rows * cellH + (rows - 1) * gapPx > availH) {
      cellH = Math.max(16, (availH - (rows - 1) * gapPx) / rows);
    }
    var cellW = cellH;
    var gw = cols * cellW + (cols - 1) * gapPx;
    var maxGridW = box.width - offX - marginR * k - 6;
    if (gw > maxGridW) {
      cellW = Math.max(16, (maxGridW - (cols - 1) * gapPx) / cols);
      gw = cols * cellW + (cols - 1) * gapPx;
    }
    var gh = rows * cellH + (rows - 1) * gapPx;
    WG_ECW = cellW; WG_ECH = cellH; WG_EGAP = gapPx; WG_EK = k;
    /* 向右对齐：网格右沿 = 缩小后屏幕右沿 - marginR */
    wgGrid.style.left = (offX + sw * k - marginR * k - gw) + 'px';
    wgGrid.style.top = topPx + 'px';
    wgGrid.style.width = gw + 'px';
    wgGrid.style.height = gh + 'px';
    wgGrid.style.setProperty('--wg-cw', WG_ECW + 'px');
    wgGrid.style.setProperty('--wg-ch', WG_ECH + 'px');
    wgGrid.style.setProperty('--wg-gap', WG_EGAP + 'px');
    wgRender();
  }

  function wgRect(col, row, w, h) {
    return {
      left: col * (WG_ECW + WG_EGAP),
      top: row * (WG_ECH + WG_EGAP),
      width: w * WG_ECW + (w - 1) * WG_EGAP,
      height: h * WG_ECH + (h - 1) * WG_EGAP
    };
  }
  function wgOccupies(a, col, row) {
    return col >= a.col && col < a.col + a.w && row >= a.row && row < a.row + a.h;
  }
  function wgOverlaps(a, col, row, w, h) {
    return col < a.col + a.w && col + w > a.col && row < a.row + a.h && row + h > a.row;
  }
  function wgCellFree(col, row) {
    return !wgList.some(function (a) { return wgOccupies(a, col, row); });
  }
  function wgCanPlace(col, row, w, h) {
    if (col < 0 || row < 0 || col + w > WG_ECOL || row + h > WG_EROW) { return false; }
    for (var c = col; c < col + w; c++) {
      for (var r = row; r < row + h; r++) {
        if (!wgCellFree(c, r)) { return false; }
      }
    }
    return true;
  }
  function wgFindSpot(w, h) {
    for (var r = 0; r <= WG_EROW - h; r++) {
      for (var c = 0; c <= WG_ECOL - w; c++) {
        if (wgCanPlace(c, r, w, h)) { return { col: c, row: r }; }
      }
    }
    return null;
  }
  function wgApplyItemRect(el, col, row, w, h) {
    var r = wgRect(col, row, w, h);
    el.style.left = r.left + 'px';
    el.style.top = r.top + 'px';
    el.style.width = r.width + 'px';
    el.style.height = r.height + 'px';
    var badge = el.querySelector('.wg-size');
    if (badge) { badge.textContent = w + '×' + h; }
  }
  /* ---- 右侧预览：真实作业内容 / 无作业时的字体预览文本；时钟带真实走时 ----
     所见即所得：预览卡片字号 = 桌面字号 × 预览缩放比，改设置后立即重建 */
  var wgPreviewTimers = [];
  function wgClearPreviewTimers() {
    wgPreviewTimers.forEach(function (t) { clearInterval(t); });
    wgPreviewTimers = [];
  }
  function wgPreviewHomework() {
    var all = loadHw2();
    var key = todayKey();
    if (!hwDayHas(all[key])) {
      var prev = findPrevHwDay(all, key);
      if (prev) { key = prev; }
    }
    var groups = hwGroupsFrom(all, key);
    if (groups.length) {
      var d = dateOfKey(key);
      return {
        date: (d.getMonth() + 1) + '月' + d.getDate() + '日',
        week: '周' + IMP_WEEK_CN[d.getDay()],
        groups: groups,
        preview: false
      };
    }
    /* 当前没有作业：用字体调整界面的样例文本占位 */
    return {
      date: '8月28日', week: '周一', preview: true,
      groups: [
        { name: '八点工作室', lines: ['因为热爱 艺绽光彩 所以永不言败'] },
        { name: '语文', lines: ['田字格1页', '困厄亦寻途，勤学而不怠'] }
      ]
    };
  }
  function wgBuildPreviewHomework(el, w, pv) {
    var cfg = w.config || {};
    var fs = Math.min(28, Math.max(10, Math.round(Number(cfg.fontSize) || 15)));
    el.style.fontSize = Math.max(6, fs * WG_EK) + 'px';
    var carouselOn = cfg.carousel !== false;
    var intervalSec = Math.min(60, Math.max(3, Math.round(Number(cfg.carouselInterval) || 6)));
    var box = document.createElement('div');
    box.className = 'wg-pv-hw';
    var head = document.createElement('div');
    head.className = 'wg-pv-head';
    var dateEl = document.createElement('b');
    dateEl.textContent = pv.date;
    var weekEl = document.createElement('span');
    weekEl.textContent = pv.week;
    var tag = document.createElement('i');
    tag.textContent = pv.preview ? '预览' : '作业';
    head.appendChild(dateEl); head.appendChild(weekEl); head.appendChild(tag);
    box.appendChild(head);
    var body = document.createElement('div');
    body.className = 'wg-pv-body';
    var rows = [];
    pv.groups.forEach(function (g) {
      var multi = g.lines.length > 1;
      g.lines.forEach(function (line, i) {
        var row = document.createElement('div');
        row.className = 'wg-pv-row';
        var subj = document.createElement('span');
        subj.className = 'wg-pv-subj' + (i ? ' wg-pv-cont' : '');
        subj.textContent = g.name + '：';
        var text = document.createElement('span');
        text.className = 'wg-pv-text';
        if (multi) {
          var n = document.createElement('i');
          n.textContent = (i + 1) + '.';
          text.appendChild(n);
        }
        text.appendChild(document.createTextNode(line));
        row.appendChild(subj); row.appendChild(text);
        rows.push(row);
      });
    });
    box.appendChild(body);
    var dots = document.createElement('div');
    dots.className = 'wg-pv-dots';
    box.appendChild(dots);
    el.appendChild(box);

    if (!rows.length) {
      body.className += ' wg-pv-empty';
      body.textContent = '暂无作业';
      dots.hidden = true;
      return;
    }

    /* 与桌面小组件同一套分页规则：先用隐藏层按真实换行量行高，再按正文可用高度切页 */
    var measure = document.createElement('div');
    measure.className = 'wg-pv-measure';
    rows.forEach(function (r) { measure.appendChild(r); });
    body.appendChild(measure);
    var padB = parseFloat(getComputedStyle(body).paddingBottom) || 0;
    var availH = Math.max(20, body.clientHeight - padB);
    var pages = [], cur = [], used = 0;
    rows.forEach(function (r) {
      var h = r.offsetHeight || 0;
      if (cur.length && used + h > availH + 1) { pages.push(cur); cur = []; used = 0; }
      cur.push(r);
      used += h;
    });
    if (cur.length) { pages.push(cur); }
    body.removeChild(measure);

    var pageEls = [];
    pages.forEach(function (pageRows, pi) {
      var page = document.createElement('div');
      page.className = 'wg-pv-page' + (pi === 0 ? ' is-on' : '');
      pageRows.forEach(function (r) { page.appendChild(r); });
      body.appendChild(page);
      pageEls.push(page);
    });

    if (pageEls.length <= 1) { dots.hidden = true; return; }

    var dotEls = [];
    dots.hidden = false;
    dots.classList.toggle('static', !carouselOn);
    dots.style.setProperty('--pv-dur', intervalSec + 's');
    pageEls.forEach(function (_, i) {
      var d = document.createElement('span');
      d.className = 'wg-pv-dot' + (i === 0 ? ' on' : '');
      dots.appendChild(d);
      dotEls.push(d);
    });
    var at = 0;
    function activate(pi) {
      at = pi;
      pageEls.forEach(function (p, i) { p.classList.toggle('is-on', i === pi); });
      dotEls.forEach(function (d, i) {
        d.classList.remove('on');
        if (i === pi) { void d.offsetWidth; d.classList.add('on'); }
      });
    }
    if (carouselOn) {
      wgPreviewTimers.push(setInterval(function () {
        activate((at + 1) % pageEls.length);
      }, intervalSec * 1000));
    }
  }
  function wgBuildPreviewClock(el, w) {
    var NS = 'http://www.w3.org/2000/svg';
    var box = document.createElement('div');
    box.className = 'wg-pv-clock';
    var face = document.createElement('div');
    face.className = 'wg-pv-dial';
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 100 100');
    var ring = document.createElementNS(NS, 'circle');
    ring.setAttribute('cx', '50'); ring.setAttribute('cy', '50'); ring.setAttribute('r', '46');
    ring.setAttribute('class', 'pv-ring');
    svg.appendChild(ring);
    for (var i = 0; i < 12; i++) {
      var a = i * Math.PI / 6;
      var tk = document.createElementNS(NS, 'line');
      tk.setAttribute('x1', (50 + 40 * Math.sin(a)).toFixed(1));
      tk.setAttribute('y1', (50 - 40 * Math.cos(a)).toFixed(1));
      tk.setAttribute('x2', (50 + 45 * Math.sin(a)).toFixed(1));
      tk.setAttribute('y2', (50 - 45 * Math.cos(a)).toFixed(1));
      tk.setAttribute('class', i % 3 === 0 ? 'pv-tick pv-tick-major' : 'pv-tick');
      svg.appendChild(tk);
    }
    function hand(cls, y2) {
      var l = document.createElementNS(NS, 'line');
      l.setAttribute('x1', '50'); l.setAttribute('y1', '50');
      l.setAttribute('x2', '50'); l.setAttribute('y2', String(y2));
      l.setAttribute('class', 'pv-hand ' + cls);
      svg.appendChild(l);
      return l;
    }
    var hH = hand('pv-hour', 27), mH = hand('pv-min', 16);
    var pin = document.createElementNS(NS, 'circle');
    pin.setAttribute('cx', '50'); pin.setAttribute('cy', '50'); pin.setAttribute('r', '3');
    pin.setAttribute('class', 'pv-pin');
    svg.appendChild(pin);
    face.appendChild(svg);
    var text = document.createElement('div');
    text.className = 'wg-pv-clock-text';
    var t = document.createElement('b'); t.className = 'pv-time';
    var d = document.createElement('span'); d.className = 'pv-date';
    text.appendChild(t); text.appendChild(d);
    box.appendChild(face); box.appendChild(text);
    el.appendChild(box);
    if (el.clientWidth < 170) { text.style.display = 'none'; }
    /* 按卡片实际宽高算数字字号：给表盘留位置后，保证「HH:MM」和日期都不被裁 */
    var dialW = Math.min(el.clientHeight * 0.9, el.clientWidth * 0.45);
    var availW = Math.max(48, el.clientWidth - dialW - 30);
    var tfs = Math.max(9, Math.min(el.clientHeight * 0.34, availW / 2.6));
    el.style.setProperty('--pv-time', Math.round(tfs) + 'px');
    el.style.setProperty('--pv-date', Math.round(Math.max(7, tfs * 0.26)) + 'px');
    var WK = ['日', '一', '二', '三', '四', '五', '六'];
    function p2(n) { return n < 10 ? '0' + n : String(n); }
    function update() {
      var now = new Date();
      var hh = now.getHours(), mm = now.getMinutes();
      hH.setAttribute('transform', 'rotate(' + ((hh % 12) * 30 + mm * 0.5).toFixed(2) + ' 50 50)');
      mH.setAttribute('transform', 'rotate(' + (mm * 6).toFixed(2) + ' 50 50)');
      t.textContent = p2(hh) + ':' + p2(mm);
      d.textContent = (now.getMonth() + 1) + '月' + now.getDate() + '日 周' + WK[now.getDay()];
    }
    update();
    /* 预览同样没有秒针：每分钟刷新一次即可（与桌面真实卡片一致） */
    wgPreviewTimers.push(setInterval(update, 60000));
  }
  function wgRender() {
    wgClearPreviewTimers();
    wgGrid.querySelectorAll('.wg-item, .wg-target').forEach(function (el) { el.remove(); });
    var pvHw = wgPreviewHomework();
    wgList.forEach(function (w) {
      var kind = wgKindOf(w);
      var d = document.createElement('div');
      d.className = 'wg-item' + (kind === 'homework' ? ' wg-item--hw' : kind === 'clock' ? ' wg-item--clock' : '');
      d.setAttribute('data-id', w.id);
      wgApplyItemRect(d, w.col, w.row, w.w, w.h);
      wgGrid.appendChild(d);
      /* 真实内容预览：作业写今日作业（无作业用字体样例），时钟画出真实走时 */
      if (kind === 'homework') { wgBuildPreviewHomework(d, w, pvHw); }
      else if (kind === 'clock') { wgBuildPreviewClock(d, w); }
      /* 右下角胶囊：拖动按整格改宽高；旁边的格数徽标随拖动实时更新 */
      var rz = document.createElement('span');
      rz.className = 'wg-resize';
      rz.title = '拖动调整大小';
      rz.innerHTML = '<i></i><i></i>';
      var sz = document.createElement('span');
      sz.className = 'wg-size';
      sz.textContent = w.w + '×' + w.h;
      d.appendChild(rz);
      d.appendChild(sz);
      /* 删除按钮：小组件矩形正中央的胶囊；可设置的类型（作业/时钟）在上方多一个「编辑」 */
      if (kind === 'homework' || kind === 'clock') {
        var ed = document.createElement('button');
        ed.type = 'button';
        ed.className = 'wg-edit';
        ed.innerHTML = '<img src="img/icon/svg/ic_public_edit.svg" alt="" draggable="false"><span>编辑</span>';
        ed.addEventListener('click', function (e) {
          e.stopPropagation();
          wgOpenEdit(w.id);
        });
        d.appendChild(ed);
      }
      var x = document.createElement('button');
      x.type = 'button';
      x.className = 'wg-x';
      x.innerHTML = '<img src="img/icon/svg/ic_public_delete.svg" alt="" draggable="false"><span>删除</span>';
      d.appendChild(x);
      wgBindItem(d, w);
      wgBindResize(d, w, rz);
    });
  }
  function wgSync() {
    clearTimeout(wgSyncTimer);
    wgSyncTimer = 0;
    if (!wgLoaded) { return; } /* 配置未加载：绝不能拿空列表覆盖已保存布局 */
    if (window.electronAPI && window.electronAPI.widgetsSet) {
      window.electronAPI.widgetsSet(wgList).catch(function () {});
    }
  }
  /* 字体滑杆连续 input：合并成一次上报，避免每移动 1px 就 invoke 一次 */
  function wgSyncSoon() {
    clearTimeout(wgSyncTimer);
    wgSyncTimer = setTimeout(wgSync, 180);
  }
  function wgLoad() {
    wgLoadWallpaper();
    if (window.electronAPI && window.electronAPI.widgetsGet) {
      window.electronAPI.widgetsGet().then(function (res) {
        if (res && res.meta) { wgGeom = res.meta; } /* 真实屏幕/网格几何，供预览等比缩放 */
        var list = (res && Array.isArray(res.widgets)) ? res.widgets : (Array.isArray(res) ? res : []);
        wgList = list.map(function (w) {
          var type = wgKindOf(w);
          if (!type) { return null; } /* 旧测试白框等已移除的类型：不再渲染，下次保存时自动消失 */
          return {
            id: String(w.id),
            type: type,
            col: w.col, row: w.row, w: w.w, h: w.h,
            config: Object.assign(wgDefaultConfig(type), (w.config && typeof w.config === 'object') ? w.config : {})
          };
        }).filter(Boolean);
        wgLoaded = true;
        requestAnimationFrame(wgApplyScale); /* 预览屏已显示后再量尺寸，按真实比例重排 */
        wgRender();
      }, function () { wgRender(); });
    } else { wgRender(); }
  }
  /* 预览屏真实壁纸：复用主进程 get-wallpaper（读注册表/缓存），与 Dock 预览同源 */
  function wgLoadWallpaper() {
    if (!window.electronAPI || !electronAPI.getWallpaper) { return; }
    electronAPI.getWallpaper().then(function (r) {
      if (r && r.dataUrl) { wgWallEl.style.backgroundImage = 'url("' + r.dataUrl + '")'; }
    }, function () {});
  }

  /* ---- 单个小组件设置页：预览卡片 hover 出现「编辑」，点进去按类型显示设置 ----
     作业：字体大小 / 自动轮播；时钟：无可配置项（只有时针与分针，固定不显示秒针）。
     改完实时同步桌面，返回回到卡片管理页 */
  var wgeTitle = document.getElementById('wgeTitle');
  var wgeHwEls = document.querySelectorAll('#subWidgetEdit .wge-hw');
  var wgeClockEls = document.querySelectorAll('#subWidgetEdit .wge-clock');
  var wgeFont = document.getElementById('wgeFont');
  var wgeFontVal = document.getElementById('wgeFontVal');
  var wgeCarousel = document.getElementById('wgeCarousel');
  var wgeCarIntRow = document.getElementById('wgeCarIntRow');
  var wgeCarInt = document.getElementById('wgeCarInt');
  var wgeCarIntVal = document.getElementById('wgeCarIntVal');
  function wgShowGroups(hw, clock) {
    wgeHwEls.forEach(function (el) { el.hidden = !hw; });
    wgeClockEls.forEach(function (el) { el.hidden = !clock; });
  }
  function wgEditTarget() {
    return wgList.filter(function (a) { return a.id === wgEditId; })[0] || null;
  }
  function wgEditTitle(w) {
    return wgKindOf(w) === 'homework' ? '作业小组件' : '时钟小组件';
  }
  function wgApplyEditUI() {
    var w = wgEditTarget();
    if (!w) { return; }
    var kind = wgKindOf(w);
    w.config = Object.assign(wgDefaultConfig(kind), w.config || {});
    if (wgeTitle) { wgeTitle.textContent = kind === 'homework' ? '外观' : '表盘'; }
    wgShowGroups(kind === 'homework', kind === 'clock');
    if (kind === 'homework') {
      if (wgeFont) { wgeFont.value = String(w.config.fontSize); }
      if (wgeFontVal) { wgeFontVal.textContent = w.config.fontSize + 'px'; }
      if (wgeCarousel) {
        wgeCarousel.classList.toggle('on', !!w.config.carousel);
        wgeCarousel.setAttribute('aria-checked', String(!!w.config.carousel));
      }
      if (wgeCarIntRow) { wgeCarIntRow.hidden = !w.config.carousel; }
      if (wgeCarInt) { wgeCarInt.value = String(w.config.carouselInterval); }
      if (wgeCarIntVal) { wgeCarIntVal.textContent = w.config.carouselInterval + '秒'; }
    }
  }
  function wgOpenEdit(id) {
    var w = wgList.filter(function (a) { return a.id === id; })[0];
    if (!w) { return; }
    wgEditId = id;
    wgApplyEditUI();
    glOpenPage('widgetEdit');
    var titleEl = document.getElementById('indivTitle');
    if (titleEl) { titleEl.textContent = wgEditTitle(w); }
  }
  if (wgeFont) {
    wgeFont.addEventListener('input', function () {
      var w = wgEditTarget();
      if (!w || wgKindOf(w) !== 'homework') { return; }
      var fs = Math.round(Number(wgeFont.value));
      if (!isFinite(fs)) { return; }
      w.config.fontSize = Math.min(28, Math.max(10, fs));
      if (wgeFontVal) { wgeFontVal.textContent = w.config.fontSize + 'px'; }
      wgRender(); /* 预览立即按新字号重排 */
      wgSyncSoon();
    });
  }
  if (wgeCarousel) {
    wgeCarousel.addEventListener('click', function () {
      var w = wgEditTarget();
      if (!w || wgKindOf(w) !== 'homework') { return; }
      w.config.carousel = !w.config.carousel;
      wgApplyEditUI();
      wgRender();
      wgSync();
    });
  }
  if (wgeCarInt) {
    wgeCarInt.addEventListener('input', function () {
      var w = wgEditTarget();
      if (!w || wgKindOf(w) !== 'homework') { return; }
      var sec = Math.round(Number(wgeCarInt.value));
      if (!isFinite(sec)) { return; }
      w.config.carouselInterval = Math.min(60, Math.max(3, sec));
      if (wgeCarIntVal) { wgeCarIntVal.textContent = w.config.carouselInterval + '秒'; }
      wgRender(); /* 预览立即按新间隔重启轮播 */
      wgSyncSoon();
    });
  }
  /* 拖拽时网格浅色显形（更清晰），松手/取消后回到默认淡态 */
  function wgShowGrid(on) { if (wgScreenEl) { wgScreenEl.classList.toggle('wg-drag', !!on); } }
  function wgGridHit(x, y) {
    var r = wgGrid.getBoundingClientRect();
    return x >= r.left - 12 && x <= r.right + 12 && y >= r.top - 12 && y <= r.bottom + 12;
  }
  function wgNewId() { return 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  function wgRemove(id) {
    wgList = wgList.filter(function (a) { return a.id !== id; });
    wgRender();
    wgSync();
    showSnack('已移除小组件', { key: 'wgDrop' });
  }
  function wgBindItem(el, w) {
    el.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) { return; }
      /* 点在删除胶囊或缩放胶囊上：不进入移动拖拽 */
      if (e.target && e.target.closest && (e.target.closest('.wg-x') || e.target.closest('.wg-resize') || e.target.closest('.wg-edit'))) { return; }
      var gr = el.getBoundingClientRect();
      wgDrag = { el: el, id: w.id, w: w.w, h: w.h, start: { x: e.clientX, y: e.clientY }, grabX: e.clientX - gr.left, grabY: e.clientY - gr.top, ghost: null, targetEl: null, target: { col: w.col, row: w.row }, hit: false, outside: false };
      e.preventDefault();
      document.addEventListener('pointermove', wgDragMove);
      document.addEventListener('pointerup', wgDragEnd);
      document.addEventListener('pointercancel', wgDragEnd);
    });
    el.querySelector('.wg-x').addEventListener('click', function (e) {
      e.stopPropagation();
      wgRemove(w.id);
    });
  }
  /* 右下角胶囊缩放：左上角固定，按整格吸附；与其它组件重叠的尺寸不接受（保持上一个可用值） */
  function wgResizeHit(id, col, row, w, h) {
    return wgList.some(function (a) { return a.id !== id && wgOverlaps(a, col, row, w, h); });
  }
  function wgBindResize(el, w, handle) {
    handle.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) { return; }
      e.preventDefault();
      e.stopPropagation(); /* 不要触发整块组件的移动拖拽 */
      wgResize = { id: w.id, el: el, start: { x: e.clientX, y: e.clientY }, w0: w.w, h0: w.h, w: w.w, h: w.h };
      el.classList.add('wg-resizing');
      document.body.classList.add('wg-resizing');
      document.addEventListener('pointermove', wgResizeMove);
      document.addEventListener('pointerup', wgResizeEnd);
      document.addEventListener('pointercancel', wgResizeEnd);
    });
  }
  function wgResizeMove(e) {
    var r = wgResize;
    if (!r) { return; }
    var it = wgList.filter(function (a) { return a.id === r.id; })[0];
    if (!it) { return; }
    var min = wgMinOf(it);
    var dc = Math.round((e.clientX - r.start.x) / (WG_ECW + WG_EGAP));
    var dr = Math.round((e.clientY - r.start.y) / (WG_ECH + WG_EGAP));
    var nw = Math.max(min.w, Math.min(WG_ECOL - it.col, r.w0 + dc));
    var nh = Math.max(min.h, Math.min(WG_EROW - it.row, r.h0 + dr));
    if (wgResizeHit(r.id, it.col, it.row, nw, nh)) { return; }
    r.w = nw; r.h = nh;
    wgApplyItemRect(r.el, it.col, it.row, nw, nh);
  }
  function wgResizeEnd() {
    document.removeEventListener('pointermove', wgResizeMove);
    document.removeEventListener('pointerup', wgResizeEnd);
    document.removeEventListener('pointercancel', wgResizeEnd);
    document.body.classList.remove('wg-resizing');
    var r = wgResize;
    wgResize = null;
    if (!r) { return; }
    r.el.classList.remove('wg-resizing');
    var it = wgList.filter(function (a) { return a.id === r.id; })[0];
    if (!it) { wgRender(); return; }
    var changed = (r.w !== r.w0 || r.h !== r.h0);
    if (changed) { it.w = r.w; it.h = r.h; }
    wgRender();
    if (changed) { wgSync(); }
  }
  function wgDragMove(e) {
    if (!wgDrag) { return; }
    var g = wgDrag;
    if (!g.ghost) {
      if (Math.abs(e.clientX - g.start.x) + Math.abs(e.clientY - g.start.y) < 6) { return; }
      /* 跟手浮影：鼠标底下实时显示正在拖的那个组件（尺寸＝预览网格中的真实比例） */
      g.ghost = document.createElement('div');
      g.ghost.className = 'wg-float';
      var gsize = wgRect(0, 0, g.w, g.h);
      g.ghost.style.width = gsize.width + 'px';
      g.ghost.style.height = gsize.height + 'px';
      document.body.appendChild(g.ghost);
      g.el.classList.add('wg-dragging');
      g.targetEl = document.createElement('div');
      g.targetEl.className = 'wg-target';
      wgGrid.appendChild(g.targetEl);
      wgShowGrid(true);
    }
    g.ghost.style.left = e.clientX + 'px';
    g.ghost.style.top = e.clientY + 'px';
    /* 目标格 = 拖起时的抓取点在指针下的落格（减去抓取偏移，拖 2 宽方块不会跳），夹取到格内 */
    var gr = wgGrid.getBoundingClientRect();
    var col = Math.round((e.clientX - gr.left - g.grabX) / (WG_ECW + WG_EGAP));
    var row = Math.round((e.clientY - gr.top - g.grabY) / (WG_ECH + WG_EGAP));
    col = Math.max(0, Math.min(WG_ECOL - g.w, col));
    row = Math.max(0, Math.min(WG_EROW - g.h, row));
    g.target = { col: col, row: row };
    g.outside = !wgGridHit(e.clientX, e.clientY); /* 拖出网格：松手视为取消并提示 */
    g.hit = wgList.some(function (a) { return a.id !== g.id && wgOverlaps(a, col, row, g.w, g.h); });
    g.targetEl.classList.toggle('wg-bad', g.hit);
    var r = wgRect(col, row, g.w, g.h);
    g.targetEl.style.left = r.left + 'px';
    g.targetEl.style.top = r.top + 'px';
    g.targetEl.style.width = r.width + 'px';
    g.targetEl.style.height = r.height + 'px';
  }
  function wgDragEnd(e) {
    document.removeEventListener('pointermove', wgDragMove);
    document.removeEventListener('pointerup', wgDragEnd);
    document.removeEventListener('pointercancel', wgDragEnd);
    if (!wgDrag) { return; }
    var g = wgDrag;
    wgDrag = null;
    var moved = !!g.ghost; /* 越过阈值才真正起拖 */
    if (g.ghost) { g.ghost.remove(); g.ghost = null; }
    g.el.classList.remove('wg-dragging');
    if (g.targetEl) { g.targetEl.remove(); g.targetEl = null; }
    wgShowGrid(false);
    if (!moved) { return; } /* 没真正拖动（阈值内松手） */
    var it = wgList.filter(function (a) { return a.id === g.id; })[0];
    if (g.outside) { showSnack('请把组件拖回网格内', { key: 'wgDrop' }); } /* 拖出网格：回原位 + 提示 */
    else if (g.hit) { showSnack('这个位置已被占用，换个空格试试', { key: 'wgDrop' }); } /* 落点被占：回原位 + 提示 */
    else if (it) { it.col = g.target.col; it.row = g.target.row; }
    wgRender();
    wgSync();
  }
  /* 组件面板：拖到右侧预览网格投放（新增）；同款 pointer 事件 + 6px 阈值 + 跟手浮影 */
  document.querySelectorAll('#subWidgets .wg-pal-item').forEach(function (item) {
    item.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) { return; }
      var palType = item.getAttribute('data-type');
      if (palType !== 'homework' && palType !== 'clock') { return; } /* 只允许投放真实存在的卡片类型 */
      wgPalDrag = { w: Number(item.getAttribute('data-w')), h: Number(item.getAttribute('data-h')),
                    type: palType,
                    start: { x: e.clientX, y: e.clientY }, ghost: null, moved: false };
      e.preventDefault();
      document.addEventListener('pointermove', wgPalMove);
      document.addEventListener('pointerup', wgPalEnd);
      document.addEventListener('pointercancel', wgPalEnd);
    });
  });
  function wgPalMove(e) {
    var d = wgPalDrag;
    if (!d) { return; }
    if (!d.ghost) {
      if (Math.abs(e.clientX - d.start.x) + Math.abs(e.clientY - d.start.y) < 6) { return; }
      /* 面板拖入同样给跟手浮影：让用户看到自己正在拖的那个尺寸与卡片样式 */
      d.ghost = document.createElement('div');
      d.ghost.className = 'wg-float wg-float--' + d.type;
      var psize = wgRect(0, 0, d.w, d.h);
      d.ghost.style.width = psize.width + 'px';
      d.ghost.style.height = psize.height + 'px';
      document.body.appendChild(d.ghost);
      d.moved = true;
      wgShowGrid(true);
    }
    d.ghost.style.left = e.clientX + 'px';
    d.ghost.style.top = e.clientY + 'px';
    wgGrid.classList.toggle('wg-over', wgGridHit(e.clientX, e.clientY));
  }
  function wgPalEnd(e) {
    document.removeEventListener('pointermove', wgPalMove);
    document.removeEventListener('pointerup', wgPalEnd);
    document.removeEventListener('pointercancel', wgPalEnd);
    var d = wgPalDrag;
    wgPalDrag = null;
    if (!d) { return; }
    if (d.ghost) { d.ghost.remove(); d.ghost = null; }
    wgGrid.classList.remove('wg-over');
    wgShowGrid(false);
    if (!d.moved) { return; } /* 阈值内松手＝单击，不提示 */
    if (!wgGridHit(e.clientX, e.clientY)) { showSnack('把组件拖到右侧预览的网格里', { key: 'wgDrop' }); return; }
    var gr = wgGrid.getBoundingClientRect();
    var fx = (e.clientX - gr.left) / (WG_ECW + WG_EGAP);
    var fy = (e.clientY - gr.top) / (WG_ECH + WG_EGAP);
    var col = Math.round(fx - (d.w - 1) / 2);
    var row = Math.round(fy - (d.h - 1) / 2);
    col = Math.max(0, Math.min(WG_ECOL - d.w, col));
    row = Math.max(0, Math.min(WG_EROW - d.h, row));
    if (!wgCanPlace(col, row, d.w, d.h)) {
      showSnack(wgFindSpot(d.w, d.h) ? '这里放不下，换个空格试试' : '内容已满，先移除一个小组件', { key: 'wgDrop' });
      return;
    }
    wgList.push({ id: wgNewId(), type: d.type, col: col, row: row, w: d.w, h: d.h, config: wgDefaultConfig(d.type) });
    wgRender();
    wgSync();
    showSnack('已添加 ' + (d.type === 'clock' ? '时钟 ' : '作业 ') + d.w + '×' + d.h + ' 小组件', { key: 'wgDrop' });
  }

  /* 预览屏尺寸随设置弹窗宽度过渡（.gl-wide 0.45s）/ 窗口变化而变：实时按真实比例重算。
     拖拽过程中跳过重算，避免重建方块打断 pointer 拖拽状态 */
  function wgMaybeRescale() {
    if (!wgScreenEl || wgScreenEl.hidden || wgDrag || wgPalDrag || wgResize) { return; }
    wgApplyScale();
  }
  if (window.ResizeObserver && wgScreenEl) {
    var wgResizeObserver = new ResizeObserver(wgMaybeRescale);
    wgResizeObserver.observe(wgScreenEl);
  }
  window.addEventListener('resize', wgMaybeRescale);

  /* ---- 字体大小与行间距（各 5 档）----
   * 作用范围三处：作业展示（编辑作业界面不受影响）、考试模式三行文字与倒计时、所有弹窗；
   * 实现方式：把系数写到 :root 的 --fsz / --lhs，各处 CSS 直接乘 var()，改一处全局生效。
   */
  var FS_SIZE_STEPS = [0.84, 0.92, 1, 1.08, 1.16]; /* 字号系数，中间档 = 1（步长 0.08） */
  var FS_LINE_STEPS = [0.7, 0.85, 1, 1.15, 1.3];    /* 行距系数，中间档 = 1（步长 0.15） */
  var FS_SIZE_NAMES = ['最小', '较小', '标准', '较大', '最大'];
  var FS_LINE_NAMES = ['最紧', '较紧', '标准', '较松', '最松'];
  function fsLv(v) { v = Math.round(Number(v)); return (v >= 1 && v <= 5) ? v : 3; } /* 越界一律回退第 3 档 */
  function applyFontSettings() {
    document.documentElement.style.setProperty('--fsz', String(FS_SIZE_STEPS[fsLv(indivCfg.fontSize) - 1]));
    document.documentElement.style.setProperty('--lhs', String(FS_LINE_STEPS[fsLv(indivCfg.lineGap) - 1]));
  }

  /* 弹窗按需加高：解除 2 行截断量出正文完整高度，超出基准高度 clamp(120px,16vh,200px) 才撑高 */
  function fitToast(el, titleEl, bodyEl) {
    if (!el || !bodyEl || el.classList.contains('folded')) { return; }
    el.classList.remove('grow');
    el.style.height = '';
    el.style.maxHeight = '';
    var base = el.offsetHeight; /* 基准高度（未加高时的高度，含边框） */
    el.classList.add('grow');   /* 解除 -webkit-line-clamp:2，量正文真实高度 */
    var cs = getComputedStyle(el);
    var pad = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    var bor = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
    var content = titleEl ? (bodyEl.offsetTop - titleEl.offsetTop + bodyEl.offsetHeight) : bodyEl.offsetHeight;
    var need = Math.ceil(pad + bor + content); /* border-box：高度含内边距与边框 */
    if (need > base) {
      el.style.height = need + 'px';
      el.style.maxHeight = need + 'px';
    } else {
      el.classList.remove('grow'); /* 装得下：回到 2 行截断的固定高度 */
    }
  }
  window.__fitToast = fitToast;

  /* 滑杆：档位 → 视觉（填充宽度 / 滑块位置 / 档位名） */
  function fsParts(kind) {
    var size = kind === 'size';
    return {
      fill: document.getElementById(size ? 'fsSizeFill' : 'fsLineFill'),
      knob: document.getElementById(size ? 'fsSizeKnob' : 'fsLineKnob'),
      level: document.getElementById(size ? 'fsSizeLevel' : 'fsLineLevel'),
      track: document.getElementById(size ? 'fsSizeTrack' : 'fsLineTrack'),
      names: size ? FS_SIZE_NAMES : FS_LINE_NAMES
    };
  }
  function fsRender(kind) {
    var p = fsParts(kind);
    if (!p.track) { return; }
    var lv = fsLv(kind === 'size' ? indivCfg.fontSize : indivCfg.lineGap);
    var ratio = (lv - 1) / 4; /* 5 档等分：0 / 25% / 50% / 75% / 100% */
    p.fill.style.width = (ratio * 100) + '%';
    p.knob.style.left = (ratio * 100) + '%';
    p.level.textContent = p.names[lv - 1];
  }
  function fsSet(kind, lv) {
    lv = fsLv(lv);
    if (kind === 'size') { indivCfg.fontSize = lv; } else { indivCfg.lineGap = lv; }
    saveIndivCfg();
    applyFontSettings(); /* 作业展示 / 考试两处由 CSS 变量即时生效 */
    fsRender(kind);
    /* 第三处（弹窗）需要重算高度：预览弹窗与真实弹窗同步处理 */
    fitToast(document.getElementById('fsToast'), document.getElementById('fsToastTitle'), document.getElementById('fsToastBody'));
  }
  function fsBind(kind) {
    var p = fsParts(kind);
    if (!p.track) { return; }
    var drag = false;
    function at(x) { /* 指针横坐标 → 吸附到最近的档位（4 段等分） */
      var r = p.track.getBoundingClientRect();
      var t = r.width ? (x - r.left) / r.width : 0;
      fsSet(kind, Math.round(Math.max(0, Math.min(1, t)) * 4) + 1);
    }
    p.track.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      drag = true;
      if (p.track.setPointerCapture) { try { p.track.setPointerCapture(e.pointerId); } catch (err) {} }
      at(e.clientX);
    });
    p.track.addEventListener('pointermove', function (e) { if (drag) { at(e.clientX); } });
    p.track.addEventListener('pointerup', function () { drag = false; });
    p.track.addEventListener('pointercancel', function () { drag = false; });
    p.track.addEventListener('lostpointercapture', function () { drag = false; });
    fsRender(kind);
  }
  window.__syncFontUI = function () { /* 进入字体界面时：按缓存渲染两个滑杆，并量一次预览弹窗高度 */
    fsRender('size');
    fsRender('line');
    fitToast(document.getElementById('fsToast'), document.getElementById('fsToastTitle'), document.getElementById('fsToastBody'));
  };

  fsBind('size');
  fsBind('line');
  applyFontSettings(); /* 启动即应用缓存中的字号/行距 */

  /* ---- 数据子页：导出 / 导入 / 重置 ----
   * 范围 = 全部 badian.* localStorage（背景/午睡/个性化/重要日/考试缓存等）
   *        + IndexedDB('badianNap'/files) 中链接的音乐与背景图片（内嵌为 dataURL）。
   * 导入/重置均有警告弹窗二次确认，完成后刷新页面使配置整体生效。
   */
  (function () {
    var IDB_FILES = ['napLinkEnd', 'bgLink']; /* IndexedDB 中保存的链接文件键 */

    function blobToDataURL(blob) {
      return new Promise(function (res, rej) {
        var fr = new FileReader();
        fr.onload = function () { res(fr.result); };
        fr.onerror = function () { rej(fr.error); };
        fr.readAsDataURL(blob);
      });
    }
    function dataURLtoBlob(u) {
      var p = u.split(','), m = (p[0].match(/data:([^;]+)/) || [])[1] || '';
      var bin = atob(p[1]), arr = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) { arr[i] = bin.charCodeAt(i); }
      return new Blob([arr], { type: m });
    }
    function idbClear() {
      return idbOpen().then(function (db) {
        return new Promise(function (res, rej) {
          var tx = db.transaction('files', 'readwrite');
          tx.objectStore('files').clear();
          tx.oncomplete = function () { res(); };
          tx.onerror = function () { rej(tx.error); };
        });
      });
    }

    /* 警告弹窗：动态标题/正文/按钮文字，确定后回调 */
    var dcOv = document.getElementById('dataConfirm');
    var dcOkBtn = document.getElementById('dcOk');
    var dcTimer = 0;
    function confirmData(title, text, okText, cb) {
      document.getElementById('dcTitle').textContent = title;
      document.getElementById('dcText').textContent = text;
      dcOkBtn.childNodes[dcOkBtn.childNodes.length - 1].textContent = okText || '确定';
      dcOv.hidden = false;
      requestAnimationFrame(function () { dcOv.classList.add('show'); });
      setTimeout(function () { dcOv.classList.add('show'); }, 60);
      dcOkBtn.onclick = function () { closeDC(); cb(); };
    }
    function closeDC() {
      if (dcOv.hidden) { return; }
      dcOv.classList.remove('show');
      clearTimeout(dcTimer);
      dcTimer = setTimeout(function () { dcOv.hidden = true; }, 260);
    }
    document.getElementById('dcCancel').addEventListener('click', closeDC);
    dcOv.addEventListener('click', function (e) { if (e.target === dcOv) { closeDC(); } });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !dcOv.hidden) { closeDC(); }
    });

    /* 导出 */
    document.getElementById('dataExportRow').addEventListener('click', function () {
      var ls = {};
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf('badian.') === 0) { ls[k] = localStorage.getItem(k); }
      }
      Promise.all(IDB_FILES.map(function (key) {
        return idbGetKey(key).then(function (b) { return b ? blobToDataURL(b) : null; });
      })).then(function (urls) {
        var files = {};
        IDB_FILES.forEach(function (key, i) { if (urls[i]) { files[key] = urls[i]; } });
        var out = { app: 'badian', type: 'config', ver: 1, resVer: RES_VERSION, time: new Date().toISOString(), ls: ls, files: files };
        var blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
        var a = document.createElement('a');
        var d = new Date();
        a.href = URL.createObjectURL(blob);
        a.download = 'badian-config-' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '.json';
        document.body.appendChild(a);
        a.click();
        setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 400);
        showToast('导出成功', '配置文件已开始下载');
      }, function () {
        showToast('导出失败', '链接文件数据读取失败，请重试');
      });
    });

    /* 导入：解析 .json → 警告确认 → 覆盖写入 → 刷新生效 */
    var fileInput = document.getElementById('dataImportFile');
    var pending = null;
    document.getElementById('dataImportRow').addEventListener('click', function () { fileInput.click(); });
    fileInput.addEventListener('change', function () {
      var f = fileInput.files && fileInput.files[0];
      fileInput.value = ''; /* 允许重复选择同一文件 */
      if (!f) { return; }
      var fr = new FileReader();
      fr.onload = function () {
        var obj = null;
        try { obj = JSON.parse(fr.result); } catch (e) {}
        if (!obj || obj.app !== 'badian' || !obj.ls || typeof obj.ls !== 'object') {
          showToast('导入失败', '不是有效的八点启动器配置文件');
          return;
        }
        /* 作业缓存预检：解不明白（结构非法）直接报错，不带着脏数据继续 */
        var hwRaw = obj.ls[HW_KEY_V2];
        if (hwRaw != null) {
          var bad = false;
          try {
            var pack = JSON.parse(String(hwRaw));
            if (pack && typeof pack === 'object' && !Array.isArray(pack)) {
              Object.keys(pack).forEach(function (k) {
                var day = pack[k];
                if (day == null || typeof day === 'string') { return; }
                if (typeof day !== 'object' || Array.isArray(day)) { bad = true; return; }
                Object.keys(day).forEach(function (s) {
                  var v = day[s];
                  if (v == null || typeof v === 'string') { return; }
                  if (Array.isArray(v) && v.every(function (el) {
                    return typeof el === 'string' || hwValidEntry(el);
                  })) { return; }
                  bad = true;
                });
              });
            } else if (pack != null) { bad = true; }
          } catch (e) { bad = true; }
          if (bad) { showToast('导入失败', '配置文件里的作业数据无法解码'); return; }
        }
        pending = obj;
        confirmData('导入配置', resVerWarnText(obj.resVer) +
          '导入将覆盖当前全部个性化数据（背景、午睡、重要日等），且无法撤销。确定继续吗？', '导入', doImport);
      };
      fr.readAsText(f);
    });
    function doImport() {
      if (!pending) { return; }
      var obj = pending; pending = null;
      try {
        var keys = [];
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (k && k.indexOf('badian.') === 0) { keys.push(k); }
        }
        keys.forEach(function (k) { localStorage.removeItem(k); });
        Object.keys(obj.ls).forEach(function (k) { localStorage.setItem(k, String(obj.ls[k])); });
      } catch (e) { showToast('导入失败', '配置写入失败'); return; }
      idbClear().catch(function () {}).then(function () {
        var jobs = (obj.files ? IDB_FILES.filter(function (k) { return obj.files[k]; }) : [])
          .map(function (k) {
            try { return idbPutKey(k, dataURLtoBlob(obj.files[k])); }
            catch (e) { return Promise.resolve(); }
          });
        return Promise.all(jobs);
      }).catch(function () {}).then(function () {
        location.reload(); /* 整体重新加载，让全部配置一致生效 */
      });
    }

    /* 重置：警告确认 → 删除全部 badian.* 缓存与 IndexedDB 文件 → 刷新 */
    document.getElementById('dataResetRow').addEventListener('click', function () {
      confirmData('重置所有', '将删除全部缓存数据（背景、午睡、重要日等所有个性化内容），且无法恢复。确定继续吗？', '重置', function () {
        var keys = [];
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (k && k.indexOf('badian.') === 0) { keys.push(k); }
        }
        keys.forEach(function (k) { try { localStorage.removeItem(k); } catch (e) {} });
        idbClear().catch(function () {}).then(function () { location.reload(); });
      });
    });
  })();

  /* ---- 普通提示生命周期编辑弹窗（1~15 整秒，默认 5 秒） ---- */
  function defaultToastLife() {
    return (indivCfg.toastLife >= 1 && indivCfg.toastLife <= 15) ? indivCfg.toastLife : 5;
  }
  (function () {
    var ov = document.getElementById('toastLifeOverlay');
    var valEl = document.getElementById('tLifeVal');
    var temp = 5;
    function open() {
      if (!indivOpen) { return; } /* 只能从个性化窗口进入 */
      temp = defaultToastLife();
      valEl.textContent = temp;
      ov.hidden = false;
      requestAnimationFrame(function () { ov.classList.add('show'); });
    }
    function close() {
      if (ov.hidden) { return; }
      ov.classList.remove('show');
      setTimeout(function () { ov.hidden = true; }, 280);
    }
    window.__closeToastLife = close;
    function step(d) {
      temp = Math.min(15, Math.max(1, temp + d)); /* 1~15 整秒 */
      valEl.textContent = temp;
    }
    document.getElementById('toastLifeBtn').addEventListener('click', open);
    document.getElementById('tLifeMinus').addEventListener('click', function () { step(-1); });
    document.getElementById('tLifePlus').addEventListener('click', function () { step(1); });
    document.getElementById('tLifeCancel').addEventListener('click', close);
    document.getElementById('tLifeOk').addEventListener('click', function () {
      indivCfg.toastLife = temp;
      saveIndivCfg();
      refreshIndivUI();
      close();
      showSnack('已保存，普通提示生命周期已更新');
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !ov.hidden) { close(); }
    });
  })();

  /* ---- 重要日自动轮播时间编辑弹窗（2~60 整秒，默认 5 秒，存个性化缓存） ---- */
  (function () {
    var ov = document.getElementById('impAutoOverlay');
    var valEl = document.getElementById('impAutoNew');
    var temp = 5;
    function open() {
      if (!impOpen) { return; } /* 只能从重要日编辑器进入 */
      temp = (indivCfg.impAuto >= 2 && indivCfg.impAuto <= 60) ? indivCfg.impAuto : 5;
      valEl.textContent = temp;
      ov.hidden = false;
      requestAnimationFrame(function () { ov.classList.add('show'); });
      setTimeout(function () { ov.classList.add('show'); }, 60);
    }
    function close() {
      if (ov.hidden) { return; }
      ov.classList.remove('show');
      setTimeout(function () { ov.hidden = true; }, 280);
    }
    function step(d) {
      temp = Math.min(60, Math.max(2, temp + d)); /* 2~60 整秒 */
      valEl.textContent = temp;
    }
    document.getElementById('impAutoBtn').addEventListener('click', open);
    document.getElementById('impAutoMinus').addEventListener('click', function () { step(-1); });
    document.getElementById('impAutoPlus').addEventListener('click', function () { step(1); });
    document.getElementById('impAutoCancel').addEventListener('click', close);
    document.getElementById('impAutoOk').addEventListener('click', function () {
      indivCfg.impAuto = temp;
      saveIndivCfg();
      refreshIndivUI();
      if (window.__impAutoRestart) { window.__impAutoRestart(); } /* 立即按新间隔重启轮播 */
      close();
      showSnack('已保存，自动轮播间隔已更新为 ' + temp + ' 秒');
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !ov.hidden) { close(); }
    });
  })();

  /* ---- 画报背景：四时壁纸（默认，随北京日出日落自动变化）
     / 跟随电脑壁纸（主进程读 Windows 桌面壁纸 dataURL）
     / 导入壁纸（暂隐藏，后续扩展）
     模式与元数据存 localStorage；打开设置时校正选中态并应用 ---- */
  (function () {
    var BG_CFG_KEY = 'badian.bgCfg.v1';
    var BG_META_KEY = 'badian.bgLinkMeta.v1';
    var bgMode = 'default';
    var bgMeta = null;
    try {
      var o = JSON.parse(localStorage.getItem(BG_CFG_KEY) || 'null');
      if (o && (o.mode === 'link' || o.mode === 'system')) { bgMode = o.mode; }
    } catch (e) {}
    try { bgMeta = JSON.parse(localStorage.getItem(BG_META_KEY) || 'null'); } catch (e) {}

    var defRow   = document.getElementById('bgDefaultRow');
    var linkRow  = document.getElementById('bgLinkRow');
    var sysRow   = document.getElementById('bgSysRow');
    var sysPrev  = document.getElementById('bgSysPreview');
    var linkName = document.getElementById('bgLinkName');
    var fileInput = document.getElementById('bgLinkFile');

    function saveCfg() {
      try { localStorage.setItem(BG_CFG_KEY, JSON.stringify({ mode: bgMode })); } catch (e) {}
      try { localStorage.setItem(BG_META_KEY, JSON.stringify(bgMeta)); } catch (e) {}
    }

    /* 卡片选中态：根据 bgMode 点亮对应卡片 */
    function refreshBgUI() {
      defRow.classList.toggle('on', bgMode === 'default');
      linkRow.classList.toggle('on', bgMode === 'link');
      sysRow.classList.toggle('on', bgMode === 'system');
      if (linkName && bgMeta && bgMeta.name) {
        linkName.firstChild.textContent = bgMeta.name;
      }
    }

    /* 加载系统壁纸到「跟随电脑壁纸」卡片的预览区，同时可选地应用为主背景 */
    function loadSystemPreview(applyAfter) {
      if (!window.electronAPI || !electronAPI.getWallpaper) { return Promise.resolve(null); }
      return electronAPI.getWallpaper().then(function (r) {
        if (r && r.dataUrl) {
          if (sysPrev) {
            sysPrev.innerHTML = '';
            var img = document.createElement('img');
            img.src = r.dataUrl;
            img.alt = '系统壁纸';
            sysPrev.appendChild(img);
          }
          if (applyAfter && window.__bgApply) { window.__bgApply(r.dataUrl); }
          return r.dataUrl;
        }
        return null;
      }, function () { return null; });
    }

    /* 初始化：读取系统壁纸展示到卡片预览；若上次选的是 system，同时应用到主背景 */
    loadSystemPreview(bgMode === 'system');
    if (bgMode === 'link') {
      idbGetKey('bgLink').then(function (blob) {
        if (blob && window.__bgApply) {
          var url = URL.createObjectURL(blob);
          window.__bgApply(url);
        } else {
          /* link 数据丢了，回落 default */
          bgMode = 'default'; saveCfg(); refreshBgUI();
        }
      });
    }

    /* 点击「四时壁纸」：切回默认 */
    defRow.addEventListener('click', function () {
      if (bgMode === 'default') { return; }
      bgMode = 'default';
      saveCfg();
      refreshBgUI();
      if (window.__bgReset) { window.__bgReset(); }
      showSnack('已切换为四时壁纸');
    });

    /* 点击「跟随电脑壁纸」：读取并应用 */
    sysRow.addEventListener('click', function () {
      if (!window.electronAPI || !electronAPI.getWallpaper) {
        showToast('暂不可用', '非桌面环境无法读取壁纸'); return;
      }
      electronAPI.getWallpaper().then(function (r) {
        if (r && r.dataUrl) {
          bgMode = 'system';
          saveCfg();
          refreshBgUI();
          /* 更新预览 */
          if (sysPrev) {
            sysPrev.innerHTML = '';
            var img = document.createElement('img');
            img.src = r.dataUrl;
            img.alt = '系统壁纸';
            sysPrev.appendChild(img);
          }
          if (window.__bgApply) { window.__bgApply(r.dataUrl); }
          showSnack('已切换为跟随电脑壁纸');
        } else {
          showToast('读取不到壁纸', '纯色或 Windows 聚焦壁纸暂不支持');
        }
      }, function () { showToast('读取壁纸失败', '请重试'); });
    });

    /* 导入壁纸（暂隐藏，逻辑先留着） */
    linkRow.addEventListener('click', function () { fileInput.click(); });
    fileInput.addEventListener('change', function () {
      var f = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (!f) { return; }
      if (f.size > 20 * 1024 * 1024) { showToast('文件过大', '背景图片不能超过 20MB'); return; }
      var url = URL.createObjectURL(f);
      var probe = new Image();
      var done = false;
      function fail(msg) {
        if (done) { return; }
        done = true;
        URL.revokeObjectURL(url);
        showToast('无法使用该图片', msg);
      }
      probe.onload = function () {
        if (done) { return; }
        done = true;
        var w = probe.naturalWidth, h = probe.naturalHeight;
        if (w < 1280 || h < 720) { fail('图片分辨率不能低于 1280×720（推荐 3840×2160）'); return; }
        idbPutKey('bgLink', f).then(function () {
          bgMeta = { name: f.name, w: w, h: h };
          bgMode = 'link';
          saveCfg();
          refreshBgUI();
          if (window.__bgApply) { window.__bgApply(url); }
          showSnack('背景已更换，' + f.name + '（' + w + '×' + h + '）');
        }, function () {
          showToast('保存失败', '图片数据无法保存，请重试');
        });
      };
      probe.onerror = function () { fail('仅支持 JPG / PNG 格式图片'); };
      probe.src = url;
    });

    /* 每次打开「画报背景」子页时，重新抓一次系统壁纸（用户可能中途换了桌面壁纸） */
    var _bgSub = document.getElementById('subBg');
    if (_bgSub) {
      var _bgMo = new MutationObserver(function () {
        if (!_bgSub.hidden) {
          loadSystemPreview(false);
          if (bgMode === 'link') {
            idbGetKey('bgLink').then(function (blob) {
              if (!blob && bgMode === 'link') { bgMode = 'default'; saveCfg(); refreshBgUI(); }
            });
          }
        }
      });
      _bgMo.observe(_bgSub, { attributes: true, attributeFilter: ['hidden'] });
    }

    refreshBgUI();
  })();

  /* ---- 关屏：先全屏，界面渐黑至全黑，点击任意位置唤醒回主界面 ---- */
  var offWrap = document.getElementById('offWrap');
  function openOff() {
    if (!aboutOpen) { return; } /* 只能从菜单进入 */
    /* 收起所有层：唤醒后直接落在主界面 */
    if (napOpen) { closeNap(); }
    if (planOpen) { closePlan(); }
    if (sdOpen) { closeSd(); }
    if (indivOpen) { closeIndiv(); }
    if (moreOpen) { closeMore(); }
    closeAbout();
    try {
      var p = document.documentElement.requestFullscreen();
      if (p && p.catch) { p.catch(function () {}); } /* 全屏失败不阻断关屏 */
    } catch (e) {}
    offWrap.hidden = false;
    requestAnimationFrame(function () { offWrap.classList.add('show'); });
    setTimeout(function () { offWrap.classList.add('show'); }, 60);
  }
  function closeOff() {
    if (offWrap.hidden || !offWrap.classList.contains('show')) { return; }
    offWrap.classList.remove('show');
    setTimeout(function () { offWrap.hidden = true; }, 1500);
  }
  offWrap.addEventListener('click', closeOff);
  document.getElementById('appOff').addEventListener('click', openOff);

  /* 主界面禁用浏览器原生右键菜单（按钮上的自定义右键功能不受影响） */
  document.addEventListener('contextmenu', function (e) { e.preventDefault(); }, true);

  /* ---- 锁定：锁屏后只留左右关闭；2 秒内 3 次空格或 3 次右键（除关闭按钮）解锁 ---- */
  var lock = { on: false, keys: [], ctx: [] };
  function doLock() {
    if (!aboutOpen || lock.on) { return; } /* 只能从菜单进入 */
    /* 先回主界面再上锁 */
    if (napOpen) { closeNap(); }
    if (planOpen) { closePlan(); }
    if (sdOpen) { closeSd(); }
    if (indivOpen) { closeIndiv(); }
    if (moreOpen) { closeMore(); }
    closeAbout();
    lock.on = true;
    lock.keys = [];
    lock.ctx = [];
    document.body.classList.add('locked');
    showSnack('屏幕已锁定');
    /* 通知主进程进入锁定态：强制置顶/拦截关闭最小化/禁用托盘退出 */
    var api = window.electronAPI;
    if (api && api.lockState) { api.lockState(true); }
  }
  function doUnlock() {
    lock.on = false;
    lock.keys = [];
    lock.ctx = [];
    document.body.classList.remove('locked');
    showSnack('屏幕已解锁');
    /* 通知主进程解锁：恢复正常置顶/托盘菜单 */
    var api = window.electronAPI;
    if (api && api.lockState) { api.lockState(false); }
  }
  /* capture 阶段抢先处理：锁定时空格不再触发其他快捷键 */
  document.addEventListener('keydown', function (e) {
    if (!lock.on || e.code !== 'Space') { return; }
    e.preventDefault();
    e.stopPropagation();
    var now = Date.now();
    lock.keys = lock.keys.filter(function (t) { return now - t < 2000; });
    lock.keys.push(now);
    if (lock.keys.length >= 3) { doUnlock(); }
  }, true);
  document.addEventListener('contextmenu', function (e) {
    if (!lock.on) { return; }
    if (e.target.closest && e.target.closest('.exit-btn')) { return; } /* 关闭按钮不受锁定影响 */
    e.preventDefault();
    e.stopPropagation();
    var now = Date.now();
    lock.ctx = lock.ctx.filter(function (t) { return now - t < 2000; });
    lock.ctx.push(now);
    if (lock.ctx.length >= 3) { doUnlock(); }
  }, true);
  document.getElementById('appLock').addEventListener('click', doLock);

  /* 锁定态全局拦截快捷键（在 capture 阶段抢先处理，阻止任何快捷键触发）
     主进程 before-input-event 是第二道防线，这里更早更彻底 */
  document.addEventListener('keydown', function (e) {
    if (!lock.on) { return; }
    var k = String(e.key || '').toLowerCase();
    var altF4 = e.altKey && k === 'f4';
    var altTab = e.altKey && e.code === 'Tab';
    var winKey = e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
    var winD = e.metaKey && k === 'd';
    var winM = e.metaKey && k === 'm';
    var winL = e.metaKey && k === 'l';
    var esc = k === 'escape';
    if (altF4 || altTab || winKey || winD || winM || winL || esc) {
      e.preventDefault();
      e.stopPropagation();
    }
    /* Ctrl+Alt+Delete / Ctrl+Shift+Esc 是 Windows 系统级保留键，JS 层面无法拦截 → 放行
       也是用户明确要求的应急逃生通道 */
  }, true);

  /* ---- 响度计：菜单隐藏，应用图标从原位放大展开成与菜单同大的容器 ---- */
  var dbWrap = document.getElementById('dbWrap');
  var dbOpen = false;
  function openDb() {
    if (dbOpen || !aboutOpen) { return; } /* 只能从菜单进入 */
    dbOpen = true;
    syncSheetMode();
    dbWrap.hidden = false;
    document.getElementById('dbShade').hidden = false;
    requestAnimationFrame(function () {
      document.getElementById('dbShade').classList.add('show');
    });
    /* transform-origin 对准菜单里应用图标的中心：从图标原位放大展开。
       注意容器用 offsetLeft/Top/Width/Height（布局值，不受自身 scale 影响，
       getBoundingClientRect 会返回缩放后的视觉盒导致起点漂移、动画不稳定） */
    var r = document.querySelector('#appDb .app-ico').getBoundingClientRect();
    var wX = dbWrap.offsetLeft, wY = dbWrap.offsetTop;
    var wW = dbWrap.offsetWidth, wH = dbWrap.offsetHeight;
    dbWrap.style.transformOrigin =
      ((r.left + r.width / 2 - wX) / wW * 100).toFixed(1) + '% ' +
      ((r.top + r.height / 2 - wY) / wH * 100).toFixed(1) + '%';
    closeAbout(); /* 菜单隐藏，展开动画同时进行 */
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { dbWrap.classList.add('show'); });
    });
    dbStart(); /* 进入即请求麦克风并开始监测 */
  }
  function closeDb() {
    if (!dbOpen) { return; }
    dbOpen = false;
    syncSheetMode();
    dbStop(); /* 退出立即释放麦克风 */
    document.getElementById('dbShade').classList.remove('show');
    setTimeout(function () { document.getElementById('dbShade').hidden = true; }, 400);
    dbWrap.classList.remove('show');
    setTimeout(function () { dbWrap.hidden = true; }, 520);
  }
  document.getElementById('appDb').addEventListener('click', openDb);
  document.getElementById('dbX').addEventListener('click', closeDb);

  /* ---- 响度计：麦克风实时音量 + 半圆指针表盘 ----
     仅本地实时分析：不录音、不上传、不缓存；退出立即停轨释放设备。
     显示 dBFS 相对电平（预留 dbOffset 校准字段，dB SPL = dBFS + offset） */
  var DB_MIN = -50, DB_MAX = 0;               /* 表盘量程 dBFS */
  var DB_OFFSET = 0;                          /* 校准偏移（本期 0，后续可开放输入） */
  var ZONES = [                               /* 色带分区（降饱和，阈值可现场试听微调） */
    { to: -40, color: '#3D9E75', label: '安静',   cls: 's-quiet' },
    { to: -28, color: '#C9A227', label: '正常',   cls: 's-norm'  },
    { to: -18, color: '#D9822B', label: '偏吵',   cls: 's-loud'  },
    { to: 0,   color: '#D64541', label: '太吵了', cls: 's-noisy' }
  ];
  var CX = 150, CY = 160, R_ARC = 128, R_TICK = 118; /* 半圆中心与半径 */
  var dbAudio = { stream: null, ctx: null, analyser: null, buf: null, raf: 0, disp: DB_MIN, lastCls: '', gen: 0 };
  var dbNeedle = null, dbValEl = null, dbStateEl = null;

  /* 角度→坐标：-90°（左）~ +90°（右），0° 正上 */
  function dbXY(r, deg) {
    var a = deg * Math.PI / 180;
    return [CX + r * Math.sin(a), CY - r * Math.cos(a)];
  }
  function dbAngle(v) {
    var t = (v - DB_MIN) / (DB_MAX - DB_MIN);
    t = Math.max(0, Math.min(1, t));
    return -90 + t * 180;
  }
  function dbArcPath(r, v1, v2) {
    var p1 = dbXY(r, dbAngle(v1)), p2 = dbXY(r, dbAngle(v2));
    return 'M ' + p1[0].toFixed(1) + ' ' + p1[1].toFixed(1) +
           ' A ' + r + ' ' + r + ' 0 0 1 ' + p2[0].toFixed(1) + ' ' + p2[1].toFixed(1);
  }
  /* 一次性生成表盘：色带弧 + 刻度 + 数字 + 指针 + 轴帽 */
  (function buildDbMeter() {
    var NS = 'http://www.w3.org/2000/svg';
    var svg = document.getElementById('dbSvg');
    var from = DB_MIN;
    ZONES.forEach(function (z) {   /* 外圈四段色带 */
      var arc = document.createElementNS(NS, 'path');
      arc.setAttribute('d', dbArcPath(R_ARC, from, z.to));
      arc.setAttribute('stroke', z.color);
      arc.setAttribute('stroke-width', '9');
      arc.setAttribute('fill', 'none');
      arc.setAttribute('stroke-linecap', 'butt');
      arc.setAttribute('opacity', '0.95');
      svg.appendChild(arc);
      from = z.to;
    });
    for (var v = DB_MIN; v <= DB_MAX; v += 5) {  /* 刻度 */
      var major = (v % 10 === 0);
      var a = dbAngle(v);
      var p1 = dbXY(R_TICK, a), p2 = dbXY(R_TICK - (major ? 12 : 6), a);
      var tick = document.createElementNS(NS, 'line');
      tick.setAttribute('x1', p1[0].toFixed(1)); tick.setAttribute('y1', p1[1].toFixed(1));
      tick.setAttribute('x2', p2[0].toFixed(1)); tick.setAttribute('y2', p2[1].toFixed(1));
      tick.setAttribute('stroke', 'currentColor');
      tick.setAttribute('stroke-width', major ? '2.4' : '1.2');
      tick.setAttribute('opacity', major ? '0.85' : '0.45');
      svg.appendChild(tick);
      if (major) {  /* 数字标注 */
        var pt = dbXY(R_TICK - 24, a);
        var txt = document.createElementNS(NS, 'text');
        txt.setAttribute('x', pt[0].toFixed(1)); txt.setAttribute('y', (pt[1] + 4).toFixed(1));
        txt.setAttribute('text-anchor', 'middle');
        txt.setAttribute('font-size', '11');
        txt.setAttribute('font-weight', '700');
        txt.setAttribute('fill', 'currentColor');
        txt.setAttribute('opacity', '0.75');
        txt.textContent = String(v);
        svg.appendChild(txt);
      }
    }
    dbNeedle = document.createElementNS(NS, 'line');  /* 指针 */
    dbNeedle.setAttribute('x1', CX); dbNeedle.setAttribute('y1', CY);
    dbNeedle.setAttribute('x2', CX); dbNeedle.setAttribute('y2', CY - (R_TICK - 16));
    dbNeedle.setAttribute('stroke', '#F5F7FA');
    dbNeedle.setAttribute('stroke-width', '3.4');
    dbNeedle.setAttribute('stroke-linecap', 'round');
    dbNeedle.setAttribute('transform', 'rotate(-90 ' + CX + ' ' + CY + ')');
    dbNeedle.style.transition = 'transform 0.08s linear'; /* 细微平滑，rAF 主驱动 */
    svg.appendChild(dbNeedle);
    var hub = document.createElementNS(NS, 'circle'); /* 轴帽 */
    hub.setAttribute('cx', CX); hub.setAttribute('cy', CY);
    hub.setAttribute('r', '7');
    hub.setAttribute('fill', 'currentColor');
    svg.appendChild(hub);
    dbValEl = document.getElementById('dbVal');
    dbStateEl = document.getElementById('dbState');
  })();

  /* 界面状态机：loading / denied / unavailable / running */
  function dbUi(state) {
    var meter = document.getElementById('dbMeter');
    var msg = document.getElementById('dbMsg');
    var t = document.getElementById('dbMsgT');
    var b = document.getElementById('dbMsgB');
    var retry = document.getElementById('dbRetry');
    meter.hidden = state !== 'running';
    msg.hidden = state === 'running';
    retry.hidden = state === 'loading';
    if (state === 'loading') { t.textContent = '正在请求麦克风权限…'; b.textContent = '用于实时测量教室音量，不会录音、不会上传'; }
    if (state === 'denied') { t.textContent = '麦克风权限被拒绝'; b.textContent = '请点击浏览器地址栏左侧的权限图标，允许麦克风后重试'; }
    if (state === 'unavailable') { t.textContent = '未检测到麦克风'; b.textContent = '请连接麦克风设备后重试'; }
  }
  function dbStart() {
    if (dbAudio.stream) { return; } /* 已在运行，避免重复请求导致状态乱序 */
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { dbUi('unavailable'); return; }
    dbUi('loading');
    var g = ++dbAudio.gen; /* 请求代际：只有最新一次请求的结果才生效 */
    navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
    }).then(function (stream) {
      if (g !== dbAudio.gen) { /* 过期请求：直接丢弃，防旧回调覆盖新状态 */
        stream.getTracks().forEach(function (t) { t.stop(); });
        return;
      }
      var AC = window.AudioContext || window.webkitAudioContext;
      dbAudio.stream = stream;
      dbAudio.ctx = new AC();
      var src = dbAudio.ctx.createMediaStreamSource(stream);
      dbAudio.analyser = dbAudio.ctx.createAnalyser();
      dbAudio.analyser.fftSize = 2048;
      src.connect(dbAudio.analyser);
      dbAudio.buf = new Float32Array(dbAudio.analyser.fftSize);
      dbAudio.disp = DB_MIN;
      dbUi('running');
      dbLoop();
    }).catch(function (e) {
      if (g !== dbAudio.gen) { return; }
      dbUi(e && e.name === 'NotFoundError' ? 'unavailable' : 'denied');
    });
  }
  function dbStop() {
    dbAudio.gen++; /* 使所有在途请求过期 */
    if (dbAudio.raf) { cancelAnimationFrame(dbAudio.raf); dbAudio.raf = 0; }
    if (dbAudio.stream) {
      dbAudio.stream.getTracks().forEach(function (t) { t.stop(); });
      dbAudio.stream = null;
    }
    if (dbAudio.ctx) { try { dbAudio.ctx.close(); } catch (e) {} dbAudio.ctx = null; }
    dbAudio.analyser = null;
    dbAudio.disp = DB_MIN;
  }
  function dbLoop() {
    dbAudio.raf = requestAnimationFrame(dbLoop);
    if (!dbAudio.analyser) { return; }
    dbAudio.analyser.getFloatTimeDomainData(dbAudio.buf);
    var sum = 0;
    for (var i = 0; i < dbAudio.buf.length; i++) { sum += dbAudio.buf[i] * dbAudio.buf[i]; }
    var rms = Math.sqrt(sum / dbAudio.buf.length);
    var db = rms > 0.00001 ? 20 * Math.log10(rms) + DB_OFFSET : DB_MIN - 10;
    if (db < DB_MIN) { db = DB_MIN; }
    /* 非对称阻尼：起音快（35%/帧），回落慢（12%/帧），指针平滑不抖 */
    dbAudio.disp += (db - dbAudio.disp) * (db > dbAudio.disp ? 0.35 : 0.12);
    var v = dbAudio.disp;
    dbNeedle.setAttribute('transform', 'rotate(' + dbAngle(v).toFixed(1) + ' ' + CX + ' ' + CY + ')');
    dbValEl.textContent = String(Math.round(v));
    var zone = ZONES[ZONES.length - 1];
    for (var z = 0; z < ZONES.length; z++) { if (v < ZONES[z].to) { zone = ZONES[z]; break; } }
    if (zone.cls !== dbAudio.lastCls) {
      dbStateEl.className = 'db-state ' + zone.cls;
      dbStateEl.textContent = zone.label;
      dbAudio.lastCls = zone.cls;
    }
  }
  /* 切后台自动暂停采集，切回恢复（页面隐藏时浏览器会挂起音频轨） */
  document.addEventListener('visibilitychange', function () {
    if (!dbOpen) { return; }
    if (document.hidden) {
      if (dbAudio.raf) { cancelAnimationFrame(dbAudio.raf); dbAudio.raf = 0; }
      if (dbAudio.ctx && dbAudio.ctx.state === 'running') { dbAudio.ctx.suspend(); }
    } else if (dbAudio.ctx && dbAudio.stream) {
      dbAudio.ctx.resume();
      if (!dbAudio.raf) { dbLoop(); }
    } else if (!dbAudio.stream) {
      dbStart(); /* 后台期间被浏览器停轨则重新请求 */
    }
  });
  document.getElementById('dbRetry').addEventListener('click', dbStart);

  /* ---- 午睡设置（localStorage 缓存保存用户配置，关机重启不丢） ---- */
  var NAP_KEY = 'badian.nap.v1';
  var NAP_MSG_START_PRESET = '到此停一停，好好睡一小会儿(｡･ω･｡)';
  var NAP_MSG_END_PRESET = '身体充上电了，轻轻松松往下走就好(*´∀`*)';
  /* 铃声清单：开始用 aud 下的提示音，结束用媒体库里的音频/视频。
     结束铃声存的是媒体库条目 id（localStorage 不放大文件，二进制在 IndexedDB） */
  var NAP_RING_START = [
    { v: '', name: '无' },
    { v: 'aud/Alarm02.wav', name: 'Alarm02' },
    { v: 'aud/Alarm05.wav', name: 'Alarm05' }
  ];

  function idbOpen() {
    return new Promise(function (res, rej) {
      var rq = indexedDB.open('badianNap', 1);
      rq.onupgradeneeded = function () { rq.result.createObjectStore('files'); };
      rq.onsuccess = function () { res(rq.result); };
      rq.onerror = function () { rej(rq.error); };
    });
  }
  function idbPutKey(key, blob) {
    return idbOpen().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction('files', 'readwrite');
        tx.objectStore('files').put(blob, key);
        tx.oncomplete = function () { res(); };
        tx.onerror = function () { rej(tx.error); };
      });
    });
  }
  function idbGetKey(key) {
    return idbOpen().then(function (db) {
      return new Promise(function (res, rej) {
        var tx = db.transaction('files', 'readonly');
        var rq = tx.objectStore('files').get(key);
        rq.onsuccess = function () { res(rq.result || null); };
        rq.onerror = function () { rej(rq.error); };
      });
    });
  }

  function loadNapCfg() {
    var def = {
      enabled: false,
      start: '12:15', end: '12:45',
      msgStart: '', msgEnd: '',
      lifeStart: 15,
      ringStart: '', ringEnd: '', ringVol: 80
    };
    try {
      var raw = localStorage.getItem(NAP_KEY);
      if (!raw) { return def; }
      var o = JSON.parse(raw);
      function life(v, d) {
        v = parseInt(v, 10);
        return (v >= 5 && v <= 30) ? v : d;
      }
      function inList(v, list) {
        if (v === undefined || v === null) { return null; }
        for (var i = 0; i < list.length; i++) { if (list[i].v === v) { return v; } }
        return null;
      }
      return {
        enabled: !!o.enabled,
        start: /^\d{1,2}:\d{2}$/.test(o.start || '') ? o.start : def.start,
        end:   /^\d{1,2}:\d{2}$/.test(o.end || '') ? o.end : def.end,
        msgStart: typeof o.msgStart === 'string' ? o.msgStart : def.msgStart,
        msgEnd:   typeof o.msgEnd === 'string' ? o.msgEnd : def.msgEnd,
        lifeStart: life(o.lifeStart, def.lifeStart),
        ringStart: inList(o.ringStart, NAP_RING_START) !== null ? o.ringStart : def.ringStart,
        ringEnd: typeof o.ringEnd === 'string' ? o.ringEnd : def.ringEnd,
        ringVol: (function (v) { v = parseInt(v, 10); return (v >= 20 && v <= 100) ? v : def.ringVol; })(o.ringVol)
      };
    } catch (e) { return def; }
  }
  var napCfg = loadNapCfg();
  function saveNapCfg() {
    try { localStorage.setItem(NAP_KEY, JSON.stringify(napCfg)); } catch (e) {}
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function refreshNapUI() {
    /* 媒体库就绪后：结束铃声指向的条目若已被删除，自动回退为「无」 */
    if (window.__lmMediaCacheReady && napCfg.ringEnd) {
      var okEnd = (window.__lmMediaCache || []).some(function (it) { return it.id === napCfg.ringEnd; });
      if (!okEnd) { napCfg.ringEnd = ''; saveNapCfg(); }
    }
    document.getElementById('napStartText').textContent = napCfg.start;
    document.getElementById('napEndText').textContent = napCfg.end;
    var sw = document.getElementById('napEnable');
    sw.classList.toggle('on', napCfg.enabled);
    sw.setAttribute('aria-pressed', String(napCfg.enabled));
    /* 菜单“午睡”图标右上角状态圆点同步 */
    document.getElementById('napDot').classList.toggle('on', napCfg.enabled);
    /* 未启用唤醒时置灰其余设置项 */
    document.getElementById('napSheet').classList.toggle('nap-off', !napCfg.enabled);
    /* 生命周期按钮显示当前值（只管开始；结束按音乐时长） */
    document.querySelector('#napLifeBtn .rv').textContent = '开始 ' + napCfg.lifeStart + '秒';
    /* 提示铃声按钮显示当前选择摘要（媒体库条目显示名称；开始铃声去路径去扩展名） */
    function ringShort(v) {
      if (!v) { return '无'; }
      var cache = window.__lmMediaCache || [];
      for (var i = 0; i < cache.length; i++) {
        if (cache[i].id === v) {
          var it = cache[i];
          var nm = (it.name || '').replace(/\.[^.]+$/, '');
          return nm + (it.type === 'video' ? '（视频）' : '');
        }
      }
      var n = v.split('/').pop();
      var dot = n.lastIndexOf('.');
      return dot > 0 ? n.slice(0, dot) : n;
    }
    document.querySelector('#napRingBtn .rv').textContent =
      ringShort(napCfg.ringStart) + ' · ' + ringShort(napCfg.ringEnd);
  }
  window.__refreshNapUI = refreshNapUI;
  if (window.__lmEnsureCache) { window.__lmEnsureCache().catch(function () {}); }
  document.getElementById('napEnable').addEventListener('click', function () {
    napCfg.enabled = !napCfg.enabled;
    saveNapCfg();
    refreshNapUI();
  });
  refreshNapUI(); /* 初始同步缓存值 */

  /* ---- 午睡时间选择器：复用考试滚轮样式，弹窗居中（分钟列 1 分钟步长） ---- */
  (function () {
    var overlay = document.getElementById('napTpOverlay');
    var dlg = overlay.querySelector('.tp-dialog');
    var colsWrap = document.getElementById('nTpCols');
    var hourCol = document.getElementById('nTpHour');
    var minCol = document.getElementById('nTpMin');
    var segStart = document.getElementById('nTpSegStart');
    var segEnd = document.getElementById('nTpSegEnd');
    var segBtns = overlay.querySelectorAll('.tp-seg-btn');

    function parseHM(s) {
      var p = s.split(':');
      return [parseInt(p[0], 10), parseInt(p[1], 10)];
    }
    var temp = { start: parseHM(napCfg.start), end: parseHM(napCfg.end) };
    var who = 'start';
    var itemH = 52;
    var closing = false;
    var closeTimer = 0;

    function buildCol(col, count, step) {
      var html = '';
      for (var i = 0; i < count; i++) {
        html += '<div class="wp-item" data-i="' + i + '">' + pad2(i * step) + '</div>';
      }
      col.innerHTML = html;
      col._items = Array.prototype.slice.call(col.children);
      col._step = step;
    }
    buildCol(hourCol, 24, 1);
    buildCol(minCol, 60, 1); /* 分钟列 00-59 全量 1 分钟步长，支持 12:13 这类任意时刻 */

    function colIndex(col) {
      var i = Math.round(col.scrollTop / itemH);
      return Math.max(0, Math.min(col._items.length - 1, i));
    }
    function colVal(col) { return colIndex(col) * col._step; }
    function paintCol(col, sel) {
      var selIdx = sel / col._step;
      var items = col._items;
      for (var i = 0; i < items.length; i++) {
        var d = Math.abs(i - selIdx);
        items[i].classList.toggle('sel', i === selIdx);
        items[i].classList.toggle('near', d === 1);
      }
    }
    function paintAll() {
      paintCol(hourCol, temp[who][0]);
      paintCol(minCol, temp[who][1]);
    }
    function setCol(col, val, smooth) {
      col.scrollTo({ top: (val / col._step) * itemH, behavior: smooth ? 'smooth' : 'auto' });
    }
    function hmText(k) { return pad2(temp[k][0]) + ':' + pad2(temp[k][1]); }
    function refreshSeg() {
      segStart.textContent = hmText('start');
      segEnd.textContent = hmText('end');
    }

    var desired = [null, null];
    function readColsIntoTemp() {
      if (desired[0] === null) { temp[who][0] = colVal(hourCol); }
      if (desired[1] === null) { temp[who][1] = colVal(minCol); }
    }

    function bindCol(col, field) {
      col.addEventListener('scroll', function () {
        if (desired[field] !== null) {
          if (colIndex(col) === desired[field]) { desired[field] = null; }
          else { paintAll(); refreshSeg(); return; }
        }
        readColsIntoTemp();
        paintAll();
        refreshSeg();
      });
      col.addEventListener('pointerdown', function () { desired[field] = null; });
      col.addEventListener('wheel', function () { desired[field] = null; }, { passive: true });
      var downY = null, moved = false;
      col.addEventListener('pointerdown', function (e) { downY = e.clientY; moved = false; });
      col.addEventListener('pointermove', function (e) {
        if (downY !== null && Math.abs(e.clientY - downY) > 8) { moved = true; }
      });
      col.addEventListener('click', function (e) {
        var item = e.target.closest('.wp-item');
        if (!item || moved) { return; }
        var i = parseInt(item.getAttribute('data-i'), 10);
        desired[field] = i;
        temp[who][field] = i * col._step;
        paintAll();
        refreshSeg();
        setCol(col, temp[who][field], true);
      });
    }
    bindCol(hourCol, 0);
    bindCol(minCol, 1);

    function switchWho(k) {
      who = k;
      desired = [null, null];
      segBtns.forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-who') === k);
      });
      setCol(hourCol, temp[k][0], false);
      setCol(minCol, temp[k][1], false);
      paintAll();
      refreshSeg();
    }
    segBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        readColsIntoTemp();
        switchWho(btn.getAttribute('data-who'));
      });
    });

    function open(k) {
      clearTimeout(closeTimer);
      closing = false;
      desired = [null, null];
      temp.start = parseHM(napCfg.start);
      temp.end = parseHM(napCfg.end);
      refreshSeg();
      overlay.hidden = false;
      document.body.classList.add('wheeling');
      who = k;
      segBtns.forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-who') === k);
      });
      itemH = hourCol._items[0].offsetHeight ||
              parseFloat(getComputedStyle(colsWrap).getPropertyValue('--wp-item')) || 52;
      setCol(hourCol, temp[k][0], false);
      setCol(minCol, temp[k][1], false);
      paintAll();
      requestAnimationFrame(function () { overlay.classList.add('show'); });
      setTimeout(function () { overlay.classList.add('show'); }, 60);
    }
    function close() {
      if (overlay.hidden || closing) { return; }
      closing = true;
      document.body.classList.remove('wheeling');
      overlay.classList.remove('show');
      closeTimer = setTimeout(function () {
        overlay.hidden = true;
        closing = false;
      }, 260);
    }
    window.__closeNapTp = close;

    function commit() {
      setCol(hourCol, temp[who][0], false);
      setCol(minCol, temp[who][1], false);
      desired = [null, null];
      readColsIntoTemp();
      /* 午睡时长不得小于 1 分钟：即结束必须晚于开始 */
      var dur = (temp.end[0] * 60 + temp.end[1]) - (temp.start[0] * 60 + temp.start[1]);
      if (dur < 1) {
        switchWho('end');
        showToast('时间无效', '午睡时间不得小于 1 分钟，结束必须晚于开始');
        dlg.classList.remove('shake');
        void dlg.offsetWidth;
        dlg.classList.add('shake');
        return;
      }
      napCfg.start = hmText('start');
      napCfg.end = hmText('end');
      saveNapCfg();
      refreshNapUI();
      close();
    }

    document.getElementById('napStartBtn').addEventListener('click', function () {
      if (!napCfg.enabled) { showToast('功能未启用', '请先打开“启用提示”开关'); return; }
      open('start');
    });
    document.getElementById('napEndBtn').addEventListener('click', function () {
      if (!napCfg.enabled) { showToast('功能未启用', '请先打开“启用提示”开关'); return; }
      open('end');
    });
    document.getElementById('nTpOk').addEventListener('click', commit);
    document.getElementById('nTpCancel').addEventListener('click', close);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) { close(); } });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !overlay.hidden) { close(); }
    });
  })();

  /* ---- 自动展示：全屏作业「更多 → 自动展示」。
     设置若干时段（最多 20 条，开始必须早于结束）后，网页启动（启动图退场）时若当前时刻
     落在任一时段内，直接进入作业全屏展示界面 ---- */
  var AW_KEY = 'badian.autoshow.v1';
  var AW_MAX = 20;
  var awCfg = { ranges: [] };
  var awWrap = document.getElementById('awWrap');
  var awOpen = false;
  var awEditIdx = -1; /* ≥0 表示正在修改该下标的时段；-1 表示新增 */

  function awValidHm(hm) {
    return typeof hm === 'string' && /^\d{2}:\d{2}$/.test(hm) &&
           parseInt(hm.slice(0, 2), 10) < 24 && parseInt(hm.slice(3), 10) < 60;
  }
  function awMin(hm) { return parseInt(hm.slice(0, 2), 10) * 60 + parseInt(hm.slice(3), 10); }
  /* 首次进入（无任何存储记录）时的内置默认时段：早上 6:40–7:10、晚上 17:55–18:10 */
  function awDefault() {
    return [{ s: '06:40', e: '07:10' }, { s: '17:55', e: '18:10' }];
  }
  function awLoad() {
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(AW_KEY) || 'null'); } catch (e) { saved = null; }
    if (!saved || !Array.isArray(saved.ranges)) { awCfg.ranges = awDefault(); return; }
    awCfg.ranges = saved.ranges.filter(function (r) {
      return r && awValidHm(r.s) && awValidHm(r.e) && awMin(r.s) < awMin(r.e);
    }).slice(0, AW_MAX);
  }
  function awSave() {
    try { localStorage.setItem(AW_KEY, JSON.stringify({ ranges: awCfg.ranges })); } catch (e) {}
  }
  awLoad();

  function renderAw() {
    document.getElementById('awList').innerHTML = awCfg.ranges.map(function (r, i) {
      return '<div class="field-card aw-item" data-awidx="' + i + '" title="点击修改该时段">' +
               '<span class="aw-range">' + r.s + '<span class="aw-sep">至</span>' + r.e + '</span>' +
               '<button class="imp-del" type="button" data-awdel="' + i + '" title="删除">' +
                 '<img src="img/icon/svg/ic_public_delete.svg" alt="" draggable="false"></button>' +
             '</div>';
    }).join('');
    document.getElementById('awEmpty').hidden = awCfg.ranges.length > 0;
    document.getElementById('awAddBtn').disabled = awCfg.ranges.length >= AW_MAX;
  }

  function openAutoShow() {
    if (awOpen || !drawerOpen) { return; } /* 只能从作业全屏的「更多」进入 */
    awOpen = true;
    renderAw();
    syncSheetMode();
    awWrap.hidden = false;
    awWrap.classList.remove('show');
    void awWrap.offsetWidth;
    requestAnimationFrame(function () { awWrap.classList.add('show'); });
    setTimeout(function () { awWrap.classList.add('show'); }, 60);
  }
  function closeAutoShow() {
    if (window.__closeAwTp) { window.__closeAwTp(); } /* 先把时间选择弹层收回 */
    if (!awOpen) { return; }
    awOpen = false;
    syncSheetMode();
    awWrap.classList.remove('show');
    setTimeout(function () { awWrap.hidden = true; }, 450);
  }
  window.__closeAutoShow = closeAutoShow;

  document.getElementById('awX').addEventListener('click', closeAutoShow);
  /* 时段行：点行内垃圾筒=删除；点该行其它位置=打开已填好的选择器进行修改 */
  document.getElementById('awList').addEventListener('click', function (e) {
    if (!e.target.closest) { return; }
    var del = e.target.closest('.imp-del');
    if (del) {
      var i = parseInt(del.getAttribute('data-awdel'), 10);
      if (!(i >= 0 && i < awCfg.ranges.length)) { return; }
      var gone = awCfg.ranges.splice(i, 1)[0];
      awSave();
      renderAw();
      showSnack('已删除时段，' + gone.s + ' 至 ' + gone.e);
      return;
    }
    var row = e.target.closest('.aw-item');
    if (!row) { return; }
    var idx = parseInt(row.getAttribute('data-awidx'), 10);
    if (!(idx >= 0 && idx < awCfg.ranges.length)) { return; }
    openAwTp(idx); /* 修改模式 */
  });
  document.getElementById('awAddBtn').addEventListener('click', function () {
    if (awCfg.ranges.length >= AW_MAX) { showToast('已达上限', '最多只能设置 20 个时段'); return; }
    openAwTp(-1); /* 新增模式 */
  });

  /* ---- 自动展示：时段滚轮选择器（考试时间同款，居中弹层）。idx 为 -1 时新增、≥0 时修改该条 ---- */
  var openAwTp = function () {}; /* 由下方 IIFE 覆写为真正的打开函数 */
  (function () {
    var overlay = document.getElementById('awTpOverlay');
    var dlg = overlay.querySelector('.tp-dialog');
    var colsWrap = document.getElementById('aTpCols');
    var hourCol = document.getElementById('aTpHour');
    var minCol = document.getElementById('aTpMin');
    var segStart = document.getElementById('aTpSegStart');
    var segEnd = document.getElementById('aTpSegEnd');
    var segBtns = overlay.querySelectorAll('.tp-seg-btn');

    function parseHM(s) { var p = s.split(':'); return [parseInt(p[0], 10), parseInt(p[1], 10)]; }
    var temp = { start: parseHM('08:00'), end: parseHM('09:00') };
    var who = 'start';
    var itemH = 52;
    var closing = false, closeTimer = 0;

    function buildCol(col, count, step) {
      var html = '';
      for (var i = 0; i < count; i++) {
        html += '<div class="wp-item" data-i="' + i + '">' + pad2(i * step) + '</div>';
      }
      col.innerHTML = html;
      col._items = Array.prototype.slice.call(col.children);
      col._step = step;
    }
    buildCol(hourCol, 24, 1);
    buildCol(minCol, 60, 1);

    function colIndex(col) {
      var i = Math.round(col.scrollTop / itemH);
      return Math.max(0, Math.min(col._items.length - 1, i));
    }
    function colVal(col) { return colIndex(col) * col._step; }
    function paintCol(col, sel) {
      var selIdx = sel / col._step;
      var items = col._items;
      for (var i = 0; i < items.length; i++) {
        var d = Math.abs(i - selIdx);
        items[i].classList.toggle('sel', i === selIdx);
        items[i].classList.toggle('near', d === 1);
      }
    }
    function paintAll() {
      paintCol(hourCol, temp[who][0]);
      paintCol(minCol, temp[who][1]);
    }
    function setCol(col, val, smooth) {
      col.scrollTo({ top: (val / col._step) * itemH, behavior: smooth ? 'smooth' : 'auto' });
    }
    function hmText(k) { return pad2(temp[k][0]) + ':' + pad2(temp[k][1]); }
    function refreshSeg() {
      segStart.textContent = hmText('start');
      segEnd.textContent = hmText('end');
    }

    var desired = [null, null];
    function readColsIntoTemp() {
      if (desired[0] === null) { temp[who][0] = colVal(hourCol); }
      if (desired[1] === null) { temp[who][1] = colVal(minCol); }
    }
    function bindCol(col, field) {
      col.addEventListener('scroll', function () {
        if (desired[field] !== null) {
          if (colIndex(col) === desired[field]) { desired[field] = null; }
          else { paintAll(); refreshSeg(); return; }
        }
        readColsIntoTemp();
        paintAll();
        refreshSeg();
      });
      col.addEventListener('pointerdown', function () { desired[field] = null; });
      col.addEventListener('wheel', function () { desired[field] = null; }, { passive: true });
      var downY = null, moved = false;
      col.addEventListener('pointerdown', function (e) { downY = e.clientY; moved = false; });
      col.addEventListener('pointermove', function (e) {
        if (downY !== null && Math.abs(e.clientY - downY) > 8) { moved = true; }
      });
      col.addEventListener('click', function (e) {
        var item = e.target.closest('.wp-item');
        if (!item || moved) { return; }
        var i = parseInt(item.getAttribute('data-i'), 10);
        desired[field] = i;
        temp[who][field] = i * col._step;
        paintAll();
        refreshSeg();
        setCol(col, temp[who][field], true);
      });
    }
    bindCol(hourCol, 0);
    bindCol(minCol, 1);

    function switchWho(k) {
      who = k;
      desired = [null, null];
      segBtns.forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-who') === k);
      });
      setCol(hourCol, temp[k][0], false);
      setCol(minCol, temp[k][1], false);
      paintAll();
      refreshSeg();
    }
    segBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        readColsIntoTemp();
        switchWho(btn.getAttribute('data-who'));
      });
    });

    /* 智能默认：开始 = 现在向上取整到下一个整 10 分，结束 = 开始 + 1 小时；
       跨天（23:50 之后）钳制为 23:50–23:59 */
    function smartDefault() {
      var now = new Date();
      var t = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
      var start = Math.ceil(t / 600) * 600;
      if (start >= 24 * 3600) { temp.start = [23, 50]; temp.end = [23, 59]; return; }
      temp.start = [Math.floor(start / 3600), Math.floor((start % 3600) / 60)];
      var e = Math.min(start + 3600, 23 * 3600 + 59 * 60);
      temp.end = [Math.floor(e / 3600), Math.floor((e % 3600) / 60)];
    }

    function open() {
      clearTimeout(closeTimer);
      closing = false;
      desired = [null, null];
      if (awEditIdx >= 0 && awEditIdx < awCfg.ranges.length) {
        var cur = awCfg.ranges[awEditIdx]; /* 修改模式：回填该时段当前值 */
        temp.start = parseHM(cur.s);
        temp.end = parseHM(cur.e);
      } else {
        awEditIdx = -1;
        smartDefault();
      }
      refreshSeg();
      who = 'start';
      segBtns.forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-who') === 'start');
      });
      overlay.hidden = false;
      document.body.classList.add('wheeling');
      itemH = hourCol._items[0].offsetHeight ||
              parseFloat(getComputedStyle(colsWrap).getPropertyValue('--wp-item')) || 52;
      setCol(hourCol, temp.start[0], false);
      setCol(minCol, temp.start[1], false);
      paintAll();
      requestAnimationFrame(function () { overlay.classList.add('show'); });
      setTimeout(function () { overlay.classList.add('show'); }, 60);
    }
    function close() {
      if (overlay.hidden || closing) { return; }
      closing = true;
      awEditIdx = -1; /* 关闭后回到新增模式 */
      document.body.classList.remove('wheeling');
      overlay.classList.remove('show');
      closeTimer = setTimeout(function () {
        overlay.hidden = true;
        closing = false;
      }, 260);
    }
    window.__closeAwTp = close;
    openAwTp = function (idx) {
      awEditIdx = (typeof idx === 'number' && idx >= 0 && idx < awCfg.ranges.length) ? idx : -1;
      open();
    };

    function commit() {
      setCol(hourCol, temp[who][0], false);
      setCol(minCol, temp[who][1], false);
      desired = [null, null];
      readColsIntoTemp();
      var s = hmText('start'), en = hmText('end');
      if (awMin(en) - awMin(s) < 1) {
        switchWho('end');
        showToast('时间无效', '结束时间必须晚于开始时间');
        dlg.classList.remove('shake');
        void dlg.offsetWidth;
        dlg.classList.add('shake');
        return;
      }
      var target = awEditIdx;
      if (target >= 0 && target < awCfg.ranges.length) {
        awCfg.ranges[target] = { s: s, e: en }; /* 修改已有条目 */
      } else {
        awCfg.ranges.push({ s: s, e: en }); /* 新增条目 */
      }
      awCfg.ranges.sort(function (a, b) { return awMin(a.s) - awMin(b.s); }); /* 按时段先后排列 */
      awSave();
      renderAw();
      showSnack((target >= 0 ? '已修改时段' : '已添加时段') + '，' + s + ' 至 ' + en);
      close();
    }
    document.getElementById('aTpOk').addEventListener('click', commit);
    document.getElementById('aTpCancel').addEventListener('click', close);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) { close(); } });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !overlay.hidden) { close(); }
    });
  })();

  /* 启动时（启动图退场后）判断是否处于任一时段：是则直接进入作业全屏展示。
     与考试互斥：当前有考试（含刷新后自动恢复的考试）在进行时不展示 */
  window.__autoShowBoot = function () {
    setTimeout(function () {
      if (!awActiveNow()) { return; }
      if (drawerOpen || hwEditOpen || document.body.classList.contains('locked')) { return; }
      /* 考试进行中（含恢复的考试）：自动展示让位，不抢屏幕 */
      if (document.body.classList.contains('exam') || (examState && examState.active)) { return; }
      /* 资源缺失弹窗占着屏幕时先不抢，交给用户处理 */
      if (!document.getElementById('resMissing').hidden) { return; }
      openDrawer();
      enterDrawerFs();
    }, 150);
  };
  function awActiveNow() {
    var d = new Date();
    var hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    for (var i = 0; i < awCfg.ranges.length; i++) {
      if (hm >= awCfg.ranges[i].s && hm < awCfg.ranges[i].e) { return true; }
    }
    return false;
  }

  /* ---- 提示词编辑弹窗：开始/结束两卡页 + 预设 ---- */
  (function () {
    var overlay = document.getElementById('napMsgOverlay');
    var segBtns = overlay.querySelectorAll('.tp-seg-btn');
    var startTa = document.getElementById('msgStartText');
    var endTa = document.getElementById('msgEndText');
    var presetBtn = document.getElementById('msgPresetBtn');
    var closing = false, closeTimer = 0;

    function showPage(k) {
      startTa.hidden = k !== 'start';
      endTa.hidden = k !== 'end';
      presetBtn.textContent = k === 'start'
        ? '预设：' + NAP_MSG_START_PRESET
        : '预设：' + NAP_MSG_END_PRESET;
      segBtns.forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-who') === k);
      });
    }
    segBtns.forEach(function (b) {
      b.addEventListener('click', function () { showPage(b.getAttribute('data-who')); });
    });
    presetBtn.addEventListener('click', function () {
      if (!startTa.hidden) { startTa.value = NAP_MSG_START_PRESET; }
      else { endTa.value = NAP_MSG_END_PRESET; }
    });
    function open() {
      clearTimeout(closeTimer);
      closing = false;
      startTa.value = napCfg.msgStart;
      endTa.value = napCfg.msgEnd;
      showPage('start');
      overlay.hidden = false;
      requestAnimationFrame(function () { overlay.classList.add('show'); });
      setTimeout(function () { overlay.classList.add('show'); }, 60);
    }
    function close() {
      if (overlay.hidden || closing) { return; }
      closing = true;
      overlay.classList.remove('show');
      closeTimer = setTimeout(function () { overlay.hidden = true; closing = false; }, 260);
    }
    window.__closeNapMsg = close;
    document.getElementById('napMsgBtn').addEventListener('click', function () {
      if (!napCfg.enabled) { showToast('功能未启用', '请先打开“启用提示”开关'); return; }
      open();
    });
    document.getElementById('msgOk').addEventListener('click', function () {
      napCfg.msgStart = startTa.value.trim();
      napCfg.msgEnd = endTa.value.trim();
      saveNapCfg();
      showSnack('已保存，提示词已更新');
      close();
    });
    document.getElementById('msgCancel').addEventListener('click', close);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) { close(); } });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !overlay.hidden) { close(); }
    });
  })();

  /* ---- 生命周期编辑弹窗：仅“开始”（结束的生命周期按音乐时长自动计算），整秒步进（5~30 秒） ---- */
  (function () {
    var overlay = document.getElementById('napLifeOverlay');
    var valEl = document.getElementById('lifeStartVal');
    var temp = 15;
    var closing = false, closeTimer = 0;

    function clamp(v) { return Math.max(5, Math.min(30, v)); }
    document.getElementById('lifeStartMinus').addEventListener('click', function () {
      temp = clamp(temp - 1); /* 整秒步进 */
      valEl.textContent = temp;
    });
    document.getElementById('lifeStartPlus').addEventListener('click', function () {
      temp = clamp(temp + 1);
      valEl.textContent = temp;
    });

    function open() {
      clearTimeout(closeTimer);
      closing = false;
      temp = napCfg.lifeStart;
      valEl.textContent = temp;
      overlay.hidden = false;
      requestAnimationFrame(function () { overlay.classList.add('show'); });
      setTimeout(function () { overlay.classList.add('show'); }, 60);
    }
    function close() {
      if (overlay.hidden || closing) { return; }
      closing = true;
      overlay.classList.remove('show');
      closeTimer = setTimeout(function () { overlay.hidden = true; closing = false; }, 260);
    }
    window.__closeNapLife = close;
    document.getElementById('napLifeBtn').addEventListener('click', function () {
      if (!napCfg.enabled) { showToast('功能未启用', '请先打开“启用提示”开关'); return; }
      open();
    });
    document.getElementById('lifeOk').addEventListener('click', function () {
      napCfg.lifeStart = temp;
      saveNapCfg();
      refreshNapUI();
      showSnack('已保存，生命周期已更新');
      close();
    });
    document.getElementById('lifeCancel').addEventListener('click', close);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) { close(); } });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !overlay.hidden) { close(); }
    });
  })();

  /* ---- 提示铃声选择弹窗：开始/结束两卡页 + 试听 + 音量滑块 ---- */
  (function () {
    var overlay = document.getElementById('napRingOverlay');
    var segBtns = overlay.querySelectorAll('.tp-seg-btn');
    var lists = { start: document.getElementById('ringListStart'), end: document.getElementById('ringListEnd') };
    var slider = document.getElementById('ringVolSlider');
    var volVal = document.getElementById('ringVolVal');
    var temp = { start: '', end: '' };
    var who = 'start';
    var closing = false, closeTimer = 0;
    var curAudio = null, curToast = null, curPill = null, curUrl = null;

    function stopPreview() {
      if (curAudio) {
        try { curAudio.pause(); } catch (e) {}
        curAudio = null;
      }
      if (curUrl) { URL.revokeObjectURL(curUrl); curUrl = null; }
      if (curToast && !curToast._gone) { var x = curToast.querySelector('.toast-x'); if (x) { x.click(); } }
      curToast = null;
      curPill = null;
    }

    function renderList(whoKey) {
      var sel = whoKey === 'start' ? temp.start : temp.end;
      lists[whoKey].innerHTML = '';

      function makeRow(item) {
        var row = document.createElement('div');
        row.className = 'ring-item' + (item.v === sel ? ' on' : '') + (item.video ? ' ring-video' : '');
        row.setAttribute('data-v', item.v);
        var name = document.createElement('span');
        name.className = 'ring-name';
        name.textContent = item.name;
        name.title = item.name;
        row.appendChild(name);
        if (item.video) {
          var vtag = document.createElement('span');
          vtag.className = 'ring-video-tag';
          vtag.textContent = '视频';
          vtag.title = '全屏视频唤醒';
          row.appendChild(vtag);
        } else if (item.v) { /* “无”没有试听按钮 */
          var aud = document.createElement('button');
          aud.className = 'ring-aud';
          aud.type = 'button';
          aud.innerHTML = '<i class="bico ico-play"></i>';
          aud.title = '试听';
          aud.addEventListener('click', function (e) {
            e.stopPropagation();
            startPreview(item.v);
          });
          row.appendChild(aud);
        }
        row.addEventListener('click', function () {
          if (whoKey === 'start') { temp.start = item.v; } else { temp.end = item.v; }
          sel = item.v;
          Array.prototype.forEach.call(lists[whoKey].children, function (c) {
            c.classList.toggle('on', !!c.getAttribute('data-v') && c.getAttribute('data-v') === item.v);
          });
        });
        return row;
      }

      if (whoKey === 'start') {
        NAP_RING_START.forEach(function (item) { lists[whoKey].appendChild(makeRow(item)); });
        return;
      }

      /* 结束页：媒体库列表（音频 + 视频） */
      var items = (window.__lmMediaCache || []).slice();
      if (sel && !items.some(function (it) { return it.id === sel; })) { sel = ''; temp.end = ''; }
      lists[whoKey].appendChild(makeRow({ v: '', name: '无' }));
      items.forEach(function (it) {
        lists[whoKey].appendChild(makeRow({
          v: it.id,
          name: (it.name || '').replace(/\.[^.]+$/, ''),
          video: it.type === 'video'
        }));
      });
      /* 上传到媒体库 */
      var up = document.createElement('div');
      up.className = 'ring-item ring-upload';
      up.innerHTML = '<i class="bico ico-plus"></i><span class="ring-name">上传到媒体库</span>';
      up.addEventListener('click', function () { uploadToLibrary(); });
      lists[whoKey].appendChild(up);
    }

    /* 上传到媒体库，完成后自动选中新上传的第一项 */
    function uploadToLibrary() {
      stopPreview();
      var before = {};
      (window.__lmMediaCache || []).forEach(function (it) { before[it.id] = 1; });
      function done() {
        if (!window.__lmEnsureCache) { renderList('end'); return; }
        window.__lmEnsureCache().then(function (items) {
          var fresh = (items || []).filter(function (it) { return !before[it.id]; });
          if (fresh.length) { temp.end = fresh[0].id; }
          renderList('end');
          if (fresh.length) { showSnack('已上传 ' + fresh.length + ' 个文件到媒体库'); }
        });
      }
      if (window.__lmPickUpload) { window.__lmPickUpload(done); }
    }

    /* 试听：媒体库条目从缓存取 Blob 播放 */
    function startPreview(id) {
      var it = null;
      (window.__lmMediaCache || []).forEach(function (x) { if (x.id === id) { it = x; } });
      if (!it || !it.data) { showToast('无法试听', '媒体库中未找到该文件'); return; }
      playPreview(URL.createObjectURL(it.data));
    }

    function playPreview(src) {
      stopPreview();
      var isBlob = /^blob:/.test(src);
      if (isBlob) { curUrl = src; }
      var a = new Audio(src);
      a.volume = (+slider.value) / 100;
      curAudio = a;
      a.addEventListener('loadedmetadata', function () {
        if (curAudio !== a) { return; }
        curToast = showToast('正在试听提示音', '点击关闭可停止播放', Math.max(3, Math.ceil(a.duration || 30)), stopPreview);
        curPill = document.createElement('span');
        curPill.className = 'toast-vol-pill';
        curPill.textContent = slider.value + '%';
        curToast.querySelector('.toast-title').appendChild(curPill);
      });
      a.addEventListener('error', function () {
        showToast('试听失败', '音频无法加载，请检查媒体库文件');
        if (curAudio === a) { curAudio = null; }
      });
      a.addEventListener('ended', function () {
        if (curAudio === a) { stopPreview(); }
      });
      a.play().catch(function () {});
    }

    slider.addEventListener('input', function () {
    var v = +slider.value;
    volVal.textContent = v + '%';
    if (curAudio) { curAudio.volume = v / 100; }
    if (curPill) { curPill.textContent = v + '%'; } /* 实时音量胶囊 */
  });

    function showPage(k) {
      who = k;
      lists.start.hidden = k !== 'start';
      lists.end.hidden = k !== 'end';
      segBtns.forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-who') === k);
      });
    }
    segBtns.forEach(function (b) {
      b.addEventListener('click', function () { showPage(b.getAttribute('data-who')); });
    });

    function open() {
      clearTimeout(closeTimer);
      closing = false;
      temp.start = napCfg.ringStart;
      temp.end = napCfg.ringEnd;
      slider.value = napCfg.ringVol;
      volVal.textContent = napCfg.ringVol + '%';
      function doRender() {
        if (temp.end && !(window.__lmMediaCache || []).some(function (it) { return it.id === temp.end; })) {
          temp.end = '';
        }
        renderList('start');
        renderList('end');
        showPage('start');
      }
      if (window.__lmEnsureCache) { window.__lmEnsureCache().then(doRender); } else { doRender(); }
      overlay.hidden = false;
      requestAnimationFrame(function () { overlay.classList.add('show'); });
      setTimeout(function () { overlay.classList.add('show'); }, 60);
    }
    function close() {
      if (overlay.hidden || closing) { return; }
      closing = true;
      stopPreview();
      overlay.classList.remove('show');
      closeTimer = setTimeout(function () { overlay.hidden = true; closing = false; }, 260);
    }
    window.__closeNapRing = close;
    document.getElementById('ringOk').addEventListener('click', function () {
      napCfg.ringStart = temp.start;
      napCfg.ringEnd = temp.end;
      napCfg.ringVol = +slider.value;
      saveNapCfg();
      refreshNapUI(); /* 同步设置页按钮显示 */
      showSnack('已保存，提示铃声已更新');
      close();
    });
    document.getElementById('ringCancel').addEventListener('click', close);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) { close(); } });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !overlay.hidden) { close(); }
    });

    window.__openNapRing = open;
  })();

  /* ---- 提示铃声：点击打开选择弹窗 ---- */
  document.getElementById('napRingBtn').addEventListener('click', function () {
    if (!napCfg.enabled) { showToast('功能未启用', '请先打开“启用提示”开关'); return; }
    window.__openNapRing();
  });

  /* ---- 到点自动触发：启用后每天到达开始/结束时刻执行（5s 轮询贴近整分，当日去重） ---- */
  var napFired = {};
  /* 触发动作（到点轮询与工程菜单测试共用） */
  function napFire(kind) {
    if (document.body.classList.contains('exam')) { /* 考试中一律不打扰 */
      showToast('午睡触发跳过', '当前正在考试，不响铃、不弹窗、不切换模式');
      return;
    }
    stopNapAlarm();
    /* 实况胶囊：同步午睡运行态并立即上报（true=显示紫色午睡胶囊） */
    window.__badianNapOn = (kind === 'start');
    if (window.__badianNapPoke) { window.__badianNapPoke(); }
    if (kind === 'start') {
      setImm(true); /* 开始午睡 → 沉浸模式 */
      napAlarmAudio = napCfg.ringStart ? playNapAlarm(napCfg.ringStart, napCfg.ringVol) : null;
      showToast('午睡', napCfg.msgStart || '午睡时间到了，好好休息', napCfg.lifeStart, function () { stopNapAlarm(); });
    } else {
      setImm(false); /* 午睡结束 → 回普通（画报）模式 */
      stopNapAlarm();
      if (napCfg.ringEnd) {
        window.__lmFindItem(napCfg.ringEnd).then(function (it) {
          if (!it || !it.data) {
            showToast('午睡结束', napCfg.msgEnd || '午睡结束', napCfg.lifeStart);
            return;
          }
          var url = URL.createObjectURL(it.data);
          /* 视频：交全屏播放器，关闭时回收 blob URL */
          if (it.type === 'video') {
            if (window.__napVideoOpen) {
              window.__napVideoOpen(url, napCfg.ringVol, { revoke: true });
            } else {
              URL.revokeObjectURL(url);
            }
            showToast('午睡结束', napCfg.msgEnd || '午睡结束', 20);
            return;
          }
          /* 音量劫持只在这一个地方：午睡结束/唤醒音乐。先等系统音量到 80% 再开播 */
          var hijackPromise = soundHijackStart();
          var a = new Audio(url);
          a.volume = napCfg.ringVol / 100;
          napAlarmAudio = a;
          var fired = false;
          function fireEndToast(life) {
            if (fired) { return; }
            fired = true;
            Promise.resolve(hijackPromise).then(function () {
              a.play().catch(function () { soundHijackEnd(); });
            });
            /* 结束提示：生命周期=音乐时长；点击缓缓消音（弹窗内只显示设置的内容） */
            var el = showToast('午睡结束', napCfg.msgEnd || '午睡结束', life, function () {
              fadeOutNapAlarm();
              var x = el.querySelector('.toast-x');
              if (x) { x.click(); }
            });
          }
          a.addEventListener('loadedmetadata', function () {
            fireEndToast(Math.max(3, Math.ceil(a.duration || napCfg.lifeStart)));
          });
          a.addEventListener('ended', function () {
            soundHijackEnd();
            URL.revokeObjectURL(url);
          });
          a.addEventListener('error', function () {
            soundHijackEnd();
            URL.revokeObjectURL(url);
            fireEndToast(napCfg.lifeStart);
          });
          setTimeout(function () { fireEndToast(napCfg.lifeStart); }, 1500); /* 兜底 */
        }, function () {
          showToast('午睡结束', napCfg.msgEnd || '午睡结束', napCfg.lifeStart);
        });
      } else {
        showToast('午睡结束', napCfg.msgEnd || '午睡结束', napCfg.lifeStart);
      }
    }
  }
  function napTick() {
    if (!napCfg.enabled) { return; }
    var now = new Date();
    var key = now.getFullYear() + '-' + now.getMonth() + '-' + now.getDate();
    var hm = pad2(now.getHours()) + ':' + pad2(now.getMinutes());
    napFired[key] = napFired[key] || {};
    if (hm === napCfg.start && !napFired[key].start) {
      napFired[key].start = true;
      napFire('start');
    }
    if (hm === napCfg.end && !napFired[key].end) {
      napFired[key].end = true;
      napFire('end');
    }
  }
  onBackendTick(napTick);

  /* ========== 午睡唤醒视频播放器 ==========
     独立模块：全屏视频层 + 半透明控制栏（无高斯模糊省性能）
     点击前进/后退按钮 = 跳 5s，长按 = 拖动选进度（仿播放器）
     音量：点按钮弹 Win10 风格滑块，滚轮任意地方滚也能调 */
  (function () {
    var layer = document.getElementById('napVideoLayer');
    var video = document.getElementById('napVideo');
    var seekFill = layer.querySelector('#napVideoSeekBar .fill');
    var btnBack = document.getElementById('nvBack');
    var btnPlay = document.getElementById('nvPlay');
    var btnFwd = document.getElementById('nvFwd');
    var btnVol = document.getElementById('nvVolBtn');
    var btnClose = document.getElementById('nvClose');
    var volPopup = document.getElementById('nvVolPopup');
    var volSlider = document.getElementById('nvVolSlider');

    if (!layer || !video || !btnPlay) { return; }

    /* 拿到 play 按钮里的 <i> 和 vol 按钮里的 <i>，方便切换图标 className */
    var playIco = btnPlay.querySelector('i.bico');
    var volIco  = btnVol.querySelector('i.bico');

    var currentVol = 0.8; /* 默认 80%，与 napCfg.ringVol 对齐（open 时会覆盖） */
    var volPopupTimer = null;
    var isDragging = false;

    /* -------- 打开/关闭 -------- */
    var pendingRevokeUrl = null; /* 由媒体库传入的 blob URL，关闭时回收 */
    function open(src, vol, opts) {
      if (pendingRevokeUrl && pendingRevokeUrl !== src) { URL.revokeObjectURL(pendingRevokeUrl); }
      pendingRevokeUrl = (opts && opts.revoke) ? src : null;
      video.src = src;
      currentVol = (typeof vol === 'number') ? (vol / 100) : currentVol;
      video.volume = currentVol;
      video.muted = currentVol <= 0;
      video.currentTime = 0;
      layer.hidden = false;
      layer.classList.remove('hiding', 'seeking');
      void layer.offsetWidth; /* 触发重绘 */
      /* 等 video canplay 再 play，避免黑屏闪烁 */
      var canplayH = function () {
        video.removeEventListener('canplay', canplayH);
        video.play().catch(function () {});
      };
      video.addEventListener('canplay', canplayH);
      refreshUI();
      scheduleUIHide();
    }

    function close() {
      layer.classList.add('hiding');
      var src = video.src;
      video.pause();
      video.removeAttribute('src');
      video.load();
      setTimeout(function () {
        layer.hidden = true;
        layer.classList.remove('hiding');
        if (src) { soundHijackEnd(); }
        if (pendingRevokeUrl) { URL.revokeObjectURL(pendingRevokeUrl); pendingRevokeUrl = null; }
      }, 450);
    }

    /* 对外暴露：napFire 调用入口 */
    window.__napVideoOpen = open;
    window.__napVideoClose = close;

    /* -------- UI 刷新 -------- */
    function refreshUI() {
      /* 播放/暂停图标切换 + eb-t 文字 */
      if (video.paused) {
        playIco.classList.remove('ico-pause');
        playIco.classList.add('ico-play-s');
        btnPlay.querySelector('.eb-t').textContent = '播放';
      } else {
        playIco.classList.remove('ico-play-s');
        playIco.classList.add('ico-pause');
        btnPlay.querySelector('.eb-t').textContent = '暂停';
      }
      /* 音量图标切换 */
      if (video.muted || video.volume <= 0) {
        volIco.classList.remove('ico-sound-on');
        volIco.classList.add('ico-sound-off');
        btnVol.querySelector('.eb-t').textContent = '静音';
      } else {
        volIco.classList.remove('ico-sound-off');
        volIco.classList.add('ico-sound-on');
        btnVol.querySelector('.eb-t').textContent = '音量';
      }
      volSlider.value = Math.round(video.volume * 100);
      volSlider.style.setProperty('--vol', volSlider.value + '%');
    }

    video.addEventListener('play', refreshUI);
    video.addEventListener('pause', refreshUI);
    video.addEventListener('volumechange', refreshUI);
    video.addEventListener('ended', function () {
      refreshUI();
      /* 视频自然播完也触发关闭流程 */
      close();
    });

    /* -------- UI 自动隐藏（已禁用：按钮常驻，直接是空函数） -------- */
    function scheduleUIHide() {
      /* 按钮要常驻显示，这里不再做任何事 */
    }
    /* 点击视频本体 = 暂停/播放 */
    video.addEventListener('click', togglePlay);

    /* -------- 播放/暂停 -------- */
    function togglePlay() {
      if (video.paused) { video.play().catch(function () {}); }
      else { video.pause(); }
      scheduleUIHide();
    }
    btnPlay.addEventListener('click', function () {
      togglePlay();
    });

    /* -------- 前进/后退：单击跳5秒，长按拖动进度 --------
       用 pointerdown/pointerup 统一处理鼠标+触屏，mouseup/touchend 做兜底 */
    var pressTimer = null;
    var pressStartX = 0;
    var pressTarget = null;
    var pressDirection = 1;

    function onPressStart(target, dir, e) {
      e.preventDefault();
      e.stopPropagation();
      isDragging = false;
      pressTarget = target;
      pressDirection = dir;
      pressStartX = (e.clientX != null) ? e.clientX : (e.touches ? e.touches[0].clientX : 0);
      clearTimeout(pressTimer);
      pressTimer = setTimeout(function () {
        /* 长按 300ms 后进入拖动模式 */
        isDragging = true;
        layer.classList.add('seeking');
        pressTarget.classList.add('dragging');
        video.pause();
      }, 300);
      /* pointerdown 上 preventDefault 会阻止 click 事件，所以 pointer 系足够 */
      document.addEventListener('pointermove', onPressMove);
      document.addEventListener('pointerup', onPressEnd);
      document.addEventListener('pointercancel', onPressEnd);
      /* 兜底：触屏上有时候 pointermove/up 会被吞，保留 touch */
      document.addEventListener('touchmove', onPressMove, { passive: false });
      document.addEventListener('touchend', onPressEnd);
      document.addEventListener('mouseup', onPressEnd);
    }

    function onPressMove(e) {
      if (!pressTarget) { return; }
      var cx = (e.clientX != null) ? e.clientX : (e.touches ? e.touches[0].clientX : 0);
      if (!isDragging) {
        var dx = Math.abs(cx - pressStartX);
        if (dx > 8) {
          clearTimeout(pressTimer);
          isDragging = true;
          layer.classList.add('seeking');
          pressTarget.classList.add('dragging');
          video.pause();
        }
        return;
      }
      /* 拖动模式：按屏幕宽度比例换算 seek */
      var rect = layer.getBoundingClientRect();
      var progress = (cx - rect.left) / rect.width;
      progress = Math.max(0, Math.min(1, progress));
      var dur = video.duration || 0;
      video.currentTime = progress * dur;
      seekFill.style.width = (progress * 100).toFixed(1) + '%';
      e.preventDefault();
    }

    function onPressEnd() {
      if (!pressTarget) { return; }
      clearTimeout(pressTimer);
      document.removeEventListener('pointermove', onPressMove);
      document.removeEventListener('pointerup', onPressEnd);
      document.removeEventListener('pointercancel', onPressEnd);
      document.removeEventListener('touchmove', onPressMove);
      document.removeEventListener('touchend', onPressEnd);
      document.removeEventListener('mouseup', onPressEnd);

      if (isDragging) {
        /* 结束拖动：恢复播放 */
        isDragging = false;
        layer.classList.remove('seeking');
        pressTarget.classList.remove('dragging');
        seekFill.style.width = '';
      } else {
        /* 单击模式：跳 5 秒 */
        video.currentTime = Math.max(0, Math.min((video.duration || 0) - 0.1, video.currentTime + pressDirection * 5));
      }
      /* **关键：无论单击还是拖动，结束后确保恢复播放**
         seek 可能触发浏览器内部 paused 状态（尤其是硬解码切换时） */
      var wasPaused = video.paused;
      if (!wasPaused) {
        video.play().catch(function () {});
      }
      pressTarget = null;
    }

    btnBack.addEventListener('pointerdown', function (e) { e.stopPropagation(); onPressStart(btnBack, -1, e); });
    btnFwd .addEventListener('pointerdown', function (e) { e.stopPropagation(); onPressStart(btnFwd,  1, e); });

    /* -------- 音量调节 -------- */
    btnVol.addEventListener('click', function () {
      if (volPopup.hidden) { openVolPopup(); }
      else { closeVolPopup(); }
    });

    function openVolPopup() {
      volPopup.hidden = false;
      clearTimeout(volPopupTimer);
      scheduleVolPopupAutoClose();
    }
    function closeVolPopup() {
      volPopup.hidden = true;
      clearTimeout(volPopupTimer);
    }
    function scheduleVolPopupAutoClose() {
      clearTimeout(volPopupTimer);
      volPopupTimer = setTimeout(closeVolPopup, 1800);
    }

    volSlider.addEventListener('input', function () {
      var v = +volSlider.value / 100;
      video.volume = v;
      video.muted = v <= 0;
      volSlider.style.setProperty('--vol', volSlider.value + '%');
      scheduleVolPopupAutoClose();
    });

    /* -------- 鼠标滚轮调节音量（视频层内任意位置，全局有效） -------- */
    function showVolToast(pct) {
      var label = pct ? ('音量：' + pct + '%') : ('音量：' + Math.round(video.volume * 100) + '%');
      /* 用 toast 系统显示：右上角短暂提示 */
      showSnack(label, { life: 1.2, key: 'napVideoVol' });
    }

    layer.addEventListener('wheel', function (e) {
      e.preventDefault();
      var cur = video.volume;
      /* 向上变大，向下变小；静音恢复到最小 5% */
      var delta = e.deltaY < 0 ? 0.05 : -0.05;
      var nv = Math.max(0, Math.min(1, cur + delta));
      video.muted = false;
      video.volume = nv;
      showVolToast();
      openVolPopup();
      scheduleUIHide();
    }, { passive: false });

    /* -------- 关闭按钮 -------- */
    btnClose.addEventListener('click', function () {
      close();
    });
    /* Esc 也能关 */
    document.addEventListener('keydown', function (e) {
      if (!layer.hidden && (e.key === 'Escape' || e.keyCode === 27)) {
        close();
      }
    });

    /* -------- 视频播放时劫持系统音量（与 napFire 音频版保持一致） -------- */
    var hijackDone = false;
    video.addEventListener('play', function () {
      if (hijackDone) { return; }
      hijackDone = true;
      var hijackPromise = soundHijackStart();
      Promise.resolve(hijackPromise).then(function () {
        video.volume = video.volume; /* 强制刷新一次 volume */
      });
    });
    video.addEventListener('ended', function () { hijackDone = false; });

  })();

  /* 上滑手势：触摸/鼠标/数位板通用（必须按压拖拽）。
     - 按压拖拽：按下后向上滑 >80px 呼出；面板内下滑 >80px 收起
     稳定性：pointerdown 直接覆盖未结束的旧手势（up/cancel 丢失不再卡死），
     并监听 pointercancel 与窗口失焦重置状态 */
  var swipe = { active: false, id: null, x: 0, y: 0, lx: 0, ly: 0, inSheet: false, inWidget: false, inImp: false, inDrawer: false, inUi: false, peekOk: false };
  /* 抽屉左滑收起：拖动时整块绿板直接跟手，松手后按距离决定收起还是回弹 */
  var drawerDrag = { on: false };

  /* ---- 跟手预览胶囊：拖动时只露出一枚固定大小的小胶囊跟着手指，
     让用户在松手前就知道接下来会出现什么；松手达到阈值才展开真实窗口 ---- */
  var PEEK_EL = {
    hw: document.getElementById('peekHw'),
    nb: document.getElementById('peekNb'),
    up: document.getElementById('peekUp'),
    down: document.getElementById('peekDown')
  };
  var peekState = { dir: '', raf: 0, dx: 0, dy: 0 };
  /* 胶囊跟手速度 = 手指速度的 0.5 倍：限制活动范围，避免一路窜到屏幕顶端 */
  var PEEK_FOLLOW = 0.5;

  function peekHideOthers(keep) {
    Object.keys(PEEK_EL).forEach(function (k) {
      if (k !== keep) { PEEK_EL[k].classList.remove('on'); }
    });
  }
  /* 松手：预览条停在原位淡出（被真正窗口接替） */
  function peekFadeOut() {
    if (peekState.raf) { cancelAnimationFrame(peekState.raf); peekState.raf = 0; }
    Object.keys(PEEK_EL).forEach(function (k) { PEEK_EL[k].classList.remove('on'); });
    peekState.dir = '';
    peekState.dx = 0;
    peekState.dy = 0;
  }
  /* 手势取消/失焦：预览胶囊滑回屏幕外 */
  function peekReset() {
    if (peekState.raf) { cancelAnimationFrame(peekState.raf); peekState.raf = 0; }
    Object.keys(PEEK_EL).forEach(function (k) {
      var el = PEEK_EL[k];
      el.classList.remove('on');
      el.style.transform = '';
    });
    peekState.dir = '';
    peekState.dx = 0;
    peekState.dy = 0;
  }
  /* 每帧按拖动距离摆放预览胶囊（拖动期间时钟保持原样，不跟手渐隐） */
  function peekFrame() {
    peekState.raf = 0;
    if (!swipe.active || !peekState.dir) { return; }
    var el = PEEK_EL[peekState.dir];
    if (!el) { return; }
    var vw = window.innerWidth, vh = window.innerHeight;
    var d;
    if (peekState.dir === 'hw') { d = peekState.dx; }
    else if (peekState.dir === 'nb') { d = -peekState.dx; }
    else if (peekState.dir === 'up') { d = -peekState.dy; }
    else { d = peekState.dy; }
    if (d < 0) { d = 0; }
    var w = el.offsetWidth, h = el.offsetHeight;
    var insetX = vw * 0.015; /* 胶囊与屏幕左右边缘的间距，和真窗口一致 */
    var move = d * PEEK_FOLLOW; /* 胶囊只走手指位移的一半：手感更稳、不会窜到屏幕顶 */
    if (peekState.dir === 'hw') {
      /* 左缘探出：右边缘跟手，尺寸始终不变 */
      var x = move - (w + insetX);
      if (x > vw - insetX * 2 - w) { x = vw - insetX * 2 - w; }
      el.style.transform = 'translate3d(' + x.toFixed(1) + 'px,0,0)';
    } else if (peekState.dir === 'nb') {
      /* 右缘探出：左边缘跟手（小黑板占位，松手不展开任何东西） */
      var xn = (w + insetX) - move;
      var xnMin = -(vw - insetX * 2 - w);
      if (xn < xnMin) { xn = xnMin; }
      el.style.transform = 'translate3d(' + xn.toFixed(1) + 'px,0,0)';
    } else if (peekState.dir === 'up') {
      /* 上滑：从底边向上探出，顶边跟手 */
      var bottomInset = vh * 0.11;
      var y = h + bottomInset - move;
      var minY = h + bottomInset - vh * 0.96;
      if (y < minY) { y = minY; }
      el.style.transform = 'translate3d(0,' + y.toFixed(1) + 'px,0)';
    } else {
      /* 下滑：从顶边向下探出，底边跟手 */
      var topInset = vh * 0.06;
      var y2 = move - h - topInset;
      var maxY = vh * 0.96 - topInset - h;
      if (y2 > maxY) { y2 = maxY; }
      el.style.transform = 'translate3d(0,' + y2.toFixed(1) + 'px,0)';
    }
    /* 拖动期间不动时钟：等松手后窗口开始展示时，再由 body.clock-off 统一 0.3s 渐隐 */
  }

  function resetGesture() {
    swipe.active = false;
    swipe.id = null;
    peekReset();
    drawerDragEnd(false); /* 手势中断：绿板回弹复位，不留半开状态 */
  }
  /* 抽屉左滑收起的三段式：开始跟手 / 拖动 / 松手（收起或回弹） */
  function drawerDragStart() {
    drawerDrag.on = true;
    drawerSheet.classList.add('dragging');
    document.body.classList.add('drawer-dragging');
  }
  function drawerDragMove(dx) {
    var maxOut = -(drawerSheet.offsetWidth + 40); /* 最多滑出自身宽度多一点，避免拖出屏幕外露白 */
    var tx = dx > 0 ? 0 : (dx < maxOut ? maxOut : dx);
    drawerSheet.style.transform = 'translate3d(' + tx.toFixed(1) + 'px,0,0)';
  }
  /* 清掉内联 transform 后交给 CSS 过渡：收起=继续滑出，回弹=退回原位 */
  function drawerDragEnd(closeIt) {
    if (!drawerDrag.on) { return; }
    drawerDrag.on = false;
    drawerSheet.style.transform = '';
    drawerSheet.classList.remove('dragging');
    document.body.classList.remove('drawer-dragging');
    if (closeIt) { closeDrawer(); }
  }
  /* 时间/时长滚轮弹层开着时禁止呼出面板（会被压在弹层之下） */
  function wheelOverlayOpen() {
    return !document.getElementById('tpOverlay').hidden ||
           !document.getElementById('durOverlay').hidden;
  }
  document.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'mouse' && e.button !== 0) { return; }
    /* 覆盖式开始：上一手势若未收到 up 也直接重开 */
    swipe.active = true;
    swipe.id = e.pointerId;
    swipe.x = e.clientX;
    swipe.y = e.clientY;
    swipe.lx = e.clientX;
    swipe.ly = e.clientY;
    swipe.inSheet = !!(e.target.closest && e.target.closest('#aboutSheet'));
    swipe.inWidget = !!(e.target.closest && e.target.closest('#widgetSheet'));
    swipe.inImp = !!(e.target.closest && e.target.closest('#impWrap, #impAddWrap, #impDateOverlay'));
    swipe.inDrawer = !!(e.target.closest && e.target.closest('#drawerSheet'));
    /* 其余窗口/面板（考试面板、滚轮弹层、午睡/个性化/更多/数据、重要日添加、
       工程菜单、快捷导航、toast）：内部滑动一律不触发呼出/收起，防止窗口互相打架 */
    swipe.inUi = !!(e.target.closest && e.target.closest(
      '#examPanel, #tpOverlay, #durOverlay, #napWrap, #indivWrap, #moreWrap, #awWrap, #planWrap, #sdWrap, #dbWrap, ' +
      '#alTpOverlay, #alRepeatOverlay, #alRingOverlay, #alInfoOverlay, ' +
      '#sdTpOverlay, #sdRepeatOverlay, #sdRemindOverlay, ' +
      '#impWrap, #impAddWrap, #impDateOverlay, #launchLayer, #toastRoot'));
    /* 只有主界面空地起手才给跟手预览（窗口内部、考试、锁定、快捷导航等一律不给） */
    swipe.peekOk = !swipe.inSheet && !swipe.inWidget && !swipe.inImp && !swipe.inDrawer && !swipe.inUi &&
      !aboutOpen && !napOpen && !sdOpen && !indivOpen && !moreOpen && !dbOpen && !impOpen && !widgetOpen && !drawerOpen &&
      !launchOpen && !hwEditOpen && !drawerFs &&
      !document.body.classList.contains('exam') && !document.body.classList.contains('locked') &&
      !wheelOverlayOpen() && document.getElementById('examPanel').hidden;
    if (swipe.peekOk) { peekReset(); }
  });

  /* 拖动过程实时刷新预览胶囊（不再等松手才有反馈） */
  document.addEventListener('pointermove', function (e) {
    if (!swipe.active || e.pointerId !== swipe.id) { return; }
    /* 记录最后一次位置：触摸设备原生滚动接管手势时只会收到 pointercancel，
       此时事件坐标可能归零，用最后已知位置判定面板是否应该收起 */
    swipe.lx = e.clientX;
    swipe.ly = e.clientY;
    var dx = e.clientX - swipe.x;
    var dy = e.clientY - swipe.y;
    /* 作业抽屉开着：向左拖直接带动整块绿板（跟手），松手再决定收起或回弹 */
    if (drawerOpen && !hwEditOpen && !drawerFs && !swipe.inUi && !swipe.inSheet && !swipe.inWidget) {
      if (!drawerDrag.on) {
        if (dx < -8 && Math.abs(dx) > Math.abs(dy)) { drawerDragStart(); }
        else { return; }
      }
      drawerDragMove(dx);
      return;
    }
    if (!swipe.peekOk) { return; }
    peekState.dx = dx;
    peekState.dy = dy;
    if (!peekState.dir) {
      if (Math.abs(dx) < 9 && Math.abs(dy) < 9) { return; } /* 极小抖动不判定方向 */
      /* 方向判定与松手判定保持同一比例，预览方向=最终会打开的窗口 */
      if (Math.abs(dy) < Math.abs(dx) * 0.6) {
        peekState.dir = dx > 0 ? 'hw' : 'nb'; /* 右滑=作业 / 左滑=小黑板 */
      } else if (Math.abs(dx) < Math.abs(dy) * 0.6) {
        peekState.dir = dy < 0 ? 'up' : 'down';
      } else {
        return; /* 斜向拖动：等方向更明确再出预览 */
      }
      peekHideOthers(peekState.dir);
      PEEK_EL[peekState.dir].classList.add('on');
    }
    if (!peekState.raf) { peekState.raf = requestAnimationFrame(peekFrame); }
  }, { passive: true });
  function gestureEnd(e) {
    if (!swipe.active) { return; }
    if (e.pointerId !== undefined && e.pointerId !== swipe.id && e.type === 'pointerup') { return; }
    /* 作业编写中 / 作业全屏展示中：手势一律不响应——避免误滑打断未输完的作业 */
    if (hwEditOpen || drawerFs) { resetGesture(); return; }
    var ended = e.type;
    var dx = e.clientX - swipe.x;
    var dy = e.clientY - swipe.y;
    if (ended !== 'pointerup') {
      /* pointercancel 的坐标常被归零：用最后一次 pointermove 的位置判定 */
      dx = swipe.lx - swipe.x;
      dy = swipe.ly - swipe.y;
    }
    var wasInSheet = swipe.inSheet;
    var wasInWidget = swipe.inWidget;
    var wasInImp = swipe.inImp;
    var wasInDrawer = swipe.inDrawer;
    var wasInUi = swipe.inUi;
    /* 预览条若正在跟着手指，记下它的位置/方向，松开后让真实窗口从这里接上 */
    var peekDx = peekState.dx;
    var peekDir = peekState.dir;
    /* 正常松手：预览条原地淡出；cancel 才让它滑回屏幕外 */
    swipe.active = false;
    swipe.id = null;
    if (ended === 'pointerup') { peekFadeOut(); } else { peekReset(); }
    if (ended !== 'pointerup') {
      drawerDragEnd(false);
      /* 触摸设备原生滚动可能抢走手势，只发 pointercancel 不发 pointerup：
         若取消前已经朝收起方向滑够距离，仍按收起处理，避免“下滑退不出去” */
      if (swipe.inSheet && aboutOpen && dy > 80 && Math.abs(dy) > Math.abs(dx) * 0.6) { closeAbout(); }
      else if (swipe.inWidget && widgetOpen && dy < -80 && Math.abs(dy) > Math.abs(dx) * 0.6) { closeWidget(); }
      return; /* cancel 其余情况只重置，不判定 */
    }
    var vertical = Math.abs(dx) < Math.abs(dy) * 0.6;
    var horizontal = Math.abs(dy) < Math.abs(dx) * 0.6;
    if (wasInImp) {
      /* 重要日编辑器内滑动不触发任何呼出/收起（窗口用 × / 返回 / 主界面按钮关闭） */
      return;
    }
    /* 绿色抽屉开着：向左滑收起。拖动中整块绿板已经跟手，松手按"滑够距离或滑过 30% 宽"
       决定收起，否则回弹；没进入跟手分支时用阈值兜底。起手点不限抽屉内外（暗幕/空白也算），
       斜着滑也放行——只要横向占优即可，避免自然手势被判失败 */
    if (drawerDrag.on) {
      var sheetW = drawerSheet.offsetWidth || 1;
      drawerDragEnd(dx < -60 || -dx > sheetW * 0.3);
      return;
    }
    if (drawerOpen && !swipe.inUi && dx < -50 && Math.abs(dx) > Math.abs(dy) * 0.6) {
      closeDrawer();
      return;
    }
    if (wasInDrawer) {
      /* 抽屉内其余方向不触发任何呼出/收起（编辑中/全屏展示中已在上方统一拦截） */
      return;
    }
    if (wasInWidget) {
      /* 小组件面板内上滑收起（从下滑进入，方向对称） */
      if (dy < -100 && vertical) { closeWidget(); }
      return;
    }
    if (wasInSheet) {
      /* 菜单面板内下滑收起（与上滑呼出阈值对称：80px） */
      if (dy > 80 && vertical) { closeAbout(); }
      return;
    }
    if (wasInUi) {
      /* 考试面板/滚轮弹层/午睡/个性化/更多/数据/重要日添加/快捷导航等窗口内：
         滑动不触发任何呼出或收起（窗口互不打架） */
      return;
    }
    /* 主界面：上滑呼出菜单 / 下滑呼出小组件 / 右滑呼出绿色抽屉（考试进行中、滚轮弹层打开、锁定时禁止）
       有任何窗口开着但手势起点不在窗口内（点在遮罩/空白上）一律忽略，防止互相打架 */
    if (wheelOverlayOpen() || document.body.classList.contains('locked')) { return; }
    if (launchOpen) { return; } /* 快捷导航界面：滑动手势全部禁用 */
    if (aboutOpen || napOpen || sdOpen || indivOpen || moreOpen || dbOpen || impOpen || widgetOpen || drawerOpen) { return; }
    var ep = document.getElementById('examPanel');
    if (ep && !ep.hidden) {
      /* 考试设置面板开着：仅允许下滑收起，其余手势禁用 */
      if (dy > 80 && vertical) { window.__closeExamPanel(); }
      return;
    }
    if (horizontal && dx > 80) { openDrawer(peekDir === 'hw' ? peekDx * PEEK_FOLLOW : null); return; }
    if (!vertical) { return; }
    if (dy < -80) { openAbout(); }
    else if (dy > 80) { openWidget(); }
  }
  /* 触摸屏：启动台内向下拖时阻止原生纵向滚动抢走手势，让“下滑退出”能一直跟到松手；
     向上 / 横向拖动仍交给原生滚动与点击处理 */
  document.addEventListener('touchmove', function (e) {
    if (!swipe.active || !swipe.inSheet || !aboutOpen) { return; }
    var t = e.touches && e.touches[0];
    if (!t) { return; }
    var dy = t.clientY - swipe.y;
    var dx = t.clientX - swipe.x;
    if (dy > 10 && Math.abs(dy) > Math.abs(dx)) { e.preventDefault(); }
  }, { passive: false });
  document.addEventListener('pointerup', gestureEnd);
  document.addEventListener('pointercancel', gestureEnd);
  window.addEventListener('blur', resetGesture);

  /* ---- 卡页切换 ---- */
  document.getElementById('tabNow').addEventListener('click', function () {
    this.classList.add('on');
    document.getElementById('tabPreset').classList.remove('on');
    document.getElementById('paneNow').hidden = false;
    document.getElementById('panePreset').hidden = true;
    if (window.__closeTimePicker) { window.__closeTimePicker(); }
  });
  document.getElementById('tabPreset').addEventListener('click', function () {
    this.classList.add('on');
    document.getElementById('tabNow').classList.remove('on');
    document.getElementById('paneNow').hidden = true;
    document.getElementById('panePreset').hidden = false;
  });

  /* ---- 科目选择 ---- */
  var dualSwitch = document.getElementById('dualSwitch');
  var subjRow = document.getElementById('subjRow');
  var customBtn = document.getElementById('subjCustomBtn');
  var customInput = document.getElementById('subjCustomInput');

  subjRow.addEventListener('click', function (e) {
    var chip = e.target.closest('.subj-chip');
    if (!chip || chip === customBtn) { return; }
    var multi = dualSwitch.classList.contains('on');
    if (multi) {
      /* 双科模式：最多 2 科，第 3 次点击时取消最早选中的一个 */
      var selected = subjRow.querySelectorAll('.subj-chip.on:not(.custom)');
      if (chip.classList.contains('on')) {
        chip.classList.remove('on');
      } else {
        if (selected.length >= 2) {
          selected[0].classList.remove('on');
        }
        chip.classList.add('on');
      }
    } else {
      subjRow.querySelectorAll('.subj-chip').forEach(function (c) { c.classList.remove('on'); });
      chip.classList.add('on');
    }
  });

  /* "其他"自定义输入：点击即选中自身，不选快捷科目 */
  customBtn.addEventListener('click', function () {
    if (customInput.value.trim() === '') { customInput.focus(); return; }
    var multi = dualSwitch.classList.contains('on');
    if (multi) {
      if (customBtn.classList.contains('on')) {
        customBtn.classList.remove('on');
      } else {
        var selected = subjRow.querySelectorAll('.subj-chip.on');
        if (selected.length >= 2) {
          selected[0].classList.remove('on');
        }
        customBtn.classList.add('on');
      }
    } else {
      subjRow.querySelectorAll('.subj-chip').forEach(function (c) { c.classList.remove('on'); });
      customBtn.classList.add('on');
    }
  });
  customInput.addEventListener('click', function (e) { e.stopPropagation(); });
  customInput.addEventListener('input', function () {
    subjRow.querySelectorAll('.subj-chip').forEach(function (c) {
      if (c !== customBtn) { c.classList.remove('on'); }
    });
    customBtn.classList.add('on');
  });

  /* 双科开关 */
  dualSwitch.addEventListener('click', function () {
    this.classList.toggle('on');
  });

  /* ---- 考试时长（即刻页）：± 快捷档，点数字弹精细调节 ---- */
  var timeValEl = document.getElementById('timeVal');
  var timeSec = 3600;
  function fmtDur(sec) {
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = sec % 60;
    if (h > 0) { return m > 0 ? h + '小时' + m + '分' : h + '小时'; }
    if (m > 0) { return s > 0 ? m + '分' + s + '秒' : m + '分钟'; }
    return s + '秒';
  }
  function renderTime() {
    timeValEl.textContent = fmtDur(timeSec);
  }
  document.getElementById('timeMinus').addEventListener('click', function () {
    timeSec = Math.max(60, timeSec - 600);
    renderTime();
  });
  document.getElementById('timePlus').addEventListener('click', function () {
    timeSec = Math.min(4 * 3600, timeSec + 600);
    renderTime();
  });

  /* ---- 时长精细调节弹层：预设档位 + 时/分两列滚轮（复用 wp-* 样式） ---- */
  (function () {
    var overlay = document.getElementById('durOverlay');
    var dlg = overlay.querySelector('.tp-dialog');
    var dpCols = document.getElementById('dpCols');
    var chips = overlay.querySelectorAll('.dp-chip');
    var cols = [
      { el: document.getElementById('dpH'), max: 5, unit: 3600 }, /* 最多 4 小时 */
      { el: document.getElementById('dpM'), max: 60, unit: 60 }
    ];
    var temp = [1, 0];           /* 弹层内未确认的 [时, 分] */
    var desired = [null, null]; /* 点击行后的目标锁定，滚动抵达前忽略中途回写 */
    var itemH = 52;
    var closing = false;
    var closeTimer = 0;

    function pad(n) { return String(n).padStart(2, '0'); }

    /* 构建三列刻度 */
    cols.forEach(function (c) {
      var html = '';
      for (var i = 0; i < c.max; i++) {
        html += '<div class="wp-item" data-i="' + i + '">' + pad(i) + '</div>';
      }
      c.el.innerHTML = html;
      c.items = Array.prototype.slice.call(c.el.children);
    });

    function colIdx(c) {
      var i = Math.round(c.el.scrollTop / itemH);
      return Math.max(0, Math.min(c.items.length - 1, i));
    }
    function paint() {
      cols.forEach(function (c, f) {
        for (var i = 0; i < c.items.length; i++) {
          var d = Math.abs(i - temp[f]);
          c.items[i].classList.toggle('sel', i === temp[f]);
          c.items[i].classList.toggle('near', d === 1);
        }
      });
      var sec = temp[0] * 3600 + temp[1] * 60;
      chips.forEach(function (ch) {
        ch.classList.toggle('on', parseInt(ch.getAttribute('data-sec'), 10) === sec);
      });
    }
    function setCol(c, i, smooth) {
      c.el.scrollTo({ top: i * itemH, behavior: smooth ? 'smooth' : 'auto' });
    }

    /* 滚动/触摸/点击行三合一：原生滚动 + 吸附，同预设时间选择器 */
    cols.forEach(function (c, f) {
      c.el.addEventListener('scroll', function () {
        if (desired[f] !== null) {
          if (colIdx(c) === desired[f]) { desired[f] = null; }
          else { paint(); return; }
        }
        temp[f] = colIdx(c);
        paint();
      });
      c.el.addEventListener('pointerdown', function () { desired[f] = null; });
      c.el.addEventListener('wheel', function () { desired[f] = null; }, { passive: true });

      /* 点击可见行直接滚到该行；拖动后误触发的 click 忽略 */
      var downY = null, moved = false;
      c.el.addEventListener('pointerdown', function (e) { downY = e.clientY; moved = false; });
      c.el.addEventListener('pointermove', function (e) {
        if (downY !== null && Math.abs(e.clientY - downY) > 8) moved = true;
      });
      c.el.addEventListener('click', function (e) {
        var item = e.target.closest('.wp-item');
        if (!item || moved) return;
        var i = parseInt(item.getAttribute('data-i'), 10);
        desired[f] = i;
        temp[f] = i;
        paint();
        setCol(c, i, true);
      });
    });

    /* 预设档位：滚轮平滑滚到对应值 */
    chips.forEach(function (ch) {
      ch.addEventListener('click', function () {
        var sec = parseInt(ch.getAttribute('data-sec'), 10);
        temp = [Math.floor(sec / 3600), Math.floor((sec % 3600) / 60)];
        desired = [null, null];
        setCol(cols[0], temp[0], true);
        setCol(cols[1], temp[1], true);
        paint();
      });
    });

    function openDur() {
      clearTimeout(closeTimer);
      closing = false;
      document.body.classList.add('wheeling'); /* 恢复触摸滚动（滚轮列 pan-y） */
      temp = [Math.floor(timeSec / 3600), Math.floor((timeSec % 3600) / 60)];
      desired = [null, null];
      overlay.hidden = false;
      /* 同步测量定位，不依赖 rAF（后台标签页 rAF 会暂停） */
      itemH = cols[0].items[0].offsetHeight ||
              parseFloat(getComputedStyle(dpCols).getPropertyValue('--wp-item')) || 52;
      setCol(cols[0], temp[0], false);
      setCol(cols[1], temp[1], false);
      paint();
      requestAnimationFrame(function () { overlay.classList.add('show'); });
      setTimeout(function () { overlay.classList.add('show'); }, 60);
    }
    function closeDur() {
      if (overlay.hidden || closing) return;
      closing = true;
      document.body.classList.remove('wheeling');
      overlay.classList.remove('show');
      closeTimer = setTimeout(function () {
        overlay.hidden = true;
        closing = false;
      }, 260);
    }
    function commitDur() {
      /* 提交前瞬时对齐，防止平滑滚动未结束时取到中间值 */
      cols.forEach(function (c, f) { setCol(c, temp[f], false); });
      desired = [null, null];
      temp = [colIdx(cols[0]), colIdx(cols[1])];
      var sec = temp[0] * 3600 + temp[1] * 60;
      if (sec < 60) {
        showToast('时间无效', '考试时长至少 1 分钟');
        dlg.classList.remove('shake');
        void dlg.offsetWidth;
        dlg.classList.add('shake');
        return;
      }
      if (sec > 4 * 3600) {
        showToast('时间无效', '考试时长最多 4 小时');
        dlg.classList.remove('shake');
        void dlg.offsetWidth;
        dlg.classList.add('shake');
        return;
      }
      timeSec = sec;
      renderTime();
      closeDur();
    }

    timeValEl.addEventListener('click', openDur);
    document.getElementById('dpOk').addEventListener('click', commitDur);
    document.getElementById('dpCancel').addEventListener('click', closeDur);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) closeDur(); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !overlay.hidden) closeDur();
    });

    window.__closeDurPicker = closeDur;
  })();

  /* ---- 立刻开始 ---- */
  document.getElementById('examStart').addEventListener('click', function () {
    examPanel.hidden = true;
    startExam({ mode: 'instant', durationSec: timeSec });
  });

  /* ---- 预设：科目选择（复用即刻逻辑，绑定到 subjRow2） ---- */
  var dualSwitch2 = document.getElementById('dualSwitch2');
  var subjRow2 = document.getElementById('subjRow2');
  var customBtn2 = document.getElementById('subjCustomBtn2');
  var customInput2 = document.getElementById('subjCustomInput2');

  function handleSubjClick(row, chip, customB, switchEl) {
    var multi = switchEl.classList.contains('on');
    if (multi) {
      var selected = row.querySelectorAll('.subj-chip.on:not(.custom)');
      if (chip.classList.contains('on')) {
        chip.classList.remove('on');
      } else {
        if (selected.length >= 2) selected[0].classList.remove('on');
        chip.classList.add('on');
      }
    } else {
      row.querySelectorAll('.subj-chip').forEach(function (c) { c.classList.remove('on'); });
      chip.classList.add('on');
    }
    renderPaperBlocks();
  }

  subjRow2.addEventListener('click', function (e) {
    var chip = e.target.closest('.subj-chip');
    if (!chip || chip === customBtn2) { return; }
    handleSubjClick(subjRow2, chip, customBtn2, dualSwitch2);
  });
  customBtn2.addEventListener('click', function () {
    if (customInput2.value.trim() === '') { customInput2.focus(); return; }
    handleSubjClick(subjRow2, customBtn2, customBtn2, dualSwitch2);
  });
  customInput2.addEventListener('click', function (e) { e.stopPropagation(); });
  customInput2.addEventListener('input', function () {
    subjRow2.querySelectorAll('.subj-chip').forEach(function (c) {
      if (c !== customBtn2) c.classList.remove('on');
    });
    customBtn2.classList.add('on');
    renderPaperBlocks();
  });
  dualSwitch2.addEventListener('click', function () {
    this.classList.toggle('on');
    /* 切换双科时，若已选超过1个则只保留第一个 */
    var sel = subjRow2.querySelectorAll('.subj-chip.on');
    if (!this.classList.contains('on') && sel.length > 1) {
      for (var i = 1; i < sel.length; i++) sel[i].classList.remove('on');
    }
    renderPaperBlocks();
  });

  /* 根据选中科目渲染试卷填写块 */
  function getSelectedSubjects(row, customInp) {
    var list = [];
    row.querySelectorAll('.subj-chip.on').forEach(function (c) {
      if (c.classList.contains('custom')) {
        var v = customInp.value.trim();
        if (v) list.push(v);
      } else {
        list.push(c.textContent.trim());
      }
    });
    return list;
  }

  function renderPaperBlocks() {
    var subs = getSelectedSubjects(subjRow2, customInput2);
    var area = document.getElementById('paperArea');
    document.getElementById('paperCard').hidden = subs.length === 0;
    if (subs.length === 0) { area.innerHTML = ''; return; }
    var html = '';
    subs.forEach(function (name, idx) {
      html += '<div class="paper-block">' +
        '<div class="pname">' + name + '</div>' +
        '<div class="paper-row">试卷共 <input type="number" min="1" value="8" class="pp-pages" data-idx="' + idx + '"> 页</div>' +
        '<div class="paper-row">共 <input type="number" min="1" value="6" class="pp-ques" data-idx="' + idx + '"> 大题</div>' +
        '</div>';
    });
    area.innerHTML = html;
  }
  renderPaperBlocks();

  /* ---- 预设：滑动时间选择器（真实可滚动容器 + 强制吸附，鼠标滚轮/触摸滑动皆可） ---- */
  (function () {
    var overlay  = document.getElementById('tpOverlay');
    var colsWrap = document.getElementById('wpCols');
    var hourCol  = document.getElementById('wpHour');
    var minCol   = document.getElementById('wpMin');
    var segBtns  = overlay.querySelectorAll('.tp-seg-btn');
    var segStart = document.getElementById('tpSegStart');
    var segEnd   = document.getElementById('tpSegEnd');
    var pStartInput = document.getElementById('pStart');
    var pEndInput   = document.getElementById('pEnd');
    var pStartText  = document.getElementById('pStartText');
    var pEndText    = document.getElementById('pEndText');

    function pad(n) { return String(n).padStart(2, '0'); }
    function parseHM(s) {
      var a = (s || '0:0').split(':');
      return [parseInt(a[0], 10) || 0, parseInt(a[1], 10) || 0];
    }

    /* 智能默认：开始 = 当前时间向上取整到下一个整 10 分
       （15:54→16:00、16:01→16:10；刚过整点几秒也算下一个，留点准备时间），
       结束 = 开始 +1 小时；跨天/超晚时钳制在当天合法范围内 */
    (function smartDefault() {
      var now = new Date();
      var nowMin = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;
      var startMin = Math.ceil(nowMin / 10) * 10;
      var endMin;
      if (startMin >= 24 * 60) { startMin = 23 * 60 + 50; endMin = 23 * 60 + 59; }
      else { endMin = Math.min(startMin + 60, 23 * 60 + 59); }
      var s = pad(Math.floor(startMin / 60)) + ':' + pad(startMin % 60);
      var e = pad(Math.floor(endMin / 60))   + ':' + pad(endMin % 60);
      pStartInput.value = s;
      pEndInput.value = e;
      pStartText.textContent = s;
      pEndText.textContent = e;
      segStart.textContent = s;
      segEnd.textContent = e;
    })();

    /* committed：已点确定的值；temp：弹层内尚未确认的值，均为 [时, 分] */
    var committed = { start: parseHM(pStartInput.value), end: parseHM(pEndInput.value) };
    var temp = { start: committed.start.slice(), end: committed.end.slice() };
    var who = 'start';
    var itemH = 52;
    var closing = false;
    var closeTimer = 0;

    /* 构建两列刻度：时 00-23；分 00-55（5 分钟步长，12 行） */
    function buildCol(col, count, step) {
      var html = '';
      for (var i = 0; i < count; i++) {
        html += '<div class="wp-item" data-i="' + i + '">' + pad(i * step) + '</div>';
      }
      col.innerHTML = html;
      col._items = Array.prototype.slice.call(col.children);
      col._step = step;
    }
    buildCol(hourCol, 24, 1);
    buildCol(minCol, 12, 5);

    function colIndex(col) {
      var i = Math.round(col.scrollTop / itemH);
      return Math.max(0, Math.min(col._items.length - 1, i));
    }
    function colVal(col) { return colIndex(col) * col._step; }

    /* sel 为实际值（时/分），内部换算为行索引 */
    function paintCol(col, sel) {
      var selIdx = sel / col._step;
      var items = col._items;
      for (var i = 0; i < items.length; i++) {
        var d = Math.abs(i - selIdx);
        items[i].classList.toggle('sel', i === selIdx);
        items[i].classList.toggle('near', d === 1);
      }
    }
    function paintAll() {
      paintCol(hourCol, temp[who][0]);
      paintCol(minCol, temp[who][1]);
    }

    function setCol(col, val, smooth) {
      col.scrollTo({ top: (val / col._step) * itemH, behavior: smooth ? 'smooth' : 'auto' });
    }
    function hmText(k) { return pad(temp[k][0]) + ':' + pad(temp[k][1]); }
    function refreshSeg() {
      segStart.textContent = hmText('start');
      segEnd.textContent = hmText('end');
    }

    /* desired[f]：点击行后的“目标锁定值”。滚动抵达该行前忽略中途位置的回写，
       避免动画途中事件把已选值冲掉；用户触摸/滚轮一介入即释放。 */
    var desired = [null, null];

    function readColsIntoTemp() {
      if (desired[0] === null) { temp[who][0] = colVal(hourCol); }
      if (desired[1] === null) { temp[who][1] = colVal(minCol); }
    }

    /* 滚动：同步实时更新临时值与高亮（滚轮与触摸都走原生滚动；
       不使用 rAF 节流——后台/非激活标签页下 rAF 会被暂停）。
       field：该列写入 temp[who] 的哪个分量，0=时 1=分 */
    function bindCol(col, field) {
      col.addEventListener('scroll', function () {
        if (desired[field] !== null) {
          if (colIndex(col) === desired[field]) { desired[field] = null; }
          else { paintAll(); refreshSeg(); return; }
        }
        readColsIntoTemp();
        paintAll();
        refreshSeg();
      });

      /* 用户手动接管（触摸按下 / 滚轮）即解除目标锁定 */
      col.addEventListener('pointerdown', function () { desired[field] = null; });
      col.addEventListener('wheel', function () { desired[field] = null; }, { passive: true });

      /* 点击可见行直接滚到该行；拖动后误触发的 click 忽略 */
      var downY = null, moved = false;
      col.addEventListener('pointerdown', function (e) { downY = e.clientY; moved = false; });
      col.addEventListener('pointermove', function (e) {
        if (downY !== null && Math.abs(e.clientY - downY) > 8) moved = true;
      });
      col.addEventListener('click', function (e) {
        var item = e.target.closest('.wp-item');
        if (!item || moved) return;
        var i = parseInt(item.getAttribute('data-i'), 10);
        /* 立即落值并锁定，再由平滑滚动抵达确认 */
        desired[field] = i;
        temp[who][field] = i * col._step;
        paintAll();
        refreshSeg();
        setCol(col, temp[who][field], true);
      });
    }
    bindCol(hourCol, 0);
    bindCol(minCol, 1);

    function switchWho(k) {
      who = k;
      desired = [null, null]; /* 切换目标：轮列由程序瞬时重定位，清除旧锁定 */
      segBtns.forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-who') === k);
      });
      setCol(hourCol, temp[k][0], false);
      setCol(minCol, temp[k][1], false);
      paintAll();
      refreshSeg();
    }
    segBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        readColsIntoTemp(); /* 切换前先把当前列位置收进旧目标（尊重锁定） */
        switchWho(btn.getAttribute('data-who'));
      });
    });

    function open(k) {
      clearTimeout(closeTimer);
      closing = false;
      desired = [null, null];
      temp.start = committed.start.slice();
      temp.end   = committed.end.slice();
      refreshSeg();
      overlay.hidden = false;
      document.body.classList.add('wheeling'); /* 恢复触摸滚动（滚轮列 pan-y） */
      who = k;
      segBtns.forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-who') === k);
      });
      /* 读取 offsetHeight 强制同步布局，随后立即定位与高亮，不依赖 rAF
         （后台标签页 rAF 会暂停；offsetHeight 也不受入场 scale 影响） */
      itemH = hourCol._items[0].offsetHeight ||
              parseFloat(getComputedStyle(colsWrap).getPropertyValue('--wp-item')) || 52;
      setCol(hourCol, temp[k][0], false);
      setCol(minCol, temp[k][1], false);
      paintAll();
      /* 入场动画类：rAF 正常时走 rAF，后台标签页用 setTimeout 兜底 */
      requestAnimationFrame(function () { overlay.classList.add('show'); });
      setTimeout(function () { overlay.classList.add('show'); }, 60);
    }

    function close() {
      if (overlay.hidden || closing) return;
      closing = true;
      document.body.classList.remove('wheeling');
      overlay.classList.remove('show');
      closeTimer = setTimeout(function () {
        overlay.hidden = true;
        closing = false;
      }, 260);
    }

    function toMin(k) { return temp[k][0] * 60 + temp[k][1]; }

    function commit() {
      /* 提交前先把当前目标的两列瞬时对齐到 temp，防止平滑滚动未结束时取到中间值 */
      setCol(hourCol, temp[who][0], false);
      setCol(minCol, temp[who][1], false);
      desired = [null, null];
      readColsIntoTemp();
      /* 学校不会凌晨考试：结束时间必须晚于开始时间，不允许跨天 */
      if (toMin('end') <= toMin('start')) {
        switchWho('end');
        showToast('时间无效', '结束时间必须晚于开始时间，请重新设置');
        var dlg = overlay.querySelector('.tp-dialog');
        dlg.classList.remove('shake');
        void dlg.offsetWidth; /* 重启动画 */
        dlg.classList.add('shake');
        return;
      }
      committed.start = temp.start.slice();
      committed.end   = temp.end.slice();
      pStartInput.value = hmText('start');
      pEndInput.value   = hmText('end');
      pStartText.textContent = pStartInput.value;
      pEndText.textContent   = pEndInput.value;
      close();
    }

    document.getElementById('pStartBtn').addEventListener('click', function () { open('start'); });
    document.getElementById('pEndBtn').addEventListener('click', function () { open('end'); });
    document.getElementById('tpOk').addEventListener('click', commit);
    document.getElementById('tpCancel').addEventListener('click', close);
    overlay.addEventListener('click', function (e) { if (e.target === overlay) close(); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !overlay.hidden) close();
    });

    window.__closeTimePicker = close;
  })();

  /* ---- 预设：开始 ---- */
  document.getElementById('presetStart').addEventListener('click', function () {
    var subs = getSelectedSubjects(subjRow2, customInput2);
    if (subs.length === 0) { showToast('提示', '请选择考试科目'); return; }
    var startStr = document.getElementById('pStart').value;
    var endStr = document.getElementById('pEnd').value;
    if (!startStr || !endStr) { showToast('提示', '请填写考试起止时间'); return; }
    var toMin = function (s) { var a = s.split(':'); return parseInt(a[0], 10) * 60 + parseInt(a[1], 10); };
    if (toMin(endStr) <= toMin(startStr)) {
      showToast('时间无效', '结束时间必须晚于开始时间，请重新设置');
      return;
    }
    /* 所选时间段必须落在今天：结束时间已过（如上午设了 8:00~10:00、现在已是下午）则拦截 */
    var now = new Date();
    var nowMin = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;
    if (toMin(endStr) <= nowMin) {
      showToast('时间无效', '所设置的时间范围不在当前时间内');
      return;
    }

    /* 试卷信息 */
    var papers = [];
    var blocks = document.querySelectorAll('#paperArea .paper-block');
    blocks.forEach(function (b, i) {
      var pages = parseInt(b.querySelector('.pp-pages').value) || 0;
      var ques = parseInt(b.querySelector('.pp-ques').value) || 0;
      papers.push({ name: subs[i], pages: pages, ques: ques });
    });

    examPanel.hidden = true;
    startExam({
      mode: 'preset',
      startStr: startStr,
      endStr: endStr,
      subjects: subs,
      papers: papers
    });
  });

  /* ============ 考试主流程 ============ */
  function startExam(cfg) {
    examState.active = true;
    examState.mode = cfg.mode;
    examState.tenWarned = false;
    examState.started = false;
    examState.ended = false;
    if (examState.slider) { examState.slider.value = 1000; }

    if (cfg.mode === 'instant') {
      examState.total = cfg.durationSec;
      examState.remain = examState.total;
      examState.started = true;
      /* 即刻考试也用起止时间戳表达，便于断电/刷新后按真实时间恢复 */
      examState.startTs = Date.now();
      examState.endTs = examState.startTs + cfg.durationSec * 1000;
    } else {
      /* 预设：计算起止时间戳（今天） */
      var now = new Date();
      var sh = parseInt(cfg.startStr.split(':')[0]);
      var sm = parseInt(cfg.startStr.split(':')[1]);
      var eh = parseInt(cfg.endStr.split(':')[0]);
      var em = parseInt(cfg.endStr.split(':')[1]);
      var startTs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), sh, sm, 0).getTime();
      var endTs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), eh, em, 0).getTime();
      if (endTs <= startTs) endTs += 24 * 3600 * 1000; /* 跨天 */
      var toStart0 = Math.max(0, Math.round((startTs - now.getTime()) / 1000));
      examState.startTs = startTs;
      examState.endTs = endTs;
      examState.total = Math.round((endTs - startTs) / 1000);
      examState.subjects = cfg.subjects;
      examState.papers = cfg.papers;
      examState.startTimeText = cfg.startStr;
      examState.endTimeText = cfg.endStr;
      examState.preStartTotal = Math.max(1, toStart0);
      renderExamInfo();
    }

    document.body.classList.add('exam');
    document.body.classList.toggle('preset', cfg.mode === 'preset');
    setImm(true);
    refreshExitBtn();
    renderCountdown();

    if (document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen();
    }

    clearInterval(examState.timer);
    examState.timer = setInterval(tickExam, 1000);
    saveExamSnap(); /* 考试开始即落缓存，防误刷新 */
  }

  /* ============ 考试缓存：进行中保留，刷新/重启后自动恢复；考试结束即清除 ============ */
  var EXAM_KEY = 'badian.exam.v1';
  function saveExamSnap() {
    if (!examState.active) { return; }
    var snap = {
      mode: examState.mode,
      total: examState.total,
      startTs: examState.startTs,
      endTs: examState.endTs,
      started: examState.started,
      subjects: examState.subjects || null,
      papers: examState.papers || null,
      startStr: examState.startTimeText || '',
      endStr: examState.endTimeText || '',
      tenWarned: examState.tenWarned
    };
    try { localStorage.setItem(EXAM_KEY, JSON.stringify(snap)); } catch (e) {}
  }
  function clearExamSnap() {
    try { localStorage.removeItem(EXAM_KEY); } catch (e) {}
  }
  function restoreExam() {
    var snap = null;
    try { snap = JSON.parse(localStorage.getItem(EXAM_KEY) || 'null'); } catch (e) {}
    if (!snap || !snap.mode) { return; }
    var now = Date.now();
    if (!snap.endTs || snap.endTs <= now) { clearExamSnap(); return; } /* 离线期间已考完 */
    examState.active = true;
    examState.mode = snap.mode;
    examState.total = snap.total;
    examState.startTs = snap.startTs;
    examState.endTs = snap.endTs;
    examState.started = !!snap.started;
    examState.tenWarned = !!snap.tenWarned;
    examState.ended = false;
    if (snap.mode === 'instant') {
      examState.remain = Math.max(0, Math.round((snap.endTs - now) / 1000)); /* 按真实流逝时间折算 */
    }
    if (snap.subjects) {
      examState.subjects = snap.subjects;
      examState.papers = snap.papers;
      examState.startTimeText = snap.startStr;
      examState.endTimeText = snap.endStr;
      examState.preStartTotal = Math.max(1, Math.round((snap.endTs - snap.startTs) / 1000));
    }
    if (examState.slider) { examState.slider.value = 1000; }
    document.body.classList.add('exam');
    document.body.classList.toggle('preset', snap.mode === 'preset');
    setImm(true);
    refreshExitBtn();
    renderExamInfo();
    renderCountdown();
    clearInterval(examState.timer);
    examState.timer = setInterval(tickExam, 1000);
    showToast('已恢复考试', '检测到未结束的考试，已自动恢复');
  }

  /* 渲染左上角考试信息 */
  function renderExamInfo() {
    var info = document.getElementById('examInfo');
    if (!examState.subjects) { info.hidden = true; return; }
    info.hidden = false;
    var titleText = examState.subjects.join('、') + '考试';
    var timeText = '时间 ' + examState.startTimeText + ' - ' + examState.endTimeText;
    var html = '<div class="title">' + titleText + '</div>' +
               '<div class="time-line">' + timeText + '</div>';
    if (examState.papers && examState.papers.length > 0) {
      html += '<div class="cols">';
      examState.papers.forEach(function (p) {
        html += '<div class="col paper-line">' + p.name + '：试卷共 ' + p.pages + ' 页，共 ' + p.ques + ' 大题</div>';
      });
      html += '</div>';
    }
    info.innerHTML = html;
  }

  function endExam(autoEnd) {
    examState.active = false;
    clearInterval(examState.timer);
    clearExamSnap(); /* 考试结束（手动或自动）即清除缓存 */
    document.body.classList.remove('exam', 'preset');
    setImm(false);
    refreshExitBtn();
    document.getElementById('examInfo').hidden = true;
    examPanel.hidden = true; /* 退出考试时收起设置面板 */
    if (window.__closeTimePicker) { window.__closeTimePicker(); }

    if (autoEnd) {
      playAlarm(alarm05);
      showToast('考试结束', '考试结束，所有考生立刻停止答卷（点击提示可立即消音）', 15, function () { stopAlarm(alarm05); });
    }
  }

  function tickExam() {
    var nowTs = Date.now();

    if (examState.mode === 'preset' && !examState.started) {
      /* 未开始阶段：倒计时到开始 */
      var toStart = Math.max(0, Math.round((examState.startTs - nowTs) / 1000));
      examState.remain = toStart;
      examState.total = Math.max(1, Math.round((examState.endTs - examState.startTs) / 1000));
      if (toStart <= 0) {
        examState.started = true;
        /* 已在考试进行中：剩余时间 = 结束时间 - 当前时间 */
        examState.remain = Math.max(0, Math.round((examState.endTs - nowTs) / 1000));
        saveExamSnap(); /* 状态从“等待”翻转为“进行中”，同步缓存 */
        playAlarm(alarm02);
        showToast('考试开始', '考试开始，请考生开始答卷', 15, function () { stopAlarm(alarm02); });
      }
      renderCountdown();
      return;
    }

    /* 预设进行中：按真实结束时间倒计时，避免累积误差 */
    if (examState.mode === 'preset') {
      examState.remain = Math.max(0, Math.round((examState.endTs - nowTs) / 1000));
    } else {
      examState.remain = Math.max(0, examState.remain - 1);
    }
    renderCountdown();

    if (examState.slider && examState.total > 0) {
      examState.slider.value = Math.round(examState.remain / examState.total * 1000);
    }

    if (!examState.tenWarned && examState.remain > 0 && examState.remain <= 600) {
      examState.tenWarned = true;
      saveExamSnap(); /* 已提醒标记入缓存，避免恢复后重复提醒 */
      showToast('10分钟后结束', '考试将在10分钟后结束，请考生合理规划时间', 15);
    }

    if (examState.remain <= 0) {
      endExam(true);
    }
  }

  /* 倒计时读数：数字正常大小，时/分/秒单位缩到一半（.cd-u） */
  function cdReadout(r) {
    var h = Math.floor(r / 3600);
    var mm = String(Math.floor((r % 3600) / 60)).padStart(2, '0');
    var ss = String(r % 60).padStart(2, '0');
    var u = function (w) { return '<span class="cd-u">' + w + '</span>'; };
    return (h > 0 ? h + u('小时') : '') + mm + u('分') + ss + u('秒');
  }

  function renderCountdown() {
    var r = examState.remain;

    if (examState.mode === 'preset' && !examState.started) {
      /* 距离考试开始还有 */
      cdText.innerHTML = '距离考试开始还有 ' + cdReadout(r);
      cdBar.style.transform = 'scaleX(1)';
      cdBar.classList.remove('warn');
      return;
    }

    cdText.innerHTML = '剩余 ' + cdReadout(r);

    var pct = examState.total > 0 ? (r / examState.total) : 0;
    cdBar.style.transform = 'scaleX(' + pct + ')';
    cdBar.classList.toggle('warn', pct < 0.05 && examState.active);
  }

  restoreExam(); /* 启动时检查缓存，自动跳回未结束的考试 */

  /* 工程菜单入口已统一：关于页双击版本号（所有模式通用，包括考试模式） */
  /* ---------- 资源完整性校验：只手动触发（工程菜单「校验资源」），启动时不执行 ---------- */
  (function () {
    /* 资源校验不再随启动自动触发（旧版按「每天首次」全量探测数百个文件，把启动画面拖住数秒）；
       现在只在工程菜单点「校验资源」时手动执行 */
    var RES_IMAGES = ["img/bg/0.png","img/bg/1.png","img/bg/2.png","img/bg/3.png","img/favicon.png","img/icon/about.png","img/icon/date.png","img/icon/db.png","img/icon/individuation.png","img/icon/lock.png","img/icon/logo/huaweilogo1.svg","img/icon/logo/logo type3.svg","img/icon/logo/logo01@2x.png","img/icon/screen.png","img/icon/sleep.png","img/icon/svg/02b49aa4-258d-4377-aa9f-294c57d30672.svg","img/icon/svg/034a047c-5de4-4d24-9083-a556ea7f1d60.svg","img/icon/svg/03558545-9c7f-4858-9408-375bd3783e55.svg","img/icon/svg/03abca84-2321-43b5-9ab0-f17a5d8111a7.svg","img/icon/svg/03e04064-3703-4b56-8e7b-cb9acddcdb27.svg","img/icon/svg/043cb1dc-38d9-4b41-85c1-84a34aace964.svg","img/icon/svg/043ee872-81db-4905-b988-35521d3f18be.svg","img/icon/svg/075f2ab8-40c0-4e56-8d38-03dae9da1da0.svg","img/icon/svg/0869bca8-da51-4909-b3be-b9fe7b4a1131.svg","img/icon/svg/08bd7a3a-9fd5-43b6-823d-f2c66d8f39b6.svg","img/icon/svg/090b080a-1df2-4476-a4e0-e91257c58b1f.svg","img/icon/svg/0a4945a0-12cb-4390-a4b9-bfdcf263777c.svg","img/icon/svg/0b218671-dfff-4764-afeb-9ca6fc12d5f5.svg","img/icon/svg/0ded3911-0ef2-4a2c-a67f-640ad413a892.svg","img/icon/svg/0ec0805b-a837-4ac1-9da0-ae9f7bc17035.svg","img/icon/svg/128a1063-c928-425d-a401-285295d30ae8.svg","img/icon/svg/13478854-c60b-40e3-9b12-93dabc093722.svg","img/icon/svg/1789f5ed-20c4-4d28-b3ca-d65560817d20.svg","img/icon/svg/191c81f5-d9ba-4365-8ea7-c0045d1a84c7.svg","img/icon/svg/19470ae8-1710-4000-b29e-aa68f494352f.svg","img/icon/svg/195125ea-c0b2-40e0-bf6b-ba1a4a6ace52.svg","img/icon/svg/1b687298-8280-4f4d-a3e0-58bf12578993.svg","img/icon/svg/1bc58147-4e56-43ce-899a-965c607fecfa.svg","img/icon/svg/1c5fcae1-bd90-4eb9-8f69-c498aed3727f.svg","img/icon/svg/1d09d050-2a93-4b2b-9dd4-780c2537bf87.svg","img/icon/svg/1db8f413-b6d1-4019-ac3c-1c24424a3d1d.svg","img/icon/svg/1f98bcc9-8900-4b9b-b74d-43f224973060.svg","img/icon/svg/200c458b-9919-4a57-80bb-0286f609d0e8.svg","img/icon/svg/203c80aa-3994-42af-9405-25815f04abcc.svg","img/icon/svg/2077336e-37d5-4892-889a-9197acc84fd6.svg","img/icon/svg/20c822fc-81cc-4f20-9144-caa8829e915b.svg","img/icon/svg/20e3e53d-a0b3-4f3b-9e07-bcc8bee0a838.svg","img/icon/svg/210887eb-9201-4dee-96c3-70859dc80c2c.svg","img/icon/svg/21f49ae1-936c-4b9b-8921-fb4fe5e74a28.svg","img/icon/svg/22935a11-6e8d-4075-a5fb-773f53432fb8.svg","img/icon/svg/24283e3b-bf4b-44b8-8b3e-ec3493ec2589.svg","img/icon/svg/284f46bb-e5aa-4130-874c-514bbaa52c91.svg","img/icon/svg/2a2b1fe3-4bb0-443d-b244-f028f7262520.svg","img/icon/svg/2a6a5314-5d53-41fa-b620-03ab30f0b46e.svg","img/icon/svg/2b8f58c3-ed63-4530-98fe-6e346beb503f.svg","img/icon/svg/2e8067f9-fa0c-4dc2-a249-ffde979e3a5f.svg","img/icon/svg/30de5aaa-867a-4888-81e0-c003162aa61d.svg","img/icon/svg/340f78eb-5e5e-49c5-8be6-8657386f0b7d.svg","img/icon/svg/35c818a3-635f-4741-8a63-0ad42abcb727.svg","img/icon/svg/39359ef8-cdcb-4c1d-89fb-ca7163af0395.svg","img/icon/svg/3b917a24-f090-4104-a5fd-18a8766c4b43.svg","img/icon/svg/3df5583c-d442-4c2d-99e2-8f6c679fb95a.svg","img/icon/svg/40895f44-3564-476f-a2c9-1b0abb83a0f9.svg","img/icon/svg/428e84d8-43c4-428a-9a99-af6149c7543c.svg","img/icon/svg/429d7950-cd86-4406-8e87-bef0a25f5d8b.svg","img/icon/svg/4526b459-3200-4356-ae18-075ab95080c1.svg","img/icon/svg/4558cc9f-5e3a-49b0-b929-a666f6ced9cb.svg","img/icon/svg/49f4d57d-80e1-4853-95a2-c2b6c1af1b76.svg","img/icon/svg/4c1230cb-df67-416c-9003-836734470961.svg","img/icon/svg/528e6b5e-5a35-46d5-b9fe-c79293b67aad.svg","img/icon/svg/56703f99-6e2f-4ac9-a194-ecce71974fea.svg","img/icon/svg/56fb44f0-2c81-4563-aa35-8ec107573374.svg","img/icon/svg/58199a87-47c5-4ca3-9276-cb3f43388857.svg","img/icon/svg/59a06515-b7c3-4d11-a2d4-ffa4a2b37fd3.svg","img/icon/svg/59c00bce-a4ba-415e-908c-ddd9240efdac.svg","img/icon/svg/59c25980-a145-4bb8-a4b5-6065d1a39b81.svg","img/icon/svg/5a2a265a-0c96-4e4b-992f-69d0154fd23e.svg","img/icon/svg/5be66cd3-4b58-4954-a78b-b394681d903e.svg","img/icon/svg/617f0f52-67bd-408b-a837-ad59d5c25c12.svg","img/icon/svg/62024109-4869-4107-9127-11f0fcea9915.svg","img/icon/svg/633e2525-ce1d-4d92-ac5e-6e49272a49ad.svg","img/icon/svg/65bae51e-6e6c-486a-9679-a4bc417ecba0.svg","img/icon/svg/667d375c-1c7f-42bf-9e2c-065709f733ae.svg","img/icon/svg/687a55b0-9aba-4944-8d88-57eac0a4029f.svg","img/icon/svg/697c45ac-3172-4303-b2fa-ea4410b20240.svg","img/icon/svg/69a88159-4dc9-42ba-9274-cbfd7a289d3b.svg","img/icon/svg/6d8303db-c516-42f1-8a83-fe67039238c8.svg","img/icon/svg/71d1aaed-7b71-4bc4-9212-7690f1895157.svg","img/icon/svg/7368df75-3e3d-445c-b730-537e15503787.svg","img/icon/svg/764da8d9-146b-4b0c-98eb-d40201395879.svg","img/icon/svg/7890d331-e758-47a7-a299-c044ee4079e3.svg","img/icon/svg/79c4158a-cf1a-48ee-8c4d-25d56f1b5f8c.svg","img/icon/svg/7a275fa3-02de-497e-9a68-f592c2b7b3ee.svg","img/icon/svg/7c1f2091-7102-4c82-8925-455055caf500.svg","img/icon/svg/7c97423f-2d48-4636-b717-fb5df7682df6.svg","img/icon/svg/7d36156a-fd7c-4188-8984-564415d09744.svg","img/icon/svg/7eafabb6-c328-4891-8d6c-6692a53f0e41.svg","img/icon/svg/825a6449-33ac-4075-880e-b3d1fab543ee.svg","img/icon/svg/8271315b-d7e6-4473-ae32-7b7b37b877e6.svg","img/icon/svg/863523e8-4ae3-4bbe-a7e8-7a22011e505d.svg","img/icon/svg/87e73e4d-3484-4623-a498-0de985aea9b6.svg","img/icon/svg/88af2473-3839-47dc-a107-017a6f5b3feb.svg","img/icon/svg/899b5201-1a5e-4ea7-9e84-009e7cc46b38.svg","img/icon/svg/89ce2991-870e-4a5f-b6e5-877a9d0ce193.svg","img/icon/svg/8a2681d3-f23a-423d-bf3e-0c3fbf0a9727.svg","img/icon/svg/8aad3a1d-617e-4635-9434-5adeaba969c5.svg","img/icon/svg/8bb41832-3746-4f53-9f4b-41c46ca6764b.svg","img/icon/svg/8d530877-faa2-4f3c-8ccc-055872322c53.svg","img/icon/svg/8e045b4e-3b91-4c84-8c9d-21f8cbcecc88.svg","img/icon/svg/9263a681-423f-4be6-9661-dc40eb2d2563.svg","img/icon/svg/932badab-7310-4f72-b6b0-b8d12e28d10b.svg","img/icon/svg/98152155-8759-4807-9884-f2c1db5baa0f.svg","img/icon/svg/9877254e-f723-4f89-b71a-e5ea6cd90a5e.svg","img/icon/svg/98edd600-e50d-45e3-991d-4c33b7a53859.svg","img/icon/svg/992ca5d3-24ed-44ae-82ae-8f602ad256c1.svg","img/icon/svg/9b76bf7a-3b3f-45f3-9b48-6d1010c5b80d.svg","img/icon/svg/9bef0ab8-632a-4cd1-9518-df5d604b3f00.svg","img/icon/svg/9d24aa72-d96d-4e81-ba66-0368df82ac33.svg","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo type1-反白@1X.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo type1-反白@2x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo type1-反白@3x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo type1@1X.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo type1@2x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo type1@3x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo type2@1X.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo type2@2x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo type2@3x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo type3@1X.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo type3@2x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo type3@3x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo type4@1X.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo type4@2x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo type4@3x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo-反白@1X.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo-反白@2x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo-反白@3x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo01-反白@1X.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo01-反白@2x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo01-反白@3x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo01@1X.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo01@2x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo01@3x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo02-反白@1X.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo02-反白@2x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo02-反白@3x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo02@1X.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo02@2x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo02@3x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo备份@1X.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo备份@2x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS LOGO/logo备份@3x.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS 图形(圆)LOGO/HMOS_PNG_RGB_150ppi.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS 图形(圆)LOGO/HMOS_PNG_RGB_300ppi.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS 图形(圆)LOGO/HMOS_PNG（White）_RGB_300ppi.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS 图形(方)LOGO/HMOS_PNG_RGB_150ppi.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS 图形(方)LOGO/HMOS_PNG_RGB_300ppi.png","img/icon/svg/PNG+SVG/PNG+SVG/PNG/HarmonyOS 图形(方)LOGO/HMOS_PNG（White）_RGB_300ppi.png","img/icon/svg/PNG+SVG/PNG+SVG/SVG/logo type1-反白.svg","img/icon/svg/PNG+SVG/PNG+SVG/SVG/logo type1.svg","img/icon/svg/PNG+SVG/PNG+SVG/SVG/logo type2.svg","img/icon/svg/PNG+SVG/PNG+SVG/SVG/logo type3.svg","img/icon/svg/PNG+SVG/PNG+SVG/SVG/logo type4.svg","img/icon/svg/PNG+SVG/PNG+SVG/SVG/logo-反白.svg","img/icon/svg/PNG+SVG/PNG+SVG/SVG/logo01-反白.svg","img/icon/svg/PNG+SVG/PNG+SVG/SVG/logo01.svg","img/icon/svg/PNG+SVG/PNG+SVG/SVG/logo02-反白.svg","img/icon/svg/PNG+SVG/PNG+SVG/SVG/logo02.svg","img/icon/svg/PNG+SVG/PNG+SVG/SVG/logo备份.svg","img/icon/svg/a19c85b1-1344-4624-8474-63a2481716a5.svg","img/icon/svg/a30e9f50-f752-420c-ac6d-46a8016c56f8.svg","img/icon/svg/a3d2c5c3-f49a-4cea-bb66-525c75af2bdc.svg","img/icon/svg/a70a6dc3-d931-42d0-a827-1d8e0db3aad3.svg","img/icon/svg/a8572f5b-c751-4e73-9fb8-c5c0b7df7387.svg","img/icon/svg/aada61b9-4b42-4061-a83f-567cf9a90595.svg","img/icon/svg/ac2ce63a-d909-4656-8ab5-3610d2370872.svg","img/icon/svg/ad6d89f2-ba0b-497f-8340-b1e937d1eff7.svg","img/icon/svg/ae12b657-302c-4e82-819a-5e90a041a9eb.svg","img/icon/svg/af83c345-0eef-4687-853d-5ac27e7c9adb.svg","img/icon/svg/b1612251-4352-43db-9bbb-dda5e4b141ff.svg","img/icon/svg/b1a8fca9-e92f-4a79-bd13-ed772444cf5b.svg","img/icon/svg/b7d39019-fb11-4644-a8c3-6c13a0175d33.svg","img/icon/svg/bae8b379-ea42-4c39-8ac4-4dd3a1008700.svg","img/icon/svg/bb8730b6-dbd3-4d46-afbd-8ecb547ea513.svg","img/icon/svg/bccaca92-cfba-489d-9a6f-37e8705e1301.svg","img/icon/svg/c19601a2-7a9a-4579-a6d4-a01fd7e95666.svg","img/icon/svg/c19806ea-594f-4305-b1dc-232c2f99c1cd.svg","img/icon/svg/c1d91275-e861-4bda-ac59-96f17421a3eb.svg","img/icon/svg/c5a6a815-acb4-4e6b-92e6-bd3b2c9556e8.svg","img/icon/svg/caa89638-cd18-4d3b-a8f5-0b720c821901.svg","img/icon/svg/caf1757e-a2b6-4dc1-ae4c-71e64c27f5b5.svg","img/icon/svg/cf0e6c81-82aa-46f1-9cbd-cb5917ba6f1d.svg","img/icon/svg/d0f81e53-ff65-4c6d-b067-a3e022fe5893.svg","img/icon/svg/d3ef29fe-3239-47b8-8c52-22b9c9e34d0b.svg","img/icon/svg/d6e7014c-2a60-430b-a3eb-154a3bc97f5a.svg","img/icon/svg/d99f98dc-414e-417e-bf2b-1d6e15ff5d03.svg","img/icon/svg/da0c1539-77b4-413e-9b5c-16fd4207cfd4.svg","img/icon/svg/da1665a0-531a-41c3-9bd9-b40f508dd810.svg","img/icon/svg/e13e2e04-3577-444d-a800-749a3c533a24.svg","img/icon/svg/e1c259fe-690a-4ea7-ad06-c64bd2f491c7.svg","img/icon/svg/e212f92e-0696-4b48-92a8-6a71b52d1f6e.svg","img/icon/svg/e2ba1681-8e68-4a2c-a33b-91de92d82eb8.svg","img/icon/svg/e9ec7d9f-d8d3-4d57-ac98-67a91da5a3b6.svg","img/icon/svg/eba22769-9cd4-47b3-9d8e-e23ee4104d4e.svg","img/icon/svg/ee5c2962-ea9a-4722-a0cd-7d3cc9735ab5.svg","img/icon/svg/ee74d05d-84a6-4a55-bf24-6150193e3e22.svg","img/icon/svg/efdddce7-6d75-4c62-8b23-0ba07d676623.svg","img/icon/svg/f277cfe5-0957-4559-a599-afde3902f297.svg","img/icon/svg/f3c1a094-446a-41dd-9ec4-a7bfb58850d0.svg","img/icon/svg/f41175dd-a5e3-478c-acca-e77fd5cd1ba3.svg","img/icon/svg/fd672cf5-5d6e-4d73-9cbd-02f247b07940.svg","img/icon/svg/ff265c85-4aeb-4ef5-90bc-8c80bf5b048d.svg","img/icon/svg/fov_to_org.svg","img/icon/svg/ic_Allergies Emergency.svg","img/icon/svg/ic_Blood Emergency.svg","img/icon/svg/ic_Business cards filled.svg","img/icon/svg/ic_Business cards.svg","img/icon/svg/ic_Call 1 Dial.svg","img/icon/svg/ic_Call 1 Dial_line.svg","img/icon/svg/ic_Call 2 Dial.svg","img/icon/svg/ic_Call 2 Dial_line.svg","img/icon/svg/ic_Call HD.svg","img/icon/svg/ic_Call R.svg","img/icon/svg/ic_DTMF.svg","img/icon/svg/ic_Delete.svg","img/icon/svg/ic_Earpiece Emergency.svg","img/icon/svg/ic_Edit Birthday.svg","img/icon/svg/ic_Edit Birthday_filled.svg","img/icon/svg/ic_Edit Group.svg","img/icon/svg/ic_Edit Group_filled.svg","img/icon/svg/ic_Edit Nickname.svg","img/icon/svg/ic_Edit Nickname__filled.svg","img/icon/svg/ic_Edit Relationship.svg","img/icon/svg/ic_Edit Relationship_filled.svg","img/icon/svg/ic_Encryption 1 CT.svg","img/icon/svg/ic_Encryption 2 CT.svg","img/icon/svg/ic_Encryption CT.svg","img/icon/svg/ic_Encryption dialback.svg","img/icon/svg/ic_Encryption dialback_filled.svg","img/icon/svg/ic_Import RCS List.svg","img/icon/svg/ic_Medic Conditions Emergency.svg","img/icon/svg/ic_Medic Emergency.svg","img/icon/svg/ic_Organ Emergency.svg","img/icon/svg/ic_Unimport Rcs List.svg","img/icon/svg/ic_addcontact.svg","img/icon/svg/ic_addcontact_filled.svg","img/icon/svg/ic_ai_photography_normal.svg","img/icon/svg/ic_ai_photography_on.svg","img/icon/svg/ic_brightness_plus.svg","img/icon/svg/ic_brightness_reduce.svg","img/icon/svg/ic_celiakeyboard_bihua.svg","img/icon/svg/ic_celiakeyboard_default.svg","img/icon/svg/ic_celiakeyboard_delete.svg","img/icon/svg/ic_celiakeyboard_enter.svg","img/icon/svg/ic_celiakeyboard_float.svg","img/icon/svg/ic_celiakeyboard_handwritten.svg","img/icon/svg/ic_celiakeyboard_menu.svg","img/icon/svg/ic_celiakeyboard_menu_language.svg","img/icon/svg/ic_celiakeyboard_onehand.svg","img/icon/svg/ic_celiakeyboard_spell.svg","img/icon/svg/ic_celiakeyboard_switch_majuscule.svg","img/icon/svg/ic_celiakeyboard_switch_minuscule.svg","img/icon/svg/ic_celiakeyboard_thumb_mode.svg","img/icon/svg/ic_celiakeyboard_traditional_input.svg","img/icon/svg/ic_celiakeyboard_wubi_input.svg","img/icon/svg/ic_celiakeyboard_zhuyin.svg","img/icon/svg/ic_cloud_synchronization.svg","img/icon/svg/ic_contact_ans_vvm.svg","img/icon/svg/ic_contact_call_1_dial_wifi_dial.svg","img/icon/svg/ic_contact_call_1_hd_dial.svg","img/icon/svg/ic_contact_call_1_volte_dial.svg","img/icon/svg/ic_contact_call_1_volte_dl_center_dial.svg","img/icon/svg/ic_contact_call_1_vowifi_default_dial.svg","img/icon/svg/ic_contact_call_1_vowifi_dl_center_dial.svg","img/icon/svg/ic_contact_call_1_voz4g_dial.svg","img/icon/svg/ic_contact_call_1_vozwifi_dl_dial.svg","img/icon/svg/ic_contact_call_1_wifi_dial.svg","img/icon/svg/ic_contact_call_2_hd_dial.svg","img/icon/svg/ic_contact_call_2_volte_dial.svg","img/icon/svg/ic_contact_call_2_volte_dl_center_dial.svg","img/icon/svg/ic_contact_call_2_vowifi_default_dial.svg","img/icon/svg/ic_contact_call_2_vowifi_dl_center_dial.svg","img/icon/svg/ic_contact_call_2_voz4g_dial.svg","img/icon/svg/ic_contact_call_2_wifi_dial.svg","img/icon/svg/ic_contact_switch_voicemail.svg","img/icon/svg/ic_contacts_5G.svg","img/icon/svg/ic_contacts_HD.svg","img/icon/svg/ic_contacts_calllog_doubleline_1.svg","img/icon/svg/ic_contacts_calllog_doubleline_2.svg","img/icon/svg/ic_contacts_calllog_doubleline_3.svg","img/icon/svg/ic_contacts_calllog_doubleline_4.svg","img/icon/svg/ic_contacts_calllog_volte.svg","img/icon/svg/ic_contacts_calllog_vowifi.svg","img/icon/svg/ic_contacts_calllog_vowifi_default.svg","img/icon/svg/ic_contacts_calllog_voz4g.svg","img/icon/svg/ic_contacts_card_single.svg","img/icon/svg/ic_contacts_empty.svg","img/icon/svg/ic_contacts_hicall_s.svg","img/icon/svg/ic_contacts_hicall_s_filled.svg","img/icon/svg/ic_contacts_incoming_filled.svg","img/icon/svg/ic_contacts_missed_filled.svg","img/icon/svg/ic_contacts_out_filled.svg","img/icon/svg/ic_contacts_rcs_incoming.svg","img/icon/svg/ic_contacts_rcs_missed.svg","img/icon/svg/ic_contacts_rcs_out.svg","img/icon/svg/ic_contacts_rcs_refuse.svg","img/icon/svg/ic_contacts_refuse_filled.svg","img/icon/svg/ic_contacts_video call missed.svg","img/icon/svg/ic_contacts_video call out.svg","img/icon/svg/ic_contacts_video_call incoming.svg","img/icon/svg/ic_contacts_video_call refuse.svg","img/icon/svg/ic_contacts_voicemaile.svg","img/icon/svg/ic_contacts_voicemaile_filled.svg","img/icon/svg/ic_contacts_volte details Voz_m.svg","img/icon/svg/ic_controlcenter_dark_filled.svg","img/icon/svg/ic_details Volte.svg","img/icon/svg/ic_details voWiFI.svg","img/icon/svg/ic_device_band.svg","img/icon/svg/ic_device_band_filled.svg","img/icon/svg/ic_device_battery_earphone_case02.svg","img/icon/svg/ic_device_battery_earphone_case03.svg","img/icon/svg/ic_device_battery_earphone_case05.svg","img/icon/svg/ic_device_earphone.svg","img/icon/svg/ic_device_earphone_bluetooth.svg","img/icon/svg/ic_device_earphone_bluetooth_filled.svg","img/icon/svg/ic_device_earphone_filled.svg","img/icon/svg/ic_device_earphone_h2.svg","img/icon/svg/ic_device_earphone_h2_filled.svg","img/icon/svg/ic_device_earphone_h2_left.svg","img/icon/svg/ic_device_earphone_h2_left_filled.svg","img/icon/svg/ic_device_earphone_h2_right.svg","img/icon/svg/ic_device_earphone_h2_right_filled.svg","img/icon/svg/ic_device_earphone_hero.svg","img/icon/svg/ic_device_earphone_hero_filled.svg","img/icon/svg/ic_device_earphone_hero_left.svg","img/icon/svg/ic_device_earphone_hero_left_filled.svg","img/icon/svg/ic_device_earphone_hero_right.svg","img/icon/svg/ic_device_earphone_hero_right_filled.svg","img/icon/svg/ic_device_earphone_mermaid.svg","img/icon/svg/ic_device_earphone_mermaid_filled.svg","img/icon/svg/ic_device_earphone_mermaid_left.svg","img/icon/svg/ic_device_earphone_mermaid_left_filled.svg","img/icon/svg/ic_device_earphone_mermaid_right.svg","img/icon/svg/ic_device_earphone_mermaid_right_filled.svg","img/icon/svg/ic_device_earphone_nile.svg","img/icon/svg/ic_device_earphone_nile_filled.svg","img/icon/svg/ic_device_earphone_otter.svg","img/icon/svg/ic_device_earphone_otter_filled.svg","img/icon/svg/ic_device_earphone_otter_left.svg","img/icon/svg/ic_device_earphone_otter_left_filled.svg","img/icon/svg/ic_device_earphone_otter_right.svg","img/icon/svg/ic_device_earphone_otter_right_filled.svg","img/icon/svg/ic_device_earphone_roc.svg","img/icon/svg/ic_device_earphone_roc_filled.svg","img/icon/svg/ic_device_earphone_shark.svg","img/icon/svg/ic_device_earphone_shark_filled.svg","img/icon/svg/ic_device_earphone_shark_left.svg","img/icon/svg/ic_device_earphone_shark_left_filled.svg","img/icon/svg/ic_device_earphone_shark_right.svg","img/icon/svg/ic_device_earphone_shark_right_filled.svg","img/icon/svg/ic_device_earphone_walrus.svg","img/icon/svg/ic_device_earphone_walrus_filled.svg","img/icon/svg/ic_device_earphone_walrus_left.svg","img/icon/svg/ic_device_earphone_walrus_left_filled.svg","img/icon/svg/ic_device_earphone_walrus_right.svg","img/icon/svg/ic_device_earphone_walrus_right_filled.svg","img/icon/svg/ic_device_foldablescreen.svg","img/icon/svg/ic_device_foldablescreen_filled.svg","img/icon/svg/ic_device_glass.svg","img/icon/svg/ic_device_glass_filled.svg","img/icon/svg/ic_device_kidswatch.svg","img/icon/svg/ic_device_kidswatch_filled.svg","img/icon/svg/ic_device_matebook.svg","img/icon/svg/ic_device_matebook_filled.svg","img/icon/svg/ic_device_pad.svg","img/icon/svg/ic_device_pad_filled.svg","img/icon/svg/ic_device_smartscreen.svg","img/icon/svg/ic_device_smartscreen_filled.svg","img/icon/svg/ic_device_sound.svg","img/icon/svg/ic_device_sound_ai.svg","img/icon/svg/ic_device_sound_ai_filled.svg","img/icon/svg/ic_device_sound_cm510.svg","img/icon/svg/ic_device_sound_cm510_filled.svg","img/icon/svg/ic_device_sound_cm530.svg","img/icon/svg/ic_device_sound_cm530_filled.svg","img/icon/svg/ic_device_sound_filled.svg","img/icon/svg/ic_device_soundx.svg","img/icon/svg/ic_device_soundx_filled.svg","img/icon/svg/ic_device_vrglass.svg","img/icon/svg/ic_device_vrglass_filled.svg","img/icon/svg/ic_device_watch.svg","img/icon/svg/ic_device_watch_filled.svg","img/icon/svg/ic_device_watch_fit.svg","img/icon/svg/ic_device_watch_fit_filled.svg","img/icon/svg/ic_edit company.svg","img/icon/svg/ic_edit company_filled.svg","img/icon/svg/ic_encryption_cmcc.svg","img/icon/svg/ic_encryption_cmcc_filled.svg","img/icon/svg/ic_free.svg","img/icon/svg/ic_gallery_album_compose.svg","img/icon/svg/ic_gallery_album_damage_video.svg","img/icon/svg/ic_gallery_aperture.svg","img/icon/svg/ic_gallery_blur.svg","img/icon/svg/ic_gallery_blur_actived.svg","img/icon/svg/ic_gallery_collage.svg","img/icon/svg/ic_gallery_create.svg","img/icon/svg/ic_gallery_discover.svg","img/icon/svg/ic_gallery_fliter_10.svg","img/icon/svg/ic_gallery_frame_overlay_aperture.svg","img/icon/svg/ic_gallery_frame_overlay_burst.svg","img/icon/svg/ic_gallery_frame_overlay_camera_livephoto.svg","img/icon/svg/ic_gallery_frame_overlay_rectify.svg","img/icon/svg/ic_gallery_frame_overlay_soundphoto.svg","img/icon/svg/ic_gallery_fullscreen.svg","img/icon/svg/ic_gallery_info_aperture_for_black_bg.svg","img/icon/svg/ic_gallery_list_damage.svg","img/icon/svg/ic_gallery_map_all.svg","img/icon/svg/ic_gallery_material_select_checkbo.svg","img/icon/svg/ic_gallery_move_in_10.svg","img/icon/svg/ic_gallery_move_out.svg","img/icon/svg/ic_gallery_nocloud_light.svg","img/icon/svg/ic_gallery_not_this_person.svg","img/icon/svg/ic_gallery_photoedit_crop_16_9.svg","img/icon/svg/ic_gallery_photoedit_crop_1_1.svg","img/icon/svg/ic_gallery_photoedit_crop_21_9.svg","img/icon/svg/ic_gallery_photoedit_crop_2_3.svg","img/icon/svg/ic_gallery_photoedit_crop_3_2.svg","img/icon/svg/ic_gallery_photoedit_crop_3_4.svg","img/icon/svg/ic_gallery_photoedit_crop_4_3.svg","img/icon/svg/ic_gallery_photoedit_crop_9_16.svg","img/icon/svg/ic_gallery_photoedit_crop_9_21.svg","img/icon/svg/ic_gallery_photoedit_more.svg","img/icon/svg/ic_gallery_rectify.svg","img/icon/svg/ic_gallery_rename.svg","img/icon/svg/ic_gallery_set.svg","img/icon/svg/ic_gallery_sort_order.svg","img/icon/svg/ic_gallery_sort_reverse.svg","img/icon/svg/ic_gallery_sync.svg","img/icon/svg/ic_gallery_wallpaper_scrollable.svg","img/icon/svg/ic_gallery_wallpaper_scrollable_actived.svg","img/icon/svg/ic_merge.svg","img/icon/svg/ic_normal_white_grid_7z.svg","img/icon/svg/ic_normal_white_grid_amr.svg","img/icon/svg/ic_normal_white_grid_ape.svg","img/icon/svg/ic_normal_white_grid_applications.svg","img/icon/svg/ic_normal_white_grid_audio.svg","img/icon/svg/ic_normal_white_grid_calendar.svg","img/icon/svg/ic_normal_white_grid_chm.svg","img/icon/svg/ic_normal_white_grid_compress.svg","img/icon/svg/ic_normal_white_grid_contacts.svg","img/icon/svg/ic_normal_white_grid_doc.svg","img/icon/svg/ic_normal_white_grid_documents.svg","img/icon/svg/ic_normal_white_grid_download.svg","img/icon/svg/ic_normal_white_grid_flac.svg","img/icon/svg/ic_normal_white_grid_folder(empty).svg","img/icon/svg/ic_normal_white_grid_folder.svg","img/icon/svg/ic_normal_white_grid_html.svg","img/icon/svg/ic_normal_white_grid_image.svg","img/icon/svg/ic_normal_white_grid_log.svg","img/icon/svg/ic_normal_white_grid_m4a.svg","img/icon/svg/ic_normal_white_grid_mp3.svg","img/icon/svg/ic_normal_white_grid_pdf.svg","img/icon/svg/ic_normal_white_grid_pptx.svg","img/icon/svg/ic_normal_white_grid_rar.svg","img/icon/svg/ic_normal_white_grid_txt.svg","img/icon/svg/ic_normal_white_grid_unknown.svg","img/icon/svg/ic_normal_white_grid_video.svg","img/icon/svg/ic_normal_white_grid_wav.svg","img/icon/svg/ic_normal_white_grid_wma.svg","img/icon/svg/ic_normal_white_grid_xls.svg","img/icon/svg/ic_normal_white_grid_xml.svg","img/icon/svg/ic_normal_white_grid_zip.svg","img/icon/svg/ic_power_off.svg","img/icon/svg/ic_privacy_statement.svg","img/icon/svg/ic_public_add.svg","img/icon/svg/ic_public_add_filled.svg","img/icon/svg/ic_public_add_norm.svg","img/icon/svg/ic_public_add_norm_filled.svg","img/icon/svg/ic_public_albums.svg","img/icon/svg/ic_public_albums_filled.svg","img/icon/svg/ic_public_app.svg","img/icon/svg/ic_public_app_filled.svg","img/icon/svg/ic_public_appstore.svg","img/icon/svg/ic_public_appstore_filled.svg","img/icon/svg/ic_public_arrow_left.svg","img/icon/svg/ic_public_arrow_left_filled.svg","img/icon/svg/ic_public_arrow_right.svg","img/icon/svg/ic_public_arrow_right_filled.svg","img/icon/svg/ic_public_arrow_up_0.svg","img/icon/svg/ic_public_back.svg","img/icon/svg/ic_public_backtotop.svg","img/icon/svg/ic_public_battery.svg","img/icon/svg/ic_public_battery_filled.svg","img/icon/svg/ic_public_bluetooth.svg","img/icon/svg/ic_public_bluetooth_filled.svg","img/icon/svg/ic_public_bluetooth_off.svg","img/icon/svg/ic_public_bluetooth_off_filled.svg","img/icon/svg/ic_public_brightness.svg","img/icon/svg/ic_public_brightness_filled.svg","img/icon/svg/ic_public_calendar.svg","img/icon/svg/ic_public_calendar_filled.svg","img/icon/svg/ic_public_camera.svg","img/icon/svg/ic_public_camera_filled.svg","img/icon/svg/ic_public_cancel.svg","img/icon/svg/ic_public_cancel_filled.svg","img/icon/svg/ic_public_car.svg","img/icon/svg/ic_public_car_filled.svg","img/icon/svg/ic_public_cards.svg","img/icon/svg/ic_public_cards_filled.svg","img/icon/svg/ic_public_clean.svg","img/icon/svg/ic_public_clean_filled.svg","img/icon/svg/ic_public_clock.svg","img/icon/svg/ic_public_clock_filled.svg","img/icon/svg/ic_public_close.svg","img/icon/svg/ic_public_close_filled.svg","img/icon/svg/ic_public_cloud_download.svg","img/icon/svg/ic_public_cloud_upload.svg","img/icon/svg/ic_public_code.svg","img/icon/svg/ic_public_code_filled.svg","img/icon/svg/ic_public_collect.svg","img/icon/svg/ic_public_collected.svg","img/icon/svg/ic_public_comments.svg","img/icon/svg/ic_public_comments_filled.svg","img/icon/svg/ic_public_community_messages.svg","img/icon/svg/ic_public_community_messages_filled.svg","img/icon/svg/ic_public_connection.svg","img/icon/svg/ic_public_connection_filled.svg","img/icon/svg/ic_public_contacts.svg","img/icon/svg/ic_public_contacts_filled.svg","img/icon/svg/ic_public_contacts_group.svg","img/icon/svg/ic_public_contacts_group_filled.svg","img/icon/svg/ic_public_copy.svg","img/icon/svg/ic_public_copy_filled.svg","img/icon/svg/ic_public_delete.svg","img/icon/svg/ic_public_delete_filled.svg","img/icon/svg/ic_public_deselect_all.svg","img/icon/svg/ic_public_detail.svg","img/icon/svg/ic_public_detail_filled.svg","img/icon/svg/ic_public_devices_phone.svg","img/icon/svg/ic_public_devices_phone_filled.svg","img/icon/svg/ic_public_donotdisturb.svg","img/icon/svg/ic_public_donotdisturb_filled.svg","img/icon/svg/ic_public_download.svg","img/icon/svg/ic_public_download_filled.svg","img/icon/svg/ic_public_drag_handle.svg","img/icon/svg/ic_public_drag_handle_filled.svg","img/icon/svg/ic_public_drawer.svg","img/icon/svg/ic_public_drawer_filled.svg","img/icon/svg/ic_public_edit.svg","img/icon/svg/ic_public_edit_filled.svg","img/icon/svg/ic_public_email.svg","img/icon/svg/ic_public_email_filled.svg","img/icon/svg/ic_public_email_send.svg","img/icon/svg/ic_public_email_send_filled.svg","img/icon/svg/ic_public_emoji.svg","img/icon/svg/ic_public_emoji_filled.svg","img/icon/svg/ic_public_enlarge.svg","img/icon/svg/ic_public_error.svg","img/icon/svg/ic_public_face.svg","img/icon/svg/ic_public_face_filled.svg","img/icon/svg/ic_public_fail.svg","img/icon/svg/ic_public_fail_filled.svg","img/icon/svg/ic_public_fast.svg","img/icon/svg/ic_public_fast_filled.svg","img/icon/svg/ic_public_favor.svg","img/icon/svg/ic_public_favor_filled.svg","img/icon/svg/ic_public_file.svg","img/icon/svg/ic_public_file_filled.svg","img/icon/svg/ic_public_flashlight.svg","img/icon/svg/ic_public_flashlight_filled.svg","img/icon/svg/ic_public_folder.svg","img/icon/svg/ic_public_folder_filled.svg","img/icon/svg/ic_public_forbid.svg","img/icon/svg/ic_public_forbid_filled.svg","img/icon/svg/ic_public_gps.svg","img/icon/svg/ic_public_gps_filled.svg","img/icon/svg/ic_public_help.svg","img/icon/svg/ic_public_help_filled.svg","img/icon/svg/ic_public_highlight.svg","img/icon/svg/ic_public_highlight_filled.svg","img/icon/svg/ic_public_history.svg","img/icon/svg/ic_public_home.svg","img/icon/svg/ic_public_home_filled.svg","img/icon/svg/ic_public_input_code.svg","img/icon/svg/ic_public_input_scan.svg","img/icon/svg/ic_public_input_search.svg","img/icon/svg/ic_public_input_voice.svg","img/icon/svg/ic_public_keyboard.svg","img/icon/svg/ic_public_list_add_light.svg","img/icon/svg/ic_public_list_add_transparent.svg","img/icon/svg/ic_public_list_cycle.svg","img/icon/svg/ic_public_list_deleted.svg","img/icon/svg/ic_public_list_remove.svg","img/icon/svg/ic_public_lock.svg","img/icon/svg/ic_public_lock_filled.svg","img/icon/svg/ic_public_message.svg","img/icon/svg/ic_public_message_filled.svg","img/icon/svg/ic_public_mobile_data.svg","img/icon/svg/ic_public_mobile_data_filled.svg","img/icon/svg/ic_public_more.svg","img/icon/svg/ic_public_more_filled.svg","img/icon/svg/ic_public_more_list.svg","img/icon/svg/ic_public_move.svg","img/icon/svg/ic_public_move_filled.svg","img/icon/svg/ic_public_multiscreen.svg","img/icon/svg/ic_public_navigation.svg","img/icon/svg/ic_public_navigation_filled.svg","img/icon/svg/ic_public_notes.svg","img/icon/svg/ic_public_notes_filled.svg","img/icon/svg/ic_public_ok.svg","img/icon/svg/ic_public_ok_filled.svg","img/icon/svg/ic_public_order_play.svg","img/icon/svg/ic_public_password_unvisible.svg","img/icon/svg/ic_public_password_visible.svg","img/icon/svg/ic_public_password_visible_filled.svg","img/icon/svg/ic_public_pause.svg","img/icon/svg/ic_public_pause_norm.svg","img/icon/svg/ic_public_phone.svg","img/icon/svg/ic_public_phone_filled.svg","img/icon/svg/ic_public_picture.svg","img/icon/svg/ic_public_picture_filled.svg","img/icon/svg/ic_public_play.svg","img/icon/svg/ic_public_play_last.svg","img/icon/svg/ic_public_play_next.svg","img/icon/svg/ic_public_play_norm.svg","img/icon/svg/ic_public_printer.svg","img/icon/svg/ic_public_privacy.svg","img/icon/svg/ic_public_quickstart.svg","img/icon/svg/ic_public_quickstart_filled.svg","img/icon/svg/ic_public_quit.svg","img/icon/svg/ic_public_random.svg","img/icon/svg/ic_public_reduce.svg","img/icon/svg/ic_public_refresh.svg","img/icon/svg/ic_public_remove.svg","img/icon/svg/ic_public_remove_filled.svg","img/icon/svg/ic_public_reset.svg","img/icon/svg/ic_public_ring.svg","img/icon/svg/ic_public_ring_filled.svg","img/icon/svg/ic_public_ring_off.svg","img/icon/svg/ic_public_ring_off_filled.svg","img/icon/svg/ic_public_rotate.svg","img/icon/svg/ic_public_save.svg","img/icon/svg/ic_public_save_filled.svg","img/icon/svg/ic_public_scan.svg","img/icon/svg/ic_public_scan_filled.svg","img/icon/svg/ic_public_sd.svg","img/icon/svg/ic_public_sd_filled.svg","img/icon/svg/ic_public_search.svg","img/icon/svg/ic_public_search_filled.svg","img/icon/svg/ic_public_security.svg","img/icon/svg/ic_public_security_filled.svg","img/icon/svg/ic_public_select all.svg","img/icon/svg/ic_public_send.svg","img/icon/svg/ic_public_send_filled.svg","img/icon/svg/ic_public_settings.svg","img/icon/svg/ic_public_settings_filled.svg","img/icon/svg/ic_public_share.svg","img/icon/svg/ic_public_share_filled.svg","img/icon/svg/ic_public_shuffle.svg","img/icon/svg/ic_public_sift.svg","img/icon/svg/ic_public_sim.svg","img/icon/svg/ic_public_sim_filled.svg","img/icon/svg/ic_public_single_cycle.svg","img/icon/svg/ic_public_sound.svg","img/icon/svg/ic_public_sound_filled.svg","img/icon/svg/ic_public_sound_off.svg","img/icon/svg/ic_public_sound_off_filled.svg","img/icon/svg/ic_public_spinner.svg","img/icon/svg/ic_public_spinner_small.svg","img/icon/svg/ic_public_stopwatch.svg","img/icon/svg/ic_public_stopwatch_filled.svg","img/icon/svg/ic_public_storage.svg","img/icon/svg/ic_public_storage_filled.svg","img/icon/svg/ic_public_switch_audio.svg","img/icon/svg/ic_public_switch_camera.svg","img/icon/svg/ic_public_text.svg","img/icon/svg/ic_public_text_filled.svg","img/icon/svg/ic_public_themes.svg","img/icon/svg/ic_public_themes_filled.svg","img/icon/svg/ic_public_thumbsup.svg","img/icon/svg/ic_public_thumbsup_filled.svg","img/icon/svg/ic_public_time.svg","img/icon/svg/ic_public_time_filled.svg","img/icon/svg/ic_public_timer.svg","img/icon/svg/ic_public_timer_filled.svg","img/icon/svg/ic_public_todo.svg","img/icon/svg/ic_public_todo_filled.svg","img/icon/svg/ic_public_topping.svg","img/icon/svg/ic_public_topping_filled.svg","img/icon/svg/ic_public_translate_c2e.svg","img/icon/svg/ic_public_translate_e2c.svg","img/icon/svg/ic_public_unlock.svg","img/icon/svg/ic_public_unlock_filled.svg","img/icon/svg/ic_public_upgrade.svg","img/icon/svg/ic_public_upgrade_filled.svg","img/icon/svg/ic_public_upload.svg","img/icon/svg/ic_public_upload_filled.svg","img/icon/svg/ic_public_view_grid.svg","img/icon/svg/ic_public_view_list.svg","img/icon/svg/ic_public_view_list_filled.svg","img/icon/svg/ic_public_voice.svg","img/icon/svg/ic_public_voice_filled.svg","img/icon/svg/ic_public_volume_down.svg","img/icon/svg/ic_public_volume_down_filled.svg","img/icon/svg/ic_public_wireless_projection.svg","img/icon/svg/ic_public_wireless_projection_filled.svg","img/icon/svg/ic_public_wlan.svg","img/icon/svg/ic_public_wlan_filled.svg","img/icon/svg/ic_public_worldclock.svg","img/icon/svg/ic_public_worldclock_filled.svg","img/icon/svg/ic_puzzle.svg","img/icon/svg/ic_questionnaire.svg","img/icon/svg/ic_rotate_position_normal.svg","img/icon/svg/ic_search_ocr.svg","img/icon/svg/ic_search_things.svg","img/icon/svg/ic_search_title.svg","img/icon/svg/ic_shortcut_discover.svg","img/icon/svg/ic_shortcut_favorite.svg","img/icon/svg/ic_shortcut_gallery.svg","img/icon/svg/ic_sound_shake.svg","img/icon/svg/ic_stat_sys_sim1.svg","img/icon/svg/ic_stat_sys_sim2.svg","img/icon/svg/ic_template.svg","img/icon/svg/ic_unlock_3d.svg","img/icon/svg/ic_volte.svg","img/icon/svg/ic_volte_1.svg","img/icon/svg/ic_wifi.svg","img/icon/svg/ic_wifi6+-lock.svg","img/icon/svg/ic_wifi6+.svg","img/icon/svg/ic_wifi6+_error.svg","img/icon/svg/ic_wifi6+_prohibit.svg","img/icon/svg/ic_wifi6+_risk.svg","img/icon/svg/ic_wifi6.svg","img/icon/svg/ic_wifi6_error.svg","img/icon/svg/ic_wifi6_lock.svg","img/icon/svg/ic_wifi6_prohibit.svg","img/icon/svg/ic_wifi6_risk.svg","img/icon/svg/ic_wlan.svg","img/icon/svg/ic_wlan_error.svg","img/icon/svg/ic_wlan_hotpot.svg","img/icon/svg/ic_wlan_lock.svg","img/icon/svg/ic_wlan_prohibit.svg","img/icon/svg/ic_wlan_risk.svg","img/icon/svg/ic_woz4G.svg","img/icon/svg/org_to_fov.svg","img/login.png"];  /* img 下全部 png / svg + 四时壁纸 bg/0~3.png */
    var RES_AUDIO  = ["aud/Alarm02.wav","aud/Alarm05.wav"];   /* aud 下内置提示音（音乐/视频改为用户上传到媒体库） */

    /* 启动画面「校验资源」阶段等待的 Promise：恒为 null —— 启动时不做文件校验，
       该阶段只等界面图标/字体/组件就绪，立即放行，启动更快 */
    window.__resProbe = null;
    window.__resProgress = { done: 0, total: RES_IMAGES.length + RES_AUDIO.length };

    /* 图片：Image 的 onload / onerror 双协议（file:// 与 http://）都可靠 */
    function probeImg(url) {
      return new Promise(function (res) {
        var im = new Image();
        im.onload = function () { res(true); };
        im.onerror = function () { res(false); };
        im.src = url;
      });
    }

    /* 音频：audio 元素的元数据事件判在否，超时按"存在"处理以免误报 */
    function probeAudio(url) {
      return new Promise(function (res) {
        var a = document.createElement('audio');
        var settled = false;
        function ok() { if (!settled) { settled = true; res(true); } }
        function bad() { if (!settled) { settled = true; res(false); } }
        a.preload = 'metadata';
        a.addEventListener('loadedmetadata', ok, { once: true });
        a.addEventListener('canplay', ok, { once: true });
        a.addEventListener('error', bad, { once: true });
        setTimeout(ok, 6000);   /* 手动校验才跑，超时略短，避免等太久；超时按"存在"处理以免误报 */
        a.src = url;
      });
    }

    /* 并发限流：图标文件数以百计，一次全发会打爆请求，分批探测更稳 */
    var probes = RES_IMAGES.map(function (u) {
      return function () { return probeImg(u).then(function (v) { return v ? null : u; }); };
    }).concat(RES_AUDIO.map(function (u) {
      return function () { return probeAudio(u).then(function (v) { return v ? null : u; }); };
    }));

    function runLimited(tasks, limit) {
      var results = new Array(tasks.length);
      var next = 0;
      function worker() {
        if (next >= tasks.length) { return Promise.resolve(); }
        var i = next++;
        return tasks[i]().then(function (v) {
          results[i] = v;
          window.__resProgress.done++;   /* 供启动画面显示「校验资源（百分比）」 */
          return worker();
        });
      }
      var pool = [];
      for (var k = 0; k < Math.min(limit, tasks.length); k++) { pool.push(worker()); }
      return Promise.all(pool).then(function () { return results; });
    }

    /* 缺失弹窗：只有手动校验发现缺失时才出现（启动时不再自动弹） */
    function showMissing(missing) {
      var box = document.getElementById('resMissing');
      var sub = document.getElementById('resMissingSub');
      var list = document.getElementById('resMissingList');
      var skip = document.getElementById('resMissingSkip');
      if (!box) { return; }
      if (sub) { sub.textContent = '共缺失 ' + missing.length + ' 个文件，请检查文件是否完整：'; }
      if (list) {
        list.innerHTML = '';
        missing.forEach(function (u) {
          var row = document.createElement('div');
          row.textContent = u;
          list.appendChild(row);
        });
      }
      box.classList.remove('show');
      box.hidden = false;
      void box.offsetWidth;
      requestAnimationFrame(function () { box.classList.add('show'); });
      setTimeout(function () { box.classList.add('show'); }, 60); /* 后台标签页 rAF 兜底 */
      if (skip) {
        skip.onclick = function () {
          box.classList.remove('show');
          setTimeout(function () { box.hidden = true; }, 300);
        };
      }
    }

    /* 手动校验入口（工程菜单「校验资源」/ 控制台 window.__resCheckNow()）：
       启动时完全不触发，只有被调用才全量探测，返回 Promise<缺失文件数组>（空数组 = 资源完整） */
    window.__resCheckNow = function (onProgress) {
      window.__resProgress.done = 0;
      if (typeof onProgress !== 'function') { onProgress = null; }
      var timer = onProgress ? setInterval(function () { onProgress(window.__resProgress); }, 120) : null;
      return runLimited(probes, 16).then(function (results) {
        if (timer) { clearInterval(timer); }
        if (onProgress) { onProgress(window.__resProgress, true); }
        var missing = results.filter(Boolean);
        if (missing.length) { showMissing(missing); }
        return missing;
      }, function (e) {
        if (timer) { clearInterval(timer); }
        return [];
      });
    };
  })();

  /* ========== 实况胶囊（程序内图层） ==========
     跟随主窗口显示，不受独立透明窗口合成问题影响。
     规则：
       锁定 → 锁定胶囊（最高优先级，不受 focused 影响）
       失焦 → 指示灯（午睡紫 / 其它蓝）
       有焦点 + 考试 → 考试胶囊
       有焦点 + 午睡进行中 → 午睡胶囊（主界面与其它界面都显示）
       有焦点 + 主界面 → 隐藏（时钟是兜底信息）
       有焦点 + 其它界面 → 时间胶囊（HH:MM，无秒、无图标） */
  (function () {
    var el = document.getElementById('lcCapsule');
    if (!el) { return; }
    var ring = document.getElementById('lcRing');
    var ico = document.getElementById('lcIco');
    var titleEl = document.getElementById('lcTitle');
    var subEl = document.getElementById('lcSub');
    if (!ring || !ico || !titleEl || !subEl) { return; }

    var RING_C = 2 * Math.PI * 12;
    var NAP_KEY = 'badian.nap.v1';
    var focused = document.hasFocus();
    var mode = 'hidden';
    var tone = '';

    function getScene() {
      var b = document.body;
      if (b.classList.contains('locked')) { return 'lock'; }
      if (b.classList.contains('exam')) { return 'exam'; }
      var isHome = !b.classList.contains('sheet-mode')
                && !b.classList.contains('drawer-fs')
                && !b.classList.contains('hw-edit');
      return isHome ? 'home' : 'time';
    }

    function todayAt(hm) {
      var p = String(hm || '').split(':');
      var h = parseInt(p[0], 10), m = parseInt(p[1], 10);
      if (isNaN(h) || isNaN(m)) { return 0; }
      var d = new Date();
      d.setHours(h, m, 0, 0);
      return d.getTime();
    }

    function napInfo() {
      var cfg = null;
      try { cfg = JSON.parse(localStorage.getItem(NAP_KEY) || 'null'); } catch (e) {}
      var now = Date.now(), startTs = 0, endTs = 0, active = false;
      if (cfg && cfg.enabled) {
        startTs = todayAt(cfg.start);
        endTs = todayAt(cfg.end);
        if (endTs <= startTs) { endTs = startTs + 60000; }
        active = now >= startTs && now < endTs;
      }
      if (window.__badianNapOn === true) {
        if (!startTs) { startTs = now; endTs = now + 30 * 60000; }
        if (endTs <= now) { endTs = now + Math.max(60000, endTs - startTs); }
        active = true;
      }
      return { active: active, startTs: startTs, endTs: endTs };
    }

    function hhmm(ts) {
      var d = new Date(ts);
      return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    }

    function render() {
      var nap = napInfo();
      var scene = getScene();
      var next;
      // 锁定态最高优先级：窗口强制常驻，胶囊始终显示锁定提示
      if (scene === 'lock') {
        next = 'locked';
      } else if (!focused) {
        next = 'dot';
      } else if (scene === 'exam') {
        next = 'exam';
      } else if (nap.active) {
        next = 'nap';
      } else if (scene === 'time') {
        next = 'time';
      } else {
        next = 'hidden';
      }

      if (next !== mode) {
        mode = next;
        el.setAttribute('data-mode', mode);
      }
      // 锁定态覆盖一切 tone，用独立的 lock 配色
      var nextTone;
      if (scene === 'lock') {
        nextTone = 'lock';
      } else {
        nextTone = nap.active ? 'nap' : (scene === 'exam' ? 'exam' : 'cool');
      }
      if (nextTone !== tone) {
        tone = nextTone;
        el.setAttribute('data-tone', tone);
      }

      if (mode === 'dot' || mode === 'hidden') { return; }

      if (mode === 'locked') {
        ico.textContent = '\uD83D\uDD12'; /* 🔒 */
        titleEl.textContent = '已锁定';
        subEl.textContent = '';
        return;
      }
      if (mode === 'time') {
        var d = new Date();
        titleEl.textContent = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
        return;
      }
      if (mode === 'exam') {
        ico.textContent = '\u270E';
        titleEl.textContent = '考试中';
        subEl.textContent = '';
        return;
      }
      /* 午睡 */
      ico.textContent = '\u263E';
      titleEl.textContent = '午睡模式';
      var total = Math.max(1, nap.endTs - nap.startTs);
      var left = Math.max(0, nap.endTs - Date.now());
      ring.style.strokeDasharray = String(RING_C);
      ring.style.strokeDashoffset = (RING_C * (1 - left / total)).toFixed(2);
      subEl.textContent = hhmm(nap.endTs) + ' 唤醒 · 剩余 ' + Math.ceil(left / 60000) + ' 分钟';
    }

    window.addEventListener('focus', function () { focused = true; render(); });
    window.addEventListener('blur', function () { focused = false; render(); });
    new MutationObserver(render).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    setInterval(render, 1000);
    render();
  })();

  /* 启动即推送一次桌面作业快照：桌面层小组件窗先于主界面创建，不能等抽屉打开才推 */
  hwPushDesktopSnapshot(loadHw2());

  /* 启动画面：主界面初始化脚本执行完毕 */
  if (window.__bootDone) { window.__bootDone('app'); }

  /* ===== 底部快捷按钮闲置淡出 =====
     15 秒无鼠标移动（触摸屏以点击/触摸为准）给 body 加 ui-idle，
     按钮缓缓淡回低透明度毛玻璃态；任何移动/点击立即移除并重新计时。
     中间的 Dock 不监听此类名，完全不受影响 */
  (function () {
    var IDLE_MS = 15000, timer = null;
    function wake() {
      document.body.classList.remove('ui-idle');
      clearTimeout(timer);
      timer = setTimeout(function () { document.body.classList.add('ui-idle'); }, IDLE_MS);
    }
    ['mousemove', 'pointerdown', 'wheel', 'keydown', 'touchstart'].forEach(function (ev) {
      window.addEventListener(ev, wake, { passive: true });
    });
    wake();
  })();

  /* ===== 无障碍模式（读屏友好层）=====
     不代替读屏软件，只把界面整理成读屏软件读得懂的样子：
     1) 图标按钮补齐朗读名称（title / 图片 alt → aria-label）；
     2) 启动台内可以用方向键在磁贴间移动、回车进入、Esc 退出；
     3) 开启后给出清晰的焦点框，并用 aria-live 播报打开/关闭状态。
     开关状态存 localStorage，键名不带 badian. 前缀：新建用户清空 badian.* 时不会被一起清掉。 */
  (function () {
    var KEY = 'badianA11y';
    var on = false;
    var liveEl = null;
    var observer = null;

    var aboutSheetEl = document.getElementById('aboutSheet');
    var lpSearchEl = document.getElementById('lpSearch');
    var lpGridEl = document.getElementById('lpGrid');
    var fViewEl = document.getElementById('lpFolderView');
    var swBtn = document.getElementById('startA11y');
    var dotEl = document.getElementById('a11yDot');   /* 启动台「无障碍」磁贴右上角的运行圆点 */
    var fxArtRow = document.getElementById('fxArtRow');
    var fxHintEl = document.getElementById('fxA11yHint');
    var FX_PREV_KEY = 'badianA11yFxPrev';             /* 开启前的渲染模式，关闭时还原 */
    var prevFocus = null;

    function readFlag() {
      try { return localStorage.getItem(KEY) === '1'; } catch (e) { return false; }
    }
    function writeFlag(v) {
      try { localStorage.setItem(KEY, v ? '1' : '0'); } catch (e) {}
    }

    function ensureLive() {
      if (liveEl && liveEl.parentNode) { return liveEl; }
      liveEl = document.createElement('div');
      liveEl.className = 'sr-live';
      liveEl.setAttribute('role', 'status');
      liveEl.setAttribute('aria-live', 'polite');
      document.body.appendChild(liveEl);
      return liveEl;
    }
    /* 播报：只在无障碍模式开启时生效，普通用户完全感知不到 */
    function say(msg) {
      if (!on || !msg) { return; }
      var el = ensureLive();
      el.textContent = ''; /* 先清空，内容重复时也能再念一遍 */
      setTimeout(function () { el.textContent = msg; }, 40);
    }
    window.__a11ySay = say;

    /* 图标按钮补朗读名：没有文字的按钮读屏只会念「按钮」，这里用 title / 图片 alt 兜底 */
    function nameIt(el) {
      if (!el || el.nodeType !== 1) { return; }
      if (el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby')) { return; }
      if ((el.textContent || '').replace(/\s+/g, '')) { return; } /* 自带文字，不用补 */
      var name = el.getAttribute('title') || '';
      if (!name) {
        var im = el.querySelector('img[alt]');
        name = im ? (im.getAttribute('alt') || '') : '';
      }
      if (name) { el.setAttribute('aria-label', name); }
    }
    function decorate(root) {
      var scope = (root && root.nodeType === 1) ? root : document;
      nameIt(scope);
      var list = scope.querySelectorAll('button, [role="button"], [role="switch"]');
      for (var i = 0; i < list.length; i++) { nameIt(list[i]); }
    }
    /* 动态生成的界面（Dock 重绘、列表刷新）也要补名字 */
    function observe() {
      if (observer || !window.MutationObserver) { return; }
      observer = new MutationObserver(function (records) {
        for (var i = 0; i < records.length; i++) {
          var added = records[i].addedNodes;
          for (var j = 0; j < added.length; j++) {
            if (added[j] && added[j].nodeType === 1) { decorate(added[j]); }
          }
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }

    function paintSwitch() {
      if (!swBtn) { return; }
      swBtn.classList.toggle('on', on);
      swBtn.setAttribute('aria-checked', on ? 'true' : 'false');
    }

    /* 无障碍模式 → 固定极速渲染（去掉重模糊与动效），艺术模式锁死；关闭时还原原来的选择 */
    function syncFxLock() {
      if (dotEl) { dotEl.classList.toggle('on', on); } /* 磁贴右上角圆点：开启即绿 */
      if (fxArtRow) {
        fxArtRow.classList.toggle('is-locked', on);
        if (on) { fxArtRow.setAttribute('aria-disabled', 'true'); }
        else { fxArtRow.removeAttribute('aria-disabled'); }
      }
      if (fxHintEl) { fxHintEl.hidden = !on; }
      if (on) {
        if (indivCfg.fx !== 'fast') {
          try { localStorage.setItem(FX_PREV_KEY, indivCfg.fx); } catch (e) {}
          indivCfg.fx = 'fast';
          saveIndivCfg();
          refreshIndivUI();
        }
      } else {
        var prevFx = '';
        try { prevFx = localStorage.getItem(FX_PREV_KEY) || ''; } catch (e) {}
        if (prevFx === 'art' && indivCfg.fx === 'fast') {
          indivCfg.fx = 'art';
          saveIndivCfg();
          refreshIndivUI();
        }
        try { localStorage.removeItem(FX_PREV_KEY); } catch (e) {}
      }
    }

    function apply(next, quiet) {
      on = !!next;
      writeFlag(on);
      document.documentElement.classList.toggle('a11y', on);
      paintSwitch();
      syncFxLock();
      applyOpts();
      if (on) { decorate(document); observe(); }
      if (!quiet) { say(on ? '无障碍模式已开启' : '无障碍模式已关闭'); }
    }

    /* ---- 六项单独控制（大字号 / 加粗 / 高对比 / 关动画 / 大指针 / 十字定位） ----
       默认全开；总开关关掉时一律不生效。开关状态存本地，键名同样不带 badian. 前缀。 */
    var OPT_KEY = 'badianA11yOpts';
    var OPT_NAMES = { zoom: '大字号', bold: '加粗', contrast: '高对比', nomotion: '关动画', cursor: '大指针', cross: '十字定位' };
    var opts = null;

    function readOpts() {
      var o = {};
      for (var k in OPT_NAMES) { o[k] = 1; } /* 没存过 = 全开 */
      try {
        var raw = JSON.parse(localStorage.getItem(OPT_KEY) || 'null');
        if (raw) {
          for (var k2 in OPT_NAMES) {
            if (typeof raw[k2] !== 'undefined') { o[k2] = raw[k2] ? 1 : 0; }
          }
        }
      } catch (e) {}
      return o;
    }
    function saveOpts() {
      try { localStorage.setItem(OPT_KEY, JSON.stringify(opts)); } catch (e) {}
    }
    function paintOpts() {
      var btns = document.querySelectorAll('#subA11y .a11y-opt');
      for (var i = 0; i < btns.length; i++) {
        var k = btns[i].getAttribute('data-a11y');
        var v = !!(on && opts && opts[k]); /* 格子显示的是「当前是否生效」：总开关关着就是全灰 */
        btns[i].classList.toggle('on', v);
        btns[i].setAttribute('aria-pressed', v ? 'true' : 'false');
      }
    }
    function applyOpts() {
      var root = document.documentElement;
      root.classList.toggle('hc', !!(on && opts.contrast));
      root.classList.toggle('nomo', !!(on && opts.nomotion));
      root.classList.toggle('bigcur', !!(on && opts.cursor));
      root.classList.toggle('crossimg', !!(on && opts.cross));
      root.classList.toggle('bold', !!(on && opts.bold));
      /* 大字号：桌面版走 webFrame 整页缩放（浏览器体验版没有这个接口，自动跳过） */
      var api = window.electronAPI;
      if (api && typeof api.setZoom === 'function') {
        try { api.setZoom(on && opts.zoom ? 1.25 : 1); } catch (e) {}
      }
      paintOpts();
    }

    var optGrid = document.getElementById('a11yGrid');
    if (optGrid) {
      optGrid.addEventListener('click', function (e) {
        var btn = e.target.closest ? e.target.closest('.a11y-opt') : null;
        if (!btn) { return; }
        var k = btn.getAttribute('data-a11y');
        if (!k || !OPT_NAMES[k]) { return; }
        opts[k] = opts[k] ? 0 : 1;
        saveOpts();
        if (!on) { apply(true, true); } /* 总开关没开时点单项：顺手把总开关打开，效果立刻可见 */
        applyOpts();
        say(OPT_NAMES[k] + (opts[k] ? '已开启' : '已关闭'));
      });
    }

    /* ---- 十字光标：跟随指针的红白十字 ---- */
    var crossEl = null;
    function ensureCross() {
      if (crossEl && crossEl.parentNode) { return crossEl; }
      crossEl = document.createElement('div');
      crossEl.className = 'a11y-cross';
      crossEl.setAttribute('aria-hidden', 'true');
      crossEl.innerHTML =
        '<svg viewBox="0 0 64 64" aria-hidden="true">' +
        '<g fill="none" stroke="#ffffff" stroke-width="6" stroke-linecap="round">' +
        '<path d="M32 5v17M32 42v17M5 32h17M42 32h17"/></g>' +
        '<g fill="none" stroke="#e01b1b" stroke-width="2.4" stroke-linecap="round">' +
        '<path d="M32 5v17M32 42v17M5 32h17M42 32h17"/></g>' +
        '<circle cx="32" cy="32" r="3.2" fill="#e01b1b" stroke="#ffffff" stroke-width="1.2"/></svg>';
      document.body.appendChild(crossEl);
      return crossEl;
    }
    document.addEventListener('pointermove', function (e) {
      if (!on || !opts.cross) { return; }
      var el = ensureCross();
      el.style.transform = 'translate3d(' + e.clientX + 'px,' + e.clientY + 'px,0)';
    }, { passive: true });

    /* ---- 启动台键盘操作：方向键按屏幕位置找最近的磁贴，回车直接进入 ---- */
    function lpItems() {
      var host = (fViewEl && !fViewEl.hidden) ? fViewEl : lpGridEl;
      if (!host) { return []; }
      var sel = (host === fViewEl) ? '.lp-tile' : '.lp-tile, .lp-folder';
      return Array.prototype.slice.call(host.querySelectorAll(sel)).filter(function (t) {
        return t.style.display !== 'none' && t.getClientRects().length > 0;
      });
    }
    function centerOf(el) {
      var r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }
    function moveFocus(dir) {
      /* 搜索框里按上键：已经在最上面，不再钻进网格 */
      if (dir === 'up' && document.activeElement === lpSearchEl) { return; }
      var list = lpItems();
      if (!list.length) { return; }
      var cur = document.activeElement;
      if (list.indexOf(cur) < 0) { list[0].focus(); return; } /* 还没落焦点：先落到第一个 */
      var c = centerOf(cur);
      var best = null, bestScore = Infinity;
      for (var i = 0; i < list.length; i++) {
        var it = list[i];
        if (it === cur) { continue; }
        var o = centerOf(it);
        var dx = o.x - c.x, dy = o.y - c.y;
        var main, side;
        if (dir === 'left') { if (dx > -4) { continue; } main = -dx; side = Math.abs(dy); }
        else if (dir === 'right') { if (dx < 4) { continue; } main = dx; side = Math.abs(dy); }
        else if (dir === 'up') { if (dy > -4) { continue; } main = -dy; side = Math.abs(dx); }
        else { if (dy < 4) { continue; } main = dy; side = Math.abs(dx); }
        var score = main + side * 2; /* 同方向优先，其次才看横向偏差 */
        if (score < bestScore) { bestScore = score; best = it; }
      }
      if (best) { best.focus(); return; }
      /* 第一排再往上：回到顶部搜索框，形成「搜索 ↔ 网格」的闭环 */
      if (dir === 'up' && lpSearchEl && !(fViewEl && !fViewEl.hidden)) { lpSearchEl.focus(); }
    }

    document.addEventListener('keydown', function (e) {
      if (!aboutOpen || e.altKey || e.ctrlKey || e.metaKey) { return; }
      var k = e.key;
      if (k === 'ArrowUp' || k === 'ArrowDown' || k === 'ArrowLeft' || k === 'ArrowRight') {
        /* 搜索框里左右键是移动光标，不能抢；上下键则离开搜索框进入网格 */
        if (document.activeElement === lpSearchEl && (k === 'ArrowLeft' || k === 'ArrowRight')) { return; }
        e.preventDefault();
        moveFocus(k === 'ArrowUp' ? 'up' : k === 'ArrowDown' ? 'down' : k === 'ArrowLeft' ? 'left' : 'right');
        return;
      }
      if (k === 'Escape' || k === 'Esc' || e.keyCode === 27) {
        if (fViewEl && !fViewEl.hidden) { return; } /* 文件夹展开层自己处理 Esc，先关它 */
        /* 启动台上还压着别的窗口（个性化 / 关于…）时，Esc 归那一层，不能连启动台一起关掉 */
        var t = e.target;
        if (t && t.nodeType === 1 && t !== document.body && t !== document.documentElement &&
            aboutSheetEl && !aboutSheetEl.contains(t)) { return; }
        e.preventDefault();
        closeAbout();
      }
    });

    /* 启动台打开/关闭时：落焦点 + 播报（钩子由 openAbout / closeAbout 调用） */
    window.__lpOnOpen = function () {
      prevFocus = document.activeElement;
      if (!on) { return; }
      if (aboutSheetEl) { decorate(aboutSheetEl); }
      if (lpSearchEl) {
        try { lpSearchEl.focus({ preventScroll: true }); } catch (err) {
          try { lpSearchEl.focus(); } catch (err2) {}
        }
      }
      say('启动台，方向键选择，回车打开');
    };
    window.__lpOnClose = function () {
      say('已关闭启动台');
      if (on && prevFocus && prevFocus.focus && document.contains(prevFocus)) {
        try { prevFocus.focus({ preventScroll: true }); } catch (err) {
          try { prevFocus.focus(); } catch (err2) {}
        }
      }
      prevFocus = null;
    };

    if (swBtn) {
      /* 设置 → 无障碍 → 总开关：与向导里那个左下角按钮写同一个键 */
      swBtn.addEventListener('click', function () { apply(!on); });
    }
    opts = readOpts();          /* 六项开关：没存过就是全开 */
    apply(readFlag(), true);    /* 启动时静默套用上次的选择 */
  })();
