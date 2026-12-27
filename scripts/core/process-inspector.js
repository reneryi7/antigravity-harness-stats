/**
 * Antigravity Harness Stats - 进程表精准探测、文件锁检查与 Sidecar 孤儿进程清理
 */

'use strict';

const path = require('path');
const { spawnSync } = require('child_process');
const {
  ofs,
  sleepSync,
  resolveAgInstallDir,
  getAgPaths
} = require('./constants-and-paths');

function normalizeWinPath(p) {
  if (!p || typeof p !== 'string') return '';
  try {
    return path.resolve(p).replace(/^\\\\\?\\/, '').toLowerCase();
  } catch {
    return String(p).toLowerCase();
  }
}

function resolveRealWinPath(p) {
  if (!p || typeof p !== 'string') return '';
  try {
    return path.resolve(ofs.realpathSync(p).replace(/^\\\\\?\\/, '')).toLowerCase();
  } catch {
    return normalizeWinPath(p);
  }
}

/** 判断当前 Node/Electron 进程自身是否正以目标 Antigravity.exe (ELECTRON_RUN_AS_NODE=1) 运行 */
function isCurrentProcessHostingAgExe(agExePath, execPath = process.execPath) {
  if (!agExePath || !execPath) return false;
  if (normalizeWinPath(execPath) === normalizeWinPath(agExePath)) return true;
  if (resolveRealWinPath(execPath) === resolveRealWinPath(agExePath)) return true;
  return false;
}

const AUX_SCRIPT_PATTERNS = [
  'auto-heal-daemon.js',
  'auto_heal_daemon.js',
  'node-watcher.js',
  'install_patch.js',
  'uninstall_patch.js',
  'bundle-compiler.js',
  'release-packer.js',
  'verify-api.js',
  'electron_run_as_node',
  'src\\cli.js',
  'src/cli.js'
];

