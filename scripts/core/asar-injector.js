/**
 * Antigravity Harness Stats - 三通道引导器代码生成、v2.35+ 适配、主进程原生热推与 ASAR 无损注入
 */

'use strict';

const path = require('path');
const {
  ofs,
  EXT_VERSION,
  MARKER_START,
  MARKER_END,
  LOCAL_APPDATA,
  HARNESS_DATA_DIR,
  withPatchTxnLock,
  getAgPaths
} = require('./constants-and-paths');
const {
  isAgRunning,
  isDirectoryJunction,
  detectAndSaveJunctionTarget
} = require('./process-and-junction');
const {
  parseAsarBuffer,
  readAsarEntryText,
  inspectAsarFile,
  buildModifiedAsarBuffer,
  writeAsarWithLockEvasion
} = require('./asar-archive');
const { syncZhPatchStateIfPresent } = require('./zh-patch-sync');

function stripHarnessBlock(code) {
  if (typeof code !== 'string') return code;
  let result = code;
  while (true) {
    const sIdx = result.indexOf(MARKER_START);
    if (sIdx === -1) break;
    const eIdx = result.indexOf(MARKER_END, sIdx);
    if (eIdx === -1) break;
    const before = result.slice(0, sIdx).replace(/(?:\r?\n)?[ \t]*$/, '');
    const rawAfter = result.slice(eIdx + MARKER_END.length);
    const after = rawAfter.replace(/^[ \t]*(?:\r?\n(?=\r?\n|[ \t]*$))?/, '');
    result = before + after;
  }
  return result;
}

/**
 * 通道 1：注入到 dist/preload.js 尾部的固定轻量 IPC 引导器
 * 按需拉取外置 resources/harness-stats.js，后续扩展升级不改动 app.asar 字节偏移。
 */
function buildPreloadInjectionBlock() {
  return `\n${MARKER_START}
(() => {
  try {
    if (window.parent !== window) return;
    const _el = require('electron');
    const injectViaPreload = async () => {
      try {
        if (!location.protocol.startsWith('http')) return;
        if (!_el || !_el.ipcRenderer || typeof _el.ipcRenderer.invoke !== 'function') return;
        const code = await _el.ipcRenderer.invoke('__agy_harness_stats_get_script__');
        if (!code || typeof code !== 'string') return;
        if (_el.webFrame && typeof _el.webFrame.executeJavaScript === 'function') {
          await _el.webFrame.executeJavaScript(code).catch(() => {});
          return;
        }
        if (!document.documentElement) return;
        if (document.getElementById('agy-harness-stats-mainworld-loader')) return;
        const s = document.createElement('script');
        s.id = 'agy-harness-stats-mainworld-loader';
        s.textContent = code;
        (document.head || document.documentElement).appendChild(s);
      } catch {}
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', injectViaPreload, { once: true });
    } else {
      injectViaPreload();
    }
    if (document.readyState !== 'complete') {
      window.addEventListener('load', injectViaPreload, { once: true });
    }
  } catch (e) {
    console.error('[HarnessStats Preload] inject error:', e);
  }
})();
${MARKER_END}\n`;
}

/**
 * 通道 2：注入到 dist/main.js 顶部的全局主进程钩子
 *   - 监听 app.on('web-contents-created')：全面适配 BrowserWindow 与 WebContentsView (2.29.1 ~ 2.35.0+)
 *   - 原生热重载与热卸载监听 (fs.watchFile)：无需开启 CDP 调试端口，更新或卸载 resources/harness-stats.js
 *     即自动向所有已打开的主窗口毫秒级原生推送热更新或热清理！
 *   - 自愈回写与更新接管代理：拦截 '--updated' 转交 update_runner.vbs，并按需自检拉起守护进程
 */
