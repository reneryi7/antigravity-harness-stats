/**
 * Antigravity Harness Stats - 核心常量、跨平台路径解析、自定义安装目录寻址与跨进程事务锁
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

let ofs;
try {
  ofs = require('original-fs');
} catch {
  ofs = fs;
}

const MARKER_START = '/* __AGY_HARNESS_STATS_START__ */';
const MARKER_END = '/* __AGY_HARNESS_STATS_END__ */';
const ASAR_BLOCK_SIZE = 4 * 1024 * 1024; // 4MB SHA256 integrity block
const LIVE_EVICT_PREFIX = 'agy-live-evict-';

const HOME_DIR = os.homedir();
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME_DIR, 'AppData', 'Local');

function resolveRoamingDataBase() {
  if (process.platform === 'win32') {
    return process.env.APPDATA || path.join(HOME_DIR, 'AppData', 'Roaming');
  }
  if (process.platform === 'darwin') {
    return path.join(HOME_DIR, 'Library', 'Application Support');
  }
  return process.env.XDG_CONFIG_HOME || path.join(HOME_DIR, '.config');
}

const ROAMING_APPDATA = resolveRoamingDataBase();
const HARNESS_DATA_DIR = path.join(ROAMING_APPDATA, 'AntigravityHarnessStats');
const ZH_PATCH_DATA_DIR = path.join(ROAMING_APPDATA, 'AntigravityChinesePatch');
const PATCH_TXN_LOCK_FILE = path.join(os.tmpdir(), 'antigravity_patch_txn.lock');
const LIVE_MAIN_HOOK_FILE = path.join(HARNESS_DATA_DIR, 'live_main_hook.json');
const ZH_LIVE_MAIN_HOOK_FILE = path.join(ZH_PATCH_DATA_DIR, 'live_main_hook.json');
const SHARED_RELAUNCH_GUARD_FILE = path.join(os.tmpdir(), 'antigravity_patch_relaunch_guard.json');
const DEFAULT_AUDIT_LOG_FILE = path.join(HARNESS_DATA_DIR, 'auto_heal.log');
const MAX_LOG_BYTES = 256 * 1024; // 256 KB 自动轮转上限
const KEEP_LOG_BYTES = 128 * 1024;

/**
 * 统一自动轮转日志写入器（超过 maxBytes 自动按行边界截断保留尾部 keepBytes）
 * 消除 core/asar-injector 与 daemon/state-sync 两处重复实现
 */