const AUX_SCRIPT_DIR_FILE_RE =
  /(?:antigravityharnessstats|antigravitychinesepatch|scripts[\\/](?:cli|daemon))[\\/][^"'\s]*\.(?:c|m)?js(?=$|[\s"'])/i;

const AUX_SCRIPT_FILE_RE =
  /(?:^|[\s"'\\/])(install|uninstall|doctor|auto-heal-daemon|auto_heal_daemon|node-watcher|install_patch|uninstall_patch)\.js(?=$|[\s"'])/i;

const NODE_RUN_FLAG_RE = /(?:^|\s)(?:-e|-p|--eval|--print|--test|--check|--input-type=)(?:\s|$|=)/i;

/** 识别通过 ELECTRON_RUN_AS_NODE=1 运行 CLI / 自愈守护 / 伴生补丁脚本的 Antigravity.exe 进程 */
function isAuxScriptCommandLine(commandLine) {
  const cmd = String(commandLine || '').trim();
  if (!cmd) return false;
  const lower = cmd.toLowerCase();
  for (const pat of AUX_SCRIPT_PATTERNS) {
    if (lower.includes(pat)) return true;
  }
  if (AUX_SCRIPT_DIR_FILE_RE.test(lower)) return true;
  if (AUX_SCRIPT_FILE_RE.test(lower)) return true;
  if (!lower.includes('--type=') && NODE_RUN_FLAG_RE.test(lower)) return true;
  return false;
}

function isInstallerProcess(nameLower, epLower) {
  if (!nameLower && !epLower) return false;
  if (epLower.includes('antigravity-updater\\') || epLower.includes('antigravity-updater/')) {
    return true;
  }
  return (
    /^.*antigravity.*setup.*\.exe$/i.test(nameLower) ||
    /^antigravity-x64.*\.exe$/i.test(nameLower) ||
    /^antigravity-arm64.*\.exe$/i.test(nameLower) ||
    /^antigravityusersetup.*\.exe$/i.test(nameLower)
  );
}

function toArray(val) {
  if (Array.isArray(val)) return val;
  if (val === null || val === undefined) return [];
  return [val];
}

function isPathWithinDir(targetPath, baseDir) {
  if (!targetPath || !baseDir) return false;
  if (targetPath === baseDir) return true;
  const prefix = baseDir.endsWith('\\') || baseDir.endsWith('/') ? baseDir : `${baseDir}\\`;
  return targetPath.startsWith(prefix);
}

function matchesInstallDirPath(exePath, agDirLower, agRealDirLower) {
  if (!agDirLower || !exePath) return true;
  const normEp = normalizeWinPath(exePath);
  if (isPathWithinDir(normEp, agDirLower)) return true;
  if (agRealDirLower && agRealDirLower !== agDirLower) {
    const realEp = resolveRealWinPath(exePath);
    if (isPathWithinDir(realEp, agRealDirLower)) return true;
  }
  return false;
}

/**
 * 纯函数进程表分类器：精准区分 GUI 主进程、Electron 子进程、语言服务器、孤儿 sidecar、
 * 安装包进程、以及当前进程自身 / 祖先链 / ELECTRON_RUN_AS_NODE 脚本进程。
 */
function classifyAgProcesses(procs, options = {}) {
  const selfPid = Number.isInteger(Number(options.selfPid)) ? Number(options.selfPid) : process.pid;
  const installDir = options.installDir || '';
  const agDirLower = installDir ? normalizeWinPath(installDir) : '';
  const agRealDirLower = installDir ? resolveRealWinPath(installDir) : '';
  const list = toArray(procs);

  const byPid = new Map();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const pid = Number(raw.pid ?? raw.ProcessId);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    byPid.set(pid, {
      pid,
      ppid: Number(raw.ppid ?? raw.ParentProcessId) || 0,
      name: String(raw.name ?? raw.Name ?? ''),
      executablePath: String(raw.executablePath ?? raw.ExecutablePath ?? ''),
      commandLine: String(raw.commandLine ?? raw.CommandLine ?? ''),
      startMs: Number(raw.startMs) || 0,
      parentChain: toArray(raw.parentChain)
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0)
    });
  }

  // 构建受保护 PID 集合：当前进程自身 + 完整祖先链（严禁终止自身或祖先链）
  const protectedPids = new Set();
  if (selfPid > 0) protectedPids.add(selfPid);
  for (const p of toArray(options.protectedPids)) {
    const n = Number(p);
    if (Number.isInteger(n) && n > 0) protectedPids.add(n);
  }
  let cur = selfPid;
  for (let hop = 0; hop < 32 && cur > 0; hop++) {
    const info = byPid.get(cur);
    if (!info || !info.ppid || info.ppid <= 0 || protectedPids.has(info.ppid)) break;
    protectedPids.add(info.ppid);
    cur = info.ppid;
  }

  const guiMains = [];
  const guiMainPids = [];
  const guiHelperPids = [];
  const lsPids = [];
  const sidecarProcs = [];
  const auxScriptPids = [];
  const installerPids = [];
  const rootPids = new Set();

  for (const p of byPid.values()) {
    if (p.pid === selfPid) {
      auxScriptPids.push(p.pid);
      continue;
    }
    const nm = p.name.toLowerCase();
    const epLower = p.executablePath.toLowerCase();
    const cmdLower = p.commandLine.toLowerCase();

    if (nm === 'language_server.exe' || nm === 'language_server_windows_x64.exe') {
      if (matchesInstallDirPath(p.executablePath, agDirLower, agRealDirLower)) {
        lsPids.push(p.pid);
        rootPids.add(p.pid);
      }
    } else if (nm === 'antigravity.exe') {
      if (isAuxScriptCommandLine(p.commandLine)) {
        auxScriptPids.push(p.pid);
      } else if (cmdLower.includes('sidecar_sdk')) {
        sidecarProcs.push(p);
      } else if (cmdLower.includes('--type=')) {
        guiHelperPids.push(p.pid);
        rootPids.add(p.pid);
      } else {
        guiMains.push({ pid: p.pid, startMs: p.startMs });
        guiMainPids.push(p.pid);
        rootPids.add(p.pid);
      }
    } else if (nm === 'cmd.exe') {
      if (cmdLower.includes('agy-node.cmd') && cmdLower.includes('sidecar_sdk')) {
        sidecarProcs.push(p);
      }
    } else if (isInstallerProcess(nm, epLower)) {
      installerPids.push(p.pid);
    }
  }

  guiMains.sort((a, b) => a.startMs - b.startMs);

  const sidecarPids = sidecarProcs.map((s) => s.pid);
  const orphanSidecarPids = [];
  for (const sc of sidecarProcs) {
    if (protectedPids.has(sc.pid)) continue;
    let hasLiveRoot = false;
    if (sc.parentChain.length > 0) {
      for (const anc of sc.parentChain) {
        if (rootPids.has(anc)) {
          hasLiveRoot = true;
          break;
        }
      }
    } else {
      let node = sc;
      for (let h = 0; h < 3; h++) {
        const pp = node.ppid;
        if (!pp || pp <= 0) break;
        if (rootPids.has(pp)) {
          hasLiveRoot = true;
          break;
        }
        node = byPid.get(pp);
        if (!node) break;
      }
    }
    if (!hasLiveRoot) {
      orphanSidecarPids.push(sc.pid);
    }
  }

  const auxSet = new Set(auxScriptPids);
  const killableGuiMainPids = guiMainPids.filter((id) => !protectedPids.has(id) && !auxSet.has(id));
  const killablePids = [
    ...new Set(
      [...guiMainPids, ...guiHelperPids, ...lsPids, ...sidecarPids].filter(
        (id) => !protectedPids.has(id) && !auxSet.has(id)
      )
    )
  ];

  const mainAlive = guiMainPids.length > 0 || guiHelperPids.length > 0 || lsPids.length > 0;
  const hasRunningAg = mainAlive || sidecarPids.length > 0;

  return {
    protectedPids: [...protectedPids],
    guiMains,
    guiMainPids,
    guiHelperPids,
    lsPids,
    sidecarPids,
    orphanSidecarPids,
    auxScriptPids,
    installerPids,
    killableGuiMainPids,
    killablePids,
    mainAlive,
    hasRunningAg
  };
}

/** 查询 Windows 进程表中与 Antigravity 相关的进程快照以及当前进程的完整祖先链 */
function queryWindowsAgProcessSnapshot(options = {}) {
  if (process.platform !== 'win32') {
    return { supported: false, nowMs: Date.now(), protectedPids: [process.pid], procs: [] };
  }
  const selfPid = Number.isInteger(Number(options.selfPid)) ? Number(options.selfPid) : process.pid;
  const spawnSyncFn = options._spawnSync || spawnSync;
  try {
    const psCmd = [
      `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`,
      `$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue`,
      `$byPid = @{}`,
      `foreach ($x in $procs) { $byPid[[int]$x.ProcessId] = $x }`,
      `$protected = @()`,
      `$seen = @{}`,
      `$curPid = ${selfPid}`,
      `for ($h = 0; $h -lt 32; $h++) {`,
      `  if ($curPid -le 0 -or $seen.ContainsKey($curPid)) { break }`,
      `  $seen[$curPid] = $true`,
      `  $protected += $curPid`,
      `  if (-not $byPid.ContainsKey($curPid)) { break }`,
      `  $curPid = [int]$byPid[$curPid].ParentProcessId`,
      `}`,
      `$items = @()`,
      `foreach ($p in $procs) {`,
      `  $nm = ([string]$p.Name).ToLower()`,
      `  $ep = [string]$p.ExecutablePath`,
      `  $epLow = $ep.ToLower()`,
      `  $cmd = [string]$p.CommandLine`,
      `  $cmdLow = $cmd.ToLower()`,
      `  $keep = $false`,
      `  if ($nm -eq 'antigravity.exe' -or $nm -eq 'language_server.exe' -or $nm -eq 'language_server_windows_x64.exe') {`,
      `    $keep = $true`,
      `  } elseif ($nm -eq 'cmd.exe' -and $cmdLow.Contains('agy-node.cmd') -and $cmdLow.Contains('sidecar_sdk')) {`,
      `    $keep = $true`,
      `  } elseif ($nm -like '*antigravity*setup*.exe' -or $nm -like 'antigravity-x64*.exe' -or $nm -like 'antigravity-arm64*.exe' -or $nm -like 'antigravityusersetup*.exe' -or $epLow.Contains('antigravity-updater\\')) {`,
      `    $keep = $true`,
      `  }`,
      `  if ($keep) {`,
      `    $startMs = 0`,
      `    if ($p.CreationDate) { try { $startMs = [DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds() } catch {} }`,
      `    $pChain = @()`,
      `    $c = $p`,
      `    for ($hh = 0; $hh -lt 3; $hh++) {`,
      `      $pp = [int]$c.ParentProcessId`,
      `      if ($pp -le 0) { break }`,
      `      $pChain += $pp`,
      `      if (-not $byPid.ContainsKey($pp)) { break }`,
      `      $c = $byPid[$pp]`,
      `    }`,
      `    $items += [PSCustomObject]@{ pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; name = [string]$p.Name; executablePath = $ep; commandLine = $cmd; startMs = [long]$startMs; parentChain = @($pChain) }`,
      `  }`,
      `}`,
      `$nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()`,
      `[PSCustomObject]@{ nowMs = [long]$nowMs; protectedPids = @($protected); procs = @($items) } | ConvertTo-Json -Compress -Depth 4`
    ].join('; ');

    const out = spawnSyncFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psCmd],
      { encoding: 'utf8', windowsHide: true, timeout: 6000 }
    );
    if (out && out.status === 0 && out.stdout && out.stdout.trim()) {
      const parsed = JSON.parse(out.stdout.trim());
      return {
        supported: true,
        nowMs: Number(parsed.nowMs) || Date.now(),
        protectedPids: toArray(parsed.protectedPids)
          .map((n) => Number(n))
          .filter((n) => Number.isInteger(n) && n > 0),
        procs: toArray(parsed.procs)
      };
    }
  } catch {}
  return { supported: false, nowMs: Date.now(), protectedPids: [selfPid], procs: [] };
}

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