function buildMainProcessInjectionBlock() {
  return `\n${MARKER_START}
(function() {
  try {
    const _el = require('electron');
    if (!_el || _el.__agyHarnessMainHookInstalled) return;
    _el.__agyHarnessMainHookInstalled = true;

    const _fs = require('fs');
    const _path = require('path');
    const _cp = require('child_process');

    const _resScriptPath = _path.join(process.resourcesPath || '', 'harness-stats.js');
    const _liveHubWcs = new Set();
    const _extVersion = ${JSON.stringify(EXT_VERSION)};

    function _resolveAppDataDir() {
      if (process.platform === 'win32') {
        return _path.join(process.env.APPDATA || '', 'AntigravityHarnessStats');
      }
      const home = process.env.HOME || '';
      if (process.platform === 'darwin') {
        return _path.join(home, 'Library', 'Application Support', 'AntigravityHarnessStats');
      }
      return _path.join(process.env.XDG_CONFIG_HOME || _path.join(home, '.config'), 'AntigravityHarnessStats');
    }

    // 主进程运行态信标：仅在 app ready（已取得单实例锁）后写入，供守护进程与 doctor 精确校验当前实例是否加载补丁
    function _writeLiveHookBeacon() {
      try {
        const dir = _resolveAppDataDir();
        if (dir && !_fs.existsSync(dir)) _fs.mkdirSync(dir, { recursive: true });
        let asarSize = 0;
        let asarMtimeMs = 0;
        try {
          const ap = _path.join(process.resourcesPath || '', 'app.asar');
          if (_fs.existsSync(ap)) {
            const st = _fs.statSync(ap);
            asarSize = st.size || 0;
            asarMtimeMs = Math.floor(st.mtimeMs || 0);
          }
        } catch {}
        const beaconPath = _path.join(dir, 'live_main_hook.json');
        _fs.writeFileSync(
          beaconPath,
          JSON.stringify({
            pid: process.pid,
            appVersion: typeof _el.app?.getVersion === 'function' ? _el.app.getVersion() : '',
            extVersion: _extVersion,
            asarSize,
            asarMtimeMs,
            resourcesPath: process.resourcesPath || '',
            startedAt: Date.now()
          }),
          'utf8'
        );
      } catch {}
    }

    function _clearOwnLiveHookBeacon() {
      try {
        const beaconPath = _path.join(_resolveAppDataDir(), 'live_main_hook.json');
        if (!_fs.existsSync(beaconPath)) return;
        const cur = JSON.parse(_fs.readFileSync(beaconPath, 'utf8'));
        if (cur && Number(cur.pid) === process.pid) {
          _fs.unlinkSync(beaconPath);
        }
      } catch {}
    }

    if (_el.app) {
      try {
        if (typeof _el.app.isReady === 'function' && _el.app.isReady()) {
          _writeLiveHookBeacon();
        } else if (typeof _el.app.once === 'function') {
          _el.app.once('ready', _writeLiveHookBeacon);
        }
        if (typeof _el.app.once === 'function') {
          _el.app.once('will-quit', _clearOwnLiveHookBeacon);
        }
      } catch {}
    }

    function _loadHarnessScript() {
      try {
        if (_resScriptPath && _fs.existsSync(_resScriptPath)) {
          return _fs.readFileSync(_resScriptPath, 'utf8');
        }
        const backupScript = _path.join(_resolveAppDataDir(), 'harness-stats.js');
        if (_fs.existsSync(backupScript)) {
          const code = _fs.readFileSync(backupScript, 'utf8');
          try {
            if (process.resourcesPath) _fs.writeFileSync(_resScriptPath, code, 'utf8');
          } catch {}
          return code;
        }
      } catch {}
      return '';
    }

    function _isHubMainUrl(url) {
      return /^https?:\\/\\/(127\\.0\\.0\\.1|localhost)(?::\\d+)?(?:\\/|\\?|#|$)/i.test(url || '');
    }

    function _injectIntoWebContents(wc, forceReload) {
      try {
        if (!wc || wc.isDestroyed?.()) return;
        if (typeof wc.getType === 'function' && wc.getType() === 'webview') return;
        if (!_isHubMainUrl(wc.getURL?.())) return;
        const code = _loadHarnessScript();
        if (code) {
          const prefix = forceReload ? 'window.__AGY_HARNESS_STATS_FORCE_RELOAD__ = true;\\n' : '';
          wc.executeJavaScript(prefix + code).catch(() => {});
        }
      } catch {}
    }

    function _cleanupInWebContents(wc) {
      try {
        if (!wc || wc.isDestroyed?.()) return;
        if (!_isHubMainUrl(wc.getURL?.())) return;
        wc.executeJavaScript(
          'if (typeof window.__AGY_HARNESS_STATS_CLEANUP__ === "function") window.__AGY_HARNESS_STATS_CLEANUP__(); document.getElementById("agy-harness-stats-mainworld-loader")?.remove();'
        ).catch(() => {});
      } catch {}
    }

    if (_el.ipcMain && typeof _el.ipcMain.handle === 'function') {
      try {
        if (typeof _el.ipcMain.removeHandler === 'function') {
          _el.ipcMain.removeHandler('__agy_harness_stats_get_script__');
        }
        _el.ipcMain.handle('__agy_harness_stats_get_script__', () => _loadHarnessScript());
      } catch {}
    }

    if (_el.app && typeof _el.app.on === 'function') {
      _el.app.on('web-contents-created', (_event, contents) => {
        try {
          if (!contents || contents.__agyHarnessBound) return;
          contents.__agyHarnessBound = true;
          _liveHubWcs.add(contents);
          contents.once?.('destroyed', () => _liveHubWcs.delete(contents));
          if (typeof contents.getMaxListeners === 'function' && typeof contents.setMaxListeners === 'function') {
            if (contents.getMaxListeners() > 0 && contents.getMaxListeners() < 30) {
              contents.setMaxListeners(30);
            }
          }
          contents.on('dom-ready', () => _injectIntoWebContents(contents, false));
          contents.on('did-finish-load', () => _injectIntoWebContents(contents, false));
          contents.on('did-navigate', () => _injectIntoWebContents(contents, false));
        } catch {}
      });
    }

    // 主进程原生文件变更监听：无需 CDP 端口，扩展升级或卸载即实时热同步至所有活动窗口
    if (_resScriptPath && typeof _fs.watchFile === 'function') {
      try {
        _fs.watchFile(_resScriptPath, { persistent: false, interval: 1800 }, (curr, prev) => {
          try {
            if (curr.mtimeMs === prev.mtimeMs && curr.size === prev.size) return;
            if (curr.nlink === 0 || !_fs.existsSync(_resScriptPath)) {
              const backupScript = _path.join(_resolveAppDataDir(), 'harness-stats.js');
              if (!_fs.existsSync(backupScript)) {
                for (const wc of _liveHubWcs) _cleanupInWebContents(wc);
              }
              return;
            }
            for (const wc of _liveHubWcs) _injectIntoWebContents(wc, true);
          } catch {}
        });
      } catch {}
    }

    // 软件内自动更新 ("Restart to Update" / quitAndInstall) 同步事务接管
    if (process.platform === 'win32' && _cp && typeof _cp.spawn === 'function' && !_cp.__agyHarnessSpawnHooked) {
      _cp.__agyHarnessSpawnHooked = true;
      const _prevSpawn = _cp.spawn;
      _cp.spawn = function(cmd, args, options) {
        try {
          if (Array.isArray(args) && args.includes('--updated')) {
            const hsDir = _resolveAppDataDir();
            const hsRunner = _path.join(hsDir, 'update_runner.vbs');
            const isElevate = typeof cmd === 'string' && /elevate\\.exe$/i.test(cmd);
            const installerExe = isElevate ? String(args[0] || '') : String(cmd || '');
            const rawArgs = isElevate ? args.slice(1) : args;

            if (
              installerExe &&
              !/wscript\\.exe$/i.test(String(cmd || '')) &&
              _fs.existsSync(hsRunner) &&
              (_fs.existsSync(_path.join(process.env.SystemRoot || 'C:\\\\Windows', 'System32', 'vbscript.dll')) ||
                _fs.existsSync(_path.join(process.env.SystemRoot || 'C:\\\\Windows', 'SysWOW64', 'vbscript.dll')))
            ) {
              const shouldRelaunch = rawArgs.includes('--force-run') || !rawArgs.includes('/S');
              const extraArgs = rawArgs
                .filter((a) => a !== '--updated' && a !== '--force-run' && a !== '/S' && !String(a).startsWith('/D='))
                .map((a) => (String(a).includes(' ') && !String(a).startsWith('"') ? '"' + String(a) + '"' : String(a)))
                .join(' ');
              const taskContent = [installerExe, shouldRelaunch ? '1' : '0', extraArgs, '0', '0'].join('\\r\\n');
              _fs.writeFileSync(_path.join(hsDir, 'update_task.txt'), taskContent, 'utf8');
              const stFile = _path.join(hsDir, 'patched_state.txt');
              if (_fs.existsSync(stFile)) {
                try { _fs.unlinkSync(stFile); } catch {}
              }
              const spawnOpts = Object.assign(
                {},
                options && typeof options === 'object' ? options : {},
                { cwd: hsDir, detached: true, stdio: 'ignore', windowsHide: true }
              );
              return _prevSpawn.call(this, 'wscript.exe', ['//B', hsRunner], spawnOpts);
            }
          }
        } catch {}
        return _prevSpawn.call(this, cmd, args, options);
      };
    }

    // Windows 平台启动时自检拉起后台自愈守护进程 (harness_guardian.vbs)
    if (process.platform === 'win32') {
      setTimeout(() => {
        try {
          const hsDir = _resolveAppDataDir();
          const vbsPath = _path.join(hsDir, 'harness_guardian.vbs');
          const lockPath = _path.join(hsDir, 'daemon.lock');
          const sysRoot = process.env.SystemRoot || 'C:\\\\Windows';
          const hasVbsDll =
            _fs.existsSync(_path.join(sysRoot, 'System32', 'vbscript.dll')) ||
            _fs.existsSync(_path.join(sysRoot, 'SysWOW64', 'vbscript.dll'));
          if (!hasVbsDll || !_fs.existsSync(vbsPath)) return;
          let alive = false;
          if (_fs.existsSync(lockPath)) {
            try {
              const fd = _fs.openSync(lockPath, 'r+');
              _fs.closeSync(fd);
            } catch (err) {
              if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
                alive = true;
              }
            }
          }
          if (!alive && _cp && typeof _cp.spawn === 'function') {
            const ch = _cp.spawn('wscript.exe', ['//B', vbsPath], {
              cwd: hsDir,
              detached: true,
              stdio: 'ignore',
              windowsHide: true
            });
            if (ch && typeof ch.unref === 'function') ch.unref();
          }
        } catch {}
      }, 2400);
    }
  } catch (e) {
    console.error('[HarnessStats MainHook] error:', e);
  }
})();
${MARKER_END}`;
}

