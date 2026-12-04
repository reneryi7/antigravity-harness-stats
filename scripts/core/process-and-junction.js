/**
 * Antigravity Harness Stats - 进程锁探测、Sidecar 孤儿清理与「100% 纯被动」系统目录联接守护
 *
 * 开源安全准则：
 * 绝不猜测或扫描任何个人盘符目录，绝不主动迁移用户的标准本地安装目录；
 * 仅当检测到用户系统中 %LOCALAPPDATA%\Programs\Antigravity 本身已经是系统级 mklink 目录联接时，
 * 才被动记录其联接指向并在官方更新覆盖后自动恢复该联接。
 */

'use strict';

const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const {
  ofs,
  LIVE_EVICT_PREFIX,
  HOME_DIR,
  LOCAL_APPDATA,
  ROAMING_APPDATA,
  HARNESS_DATA_DIR,
  ZH_PATCH_DATA_DIR,
  LIVE_MAIN_HOOK_FILE,
  ZH_LIVE_MAIN_HOOK_FILE,
  SHARED_RELAUNCH_GUARD_FILE,
  sleepSync,
  withPatchTxnLock,
  resolveAgInstallDir,
  getAgPaths
} = require('./constants-and-paths');

function isFileLocked(filePath) {
  try {
    if (!filePath || !ofs.existsSync(filePath)) return false;
    const fd = ofs.openSync(filePath, 'r+');
    ofs.closeSync(fd);
    return false;
  } catch (err) {
    if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
      return true;
    }
    return false;
  }
}

function isAgRunning(agPaths = getAgPaths()) {
  if (process.platform !== 'win32') return false;
  return (
    isFileLocked(agPaths.agExePath) ||
    isFileLocked(agPaths.lsExeV2Path) ||
    isFileLocked(agPaths.lsExeV1Path)
  );
}

/**
 * 只读区分活跃的主界面/语言服务器进程 与 2.32.2+ 退出后孤立驻留的 sidecar_sdk 进程
 */
function inspectSidecarProcessState(installDir = resolveAgInstallDir()) {
  if (process.platform !== 'win32') {
    return { supported: false, mainAlive: false, orphanSidecars: [] };
  }
  try {
    const agDirLower = path.resolve(installDir).toLowerCase().replace(/'/g, "''");
    const psCmd = [
      `$agDir = '${agDirLower}'`,
      `$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue`,
      `$byPid = @{}; foreach ($x in $procs) { $byPid[[int]$x.ProcessId] = $x }`,
      `$mainAlive = $false`,
      `$rootPids = @{}`,
      `$sidecars = @()`,
      `foreach ($p in $procs) {`,
      `  if ($p.ProcessId -eq ${process.pid}) { continue }`,
      `  $nm = ([string]$p.Name).ToLower()`,
      `  $ep = ([string]$p.ExecutablePath).ToLower()`,
      `  $cmd = ([string]$p.CommandLine).ToLower()`,
      `  if ($nm -eq 'language_server.exe' -or $nm -eq 'language_server_windows_x64.exe') {`,
      `    if (-not $ep -or $ep.Contains($agDir)) { $mainAlive = $true; $rootPids[[int]$p.ProcessId] = $true }`,
      `  } elseif ($nm -eq 'antigravity.exe') {`,
      `    if ($cmd.Contains('sidecar_sdk')) {`,
      `      $sidecars += $p`,
      `    } elseif (-not $cmd.Contains('auto_heal_daemon.js') -and -not $cmd.Contains('auto-heal-daemon.js') -and -not $cmd.Contains('install_patch.js') -and -not $cmd.Contains('uninstall_patch.js') -and -not $cmd.Contains('doctor.js') -and -not $cmd.Contains('install.js') -and -not $cmd.Contains('uninstall.js')) {`,
      `      $mainAlive = $true; $rootPids[[int]$p.ProcessId] = $true`,
      `    }`,
      `  } elseif ($nm -eq 'cmd.exe') {`,
      `    if ($cmd.Contains('agy-node.cmd') -and $cmd.Contains('sidecar_sdk')) {`,
      `      $sidecars += $p`,
      `    }`,
      `  }`,
      `}`,
      `$orphans = @()`,
      `foreach ($sc in $sidecars) {`,
      `  $cur = $sc; $hasLiveRoot = $false`,
      `  for ($h = 0; $h -lt 3; $h++) {`,
      `    $pp = [int]$cur.ParentProcessId`,
      `    if ($rootPids.ContainsKey($pp)) { $hasLiveRoot = $true; break }`,
      `    if (-not $byPid.ContainsKey($pp)) { break }`,
      `    $cur = $byPid[$pp]`,
      `  }`,
      `  if (-not $hasLiveRoot) { $orphans += [int]$sc.ProcessId }`,
      `}`,
      `[PSCustomObject]@{ mainAlive = $mainAlive; orphanSidecars = @($orphans) } | ConvertTo-Json -Compress`
    ].join('; ');
    const out = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psCmd],
      { encoding: 'utf8', windowsHide: true, timeout: 6000 }
    );
    if (out.status === 0 && out.stdout) {
      const parsed = JSON.parse(out.stdout.trim());
      return {
        supported: true,
        mainAlive: Boolean(parsed.mainAlive),
        orphanSidecars: Array.isArray(parsed.orphanSidecars)
          ? parsed.orphanSidecars.filter((n) => Number.isInteger(n) && n > 0)
          : parsed.orphanSidecars
            ? [Number(parsed.orphanSidecars)].filter((n) => Number.isInteger(n) && n > 0)
            : []
      };
    }
  } catch {}
  return { supported: false, mainAlive: isAgRunning(getAgPaths(installDir)), orphanSidecars: [] };
}