/**
 * 判断 Antigravity GUI / 语言服务器 / sidecar 是否处于运行态：
 * 优先基于进程表精准排除当前进程自身 (process.pid) 与 ELECTRON_RUN_AS_NODE / CLI / 守护脚本进程；
 * 若进程表不可用进入文件锁兜底，且当前进程以 agPaths.agExePath 运行时，严禁通过 isFileLocked(agExePath) 自锁误判。
 */
function isAgRunning(agPaths = getAgPaths(), options = {}) {
  const platform = options._platform || process.platform;
  if (platform !== 'win32') return false;

  const fsApi = options._fs || ofs;
  const selfPid = Number.isInteger(Number(options._selfPid)) ? Number(options._selfPid) : process.pid;
  const selfHostedAgExe = isCurrentProcessHostingAgExe(
    agPaths?.agExePath,
    options._execPath || process.execPath
  );

  // 快速短路：未注入测试桩且目标目录下三个核心可执行文件均不存在时直接判定未运行
  if (
    !options._queryProcessTable &&
    agPaths &&
    (!agPaths.agExePath || !fsApi.existsSync(agPaths.agExePath)) &&
    (!agPaths.lsExeV2Path || !fsApi.existsSync(agPaths.lsExeV2Path)) &&
    (!agPaths.lsExeV1Path || !fsApi.existsSync(agPaths.lsExeV1Path))
  ) {
    return false;
  }

  const querySnapshot = options._queryProcessTable || queryWindowsAgProcessSnapshot;
  const snap = querySnapshot({ selfPid });
  if (snap && snap.supported) {
    const classified = classifyAgProcesses(snap.procs, {
      installDir: agPaths?.installDir || '',
      selfPid,
      protectedPids: snap.protectedPids
    });
    return classified.hasRunningAg;
  }

  const checkLock = options._isFileLocked || isFileLocked;
  if (checkLock(agPaths?.lsExeV2Path) || checkLock(agPaths?.lsExeV1Path)) {
    return true;
  }
  if (selfHostedAgExe) {
    return false;
  }
  return checkLock(agPaths?.agExePath);
}

