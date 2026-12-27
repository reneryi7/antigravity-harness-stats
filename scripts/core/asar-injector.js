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
  appendRotatingLog,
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
    const _wcInjectedState = new WeakMap();
    const _scriptCache = { path: '', mtimeMs: -1, size: -1, code: '', fingerprint: '' };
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

    function _clearScriptCache() {
      _scriptCache.path = '';
      _scriptCache.mtimeMs = -1;
      _scriptCache.size = -1;
      _scriptCache.code = '';
      _scriptCache.fingerprint = '';
    }

    function _loadHarnessScriptEntry() {
      try {
        let targetPath = '';
        if (_resScriptPath && _fs.existsSync(_resScriptPath)) {
          targetPath = _resScriptPath;
        } else {
          const backupScript = _path.join(_resolveAppDataDir(), 'harness-stats.js');
          if (_fs.existsSync(backupScript)) {
            targetPath = backupScript;
          }
        }
        if (!targetPath) {
          _clearScriptCache();
          return { code: '', fingerprint: '' };
        }

        const st = _fs.statSync(targetPath);
        const mtimeMs = Number(st.mtimeMs) || 0;
        const size = st.size || 0;
        if (
          _scriptCache.path === targetPath &&
          _scriptCache.mtimeMs === mtimeMs &&
          _scriptCache.size === size &&
          _scriptCache.code
        ) {
          return { code: _scriptCache.code, fingerprint: _scriptCache.fingerprint };
        }

        const code = _fs.readFileSync(targetPath, 'utf8');
        if (targetPath !== _resScriptPath && process.resourcesPath) {
          try {
            _fs.writeFileSync(_resScriptPath, code, 'utf8');
            const syncedSt = _fs.statSync(_resScriptPath);
            _scriptCache.path = _resScriptPath;
            _scriptCache.mtimeMs = Number(syncedSt.mtimeMs) || 0;
            _scriptCache.size = syncedSt.size || code.length;
          } catch {
            _scriptCache.path = targetPath;
            _scriptCache.mtimeMs = mtimeMs;
            _scriptCache.size = size;
          }
        } else {
          _scriptCache.path = targetPath;
          _scriptCache.mtimeMs = mtimeMs;
          _scriptCache.size = size;
        }
        _scriptCache.code = code;
        _scriptCache.fingerprint = _extVersion + '|' + _scriptCache.size + '|' + String(_scriptCache.mtimeMs);
        return { code: _scriptCache.code, fingerprint: _scriptCache.fingerprint };
      } catch {}
      return { code: '', fingerprint: '' };
    }

    function _loadHarnessScript() {
      return _loadHarnessScriptEntry().code;
    }

    function _isHubMainUrl(url) {
      return /^https?:\\/\\/(127\\.0\\.0\\.1|localhost)(?::\\d+)?(?:\\/|\\?|#|$)/i.test(url || '');
    }

    function _injectIntoWebContents(wc, forceReload) {
      try {
        if (!wc || wc.isDestroyed?.()) return;
        if (typeof wc.getType === 'function' && wc.getType() === 'webview') return;
        const curUrl = typeof wc.getURL === 'function' ? wc.getURL() : '';
        if (!_isHubMainUrl(curUrl)) return;
        const entry = _loadHarnessScriptEntry();
        if (!entry.code) return;

        if (!forceReload) {
          const prev = _wcInjectedState.get(wc);
          if (prev && prev.url === curUrl && prev.fingerprint === entry.fingerprint) {
            return;
          }
        }

        const stateRec = { url: curUrl, fingerprint: entry.fingerprint };
        _wcInjectedState.set(wc, stateRec);
        const prefix = forceReload ? 'window.__AGY_HARNESS_STATS_FORCE_RELOAD__ = true;\\n' : '';
        Promise.resolve(wc.executeJavaScript(prefix + entry.code)).catch(() => {
          if (_wcInjectedState.get(wc) === stateRec) {
            _wcInjectedState.delete(wc);
          }
        });
      } catch {}
    }

    function _cleanupInWebContents(wc) {
      try {
        _wcInjectedState.delete(wc);
        if (!wc || wc.isDestroyed?.()) return;
        if (!_isHubMainUrl(wc.getURL?.())) return;
        wc.executeJavaScript(
          'if (typeof window.__AGY_HARNESS_STATS_CLEANUP__ === "function") window.__AGY_HARNESS_STATS_CLEANUP__(); document.getElementById("agy-harness-stats-mainworld-loader")?.remove();'
        ).catch(() => {});
      } catch {}
    }

    // 共享给 dist/utils.js 通道复用内存脚本缓存与按 webContents 幂等去重状态
    _el.__agyHarnessRuntime = {
      loadScriptEntry: _loadHarnessScriptEntry,
      injectIntoWebContents: _injectIntoWebContents,
      resetWebContentsState: (wc) => {
        if (wc) _wcInjectedState.delete(wc);
      }
    };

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
          contents.once?.('destroyed', () => {
            _liveHubWcs.delete(contents);
            _wcInjectedState.delete(contents);
          });
          if (typeof contents.getMaxListeners === 'function' && typeof contents.setMaxListeners === 'function') {
            if (contents.getMaxListeners() > 0 && contents.getMaxListeners() < 30) {
              contents.setMaxListeners(30);
            }
          }
          // 整页刷新/导航重载或渲染进程重建时清除当前文档的幂等去重标记
          contents.on('did-start-loading', () => _wcInjectedState.delete(contents));
          contents.on('render-process-gone', () => _wcInjectedState.delete(contents));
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
            _clearScriptCache();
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
            const cmdStr = String(cmd || '').trim().replace(/^"+|"+$/g, '');
            const isElevateTarget = (s) => /(?:^|[\\\\/])elevate(?:\\.exe)?$/i.test(String(s || '').trim().replace(/^"+|"+$/g, ''));
            const isElevate = isElevateTarget(cmdStr) || args.some((a) => isElevateTarget(a));
            // 识别到通过 elevate.exe 发起的提权更新（如 C:\\Program Files 目录）时，
            // 严禁剥离提权链降级为普通权限 wscript.exe，直接放行原生提权更新器执行
            if (isElevate) {
              return _prevSpawn.call(this, cmd, args, options);
            }

            const hsDir = _resolveAppDataDir();
            const hsRunner = _path.join(hsDir, 'update_runner.vbs');
            const installerExe = cmdStr;
            const rawArgs = args;

            if (
              installerExe &&
              !/wscript\\.exe$/i.test(cmdStr) &&
              _fs.existsSync(hsRunner) &&
              (_fs.existsSync(_path.join(process.env.SystemRoot || 'C:\\\\Windows', 'System32', 'vbscript.dll')) ||
                _fs.existsSync(_path.join(process.env.SystemRoot || 'C:\\\\Windows', 'SysWOW64', 'vbscript.dll')))
            ) {
              const shouldRelaunch = rawArgs.includes('--force-run') || !rawArgs.includes('/S');
              let customInstallDir = '';
              const extraParts = [];
              for (let i = 0; i < rawArgs.length; i++) {
                const rawArg = String(rawArgs[i] || '');
                const unquotedArg = rawArg.trim().replace(/^"+|"+$/g, '');
                if (unquotedArg === '--updated' || unquotedArg === '--force-run' || unquotedArg === '/S') continue;
                if (/^\\/D=/i.test(unquotedArg)) {
                  customInstallDir = unquotedArg
                    .slice(3)
                    .trim()
                    .replace(/^"+|"+$/g, '')
                    .replace(/[\\r\\n]+/g, '');
                  continue;
                }
                extraParts.push(
                  rawArg.includes(' ') && !rawArg.startsWith('"') ? '"' + rawArg + '"' : rawArg
                );
              }
              const extraArgs = extraParts.join(' ');
              const taskLines = [installerExe, shouldRelaunch ? '1' : '0', extraArgs, '0', '0'];
              if (customInstallDir) {
                taskLines.push(customInstallDir);
              }
              const taskContent = taskLines.join('\\r\\n');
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

    // Windows 平台启动时自检拉起后台自愈守护进程（有 VBS 拉起 harness_guardian.vbs，无 VBS 自动降级拉起 node-watcher.js）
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
          if (hasVbsDll && _fs.existsSync(vbsPath)) {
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
            return;
          }

          // Win11 24H2+ 无 VBS 降级闭环：主进程启动自检自动拉起原生 Node 守护 (daemon/node-watcher.js)
          const watcherJs = _path.join(hsDir, 'daemon', 'node-watcher.js');
          if (!_fs.existsSync(watcherJs) || !_cp || typeof _cp.spawn !== 'function') return;
          const pidFile = _path.join(hsDir, 'node_watcher.pid');
          let watcherAlive = false;
          if (_fs.existsSync(pidFile)) {
            try {
              const pid = parseInt(_fs.readFileSync(pidFile, 'utf8').trim(), 10);
              if (Number.isInteger(pid) && pid > 0) {
                try {
                  process.kill(pid, 0);
                  watcherAlive = true;
                } catch (kErr) {
                  if (kErr && kErr.code === 'EPERM') watcherAlive = true;
                }
              }
            } catch {}
          }
          if (!watcherAlive) {
            let hostExe = '';
            const nodeCands = [
              _path.join(process.env.ProgramFiles || 'C:\\\\Program Files', 'nodejs', 'node.exe'),
              _path.join(process.env.LOCALAPPDATA || '', 'Programs', 'nodejs', 'node.exe')
            ];
            for (const cand of nodeCands) {
              if (cand && _fs.existsSync(cand)) {
                hostExe = cand;
                break;
              }
            }
            if (!hostExe && process.env.PATH) {
              for (const dir of String(process.env.PATH).split(';')) {
                const trimmed = dir.trim().replace(/^"+|"+$/g, '');
                if (!trimmed) continue;
                const cand = _path.join(trimmed, 'node.exe');
                if (_fs.existsSync(cand)) {
                  hostExe = cand;
                  break;
                }
              }
            }
            const spawnEnv = Object.assign({}, process.env);
            if (hostExe) {
              delete spawnEnv.ELECTRON_RUN_AS_NODE;
            } else if (process.execPath) {
              hostExe = process.execPath;
              spawnEnv.ELECTRON_RUN_AS_NODE = '1';
            }
            if (hostExe) {
              const ch = _cp.spawn(hostExe, [watcherJs], {
                cwd: hsDir,
                env: spawnEnv,
                detached: true,
                stdio: 'ignore',
                windowsHide: true
              });
              if (ch && typeof ch.unref === 'function') ch.unref();
            }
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
${indent}            const targetWc = typeof getHubWebContents === 'function' ? getHubWebContents(win) : win?.webContents;
${indent}            if (!targetWc || targetWc.isDestroyed?.()) return;
${indent}            const _el = require('electron');
${indent}            if (_el && _el.__agyHarnessRuntime && typeof _el.__agyHarnessRuntime.injectIntoWebContents === 'function') {
${indent}                _el.__agyHarnessRuntime.injectIntoWebContents(targetWc, false);
${indent}                return;
${indent}            }
${indent}            const _fs = require('fs');
${indent}            const _path = require('path');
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
  appendRotatingLog(msg);
}

/**
 * 在未命中默认 dist/main.js 锚点时，安全定位文件头序言结束位置：
 * 完整保留 UTF-8 BOM、shebang (#!...)、前导注释以及 'use strict' / "use strict" 指令序言，
 * 避免直接拼在偏移 0 处破坏 shebang 语法或令严格模式失效。
 */
function findSafeMainPrologueEnd(code) {
  if (typeof code !== 'string' || code.length === 0) return 0;
  const n = code.length;
  let i = 0;

  if (code.charCodeAt(0) === 0xfeff) {
    i = 1;
  }

  // 保留文件首行 shebang (#!...)
  if (code[i] === '#' && code[i + 1] === '!') {
    while (i < n && code[i] !== '\n') i++;
    if (i < n && code[i] === '\n') i++;
  }

  let safePos = i;
  while (i < n) {
    // 跳过空白
    while (i < n && /[ \t\r\n]/.test(code[i])) i++;
    if (i >= n) break;

    // 跳过单行注释
    if (code[i] === '/' && code[i + 1] === '/') {
      i += 2;
      while (i < n && code[i] !== '\n') i++;
      if (i < n && code[i] === '\n') i++;
      safePos = i;
      continue;
    }

    // 跳过块注释
    if (code[i] === '/' && code[i + 1] === '*') {
      const endComment = code.indexOf('*/', i + 2);
      if (endComment === -1) break;
      i = endComment + 2;
      safePos = i;
      continue;
    }

    // 跳过 'use strict'; / "use strict"; 等指令序言（完整兼容压缩单行 "use strict";const a=1; 与 ASI 换行写法）
    const rest = code.slice(i);
    const directiveMatch = rest.match(
      /^(?:'use strict'|"use strict")[ \t]*(?:;[ \t]*(?:\r?\n)?|(?=[ \t]*(?:\r?\n|$|\/\/|\/\*)))/
    );
    if (directiveMatch) {
      i += directiveMatch[0].length;
      // 若为 ASI 写法且紧跟行尾换行，顺手跳过该换行符，保持钩子落在新行起始处
      if (code[i] === '\r' && code[i + 1] === '\n') i += 2;
      else if (code[i] === '\n') i += 1;
      safePos = i;
      continue;
    }
    break;
  }

  return safePos;
}

function insertMainHookSafely(cleanedMain, hookBlock = buildMainProcessInjectionBlock()) {
  const mainAnchor = 'const electron_1 = require("electron");';
  const anchorIdx = cleanedMain.indexOf(mainAnchor);
  if (anchorIdx !== -1) {
    const insertAt = anchorIdx + mainAnchor.length;
    const tailAfterAnchor = cleanedMain.slice(insertAt).replace(/^(?:[ \t]*\r?\n)*/, '\n');
    return {
      code: cleanedMain.slice(0, insertAt) + hookBlock + tailAfterAnchor,
      matchedDefaultAnchor: true
    };
  }

  const insertAt = findSafeMainPrologueEnd(cleanedMain);
  const head = cleanedMain.slice(0, insertAt).replace(/[ \t]*$/, '');
  const tail = cleanedMain.slice(insertAt).replace(/^(?:[ \t]*\r?\n)*/, '');
  const trimmedHook = hookBlock.replace(/^\r?\n+/, '');
  const prefixSep = head.length === 0 ? '' : head.endsWith('\n') ? '' : '\n';
  const suffixSep = tail.length > 0 ? '\n' : '';
  return {
    code: head + prefixSep + trimmedHook + suffixSep + tail,
    matchedDefaultAnchor: false
  };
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

    // 3b. 注入 dist/main.js（未命中默认锚点时保留 shebang 与 'use strict' 序言后安全插入）
    const warnings = [];
    let mainAnchorFallback = false;
    let utilsAnchorMatched = false;

    const rawMain = readAsarEntryText(sourceBuf, parsed, 'dist/main.js');
    if (rawMain) {
      const cleanedMain = stripHarnessBlock(rawMain);
      const inserted = insertMainHookSafely(cleanedMain, buildMainProcessInjectionBlock());
      mainAnchorFallback = !inserted.matchedDefaultAnchor;
      if (mainAnchorFallback) {
        warnings.push(
          'dist/main.js 未命中默认 electron_1 锚点，已启用安全序言后置插入模式（保留 shebang 与 strict 模式）'
        );
      }
      if (inserted.code !== rawMain) {
        modifiedMap.set('dist/main.js', inserted.code);
      }
    }

    // 3c. 注入 dist/utils.js（兼容旧版 void win.loadURL(url); 与 v2.35.0+ await win.loadURL(url);）
    const rawUtils = readAsarEntryText(sourceBuf, parsed, 'dist/utils.js');
    if (rawUtils) {
      let cleanedUtils = stripHarnessBlock(rawUtils);
      const utilsAnchorRe = /([ \t]*)(?:await|void)\s+win\.loadURL\([^;\r\n]+\);/;
      const match = utilsAnchorRe.exec(cleanedUtils);
      if (match) {
        utilsAnchorMatched = true;
        const indent = match[1] || '        ';
        const insertAt = match.index + match[0].length;
        const tailAfterAnchor = cleanedUtils.slice(insertAt).replace(/^(?:[ \t]*\r?\n)*/, '\n');
        cleanedUtils =
          cleanedUtils.slice(0, insertAt) + buildUtilsInjectionSnippet(indent) + tailAfterAnchor;
        if (cleanedUtils !== rawUtils) {
          modifiedMap.set('dist/utils.js', cleanedUtils);
        }
      } else {
        warnings.push(
          'dist/utils.js 未命中 win.loadURL 注入锚点，已跳过通道 3 并由 dist/preload.js + dist/main.js 双通道接管'
        );
      }
    } else {
      warnings.push(
        'app.asar 中未找到 dist/utils.js，已跳过通道 3 并由 dist/preload.js + dist/main.js 双通道接管'
      );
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

    // 5. 记录注入锚点告警与伴生协同审计日志，消除黑盒排查盲区
    if (!options.skipAuditLog) {
      for (const warnMsg of warnings) {
        appendCoreAuditLog(`[注入告警] ${warnMsg} (v${preInfo.version || '未知'})`);
      }
      if (asarModified) {
        const sourceTag = options.auditSource || (process.env.ANTIGRAVITY_COMPANION_CALL === '1' ? '伴生协同' : null);
        if (sourceTag) {
          appendCoreAuditLog(
            `[${sourceTag}] 已完成 app.asar 三通道扩展注入 (v${preInfo.version || '未知'}, size=${finalAsarSize})`
          );
        }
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
      mainAnchorFallback,
      utilsAnchorMatched,
      warnings,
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
  findSafeMainPrologueEnd,
  insertMainHookSafely,
  buildPreloadInjectionBlock,
  buildMainProcessInjectionBlock,
  buildUtilsInjectionSnippet,
  syncPatchedResourcesToJunctionTarget,
  injectHarnessIntoAsar,
  removeHarnessFromAsar
};