function cleanupOrphanedSidecarsIfMainExited(installDir = resolveAgInstallDir()) {
  if (process.platform !== 'win32') return { cleaned: 0, mainAlive: false };
  const agPaths = getAgPaths(installDir);
  if (!isFileLocked(agPaths.agExePath)) {
    return { cleaned: 0, mainAlive: false };
  }
  const state = inspectSidecarProcessState(installDir);
  if (!state.supported || state.mainAlive || state.orphanSidecars.length === 0) {
    return { cleaned: 0, mainAlive: state.mainAlive };
  }
  try {
    const idList = state.orphanSidecars.join(',');
    spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        `foreach ($id in @(${idList})) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue }`
      ],
      { stdio: 'ignore', windowsHide: true, timeout: 5000 }
    );
    for (let i = 0; i < 12; i++) {
      if (!isAgRunning(agPaths)) break;
      sleepSync(50);
    }
    return { cleaned: isAgRunning(agPaths) ? 0 : state.orphanSidecars.length, mainAlive: false };
  } catch {}
  return { cleaned: 0, mainAlive: state.mainAlive };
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
  const { allowLiveEvict = true, skipSyncIfAsarMatches = false } = options;
  cleanupStaleLiveEvictDirs();

  if (process.platform !== 'win32') {
    return { status: 'unsupported_os', target: null };
  }

  const target = detectAndSaveJunctionTarget();
  if (!target) {
    return { status: 'unconfigured', target: null };
  }

  const agDir = path.join(LOCAL_APPDATA, 'Programs', 'Antigravity');
  if (isDirectoryJunction(agDir)) {
    return { status: 'already_junction', target };
  }

  return withPatchTxnLock(() => {
    if (isDirectoryJunction(agDir)) {
      return { status: 'already_junction', target };
    }

    if (!ofs.existsSync(target)) {
      return { status: 'unconfigured', target: null };
    }

    if (!ofs.existsSync(agDir)) {
      spawnSync('cmd.exe', ['/d', '/c', `mklink /J "${agDir}" "${target}"`], {
        stdio: 'ignore',
        windowsHide: true
      });
      return isDirectoryJunction(agDir)
        ? { status: 'repaired_missing', target }
        : { status: 'failed', target, error: '无法创建 mklink /J' };
    }

    const targetAsar = path.join(target, 'resources', 'app.asar');
    const targetExe = path.join(target, 'Antigravity.exe');
    const localAsar = path.join(agDir, 'resources', 'app.asar');
    const localExe = path.join(agDir, 'Antigravity.exe');

    if (
      (!ofs.existsSync(localExe) || !ofs.existsSync(localAsar)) &&
      ofs.existsSync(targetExe) &&
      ofs.existsSync(targetAsar)
    ) {
      const agPathsLocal = getAgPaths(agDir);
      let runningLocal = isAgRunning(agPathsLocal);
      if (runningLocal) {
        cleanupOrphanedSidecarsIfMainExited(agDir);
        runningLocal = isAgRunning(agPathsLocal);
      }
      if (!runningLocal) {
        spawnSync(
          'robocopy.exe',
          [
            agDir,
            target,
            '/E',
            '/MOVE',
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
        spawnSync('cmd.exe', ['/d', '/c', `rd /s /q "${agDir}"`], {
          stdio: 'ignore',
          windowsHide: true
        });
        if (ofs.existsSync(agDir) && !isDirectoryJunction(agDir)) {
          const orphanShell = `${agDir}.orphaned_${Date.now()}`;
          try {
            ofs.renameSync(agDir, orphanShell);
            spawnSync('cmd.exe', ['/d', '/c', `rd /s /q "${orphanShell}"`], {
              stdio: 'ignore',
              windowsHide: true
            });
          } catch {}
        }
        if (!ofs.existsSync(agDir)) {
          spawnSync('cmd.exe', ['/d', '/c', `mklink /J "${agDir}" "${target}"`], {
            stdio: 'ignore',
            windowsHide: true
          });
        }
        if (isDirectoryJunction(agDir)) {
          return { status: 'repaired_offline', target, mode: 'partial_cleanup' };
        }
      }
      return { status: 'deferred_to_daemon', target, reason: 'partial_shell_cleanup_deferred' };
    }

    let needMirrorSync = ofs.existsSync(localExe) && ofs.existsSync(localAsar);
    if (
      needMirrorSync &&
      skipSyncIfAsarMatches &&
      ofs.existsSync(targetAsar) &&
      ofs.existsSync(targetExe)
    ) {
      try {
        if (ofs.statSync(targetAsar).size === ofs.statSync(localAsar).size) {
          needMirrorSync = false;
        }
      } catch {}
    }

    if (needMirrorSync) {
      spawnSync(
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
    }

    if (!ofs.existsSync(targetAsar) || !ofs.existsSync(targetExe)) {
      return { status: 'failed', target, error: '同步至目标盘后核心文件不完整，已中止切换' };
    }

    const agPaths = getAgPaths(agDir);
    let running = isAgRunning(agPaths);
    if (running && !skipSyncIfAsarMatches) {
      cleanupOrphanedSidecarsIfMainExited(agDir);
      running = isAgRunning(agPaths);
    }

    if (!running) {
      spawnSync('cmd.exe', ['/d', '/c', `rd /s /q "${agDir}"`], {
        stdio: 'ignore',
        windowsHide: true
      });
      if (ofs.existsSync(agDir) && !isDirectoryJunction(agDir)) {
        const orphanShell = `${agDir}.orphaned_${Date.now()}`;
        try {
          ofs.renameSync(agDir, orphanShell);
          spawnSync('cmd.exe', ['/d', '/c', `rd /s /q "${orphanShell}"`], {
            stdio: 'ignore',
            windowsHide: true
          });
        } catch {}
      }
      if (!ofs.existsSync(agDir)) {
        spawnSync('cmd.exe', ['/d', '/c', `mklink /J "${agDir}" "${target}"`], {
          stdio: 'ignore',
          windowsHide: true
        });
      }
      if (isDirectoryJunction(agDir)) {
        return { status: 'repaired_offline', target };
      }
    }

    if (allowLiveEvict) {
      const evictRes = tryLiveEvictDirectoryOnSameVolume(agDir);
      if (evictRes.ok && !ofs.existsSync(agDir)) {
        spawnSync('cmd.exe', ['/d', '/c', `mklink /J "${agDir}" "${target}"`], {
          stdio: 'ignore',
          windowsHide: true
        });
        if (isDirectoryJunction(agDir)) {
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
}

/**
 * 读取主进程运行态信标文件 (live_main_hook.json)
 */
function readLiveMainHookBeacon(beaconPath = LIVE_MAIN_HOOK_FILE) {
  try {
    if (!beaconPath || !ofs.existsSync(beaconPath)) return null;
    const parsed = JSON.parse(ofs.readFileSync(beaconPath, 'utf8'));
    if (!parsed || !Number.isInteger(Number(parsed.pid)) || Number(parsed.pid) <= 0) {
      return null;
    }
    return {
      pid: Number(parsed.pid),
      appVersion: parsed.appVersion || '',
      extVersion: parsed.extVersion || '',
      asarSize: Number(parsed.asarSize) || 0,
      asarMtimeMs: Number(parsed.asarMtimeMs) || 0,
      startedAt: Number(parsed.startedAt) || 0
    };
  } catch {
    return null;
  }
}

/**
 * 精准检测当前运行中的 Antigravity 主进程 PID、存活时长、是否已激活主进程补丁信标，
 * 以及是否存在正在运行的手动/自动安装包进程。
 */
function inspectLiveAntigravityState(installDir = resolveAgInstallDir(), options = {}) {
  const hookBeacon =
    options.hookBeacon !== undefined ? options.hookBeacon : readLiveMainHookBeacon(LIVE_MAIN_HOOK_FILE);
  const zhBeacon =
    options.zhBeacon !== undefined ? options.zhBeacon : readLiveMainHookBeacon(ZH_LIVE_MAIN_HOOK_FILE);

  if (process.platform !== 'win32') {
    return {
      supported: false,
      mainRunning: false,
      mainPid: null,
      mainStartedAt: null,
      mainUptimeMs: null,
      mainHookActive: false,
      zhHookActive: false,
      hookBeacon,
      zhBeacon,
      installerRunning: false,
      installerPids: [],
      lsAlive: false
    };
  }

  try {
    const agDirLower = path.resolve(installDir).toLowerCase().replace(/'/g, "''");
    const psCmd = [
      `$agDir = '${agDirLower}'`,
      `$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue`,
      `$mains = @()`,
      `$installers = @()`,
      `$lsAlive = $false`,
      `$nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()`,
      `foreach ($p in $procs) {`,
      `  if ($p.ProcessId -eq ${process.pid}) { continue }`,
      `  $nm = ([string]$p.Name).ToLower()`,
      `  $ep = ([string]$p.ExecutablePath).ToLower()`,
      `  $cmd = ([string]$p.CommandLine).ToLower()`,
      `  if ($nm -eq 'language_server.exe' -or $nm -eq 'language_server_windows_x64.exe') {`,
      `    if (-not $ep -or $ep.Contains($agDir)) { $lsAlive = $true }`,
      `  } elseif ($nm -eq 'antigravity.exe') {`,
      `    if ($cmd.Contains('--type=') -or $cmd.Contains('sidecar_sdk') -or $cmd.Contains('auto-heal-daemon.js') -or $cmd.Contains('auto_heal_daemon.js') -or $cmd.Contains('node-watcher.js') -or $cmd.Contains('src\\cli.js') -or $cmd.Contains('src/cli.js') -or $cmd.Contains('install.js') -or $cmd.Contains('uninstall.js') -or $cmd.Contains('doctor.js') -or $cmd.Contains('install_patch.js') -or $cmd.Contains('uninstall_patch.js')) {`,
      `      continue`,
      `    }`,
      `    $startMs = 0`,
      `    if ($p.CreationDate) { try { $startMs = [DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds() } catch {} }`,
      `    $mains += [PSCustomObject]@{ pid = [int]$p.ProcessId; startMs = [long]$startMs }`,
      `  } elseif ($nm -like '*antigravity*setup*.exe' -or $nm -like 'antigravity-x64*.exe' -or $nm -like 'antigravity-arm64*.exe' -or $nm -like 'antigravityusersetup*.exe' -or $ep.Contains('antigravity-updater\\')) {`,
      `    $installers += [int]$p.ProcessId`,
      `  }`,
      `}`,
      `$mains = @($mains | Sort-Object startMs)`,
      `[PSCustomObject]@{ nowMs = [long]$nowMs; mains = @($mains); installers = @($installers); lsAlive = $lsAlive } | ConvertTo-Json -Compress -Depth 4`
    ].join('; ');

    const out = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psCmd],
      { encoding: 'utf8', windowsHide: true, timeout: 6000 }
    );

    if (out.status === 0 && out.stdout && out.stdout.trim()) {
      const parsed = JSON.parse(out.stdout.trim());
      const nowMs = Number(parsed.nowMs) || Date.now();
      const rawMains = Array.isArray(parsed.mains)
        ? parsed.mains
        : parsed.mains && parsed.mains.pid
          ? [parsed.mains]
          : [];
      const rawInstallers = Array.isArray(parsed.installers)
        ? parsed.installers
        : parsed.installers
          ? [Number(parsed.installers)]
          : [];
      const primary = rawMains.length > 0 ? rawMains[0] : null;
      const mainPid = primary ? Number(primary.pid) : null;
      const mainStartedAt = primary && Number(primary.startMs) > 0 ? Number(primary.startMs) : null;
      const mainUptimeMs = mainStartedAt ? Math.max(0, nowMs - mainStartedAt) : null;
      const allMainPids = rawMains.map((m) => Number(m.pid)).filter((id) => id > 0);
      const mainHookActive = Boolean(
        hookBeacon && allMainPids.includes(Number(hookBeacon.pid))
      );
      const zhHookActive = Boolean(
        zhBeacon && allMainPids.includes(Number(zhBeacon.pid))
      );

      return {
        supported: true,
        mainRunning: allMainPids.length > 0,
        mainPid,
        allMainPids,
        mainStartedAt,
        mainUptimeMs,
        mainHookActive,
        zhHookActive,
        hookBeacon,
        zhBeacon,
        installerRunning: rawInstallers.length > 0,
        installerPids: rawInstallers.filter((n) => Number.isInteger(n) && n > 0),
        lsAlive: Boolean(parsed.lsAlive)
      };
    }
  } catch {}

  const fallbackRunning = isAgRunning(getAgPaths(installDir));
  return {
    supported: false,
    mainRunning: fallbackRunning,
    mainPid: null,
    allMainPids: [],
    mainStartedAt: null,
    mainUptimeMs: null,
    mainHookActive: false,
    zhHookActive: false,
    hookBeacon,
    zhBeacon,
    installerRunning: false,
    installerPids: [],
    lsAlive: fallbackRunning
  };
}

function readSharedRelaunchGuard(guardPath = SHARED_RELAUNCH_GUARD_FILE) {
  try {
    if (!guardPath || !ofs.existsSync(guardPath)) return null;
    const parsed = JSON.parse(ofs.readFileSync(guardPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeSharedRelaunchGuard(record, guardPath = SHARED_RELAUNCH_GUARD_FILE) {
  try {
    ofs.writeFileSync(
      guardPath,
      JSON.stringify({ ...record, updatedAt: Date.now() }),
      'utf8'
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * 纯函数决策矩阵：决定手动更新后面对正在运行的未补丁 Antigravity 实例采取何种动作。
 * 返回 { action: 'none' | 'relaunch' | 'notify', reason: string }
 */
function evaluateManualUpdateLiveAction({
  liveState,
  policy = 'auto',
  coldStartMaxUptimeMs = 90000,
  guardInfo = null,
  asarSize = 0,
  asarMtimeMs = 0,
  wasUnpatchedReset = false,
  nowMs = Date.now(),
  cooldownMs = 5 * 60 * 1000
}) {
  if (!liveState || !liveState.supported || !liveState.mainRunning || !liveState.mainPid) {
    return { action: 'none', reason: 'app_not_running' };
  }
  if (liveState.mainHookActive) {
    return { action: 'none', reason: 'main_hook_already_active' };
  }
  if (liveState.installerRunning) {
    return { action: 'none', reason: 'installer_still_running' };
  }
  if (policy === 'off') {
    return { action: 'none', reason: 'policy_off' };
  }

  // 防重复重启 / 重复提示护栏（共享于 Harness Stats 与中文汉化补丁之间）
  if (guardInfo) {
    const samePid = Number(guardInfo.handledPid) === Number(liveState.mainPid);
    const recentSameAsar =
      Number(guardInfo.asarSize) > 0 &&
      Number(guardInfo.asarSize) === Number(asarSize) &&
      nowMs - (Number(guardInfo.triggeredAt) || 0) < cooldownMs;
    if (samePid) {
      return { action: 'none', reason: 'pid_already_handled' };
    }
    if (guardInfo.action === 'relaunch' && recentSameAsar) {
      return { action: 'none', reason: 'relaunch_cooldown_active' };
    }
  }

  // 判定当前未补丁进程是否早于本次补丁写入（覆盖“兄弟项目刚刚抢先补好盘，自己随后醒来”的场景）
  const patchedRecently = asarMtimeMs > 0 && nowMs - asarMtimeMs <= Math.max(coldStartMaxUptimeMs, 90000);
  const startedBeforePatch =
    liveState.mainStartedAt !== null &&
    asarMtimeMs > 0 &&
    liveState.mainStartedAt <= asarMtimeMs + 2500;
  const triggeredByRecentUpdate = Boolean(wasUnpatchedReset || (patchedRecently && startedBeforePatch));

  if (!triggeredByRecentUpdate) {
    return { action: 'none', reason: 'no_recent_unpatched_update' };
  }

  const isColdStart =
    liveState.mainUptimeMs !== null && liveState.mainUptimeMs <= coldStartMaxUptimeMs;

  if (policy === 'auto' && isColdStart) {
    return { action: 'relaunch', reason: 'cold_start_unpatched_after_update' };
  }

  return {
    action: 'notify',
    reason: isColdStart ? 'policy_notify_only' : 'long_running_instance_notify_only'
  };
}

/**
 * 零外部依赖发送 Windows 原生 Toast 通知（异步静默执行，绝不阻塞主流程）
 */
function sendWindowsToastNotification(title, body) {
  if (process.platform !== 'win32') return false;
  try {
    const safeTitle = String(title || 'Antigravity Harness Stats');
    const safeBody = String(body || '');
    const titleB64 = Buffer.from(safeTitle, 'utf8').toString('base64');
    const bodyB64 = Buffer.from(safeBody, 'utf8').toString('base64');
    const psScript = [
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$t = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${titleB64}'))`,
      `$b = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${bodyB64}'))`,
      `[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null`,
      `[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null`,
      `$et = [System.Security.SecurityElement]::Escape($t)`,
      `$eb = [System.Security.SecurityElement]::Escape($b)`,
      `$xml = New-Object Windows.Data.Xml.Dom.XmlDocument`,
      `$xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text>$et</text><text>$eb</text></binding></visual></toast>")`,
      `$toast = New-Object Windows.UI.Notifications.ToastNotification $xml`,
      `$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'`,
      `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)`
    ].join('; ');

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      { detached: true, stdio: 'ignore', windowsHide: true }
    );
    if (child && typeof child.unref === 'function') child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * 优雅关闭刚刚被手动安装包拉起的冷启动未补丁 Antigravity，顺手恢复目录联接并重新拉起已补丁版本
 */
function gracefulRelaunchAntigravity(installDir = resolveAgInstallDir(), options = {}) {
  if (process.platform !== 'win32') return { ok: false, reason: 'unsupported_os' };
  const agPaths = getAgPaths(installDir);
  if (!ofs.existsSync(agPaths.agExePath)) {
    return { ok: false, reason: 'exe_not_found' };
  }

  try {
    // 1. 优先尝试优雅关闭主窗口（CloseMainWindow）
    const targetPids = Array.isArray(options.mainPids) && options.mainPids.length > 0
      ? options.mainPids.join(',')
      : '';
    const closeCmd = targetPids
      ? `foreach ($id in @(${targetPids})) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p) { $null = $p.CloseMainWindow() } }`
      : `Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $null = $_.CloseMainWindow() }`;
    spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', closeCmd],
      { stdio: 'ignore', windowsHide: true, timeout: 4000 }
    );

    // 2. 等待客户端优雅退出（最多 3.5 秒）
    for (let i = 0; i < 14; i++) {
      if (!isAgRunning(agPaths)) break;
      if (i === 6) cleanupOrphanedSidecarsIfMainExited(installDir);
      sleepSync(250);
    }

    // 3. 若冷启动空进程仍未退出，兜底清理进程树以释放可执行文件与目录锁
    if (isAgRunning(agPaths)) {
      cleanupOrphanedSidecarsIfMainExited(installDir);
    }
    if (isAgRunning(agPaths) && options.forceTerminateOnTimeout !== false) {
      spawnSync('taskkill.exe', ['/IM', 'Antigravity.exe', '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 4000
      });
      spawnSync('taskkill.exe', ['/IM', 'language_server.exe', '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 3000
      });
      for (let i = 0; i < 16; i++) {
        if (!isAgRunning(agPaths)) break;
        sleepSync(200);
      }
    }

    // 4. 借着客户端已退出的瞬间，顺手恢复被安装包冲毁的 NTFS 目录联接
    let junctionRes = { status: 'skipped' };
    if (!options.skipJunctionRestore) {
      junctionRes = ensureProgramDirectoryJunction({
        allowLiveEvict: false,
        skipSyncIfAsarMatches: false
      });
    }

    // 5. 清除 ELECTRON_RUN_AS_NODE 后，从 %USERPROFILE% 启动已打补丁的 Antigravity.exe
    const cleanEnv = { ...process.env };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    delete cleanEnv.ANTIGRAVITY_PATCH_NO_PAUSE;
    delete cleanEnv.ANTIGRAVITY_COMPANION_CALL;

    const finalPaths = getAgPaths(resolveAgInstallDir(true));
    const exeToLaunch = ofs.existsSync(finalPaths.agExePath)
      ? finalPaths.agExePath
      : agPaths.agExePath;
    const launchCwd = ofs.existsSync(HOME_DIR) ? HOME_DIR : path.dirname(exeToLaunch);

    const child = spawn(exeToLaunch, [], {
      cwd: launchCwd,
      env: cleanEnv,
      detached: true,
      stdio: 'ignore',
      windowsHide: false
    });
    if (child && typeof child.unref === 'function') child.unref();

    return { ok: true, junction: junctionRes, launchedExe: exeToLaunch };
  } catch (err) {
    return { ok: false, reason: err?.message || 'relaunch_error' };
  }
}

module.exports = {
  isFileLocked,
  isAgRunning,
  inspectSidecarProcessState,
  cleanupOrphanedSidecarsIfMainExited,
  getDirectoryLinkInfo,
  isDirectoryJunction,
  inspectAllCrossDriveLinks,
  detectAndSaveJunctionTarget,
  cleanupStaleLiveEvictDirs,
  ensureProgramDirectoryJunction,
  readLiveMainHookBeacon,
  inspectLiveAntigravityState,
  readSharedRelaunchGuard,
  writeSharedRelaunchGuard,
  evaluateManualUpdateLiveAction,
  sendWindowsToastNotification,
  gracefulRelaunchAntigravity
};