/**
 * 只读区分活跃的主界面/语言服务器进程 与 2.32.2+ 退出后孤立驻留的 sidecar_sdk 进程
 */
function inspectSidecarProcessState(installDir = resolveAgInstallDir(), options = {}) {
  const platform = options._platform || process.platform;
  if (platform !== 'win32') {
    return { supported: false, mainAlive: false, orphanSidecars: [] };
  }
  const querySnapshot = options._queryProcessTable || queryWindowsAgProcessSnapshot;
  const selfPid = Number.isInteger(Number(options._selfPid)) ? Number(options._selfPid) : process.pid;
  const snap = querySnapshot({ selfPid });
  if (snap && snap.supported) {
    const classified = classifyAgProcesses(snap.procs, {
      installDir,
      selfPid,
      protectedPids: snap.protectedPids
    });
    return {
      supported: true,
      mainAlive: classified.mainAlive,
      orphanSidecars: classified.orphanSidecarPids
    };
  }
  return { supported: false, mainAlive: isAgRunning(getAgPaths(installDir), options), orphanSidecars: [] };
}

function cleanupOrphanedSidecarsIfMainExited(installDir = resolveAgInstallDir(), options = {}) {
  const platform = options._platform || process.platform;
  if (platform !== 'win32') return { cleaned: 0, mainAlive: false };
  const agPaths = getAgPaths(installDir);
  const selfHostedAgExe = isCurrentProcessHostingAgExe(
    agPaths.agExePath,
    options._execPath || process.execPath
  );
  if (!selfHostedAgExe && !options._queryProcessTable && !isFileLocked(agPaths.agExePath)) {
    return { cleaned: 0, mainAlive: false };
  }
  const state = inspectSidecarProcessState(installDir, options);
  if (!state.supported || state.mainAlive || state.orphanSidecars.length === 0) {
    return { cleaned: 0, mainAlive: state.mainAlive };
  }
  try {
    const spawnSyncFn = options._spawnSync || spawnSync;
    const idList = state.orphanSidecars.join(',');
    spawnSyncFn(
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
      if (!isAgRunning(agPaths, options)) break;
      sleepSync(50);
    }
    return { cleaned: isAgRunning(agPaths, options) ? 0 : state.orphanSidecars.length, mainAlive: false };
  } catch {}
  return { cleaned: 0, mainAlive: state.mainAlive };
}

module.exports = {
  isCurrentProcessHostingAgExe,
  isAuxScriptCommandLine,
  classifyAgProcesses,
  queryWindowsAgProcessSnapshot,
  isFileLocked,
  isAgRunning,
  inspectSidecarProcessState,
  cleanupOrphanedSidecarsIfMainExited
};