/**
 * 通道 3：注入到 dist/utils.js 窗口创建加载处的钩子（兼容 v2.12 ~ v2.35.0+ await/void win.loadURL）
 */
function buildUtilsInjectionSnippet(indent = '        ') {
  return `\n${indent}${MARKER_START}
${indent}{
${indent}    const __injectHarnessStatsWin = () => {
${indent}        try {
${indent}            const _fs = require('fs');
${indent}            const _path = require('path');
${indent}            const targetWc = typeof getHubWebContents === 'function' ? getHubWebContents(win) : win?.webContents;
${indent}            if (!targetWc || targetWc.isDestroyed?.()) return;
${indent}            const curUrl = typeof targetWc.getURL === 'function' ? targetWc.getURL() : '';
${indent}            if (!/^https?:\\/\\/(127\\.0\\.0\\.1|localhost)(?::\\d+)?(?:\\/|\\?|#|$)/i.test(curUrl || '')) return;
${indent}            let hsPath = _path.join(process.resourcesPath || '', 'harness-stats.js');
${indent}            if (!_fs.existsSync(hsPath)) {
${indent}                const baseData = process.platform === 'win32' ? (process.env.APPDATA || '') : _path.join(process.env.HOME || '', process.platform === 'darwin' ? 'Library/Application Support' : '.config');
${indent}                hsPath = _path.join(baseData, 'AntigravityHarnessStats', 'harness-stats.js');
${indent}            }
${indent}            if (_fs.existsSync(hsPath)) {
${indent}                const hsCode = _fs.readFileSync(hsPath, 'utf-8');
${indent}                targetWc.executeJavaScript(hsCode).catch(() => {});
${indent}            }
${indent}        } catch {}
${indent}    };
${indent}    const __hsWc = typeof getHubWebContents === 'function' ? getHubWebContents(win) : win?.webContents;
${indent}    if (__hsWc) {
${indent}        if (!__hsWc.__agyHsUtilsBound) {
${indent}            __hsWc.__agyHsUtilsBound = true;
${indent}            __hsWc.on?.('did-finish-load', __injectHarnessStatsWin);
${indent}            __hsWc.on?.('did-navigate', __injectHarnessStatsWin);
${indent}        }
${indent}        // 适配 v2.35.0+ await win.loadURL(url)：resolve 时 did-finish-load 已触发，须立即补执行首帧注入
${indent}        if (typeof __hsWc.isLoadingMainFrame !== 'function' || !__hsWc.isLoadingMainFrame()) {
${indent}            __injectHarnessStatsWin();
${indent}        }
${indent}    }
${indent}}
${indent}${MARKER_END}`;
}

