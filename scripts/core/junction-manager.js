/**
 * Antigravity Harness Stats - 「100% 纯被动」NTFS 系统目录联接探测、安全镜像同步与恢复引擎
 *
 * 开源安全准则：
 * 绝不猜测或扫描任何个人盘符目录，绝不主动迁移用户的标准本地安装目录；
 * 仅当检测到用户系统中 %LOCALAPPDATA%\Programs\Antigravity 本身已经是系统级 mklink 目录联接时，
 * 才被动记录其联接指向并在官方更新覆盖后自动恢复该联接。
 */

'use strict';

const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  ofs,
  LIVE_EVICT_PREFIX,
  HOME_DIR,
  LOCAL_APPDATA,
  ROAMING_APPDATA,
  HARNESS_DATA_DIR,
  ZH_PATCH_DATA_DIR,
  withPatchTxnLock,
  getAgPaths
} = require('./constants-and-paths');
const {
  isAgRunning,
  cleanupOrphanedSidecarsIfMainExited
} = require('./process-inspector');

/** 校验 robocopy 退出码：Microsoft 官方规范 < 8 为成功，>= 8 或进程出错/超时为失败 */
function isRobocopySuccess(result) {
  if (!result || result.error || result.signal) return false;
  return typeof result.status === 'number' && result.status >= 0 && result.status < 8;
}

function getDirectoryLinkInfo(dirPath) {
  const result = {
    path: dirPath,
    exists: false,
    isLink: false,
    linkType: null,
    target: null,
    targetExists: false
  };
  try {
    const lstat = ofs.lstatSync(dirPath);
    result.exists = true;
    if (lstat.isSymbolicLink()) {
      result.isLink = true;
      result.linkType = 'SymbolicLink/Junction';
      try {
        const rawTarget = ofs.readlinkSync(dirPath);
        result.target = rawTarget.replace(/^\\\\\?\\/, '');
      } catch {}
    }
    try {
      const real = ofs.realpathSync(dirPath).replace(/^\\\\\?\\/, '');
      if (path.resolve(real).toLowerCase() !== path.resolve(dirPath).toLowerCase()) {
        result.isLink = true;
        if (!result.linkType) result.linkType = 'Junction';
        result.target = real;
      }
      result.targetExists = ofs.existsSync(result.target || real);
    } catch {
      result.targetExists = result.target ? ofs.existsSync(result.target) : false;
    }
  } catch {}
  return result;
}

function isDirectoryJunction(dirPath) {
  return getDirectoryLinkInfo(dirPath).isLink;
}

/**
 * 只读查看系统中的 Antigravity 相关目录状态（供 doctor 体检输出）
 */
function inspectAllCrossDriveLinks() {
  if (process.platform !== 'win32') return [];
  const checkList = [
    {
      label: '程序主目录 (Local\\Programs\\Antigravity)',
      path: path.join(LOCAL_APPDATA, 'Programs', 'Antigravity'),
      critical: true
    },
    {
      label: '应用数据目录 (Roaming\\Antigravity)',
      path: path.join(ROAMING_APPDATA, 'Antigravity'),
      critical: true
    },
    {
      label: 'Agent 核心目录 (~\\.gemini)',
      path: path.join(HOME_DIR, '.gemini'),
      critical: true
    }
  ];

  return checkList.map((item) => ({
    ...item,
    ...getDirectoryLinkInfo(item.path)
  }));
}

/**
 * 纯被动识别系统已有的目录联接目标：
 * 1. 若 %LOCALAPPDATA%\Programs\Antigravity 当前本身已是有效的系统 mklink 联接，被动记录其 target；
 * 2. 若此前已在本机被动记录过 junction_target.txt（且目标盘存在有效安装目录），则在官方更新冲掉联接后用于恢复；
 * 3. 对未配置过系统 mklink 的普通用户直接返回 null，不做任何盘符猜测或目录新建。
 */
