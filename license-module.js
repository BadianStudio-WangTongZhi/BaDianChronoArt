// WebForge Electron 许可证校验模块（独立文件，由 main.js require 加载）
// 模块作用域隔离：内部变量不会与 main.js 任何变量冲突。
// 参数在 apply_settings 写入时替换 __LIC_*__ 占位符。
const _c = require('crypto'), _f = require('fs'), _p = require('path'), _o = require('os');

const _cfg = { en: false, tp: 'expiry', ex: '', us: 100 };
const _sd = '36e3f5b9c1ed48be8632dc47ecb10efc';

// 计数持久化：产物 exe 同目录随包隐藏文件（.lic_<seed8>，随产物文件夹走，不依赖 %LOCALAPPDATA%）。
// 说明：Electron 的 exe 运行中被系统锁定无法写自身，故用同目录文件（与 WebView2/全栈的
// "写 EXE 自身" 等价：都是随产物走、拷贝即跟随、无系统目录依赖）。
function _lic_fp() { return _p.join(_p.dirname(process.execPath), '.lic_' + (_sd.slice(0, 8) || 'default')); }
function _k() { return _c.createHash('sha256').update(_sd).digest().slice(0, 32); }
function _iv() { return _c.createHash('sha256').update(_sd + ':iv').digest().slice(0, 16); }
function _e(buf) { const c = _c.createCipheriv('aes-256-cbc', _k(), _iv()); return Buffer.concat([c.update(buf), c.final()]); }
function _d(buf) { try { const c = _c.createDecipheriv('aes-256-cbc', _k(), _iv()); return Buffer.concat([c.update(buf), c.final()]); } catch (e) { return null; } }
function _mh(s) { const h = _c.createHash('sha256').update(s + ',' + _sd).digest('hex'); return h.slice(0, 8); }

function _rd(fp) {
  try {
    let d = _f.readFileSync(fp); let m = '</html>'; let p = d.lastIndexOf(m);
    if (p < 0) return null; p += m.length; if (p + 4 > d.length) return null;
    let l = d.readUInt32LE(p); if (p + 4 + l > d.length || l < 1 || l > 4096) return null;
    let cph = d.slice(p + 4, p + 4 + l); let pt = _d(cph); if (!pt) return null;
    let s = pt.toString().replace(/\0+$/, '');
    let a = s.split(',');
    if (a.length < 3) return null;
    let lcg = parseInt(a[0].replace('cg:', '')) || 0, lct = parseInt(a[1].replace('ct:', '')) || 0, lma = a[2].replace('mh:', '');
    if (_mh('cg:' + a[0].slice(3) + ',ct:' + a[1].slice(3)) !== lma) return null;
    return { cg: lcg, ct: lct };
  } catch (e) { return null; }
}

function _wr(fp, newCg, newCt) {
  try {
    let d; try { d = _f.readFileSync(fp); } catch (e) { d = null; }
    let m = '</html>';
    let p = -1;
    if (d) { p = d.lastIndexOf(m); }
    if (p < 0) { d = Buffer.from('</html>'); p = 0; }
    p += m.length; let cur = _rd(fp) || { cg: 0, ct: 0 };
    let wcg = newCg !== null ? Math.max(newCg, cur.cg || 0) : cur.cg || 0;
    let wct = newCt !== null ? newCt : cur.ct || 0;
    let base = 'cg:' + wcg + ',ct:' + wct; let ma = _mh(base);
    let pt = Buffer.from(base + ',mh:' + ma); let ctb = _e(pt);
    let out = Buffer.alloc(p + 4 + ctb.length); d.copy(out, 0, 0, p);
    out.writeUInt32LE(ctb.length, p); ctb.copy(out, p + 4);
    _f.mkdirSync(_p.dirname(fp), { recursive: true });
    _f.writeFileSync(fp, out);
  } catch (e) {}
}

// 返回 true=允许运行，false=拦截（超限/过期）
module.exports = function licCheck() {
  try {
    if (!_cfg.en) return true;
    if (_cfg.tp === 'expiry') {
      let now = Date.now(), ex = Date.parse(_cfg.ex);
      if (!isNaN(ex) && now > ex) return false;
      _wr(_lic_fp(), Math.floor(Date.now() / 1000), null);
      return true;
    }
    if (_cfg.tp === 'uses') {
      let max = parseInt(_cfg.us) || 999999;
      let fp = _lic_fp(); let cur = _rd(fp);
      let uct = cur ? cur.ct : 0;
      if (uct >= max) return false;
      _wr(fp, null, uct + 1);
      return true;
    }
    return true;
  } catch (e) { return true; }
};