function appendRotatingLog(msg, options = {}) {
  const fsApi = options._fs || ofs;
  const logPath = options.logPath || DEFAULT_AUDIT_LOG_FILE;
  const maxBytes =
    Number.isFinite(Number(options.maxBytes)) && Number(options.maxBytes) > 0
      ? Number(options.maxBytes)
      : MAX_LOG_BYTES;
  const keepBytes =
    Number.isFinite(Number(options.keepBytes)) && Number(options.keepBytes) > 0
      ? Math.min(maxBytes, Number(options.keepBytes))
      : Math.min(maxBytes, KEEP_LOG_BYTES);

  try {
    const dir = path.dirname(logPath);
    if (dir && !fsApi.existsSync(dir)) {
      fsApi.mkdirSync(dir, { recursive: true });
    }
    if (fsApi.existsSync(logPath)) {
      try {
        const st = fsApi.statSync(logPath);
        if (st.size > maxBytes) {
          const buf = fsApi.readFileSync(logPath);
          const tail = buf.subarray(Math.max(0, buf.length - keepBytes));
          const nlIdx = tail.indexOf(0x0a);
          const cleanTail = nlIdx >= 0 ? tail.subarray(nlIdx + 1) : tail;
          fsApi.writeFileSync(logPath, cleanTail);
        }
      } catch {}
    }
    const line = `[${new Date().toISOString()}] ${msg}\r\n`;
    fsApi.appendFileSync(logPath, line, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 单一版本号来源：自动从仓库 package.json 或持久化目录 version.txt 读取 */
function resolveExtVersion() {
  const pkgCandidates = [
    path.resolve(__dirname, '..', '..', 'package.json'),
    path.resolve(__dirname, '..', 'package.json'),
    path.join(HARNESS_DATA_DIR, 'package.json')
  ];
  for (const p of pkgCandidates) {
    try {
      if (ofs.existsSync(p)) {
        const parsed = JSON.parse(ofs.readFileSync(p, 'utf8'));
        if (parsed && typeof parsed.version === 'string' && parsed.version.trim()) {
          return parsed.version.trim();
        }
      }
    } catch {}
  }
  try {
    const verFile = path.join(HARNESS_DATA_DIR, 'version.txt');
    if (ofs.existsSync(verFile)) {
      const v = ofs.readFileSync(verFile, 'utf8').trim();
      if (v) return v;
    }
  } catch {}
  return '1.8.0';
}

const EXT_VERSION = resolveExtVersion();

function sleepSync(ms) {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function getPatchTxnDepthMap() {
  if (!(globalThis.__agPatchTxnDepthMap instanceof Map)) {
    globalThis.__agPatchTxnDepthMap = new Map();
  }
  return globalThis.__agPatchTxnDepthMap;
}

/**
 * 跨项目（HarnessStats <-> 本地中文汉化补丁）共享事务互斥锁，
 * 支持同进程可重入计数与过期死锁（>35s）自动清理；
 * 获取锁超时或发生 I/O 异常时严格抛错中止，严禁无锁裸奔执行 fn()。
 */
function withPatchTxnLock(fn, timeoutOrOptions = 15000) {
  if (typeof fn !== 'function') {
    throw new TypeError('withPatchTxnLock requires a callback function');
  }
  const opts =
    typeof timeoutOrOptions === 'object' && timeoutOrOptions !== null
      ? timeoutOrOptions
      : { timeoutMs: timeoutOrOptions };
  const timeoutMs =
    opts.timeoutMs !== undefined && opts.timeoutMs !== null && Number.isFinite(Number(opts.timeoutMs))
      ? Math.max(0, Number(opts.timeoutMs))
      : 15000;
  const staleMs =
    opts.staleMs !== undefined && opts.staleMs !== null && Number.isFinite(Number(opts.staleMs))
      ? Math.max(0, Number(opts.staleMs))
      : 35000;
  const pollMs =
    opts.pollMs !== undefined && opts.pollMs !== null && Number.isFinite(Number(opts.pollMs))
      ? Math.max(1, Number(opts.pollMs))
      : 45;
  const lockFile = opts.lockFile || PATCH_TXN_LOCK_FILE;
  const fsApi = opts._fs || ofs;
  const isDefaultLock = path.resolve(lockFile) === path.resolve(PATCH_TXN_LOCK_FILE);
  const lockKey = path.resolve(lockFile).toLowerCase();
  const depthMap = getPatchTxnDepthMap();
  const curDepth =
    depthMap.get(lockKey) || (isDefaultLock ? globalThis.__agPatchTxnDepth || 0 : 0);

  if (curDepth > 0) {
    const nextDepth = curDepth + 1;
    depthMap.set(lockKey, nextDepth);
    if (isDefaultLock) globalThis.__agPatchTxnDepth = nextDepth;
    try {
      return fn();
    } finally {
      const restored = nextDepth - 1;
      if (restored <= 0) depthMap.delete(lockKey);
      else depthMap.set(lockKey, restored);
      if (isDefaultLock) globalThis.__agPatchTxnDepth = restored;
    }
  }

  const deadline = Date.now() + timeoutMs;
  const lockToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let acquired = false;
  let fatalLockErr = null;
  let attempts = 0;
  let retryAfterClear = false;
  let staleRetries = 0;

  while (attempts === 0 || retryAfterClear || Date.now() < deadline) {
    attempts++;
    retryAfterClear = false;
    let fd = null;
    let createdFile = false;
    try {
      fd = fsApi.openSync(lockFile, 'wx');
      createdFile = true;
      fsApi.writeFileSync(
        fd,
        JSON.stringify({ pid: process.pid, ts: Date.now(), owner: 'harness', token: lockToken }),
        'utf8'
      );
      fsApi.closeSync(fd);
      fd = null;
      acquired = true;
      break;
    } catch (err) {
      if (fd !== null) {
        try {
          fsApi.closeSync(fd);
        } catch {}
        fd = null;
      }
      if (createdFile) {
        try {
          fsApi.unlinkSync(lockFile);
        } catch {}
        fatalLockErr = err;
        break;
      }
      if (err && err.code === 'EEXIST') {
        let clearedStale = false;
        try {
          const st = fsApi.statSync(lockFile);
          if (Date.now() - st.mtimeMs > staleMs) {
            try {
              fsApi.unlinkSync(lockFile);
              clearedStale = true;
            } catch (unlinkErr) {
              if (unlinkErr && unlinkErr.code === 'ENOENT') {
                clearedStale = true;
              }
            }
          }
        } catch (statErr) {
          if (statErr && statErr.code === 'ENOENT') {
            clearedStale = true;
          }
        }
        if (clearedStale) {
          if (staleRetries < 3) {
            staleRetries++;
            retryAfterClear = true;
          }
          continue;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        sleepSync(Math.min(pollMs, remaining));
      } else {
        fatalLockErr = err || new Error('unknown lock open error');
        break;
      }
    }
  }

  if (fatalLockErr) {
    const wrapped = new Error(
      `无法获取跨进程补丁事务锁 (${lockFile}): ${fatalLockErr.code || fatalLockErr.message}`
    );
    wrapped.code = 'EPATCH_TXN_LOCK_FAILED';
    wrapped.lockFile = lockFile;
    wrapped.cause = fatalLockErr;
    throw wrapped;
  }

  if (!acquired) {
    let holderDesc = '';
    try {
      const raw = fsApi.readFileSync(lockFile, 'utf8').trim();
      if (raw) holderDesc = ` (holder=${raw.slice(0, 120)})`;
    } catch {}
    const timeoutErr = new Error(
      `等待跨进程补丁事务锁超时 (${timeoutMs}ms, ${lockFile})${holderDesc}，已安全中止`
    );
    timeoutErr.code = 'EPATCH_TXN_LOCK_TIMEOUT';
    timeoutErr.lockFile = lockFile;
    timeoutErr.timeoutMs = timeoutMs;
    throw timeoutErr;
  }

  depthMap.set(lockKey, 1);
  if (isDefaultLock) globalThis.__agPatchTxnDepth = 1;
  try {
    return fn();
  } finally {
    depthMap.delete(lockKey);
    if (isDefaultLock) globalThis.__agPatchTxnDepth = 0;
    try {
      let shouldUnlink = true;
      try {
        const curRaw = fsApi.readFileSync(lockFile, 'utf8').trim();
        if (curRaw) {
          const curObj = JSON.parse(curRaw);
          if (curObj && curObj.token && curObj.token !== lockToken) {
            shouldUnlink = false;
          }
        }
      } catch (readErr) {
        if (readErr && readErr.code === 'ENOENT') {
          shouldUnlink = false;
        }
      }
      if (shouldUnlink) {
        fsApi.unlinkSync(lockFile);
      }
    } catch {}
  }
}

function hasValidAsarAtInstallDir(installDir) {
  if (!installDir || typeof installDir !== 'string') return false;
  const cleaned = installDir.trim().replace(/^"+|"+$/g, '');
  if (!cleaned) return false;
  const resDir =
    process.platform === 'darwin' ? path.join(cleaned, 'Resources') : path.join(cleaned, 'resources');
  return ofs.existsSync(path.join(resDir, 'app.asar'));
}

/**
 * Windows 深度安装目录寻址：当用户将 Antigravity 安装在非默认自定义盘符/目录时，
 * 自动从注册表 Uninstall 表、当前运行进程路径及桌面/开始菜单快捷方式定位安装根目录。
 */
function discoverCustomWindowsInstallDir() {
  if (process.platform !== 'win32') return null;
  try {
    const psScript = [
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$cands = New-Object System.Collections.Generic.List[string]`,
      `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'Antigravity.exe' -and $_.ExecutablePath } | ForEach-Object { $cands.Add((Split-Path -Parent $_.ExecutablePath)) }`,
      `$regRoots = @(`,
      `  'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',`,
      `  'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',`,
      `  'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'`,
      `)`,
      `Get-ItemProperty $regRoots | Where-Object { $_.DisplayName -like '*Antigravity*' } | ForEach-Object {`,
      `  if ($_.InstallLocation) { $cands.Add([string]$_.InstallLocation) }`,
      `  if ($_.DisplayIcon) {`,
      `    $ico = ([string]$_.DisplayIcon).Split(',')[0].Trim('" ')`,
      `    if ($ico) { $cands.Add((Split-Path -Parent $ico)) }`,
      `  }`,
      `}`,
      `$wsh = New-Object -ComObject WScript.Shell`,
      `$lnkDirs = @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('CommonDesktopDirectory'), (Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'), (Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs'))`,
      `foreach ($d in $lnkDirs) {`,
      `  if (Test-Path -LiteralPath $d) {`,
      `    Get-ChildItem -LiteralPath $d -Filter '*Antigravity*.lnk' -Recurse | ForEach-Object {`,
      `      $tp = $wsh.CreateShortcut($_.FullName).TargetPath`,
      `      if ($tp) { $cands.Add((Split-Path -Parent $tp)) }`,
      `    }`,
      `  }`,
      `}`,
      `foreach ($c in $cands) {`,
      `  if ($c -and (Test-Path -LiteralPath (Join-Path $c 'resources\\app.asar'))) {`,
      `    Write-Output $c; break`,
      `  }`,
      `}`
    ].join('; ');

    const out = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      { encoding: 'utf8', windowsHide: true, timeout: 6000 }
    );
    if (out.status === 0 && out.stdout) {
      const found = out.stdout.split(/\r?\n/)[0]?.trim();
      if (found && hasValidAsarAtInstallDir(found)) {
        return path.resolve(found);
      }
    }
  } catch {}
  return null;
}

let cachedResolvedInstallDir = null;

function resolveAgInstallDir(forceRefresh = false) {
  if (!forceRefresh && cachedResolvedInstallDir && hasValidAsarAtInstallDir(cachedResolvedInstallDir)) {
    return cachedResolvedInstallDir;
  }

  if (process.env.ANTIGRAVITY_INSTALL_DIR && hasValidAsarAtInstallDir(process.env.ANTIGRAVITY_INSTALL_DIR)) {
    cachedResolvedInstallDir = path.resolve(process.env.ANTIGRAVITY_INSTALL_DIR);
    return cachedResolvedInstallDir;
  }

  if (process.env.ANTIGRAVITY_RESOURCES_DIR && ofs.existsSync(process.env.ANTIGRAVITY_RESOURCES_DIR)) {
    cachedResolvedInstallDir = path.dirname(path.resolve(process.env.ANTIGRAVITY_RESOURCES_DIR));
    return cachedResolvedInstallDir;
  }

  const savedInstallDirFile = path.join(HARNESS_DATA_DIR, 'ag_install_dir.txt');
  const candidates = [
    path.join(LOCAL_APPDATA, 'Programs', 'Antigravity'),
    path.join(LOCAL_APPDATA, 'Programs', 'antigravity'),
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Antigravity'),
    process.env['PROGRAMFILES(X86)']
      ? path.join(process.env['PROGRAMFILES(X86)'], 'Antigravity')
      : null,
    '/Applications/Antigravity.app/Contents',
    '/opt/Antigravity',
    '/usr/share/antigravity'
  ].filter(Boolean);

  if (ofs.existsSync(savedInstallDirFile)) {
    try {
      const savedDir = ofs.readFileSync(savedInstallDirFile, 'utf8').trim();
      if (savedDir) candidates.push(savedDir);
    } catch {}
  }

  for (const c of candidates) {
    if (hasValidAsarAtInstallDir(c)) {
      cachedResolvedInstallDir = path.resolve(c);
      return cachedResolvedInstallDir;
    }
  }

  const discovered = discoverCustomWindowsInstallDir();
  if (discovered) {
    cachedResolvedInstallDir = discovered;
    return discovered;
  }

  return path.join(LOCAL_APPDATA, 'Programs', 'Antigravity');
}

function getAgPaths(customInstallDir = null) {
  const installDir = customInstallDir || resolveAgInstallDir();
  const resourcesDir =
    process.platform === 'darwin'
      ? path.join(installDir, 'Resources')
      : path.join(installDir, 'resources');
  return {
    installDir,
    resourcesDir,
    asarPath: path.join(resourcesDir, 'app.asar'),
    backupAsarPath: path.join(resourcesDir, 'app.asar.pre-harness.backup'),
    zhBackupAsarPath: path.join(resourcesDir, 'app.asar.backup'),
    deployScriptPath: path.join(resourcesDir, 'harness-stats.js'),
    agExePath:
      process.platform === 'darwin'
        ? path.join(installDir, 'MacOS', 'Antigravity')
        : process.platform === 'win32'
          ? path.join(installDir, 'Antigravity.exe')
          : path.join(installDir, 'antigravity'),
    lsExeV2Path:
      process.platform === 'win32'
        ? path.join(resourcesDir, 'bin', 'language_server.exe')
        : path.join(resourcesDir, 'bin', 'language_server'),
    lsExeV1Path: path.join(
      resourcesDir,
      'app',
      'extensions',
      'antigravity',
      'bin',
      'language_server_windows_x64.exe'
    ),
    uninstallExePath: path.join(installDir, 'Uninstall Antigravity.exe')
  };
}

/** 检测对目标 resources 目录是否具备写权限（防止安装在 C:\Program Files 时无管理员权限直接崩溃） */
function checkResourcesDirectoryWritable(resourcesDir) {
  try {
    if (!ofs.existsSync(resourcesDir)) {
      return { writable: false, reason: 'not_found' };
    }
    const probeFile = path.join(resourcesDir, `.agy_hs_write_probe_${process.pid}_${Date.now()}`);
    ofs.writeFileSync(probeFile, 'ok', 'utf8');
    ofs.unlinkSync(probeFile);
    return { writable: true };
  } catch (err) {
    return {
      writable: false,
      code: err?.code || 'WRITE_ERR',
      reason: err?.message || '目录无写入权限'
    };
  }
}

module.exports = {
  ofs,
  EXT_VERSION,
  resolveExtVersion,
  MARKER_START,
  MARKER_END,
  ASAR_BLOCK_SIZE,
  LIVE_EVICT_PREFIX,
  HOME_DIR,
  LOCAL_APPDATA,
  ROAMING_APPDATA,
  HARNESS_DATA_DIR,
  ZH_PATCH_DATA_DIR,
  PATCH_TXN_LOCK_FILE,
  LIVE_MAIN_HOOK_FILE,
  ZH_LIVE_MAIN_HOOK_FILE,
  SHARED_RELAUNCH_GUARD_FILE,
  DEFAULT_AUDIT_LOG_FILE,
  MAX_LOG_BYTES,
  KEEP_LOG_BYTES,
  appendRotatingLog,
  sleepSync,
  withPatchTxnLock,
  hasValidAsarAtInstallDir,
  resolveAgInstallDir,
  getAgPaths,
  checkResourcesDirectoryWritable
};