function detectAndSaveJunctionTarget() {
  if (process.platform !== 'win32') return null;

  const agDir = path.join(LOCAL_APPDATA, 'Programs', 'Antigravity');
  const harnessJunctionFile = path.join(HARNESS_DATA_DIR, 'junction_target.txt');
  const zhJunctionFile = path.join(ZH_PATCH_DATA_DIR, 'junction_target.txt');

  let target = null;

  // 1. 当前程序目录本身已经是用户创建好的系统联接 -> 被动识别其真实目标
  const info = getDirectoryLinkInfo(agDir);
  if (info.isLink && info.target && info.targetExists) {
    target = path.resolve(info.target);
  }

  // 2. 若刚被官方安装器覆盖成普通目录，读取本机此前被动记录过的联接目标（须验证目标目录真实存在）
  if (!target) {
    for (const cfgFile of [harnessJunctionFile, zhJunctionFile]) {
      if (!ofs.existsSync(cfgFile)) continue;
      try {
        const saved = ofs.readFileSync(cfgFile, 'utf8').trim();
        if (
          saved &&
          path.resolve(saved).toLowerCase() !== path.resolve(agDir).toLowerCase() &&
          ofs.existsSync(saved)
        ) {
          target = path.resolve(saved);
          break;
        }
      } catch {}
    }
  }

  if (target && path.resolve(target).toLowerCase() !== path.resolve(agDir).toLowerCase()) {
    try {
      if (!ofs.existsSync(HARNESS_DATA_DIR)) {
        ofs.mkdirSync(HARNESS_DATA_DIR, { recursive: true });
      }
      ofs.writeFileSync(harnessJunctionFile, target, 'utf8');
    } catch {}
    return target;
  }

  return null;
}

function cleanupStaleLiveEvictDirs() {
  if (process.platform !== 'win32') return;
  const tempDirs = new Set([path.resolve(os.tmpdir()), path.join(LOCAL_APPDATA, 'Temp')]);
  for (const base of tempDirs) {
    try {
      if (!ofs.existsSync(base)) continue;
      for (const entry of ofs.readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith(LIVE_EVICT_PREFIX)) continue;
        const full = path.join(base, entry.name);
        try {
          ofs.rmSync(full, { recursive: true, force: true });
        } catch {}
      }
    } catch {}
  }
}