/**
 * 当程序目录曾有系统联接但暂时处于待切换状态时，保持目标目录中的资源同步
 */
function syncPatchedResourcesToJunctionTarget(agPaths = getAgPaths()) {
  try {
    if (process.platform !== 'win32') return;
    const realDefaultDir = path.resolve(path.join(LOCAL_APPDATA, 'Programs', 'Antigravity')).toLowerCase();
    if (path.resolve(agPaths.installDir).toLowerCase() !== realDefaultDir) return;
    if (isDirectoryJunction(agPaths.installDir)) return;
    const target = detectAndSaveJunctionTarget();
    if (!target || !ofs.existsSync(target)) return;
    const targetRes = path.join(target, 'resources');
    if (!ofs.existsSync(targetRes)) ofs.mkdirSync(targetRes, { recursive: true });

    const files = [
      'app.asar',
      'app.asar.backup',
      'app.asar.pre-harness.backup',
      'harness-stats.js',
      'ag-zh-i18n.js'
    ];
    for (const f of files) {
      const src = path.join(agPaths.resourcesDir, f);
      const dst = path.join(targetRes, f);
      if (ofs.existsSync(src)) {
        ofs.copyFileSync(src, dst);
      }
    }
  } catch {}
}

function appendCoreAuditLog(msg) {
  try {
    if (!ofs.existsSync(HARNESS_DATA_DIR)) {
      ofs.mkdirSync(HARNESS_DATA_DIR, { recursive: true });
    }
    const logPath = path.join(HARNESS_DATA_DIR, 'auto_heal.log');
    if (ofs.existsSync(logPath)) {
      const st = ofs.statSync(logPath);
      if (st.size > 256 * 1024) {
        const buf = ofs.readFileSync(logPath);
        const tail = buf.subarray(Math.max(0, buf.length - 128 * 1024));
        const nlIdx = tail.indexOf(0x0a);
        ofs.writeFileSync(logPath, nlIdx >= 0 ? tail.subarray(nlIdx + 1) : tail);
      }
    }
    ofs.appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\r\n`, 'utf8');
  } catch {}
}

function syncHarnessStateFiles(asarPath) {
  try {
    if (!ofs.existsSync(asarPath)) return;
    if (!ofs.existsSync(HARNESS_DATA_DIR)) {
      ofs.mkdirSync(HARNESS_DATA_DIR, { recursive: true });
    }
    const st = ofs.statSync(asarPath);
    const sizeStr = String(st.size);
    const fp = `${st.size}|${Math.floor(st.mtimeMs || 0)}`;
    ofs.writeFileSync(path.join(HARNESS_DATA_DIR, 'patched_state.txt'), sizeStr, 'utf8');
    ofs.writeFileSync(path.join(HARNESS_DATA_DIR, 'guardian_state.txt'), sizeStr, 'utf8');
    ofs.writeFileSync(path.join(HARNESS_DATA_DIR, 'patched_fingerprint.txt'), fp, 'utf8');
  } catch {}
}

/**
 * 向 app.asar 无损注入三通道引导器（完整保留本地中文汉化补丁并同步状态签名）
 */
function injectHarnessIntoAsar(extSourceCode, agPaths = getAgPaths(), options = {}) {
  return withPatchTxnLock(() => {
    if (!ofs.existsSync(agPaths.asarPath)) {
      throw new Error(`未找到 app.asar: ${agPaths.asarPath}`);
    }

    // 1. 按需部署外置 resources/harness-stats.js（内容变化时触发已运行主进程钩子的 fs.watchFile 原生热更新）
    let scriptUpdated = true;
    try {
      if (
        ofs.existsSync(agPaths.deployScriptPath) &&
        ofs.readFileSync(agPaths.deployScriptPath, 'utf8') === extSourceCode
      ) {
        scriptUpdated = false;
      }
    } catch {}
    if (scriptUpdated) {
      ofs.writeFileSync(agPaths.deployScriptPath, extSourceCode, 'utf8');
    }

    // 2. 按版本维护扩展安全备份（确保跨大版本更新后不会残留旧版本备份）
    const preInfo = inspectAsarFile(agPaths.asarPath);
    let needRefreshBackup = !ofs.existsSync(agPaths.backupAsarPath);
    if (!needRefreshBackup) {
      if (!preInfo.hasHarness && !preInfo.hasZhPatch) {
        needRefreshBackup = true;
      } else if (preInfo.version) {
        try {
          const bakInfo = inspectAsarFile(agPaths.backupAsarPath);
          if (!bakInfo.exists || (bakInfo.version && bakInfo.version !== preInfo.version)) {
            needRefreshBackup = true;
          }
        } catch {
          needRefreshBackup = true;
        }
      }
    }
    if (needRefreshBackup) {
      try {
        // 若存在同版本纯净官方原包备份 (app.asar.backup)，优先以其作为纯净基准备份
        let usedCleanZhBak = false;
        if (agPaths.zhBackupAsarPath && ofs.existsSync(agPaths.zhBackupAsarPath)) {
          try {
            const zhBak = inspectAsarFile(agPaths.zhBackupAsarPath);
            if (
              zhBak.exists &&
              !zhBak.hasHarness &&
              !zhBak.hasZhPatch &&
              (!preInfo.version || zhBak.version === preInfo.version)
            ) {
              ofs.copyFileSync(agPaths.zhBackupAsarPath, agPaths.backupAsarPath);
              usedCleanZhBak = true;
            }
          } catch {}
        }
        if (!usedCleanZhBak) {
          ofs.copyFileSync(agPaths.asarPath, agPaths.backupAsarPath);
        }
      } catch {}
    }

    const sourceBuf = ofs.readFileSync(agPaths.asarPath);
    const parsed = parseAsarBuffer(sourceBuf);
    const modifiedMap = new Map();

    // 3a. 注入 dist/preload.js
    const rawPreload = readAsarEntryText(sourceBuf, parsed, 'dist/preload.js');
    if (!rawPreload) {
      throw new Error('app.asar 中未找到 dist/preload.js');
    }
    const nextPreload = stripHarnessBlock(rawPreload).trimEnd() + '\n' + buildPreloadInjectionBlock();
    if (nextPreload !== rawPreload) {
      modifiedMap.set('dist/preload.js', nextPreload);
    }

    // 3b. 注入 dist/main.js
    const rawMain = readAsarEntryText(sourceBuf, parsed, 'dist/main.js');
    if (rawMain) {
      let cleanedMain = stripHarnessBlock(rawMain);
      const mainAnchor = 'const electron_1 = require("electron");';
      const anchorIdx = cleanedMain.indexOf(mainAnchor);
      if (anchorIdx !== -1) {
        const insertAt = anchorIdx + mainAnchor.length;
        const tailAfterAnchor = cleanedMain.slice(insertAt).replace(/^(?:[ \t]*\r?\n)*/, '\n');
        cleanedMain =
          cleanedMain.slice(0, insertAt) + buildMainProcessInjectionBlock() + tailAfterAnchor;
      } else {
        cleanedMain = buildMainProcessInjectionBlock() + '\n' + cleanedMain;
      }
      if (cleanedMain !== rawMain) {
        modifiedMap.set('dist/main.js', cleanedMain);
      }
    }

    // 3c. 注入 dist/utils.js（兼容旧版 void win.loadURL(url); 与 v2.35.0+ await win.loadURL(url);）
    const rawUtils = readAsarEntryText(sourceBuf, parsed, 'dist/utils.js');
    if (rawUtils) {
      let cleanedUtils = stripHarnessBlock(rawUtils);
      const utilsAnchorRe = /([ \t]*)(?:await|void)\s+win\.loadURL\([^;\r\n]+\);/;
      const match = utilsAnchorRe.exec(cleanedUtils);
      if (match) {
        const indent = match[1] || '        ';
        const insertAt = match.index + match[0].length;
        const tailAfterAnchor = cleanedUtils.slice(insertAt).replace(/^(?:[ \t]*\r?\n)*/, '\n');
        cleanedUtils =
          cleanedUtils.slice(0, insertAt) + buildUtilsInjectionSnippet(indent) + tailAfterAnchor;
        if (cleanedUtils !== rawUtils) {
          modifiedMap.set('dist/utils.js', cleanedUtils);
        }
      }
    }

    let asarModified = false;
    let finalAsarSize = sourceBuf.length;
    const hadMainHookBefore = !!preInfo.hasHarnessMain;
    const hadHarnessBefore = !!preInfo.hasHarness;

    if (modifiedMap.size > 0) {
      const newAsarBuf = buildModifiedAsarBuffer(sourceBuf, parsed, modifiedMap);
      writeAsarWithLockEvasion(agPaths.asarPath, newAsarBuf);
      asarModified = true;
      finalAsarSize = newAsarBuf.length;
    }

    // 4. 同步双方状态签名文件（避免伴生调用时 Harness 自身状态与汉化状态失配）
    if (!options.skipStateSync) {
      syncHarnessStateFiles(agPaths.asarPath);
    }
    syncZhPatchStateIfPresent(agPaths.asarPath);

    // 5. 若被外部伴生补丁直接回调触发，追加审计日志消除黑盒排查盲区
    if (asarModified && !options.skipAuditLog) {
      const sourceTag = options.auditSource || (process.env.ANTIGRAVITY_COMPANION_CALL === '1' ? '伴生协同' : null);
      if (sourceTag) {
        appendCoreAuditLog(
          `[${sourceTag}] 已完成 app.asar 三通道扩展注入 (v${preInfo.version || '未知'}, size=${finalAsarSize})`
        );
      }
    }

    // 6. 若存在被动识别的待切换联接且未显式延后，同步最新 resources
    if (!options.skipJunctionSync) {
      syncPatchedResourcesToJunctionTarget(agPaths);
    }

    return {
      asarSize: finalAsarSize,
      version: preInfo.version,
      hadZhPatch: preInfo.hasZhPatch,
      hadHarnessBefore,
      hadMainHookBefore,
      asarModified,
      scriptUpdated,
      runningWhileModified: asarModified && isAgRunning(agPaths)
    };
  });
}

/**
 * 从 app.asar 无损剥离扩展引导块（完整保留汉化补丁与系统联接）
 */
function removeHarnessFromAsar(agPaths = getAgPaths()) {
  return withPatchTxnLock(() => {
    if (ofs.existsSync(agPaths.deployScriptPath)) {
      try {
        ofs.unlinkSync(agPaths.deployScriptPath);
      } catch {}
    }

    if (!ofs.existsSync(agPaths.asarPath)) {
      return { updated: false };
    }

    const sourceBuf = ofs.readFileSync(agPaths.asarPath);
    const parsed = parseAsarBuffer(sourceBuf);
    const modifiedMap = new Map();

    for (const rel of ['dist/preload.js', 'dist/main.js', 'dist/utils.js']) {
      const raw = readAsarEntryText(sourceBuf, parsed, rel);
      if (raw && raw.includes(MARKER_START)) {
        modifiedMap.set(rel, stripHarnessBlock(raw));
      }
    }

    if (modifiedMap.size === 0) {
      return { updated: false };
    }

    const newAsarBuf = buildModifiedAsarBuffer(sourceBuf, parsed, modifiedMap);
    writeAsarWithLockEvasion(agPaths.asarPath, newAsarBuf);
    syncZhPatchStateIfPresent(agPaths.asarPath);
    syncPatchedResourcesToJunctionTarget(agPaths);

    return { updated: true, asarSize: newAsarBuf.length };
  });
}

module.exports = {
  stripHarnessBlock,
  buildPreloadInjectionBlock,
  buildMainProcessInjectionBlock,
  buildUtilsInjectionSnippet,
  syncPatchedResourcesToJunctionTarget,
  injectHarnessIntoAsar,
  removeHarnessFromAsar
};