function tryLiveEvictDirectoryOnSameVolume(srcDir) {
  const srcDrive = path.parse(path.resolve(srcDir)).root.toLowerCase();
  const tempBase = path.join(LOCAL_APPDATA, 'Temp');
  const tempDrive = path.parse(path.resolve(tempBase)).root.toLowerCase();
  if (srcDrive !== tempDrive) {
    return { ok: false, reason: 'cross_volume_temp' };
  }

  const asarFile = path.join(srcDir, 'resources', 'app.asar');
  if (ofs.existsSync(asarFile)) {
    const probePath = path.join(srcDir, 'resources', `app.asar.evictprobe-${process.pid}`);
    try {
      ofs.renameSync(asarFile, probePath);
      try {
        ofs.renameSync(probePath, asarFile);
      } catch (restoreErr) {
        try {
          ofs.renameSync(probePath, asarFile);
        } catch {}
        return { ok: false, reason: restoreErr.message };
      }
    } catch {
      return { ok: false, reason: 'app_asar_locked_by_running_electron' };
    }
  }

  const evictRoot = path.join(
    tempBase,
    `${LIVE_EVICT_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  );
  const movedPairs = [];

  function moveFilesRecursively(curSrc, curDst) {
    if (!ofs.existsSync(curDst)) {
      ofs.mkdirSync(curDst, { recursive: true });
    }
    const entries = ofs.readdirSync(curSrc, { withFileTypes: true });
    for (const ent of entries) {
      const sPath = path.join(curSrc, ent.name);
      const dPath = path.join(curDst, ent.name);
      if (ent.isDirectory() && !ent.isSymbolicLink()) {
        moveFilesRecursively(sPath, dPath);
      } else {
        ofs.renameSync(sPath, dPath);
        movedPairs.push({ from: sPath, to: dPath });
      }
    }
  }

  function removeEmptyDirsBottomUp(curDir) {
    const entries = ofs.readdirSync(curDir, { withFileTypes: true });
    for (const ent of entries) {
      const sub = path.join(curDir, ent.name);
      if (ent.isDirectory() && !ent.isSymbolicLink()) {
        removeEmptyDirsBottomUp(sub);
      }
    }
    ofs.rmdirSync(curDir);
  }

  try {
    moveFilesRecursively(srcDir, evictRoot);
    removeEmptyDirsBottomUp(srcDir);
    return { ok: true, evictRoot, movedCount: movedPairs.length };
  } catch (err) {
    for (let i = movedPairs.length - 1; i >= 0; i--) {
      const { from, to } = movedPairs[i];
      try {
        const parent = path.dirname(from);
        if (!ofs.existsSync(parent)) ofs.mkdirSync(parent, { recursive: true });
        if (ofs.existsSync(to) && !ofs.existsSync(from)) {
          ofs.renameSync(to, from);
        }
      } catch {}
    }
    try {
      ofs.rmSync(evictRoot, { recursive: true, force: true });
    } catch {}
    return { ok: false, reason: err.message };
  }
}

/**
 * 被动守护系统已有目录联接（若用户未设置系统联接则直接返回 unconfigured 跳过）
 */
function ensureProgramDirectoryJunction(options = {}) {
  const { allowLiveEvict = true, skipSyncIfAsarMatches = false, _deps = null } = options;
  const deps = _deps || {};
  const fsApi = deps.ofs || ofs;
  const spawnSyncFn = deps.spawnSync || spawnSync;
  const platform = deps.platform || process.platform;
  const detectTargetFn = deps.detectAndSaveJunctionTarget || detectAndSaveJunctionTarget;
  const isJunctionFn = deps.isDirectoryJunction || isDirectoryJunction;
  const withLockFn = deps.withPatchTxnLock || withPatchTxnLock;
  const getAgPathsFn = deps.getAgPaths || getAgPaths;
  const isRunningFn = deps.isAgRunning || isAgRunning;
  const cleanupSidecarsFn = deps.cleanupOrphanedSidecarsIfMainExited || cleanupOrphanedSidecarsIfMainExited;
  const tryLiveEvictFn = deps.tryLiveEvictDirectoryOnSameVolume || tryLiveEvictDirectoryOnSameVolume;
  const agDir = deps.agDir || path.join(LOCAL_APPDATA, 'Programs', 'Antigravity');

  if (!deps.skipCleanupStaleLiveEvict) {
    cleanupStaleLiveEvictDirs();
  }

  if (platform !== 'win32') {
    return { status: 'unsupported_os', target: null };
  }

  const target = detectTargetFn();
  if (!target) {
    return { status: 'unconfigured', target: null };
  }

  if (isJunctionFn(agDir)) {
    return { status: 'already_junction', target };
  }

  try {
    return withLockFn(() => {
      if (isJunctionFn(agDir)) {
        return { status: 'already_junction', target };
      }

      if (!fsApi.existsSync(target)) {
        return { status: 'unconfigured', target: null };
      }

      if (!fsApi.existsSync(agDir)) {
        spawnSyncFn('cmd.exe', ['/d', '/c', `mklink /J "${agDir}" "${target}"`], {
          stdio: 'ignore',
          windowsHide: true
        });
        return isJunctionFn(agDir)
          ? { status: 'repaired_missing', target }
          : { status: 'failed', target, error: '无法创建 mklink /J' };
      }

      const targetAsar = path.join(target, 'resources', 'app.asar');
      const targetExe = path.join(target, 'Antigravity.exe');
      const localAsar = path.join(agDir, 'resources', 'app.asar');
      const localExe = path.join(agDir, 'Antigravity.exe');

      if (
        (!fsApi.existsSync(localExe) || !fsApi.existsSync(localAsar)) &&
        fsApi.existsSync(targetExe) &&
        fsApi.existsSync(targetAsar)
      ) {
        const agPathsLocal = getAgPathsFn(agDir);
        let runningLocal = isRunningFn(agPathsLocal);
        if (runningLocal) {
          cleanupSidecarsFn(agDir);
          runningLocal = isRunningFn(agPathsLocal);
        }
        if (!runningLocal) {
          const roboPartialRes = spawnSyncFn(
            'robocopy.exe',
            [
              agDir,
              target,
              '/E',
              '/XF',
              'app.asar.backup',
              'app.asar.pre-harness.backup',
              'app.asar.old',
              'app.asar.old.*',
              'app.asar.tmp.*',
              '*.evictprobe*',
              '*.testmove',
              '/R:1',
              '/W:1',
              '/MT:4',
              '/NFL',
              '/NDL',
              '/NJH',
              '/NJS'
            ],
            { stdio: 'ignore', windowsHide: true, timeout: 30000 }
          );
          if (!isRobocopySuccess(roboPartialRes)) {
            return {
              status: 'failed',
              target,
              mode: 'partial_cleanup',
              exitCode: roboPartialRes?.status ?? null,
              error: roboPartialRes?.error
                ? `robocopy 清理迁移异常: ${roboPartialRes.error.message}`
                : `robocopy 清理迁移失败 (退出码 ${roboPartialRes?.status ?? 'unknown'})，已中止并保留源目录`
            };
          }
          spawnSyncFn('cmd.exe', ['/d', '/c', `rd /s /q "${agDir}"`], {
            stdio: 'ignore',
            windowsHide: true
          });
          if (fsApi.existsSync(agDir) && !isJunctionFn(agDir)) {
            const orphanShell = `${agDir}.orphaned_${Date.now()}`;
            try {
              fsApi.renameSync(agDir, orphanShell);
              spawnSyncFn('cmd.exe', ['/d', '/c', `rd /s /q "${orphanShell}"`], {
                stdio: 'ignore',
                windowsHide: true
              });
            } catch {}
          }
          if (!fsApi.existsSync(agDir)) {
            spawnSyncFn('cmd.exe', ['/d', '/c', `mklink /J "${agDir}" "${target}"`], {
              stdio: 'ignore',
              windowsHide: true
            });
          }
          if (isJunctionFn(agDir)) {
            return { status: 'repaired_offline', target, mode: 'partial_cleanup' };
          }
        }
        return { status: 'deferred_to_daemon', target, reason: 'partial_shell_cleanup_deferred' };
      }

      let needMirrorSync = fsApi.existsSync(localExe) && fsApi.existsSync(localAsar);
      if (
        needMirrorSync &&
        skipSyncIfAsarMatches &&
        fsApi.existsSync(targetAsar) &&
        fsApi.existsSync(targetExe)
      ) {
        try {
          if (fsApi.statSync(targetAsar).size === fsApi.statSync(localAsar).size) {
            needMirrorSync = false;
          }
        } catch {}
      }

      if (needMirrorSync) {
        const roboMirrorRes = spawnSyncFn(
          'robocopy.exe',
          [
            agDir,
            target,
            '/MIR',
            '/XF',
            'app.asar.backup',
            'app.asar.pre-harness.backup',
            'app.asar.old',
            'app.asar.old.*',
            'app.asar.tmp.*',
            '*.evictprobe*',
            '*.testmove',
            '/R:2',
            '/W:1',
            '/MT:8',
            '/NFL',
            '/NDL',
            '/NJH',
            '/NJS'
          ],
          { stdio: 'ignore', windowsHide: true, timeout: 120000 }
        );
        if (!isRobocopySuccess(roboMirrorRes)) {
          return {
            status: 'failed',
            target,
            exitCode: roboMirrorRes?.status ?? null,
            error: roboMirrorRes?.error
              ? `robocopy 镜像同步异常: ${roboMirrorRes.error.message}`
              : `robocopy 镜像同步失败 (退出码 ${roboMirrorRes?.status ?? 'unknown'})，已中止切换并保留源目录`
          };
        }
      }

      if (!fsApi.existsSync(targetAsar) || !fsApi.existsSync(targetExe)) {
        return { status: 'failed', target, error: '同步至目标盘后核心文件不完整，已中止切换' };
      }

      const agPaths = getAgPathsFn(agDir);
      let running = isRunningFn(agPaths);
      if (running && !skipSyncIfAsarMatches) {
        cleanupSidecarsFn(agDir);
        running = isRunningFn(agPaths);
      }

      if (!running) {
        spawnSyncFn('cmd.exe', ['/d', '/c', `rd /s /q "${agDir}"`], {
          stdio: 'ignore',
          windowsHide: true
        });
        if (fsApi.existsSync(agDir) && !isJunctionFn(agDir)) {
          const orphanShell = `${agDir}.orphaned_${Date.now()}`;
          try {
            fsApi.renameSync(agDir, orphanShell);
            spawnSyncFn('cmd.exe', ['/d', '/c', `rd /s /q "${orphanShell}"`], {
              stdio: 'ignore',
              windowsHide: true
            });
          } catch {}
        }
        if (!fsApi.existsSync(agDir)) {
          spawnSyncFn('cmd.exe', ['/d', '/c', `mklink /J "${agDir}" "${target}"`], {
            stdio: 'ignore',
            windowsHide: true
          });
        }
        if (isJunctionFn(agDir)) {
          return { status: 'repaired_offline', target };
        }
      }

      if (allowLiveEvict) {
        const evictRes = tryLiveEvictFn(agDir);
        if (evictRes.ok && !fsApi.existsSync(agDir)) {
          spawnSyncFn('cmd.exe', ['/d', '/c', `mklink /J "${agDir}" "${target}"`], {
            stdio: 'ignore',
            windowsHide: true
          });
          if (isJunctionFn(agDir)) {
            return {
              status: 'repaired_live',
              target,
              evictRoot: evictRes.evictRoot,
              movedCount: evictRes.movedCount
            };
          }
        }
        return {
          status: 'deferred_to_daemon',
          target,
          reason: evictRes.reason || '目录句柄占用，已完成镜像同步，将在应用退出后自动恢复联接'
        };
      }

      return { status: 'deferred_to_daemon', target };
    });
  } catch (err) {
    if (err && (err.code === 'EPATCH_TXN_LOCK_TIMEOUT' || err.code === 'EPATCH_TXN_LOCK_FAILED')) {
      return { status: 'failed', target, code: err.code, error: err.message };
    }
    throw err;
  }
}

/**
 * 安全清除扩展持久化的 junction_target.txt 联接记忆文件，并只读汇报当前系统联接状态。
 * 严格安全护栏：
 *   - 仅删除 HARNESS_DATA_DIR/junction_target.txt 这一普通文本记忆文件；
 *   - 严禁删除、移动或修改用户的任何安装目录、目标目录或真实 NTFS 系统目录联接；
 *   - 若记忆文件路径为目录或符号链接，拒绝删除并报错。
 */
function resetPersistedJunctionMemory(options = {}) {
  const fsApi = options._fs || ofs;
  const platform = options.platform || process.platform;
  const harnessDataDir = path.resolve(options.harnessDataDir || HARNESS_DATA_DIR);
  const zhPatchDataDir = path.resolve(options.zhPatchDataDir || ZH_PATCH_DATA_DIR);
  const inspectLinksFn = options.inspectAllCrossDriveLinks || inspectAllCrossDriveLinks;

  const harnessJunctionFile = path.join(harnessDataDir, 'junction_target.txt');
  const zhJunctionFile = path.join(zhPatchDataDir, 'junction_target.txt');

  let removed = false;
  let previousTarget = null;
  let ok = true;
  let reason = '';

  if (
    path.basename(harnessJunctionFile) !== 'junction_target.txt' ||
    path.dirname(harnessJunctionFile) !== harnessDataDir
  ) {
    ok = false;
    reason = 'invalid_junction_memory_path';
  } else if (fsApi.existsSync(harnessJunctionFile)) {
    try {
      const st = fsApi.lstatSync(harnessJunctionFile);
      if (!st.isFile() || st.isSymbolicLink() || st.isDirectory()) {
        ok = false;
        reason = 'unsafe_non_regular_file';
      } else {
        try {
          previousTarget = fsApi.readFileSync(harnessJunctionFile, 'utf8').trim() || null;
        } catch {}
        fsApi.unlinkSync(harnessJunctionFile);
        removed = true;
      }
    } catch (err) {
      ok = false;
      reason = err?.message || 'unlink_failed';
    }
  }

  let companionFileExists = false;
  let companionTarget = null;
  if (fsApi.existsSync(zhJunctionFile)) {
    try {
      const zSt = fsApi.lstatSync(zhJunctionFile);
      if (zSt.isFile() && !zSt.isSymbolicLink()) {
        companionFileExists = true;
        companionTarget = fsApi.readFileSync(zhJunctionFile, 'utf8').trim() || null;
      }
    } catch {}
  }

  const currentLinks = platform === 'win32' ? inspectLinksFn() : [];

  return {
    ok,
    reason,
    platform,
    filePath: harnessJunctionFile,
    removed,
    previousTarget,
    companionFileExists,
    companionFilePath: zhJunctionFile,
    companionTarget,
    currentLinks
  };
}

module.exports = {
  isRobocopySuccess,
  getDirectoryLinkInfo,
  isDirectoryJunction,
  inspectAllCrossDriveLinks,
  detectAndSaveJunctionTarget,
  resetPersistedJunctionMemory,
  cleanupStaleLiveEvictDirs,
  ensureProgramDirectoryJunction
};
