/**
 * Antigravity Harness Stats - Windows 后台守护服务管理（内置 VBS 禁用与安全软件拦截无损降级容错）
 */

'use strict';

const path = require('path');
const { execSync, spawn, spawnSync } = require('child_process');
const core = require('../core');
const {
  DAEMON_LOCK_FILE,
  NODE_WATCHER_PID_FILE,
  NODE_WATCHER_JS_PATH,
  NODE_WATCHER_LAUNCHER_PS1_PATH,
  AUTO_HEAL_VBS_PATH,
  UPDATE_RUNNER_VBS_PATH,
  REG_RUN_KEY,
  REG_APPROVED_KEY,
  TASK_AND_REG_NAME,
  appendLog,
  recordPatchedState,
  recordGuardianState,
  recordInstallMetadata,
  clearVerifiedCdpState,
  collectPersistPairs,
  syncFilePairs
} = require('./state-sync');
const { generateUpdateRunnerVbs, generateAutoHealVbs } = require('./vbs-templates');
const { isPidAlive } = require('./node-watcher');

const { ofs, HARNESS_DATA_DIR, isFileLocked } = core;

/** 检测当前 Windows 系统是否真正可用 VBScript 引擎（兼容 Win11 24H2+ 移除 VBScript FOD 但仍保留 wscript.exe 的场景） */
function isWscriptAvailable() {
  if (process.platform !== 'win32') return false;
  try {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const wscriptPath = path.join(sysRoot, 'System32', 'wscript.exe');
    let hasHost = ofs.existsSync(wscriptPath);
    if (!hasHost) {
      const probe = spawnSync('cmd.exe', ['/d', '/c', 'where wscript.exe >nul 2>nul'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 3000
      });
      hasHost = probe.status === 0;
    }
    if (!hasHost) return false;

    // 1. Win11 24H2+ 卸载 VBScript FOD 后 wscript.exe 仍在，但 vbscript.dll 会被移除
    const vbsDll64 = path.join(sysRoot, 'System32', 'vbscript.dll');
    const vbsDll32 = path.join(sysRoot, 'SysWOW64', 'vbscript.dll');
    if (!ofs.existsSync(vbsDll64) && !ofs.existsSync(vbsDll32)) {
      return false;
    }

    // 2. 检查组策略/注册表是否显式禁用了 Windows Script Host (Enabled = 0)
    for (const hive of ['HKLM', 'HKCU']) {
      const wshReg = spawnSync(
        'reg.exe',
        ['query', `${hive}\\SOFTWARE\\Microsoft\\Windows Script Host\\Settings`, '/v', 'Enabled'],
        { encoding: 'utf8', windowsHide: true, timeout: 2500 }
      );
      if (wshReg.status === 0 && /REG_DWORD\s+0x0\b/i.test(wshReg.stdout || '')) {
        return false;
      }
    }

    // 3. 验证 VBScript COM 引擎 CLSID 仍在注册表中有效注册
    const clsidReg = spawnSync('reg.exe', ['query', 'HKCR\\VBScript\\CLSID'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 2500
    });
    return clsidReg.status === 0;
  } catch {
    return false;
  }
}

function isNodeWatcherRunning() {
  try {
    if (!ofs.existsSync(NODE_WATCHER_PID_FILE)) return false;
    const pid = parseInt(ofs.readFileSync(NODE_WATCHER_PID_FILE, 'utf8').trim(), 10);
    return isPidAlive(pid);
  } catch {
    return false;
  }
}

function getActiveDaemonMode() {
  if (process.platform !== 'win32') return 'none';
  if (isFileLocked(DAEMON_LOCK_FILE)) return 'vbs';
  if (isNodeWatcherRunning()) return 'node-watcher';
  return 'none';
}

function isDaemonRunning() {
  return getActiveDaemonMode() !== 'none';
}

function stopRunningDaemon(includeRunner = false) {
  if (process.platform !== 'win32') return;
  try {
    const filterPattern = includeRunner
      ? '*AntigravityHarnessStats*'
      : '*AntigravityHarnessStats*harness_guardian.vbs*';
    const psCmd = [
      `Get-CimInstance Win32_Process -Filter "Name='wscript.exe' OR Name='cscript.exe'" | Where-Object { $_.CommandLine -like '${filterPattern}' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
      `Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='Antigravity.exe'" | Where-Object { $_.CommandLine -like '*AntigravityHarnessStats*node-watcher.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
    ].join('; ');
    spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psCmd],
      { stdio: 'ignore', windowsHide: true, timeout: 5000 }
    );
  } catch {}
  try {
    if (ofs.existsSync(NODE_WATCHER_PID_FILE)) {
      const pid = parseInt(ofs.readFileSync(NODE_WATCHER_PID_FILE, 'utf8').trim(), 10);
      if (isPidAlive(pid)) {
        try { process.kill(pid); } catch {}
      }
      ofs.unlinkSync(NODE_WATCHER_PID_FILE);
    }
  } catch {}
}

function resolveNodeExeForWatcher() {
  const cands = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
    path.join(core.LOCAL_APPDATA, 'Programs', 'nodejs', 'node.exe')
  ];
  for (const c of cands) {
    if (ofs.existsSync(c)) return c;
  }
  const whereRes = spawnSync('cmd.exe', ['/d', '/c', 'where node.exe'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 3000
  });
  if (whereRes.status === 0 && whereRes.stdout) {
    const first = whereRes.stdout.split(/\r?\n/)[0]?.trim();
    if (first && ofs.existsSync(first)) return first;
  }
  return null;
}

/**
 * 生成 Win11 24H2+ 无 VBScript 环境下的隐藏窗口启动包装脚本 (launch_node_watcher.ps1)：
 *   - 优先校验 node_watcher.pid 存活并秒级退让，避免重复拉起；
 *   - 优先使用独立 node.exe，无 Node.js 时自动回退到 Antigravity.exe (ELECTRON_RUN_AS_NODE=1)；
 *   - 配合 conhost.exe --headless 与 Start-Process -WindowStyle Hidden 实现 100% 无黑框静默守护。
 */
function generateNodeWatcherLauncherPs1() {
  return [
    '# Antigravity Harness Stats - Headless Node Watcher Launcher (No-VBS Fallback)',
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$hsDir = Split-Path -Parent $MyInvocation.MyCommand.Path",
    "$watcherJs = Join-Path $hsDir 'daemon\\node-watcher.js'",
    "if (-not (Test-Path -LiteralPath $watcherJs)) { exit 0 }",
    "$pidFile = Join-Path $hsDir 'node_watcher.pid'",
    "if (Test-Path -LiteralPath $pidFile) {",
    "  $firstLine = (Get-Content -LiteralPath $pidFile -TotalCount 1 -ErrorAction SilentlyContinue) -as [string]",
    "  $existingPid = 0",
    "  if ($firstLine -and [int]::TryParse($firstLine.Trim(), [ref]$existingPid) -and $existingPid -gt 0) {",
    "    if (Get-Process -Id $existingPid -ErrorAction SilentlyContinue) { exit 0 }",
    "  }",
    "}",
    "$hostExe = $null",
    "$useElectronAsNode = $false",
    "$nodeCands = @(",
    "  (Join-Path $env:ProgramFiles 'nodejs\\node.exe'),",
    "  (Join-Path $env:LOCALAPPDATA 'Programs\\nodejs\\node.exe')",
    ")",
    "foreach ($c in $nodeCands) {",
    "  if ($c -and (Test-Path -LiteralPath $c)) { $hostExe = $c; break }",
    "}",
    "if (-not $hostExe) {",
    "  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue",
    "  if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source)) { $hostExe = $cmd.Source }",
    "}",
    "if (-not $hostExe) {",
    "  $agCands = New-Object System.Collections.Generic.List[string]",
    "  $dirFile = Join-Path $hsDir 'ag_install_dir.txt'",
    "  if (Test-Path -LiteralPath $dirFile) {",
    "    $savedDir = (Get-Content -LiteralPath $dirFile -Raw -ErrorAction SilentlyContinue)",
    "    if ($savedDir) { $agCands.Add((Join-Path $savedDir.Trim() 'Antigravity.exe')) }",
    "  }",
    "  $agCands.Add((Join-Path $env:LOCALAPPDATA 'Programs\\Antigravity\\Antigravity.exe'))",
    "  $agCands.Add((Join-Path $env:ProgramFiles 'Antigravity\\Antigravity.exe'))",
    "  foreach ($c in $agCands) {",
    "    if ($c -and (Test-Path -LiteralPath $c)) { $hostExe = $c; $useElectronAsNode = $true; break }",
    "  }",
    "}",
    "if (-not $hostExe) { exit 1 }",
    "if ($useElectronAsNode) {",
    "  $env:ELECTRON_RUN_AS_NODE = '1'",
    "} else {",
    "  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue",
    "}",
    "$quotedWatcher = '\"' + ($watcherJs -replace '\"', '\\\"') + '\"'",
    "Start-Process -FilePath $hostExe -ArgumentList $quotedWatcher -WorkingDirectory $hsDir -WindowStyle Hidden",
    "exit 0"
  ].join('\r\n') + '\r\n';
}

/** 构造 Win11 无黑框隐藏窗口计划任务/自启包装命令（基于原生 conhost.exe --headless） */
function buildHiddenNodeWatcherTaskSpec(ps1Path = NODE_WATCHER_LAUNCHER_PS1_PATH) {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const conhostFull = path.join(sysRoot, 'System32', 'conhost.exe');
  const execute = ofs.existsSync(conhostFull) ? conhostFull : 'conhost.exe';
  const argumentsStr = `--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${ps1Path}"`;
  const compactCommandLine = `conhost.exe --headless powershell -NoP -NonI -EP Bypass -W Hidden -File "${ps1Path}"`;
  return {
    execute,
    arguments: argumentsStr,
    commandLine: compactCommandLine
  };
}

function registerNoVbsHiddenScheduledTask(ps1Path = NODE_WATCHER_LAUNCHER_PS1_PATH, options = {}) {
  const spawnSyncFn = options.spawnSync || spawnSync;
  const execSyncFn = options.execSync || execSync;
  const taskName = options.taskName || TASK_AND_REG_NAME;
  const spec = buildHiddenNodeWatcherTaskSpec(ps1Path);

  try {
    const escTask = taskName.replace(/'/g, "''");
    const escExe = spec.execute.replace(/'/g, "''");
    const escArgs = spec.arguments.replace(/'/g, "''");
    const psCmd = [
      `$action = New-ScheduledTaskAction -Execute '${escExe}' -Argument '${escArgs}'`,
      `$t1 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 10)`,
      `$t2 = New-ScheduledTaskTrigger -AtLogOn`,
      `$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew`,
      `Register-ScheduledTask -TaskName '${escTask}' -Action $action -Trigger @($t1, $t2) -Settings $settings -Force | Out-Null`
    ].join('; ');
    const res = spawnSyncFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psCmd],
      { stdio: 'ignore', windowsHide: true, timeout: 8000 }
    );
    if (res && res.status === 0) return true;
  } catch {}

  try {
    const trEscaped = spec.commandLine.replace(/"/g, '\\"');
    execSyncFn(
      `schtasks /Create /TN "${taskName}" /TR "${trEscaped}" /SC MINUTE /MO 10 /F`,
      { stdio: 'ignore', windowsHide: true }
    );
    return true;
  } catch {
    return false;
  }
}

function startNodeWatcherFallback() {
  if (process.platform !== 'win32' || !ofs.existsSync(NODE_WATCHER_JS_PATH)) return false;
  if (isNodeWatcherRunning()) return true;
  const nodeExe = resolveNodeExeForWatcher();
  const agExe = core.getAgPaths().agExePath;
  const hostExe = nodeExe || (ofs.existsSync(agExe) ? agExe : null);
  if (!hostExe) return false;

  const env = { ...process.env };
  if (!nodeExe) env.ELECTRON_RUN_AS_NODE = '1';
  else delete env.ELECTRON_RUN_AS_NODE;

  try {
    const child = spawn(hostExe, [NODE_WATCHER_JS_PATH], {
      cwd: HARNESS_DATA_DIR,
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    if (child && typeof child.unref === 'function') child.unref();
  } catch {}

  for (let i = 0; i < 10; i++) {
    if (isNodeWatcherRunning()) return true;
    core.sleepSync(120);
  }
  return isNodeWatcherRunning();
}

function startDaemonProcess() {
  if (process.platform !== 'win32' || !ofs.existsSync(AUTO_HEAL_VBS_PATH)) return false;
  if (!isWscriptAvailable()) return false;
  if (isDaemonRunning()) return true;

  // 优先通过已注册的计划任务拉起（100% 脱离当前命令终端的 Job Object 生命周期）
  try {
    execSync(`schtasks /Run /TN "${TASK_AND_REG_NAME}"`, {
      stdio: 'ignore',
      windowsHide: true
    });
    for (let i = 0; i < 6; i++) {
      if (isDaemonRunning()) return true;
      core.sleepSync(100);
    }
  } catch {}

  try {
    const escapedVbs = AUTO_HEAL_VBS_PATH.replace(/'/g, "''");
    const escapedDir = HARNESS_DATA_DIR.replace(/'/g, "''");
    const psCmd = [
      `$vbs = '${escapedVbs}'`,
      `$dir = '${escapedDir}'`,
      `$cmd = 'wscript.exe //B "' + $vbs + '"'`,
      `$res = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = $dir }`,
      `if (-not $res -or $res.ReturnValue -ne 0) { Start-Process -FilePath 'wscript.exe' -ArgumentList '//B', $vbs -WorkingDirectory $dir -WindowStyle Hidden }`
    ].join('; ');
    spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psCmd],
      { cwd: HARNESS_DATA_DIR, stdio: 'ignore', windowsHide: true, timeout: 6000 }
    );
  } catch {}

  for (let i = 0; i < 8; i++) {
    if (isDaemonRunning()) return true;
    core.sleepSync(100);
  }

  try {
    const child = spawn('wscript.exe', ['//B', AUTO_HEAL_VBS_PATH], {
      cwd: HARNESS_DATA_DIR,
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    if (child && typeof child.unref === 'function') child.unref();
  } catch {}

  for (let i = 0; i < 8; i++) {
    if (isDaemonRunning()) return true;
    core.sleepSync(100);
  }
  return isDaemonRunning();
}

/**
 * 安装并启动全场景自愈与更新同步守护服务
 * 具备完整无损降级保护：即使非 Windows、禁用 VBScript 或被杀毒软件拦截注册表，核心持久化与三通道静态注入依然 100% 正常工作！
 */
function installAutoHealService(workspaceRoot = path.resolve(__dirname, '..', '..')) {
  try {
    if (!ofs.existsSync(HARNESS_DATA_DIR)) {
      ofs.mkdirSync(HARNESS_DATA_DIR, { recursive: true });
    }
  } catch (err) {
    return { installed: false, running: false, degraded: true, reason: err.message };
  }

  const installDir = core.resolveAgInstallDir();
  recordInstallMetadata(installDir);
  core.detectAndSaveJunctionTarget();

  // 持久化自包含脚本与核心子模块到数据目录（同样供主进程钩子自愈读取）
  try {
    syncFilePairs(collectPersistPairs(workspaceRoot), false);
  } catch {}

  recordPatchedState();
  recordGuardianState();
  clearVerifiedCdpState();

  if (process.platform !== 'win32') {
    return { installed: false, running: false, degraded: false, reason: 'non_windows' };
  }

  if (!isWscriptAvailable()) {
    // 清理可能残留的旧 VBS 代理，避免主进程钩子误转交不可用的 wscript.exe
    for (const staleVbs of [UPDATE_RUNNER_VBS_PATH, AUTO_HEAL_VBS_PATH]) {
      try {
        if (ofs.existsSync(staleVbs)) ofs.unlinkSync(staleVbs);
      } catch {}
    }

    // Win11 24H2+ 无 VBScript 自动降级为原生 Node 后台自愈守护器 (node-watcher.js)
    // 使用 conhost.exe --headless + launch_node_watcher.ps1 隐藏包装，零黑框闪屏且兼容 Antigravity.exe (ELECTRON_RUN_AS_NODE=1)
    stopRunningDaemon(false);
    const nodeExe = resolveNodeExeForWatcher();
    const agExe = core.getAgPaths().agExePath;
    const hasAnyHost = Boolean(nodeExe || (agExe && ofs.existsSync(agExe)));
    let taskOk = false;
    let regOk = false;

    if (hasAnyHost && ofs.existsSync(NODE_WATCHER_JS_PATH)) {
      try {
        ofs.writeFileSync(NODE_WATCHER_LAUNCHER_PS1_PATH, generateNodeWatcherLauncherPs1(), 'utf8');
        taskOk = registerNoVbsHiddenScheduledTask(NODE_WATCHER_LAUNCHER_PS1_PATH);
        const taskSpec = buildHiddenNodeWatcherTaskSpec(NODE_WATCHER_LAUNCHER_PS1_PATH);
        try {
          const r1 = spawnSync(
            'reg.exe',
            ['add', REG_RUN_KEY, '/v', TASK_AND_REG_NAME, '/t', 'REG_SZ', '/d', taskSpec.commandLine, '/f'],
            { stdio: 'ignore', windowsHide: true, timeout: 5000 }
          );
          const r2 = spawnSync(
            'reg.exe',
            ['add', REG_APPROVED_KEY, '/v', TASK_AND_REG_NAME, '/t', 'REG_BINARY', '/d', '020000000000000000000000', '/f'],
            { stdio: 'ignore', windowsHide: true, timeout: 5000 }
          );
          regOk = Boolean(r1 && r1.status === 0 && r2 && r2.status === 0);
        } catch {}
      } catch {}
    }

    const running = startNodeWatcherFallback();
    appendLog(
      `检测到系统未启用 VBScript 引擎，已自动切换至无黑框原生 Node 后台自愈守护 (running=${running}, schtasks=${taskOk}, reg=${regOk}, host=${nodeExe ? 'node' : 'electron-as-node'})`
    );
    return {
      installed: running || taskOk || regOk,
      running,
      mode: 'node-watcher',
      regOk,
      taskOk,
      degraded: !(running || taskOk || regOk),
      reason: running || taskOk || regOk ? 'node_watcher_fallback' : 'wscript_unavailable'
    };
  }

  stopRunningDaemon(false);
  try {
    if (ofs.existsSync(NODE_WATCHER_LAUNCHER_PS1_PATH)) {
      ofs.unlinkSync(NODE_WATCHER_LAUNCHER_PS1_PATH);
    }
  } catch {}
  try {
    ofs.writeFileSync(UPDATE_RUNNER_VBS_PATH, generateUpdateRunnerVbs(), 'ascii');
    ofs.writeFileSync(AUTO_HEAL_VBS_PATH, generateAutoHealVbs(), 'ascii');
  } catch (err) {
    return {
      installed: false,
      running: false,
      degraded: true,
      reason: `vbs_write_blocked: ${err.message}`
    };
  }

  let regOk = false;
  try {
    execSync(
      `reg add "${REG_RUN_KEY}" /v "${TASK_AND_REG_NAME}" /t REG_SZ /d "wscript.exe //B \\"${AUTO_HEAL_VBS_PATH}\\"" /f`,
      { stdio: 'ignore', windowsHide: true }
    );
    execSync(
      `reg add "${REG_APPROVED_KEY}" /v "${TASK_AND_REG_NAME}" /t REG_BINARY /d 020000000000000000000000 /f`,
      { stdio: 'ignore', windowsHide: true }
    );
    regOk = true;
  } catch {}

  let taskOk = false;
  try {
    execSync(
      `schtasks /Create /TN "${TASK_AND_REG_NAME}" /TR "wscript.exe //B \\"${AUTO_HEAL_VBS_PATH}\\"" /SC MINUTE /MO 10 /F`,
      { stdio: 'ignore', windowsHide: true }
    );
    spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        `Set-ScheduledTask -TaskName '${TASK_AND_REG_NAME}' -Settings (New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew) | Out-Null`
      ],
      { stdio: 'ignore', windowsHide: true, timeout: 5000 }
    );
    taskOk = true;
  } catch {}

  const running = startDaemonProcess();
  appendLog(
    `已部署低功耗自适应自愈守护服务 (daemonRunning=${running}, reg=${regOk}, schtasks=${taskOk})`
  );
  return {
    installed: true,
    running,
    mode: 'vbs',
    regOk,
    taskOk,
    degraded: !running && !regOk && !taskOk
  };
}

/**
 * 卸载守护服务、清理注册表项、计划任务与持久化目录
 */
function uninstallAutoHealService() {
  if (process.platform === 'win32') {
    stopRunningDaemon(true);

    try {
      execSync(`reg delete "${REG_RUN_KEY}" /v "${TASK_AND_REG_NAME}" /f`, {
        stdio: 'ignore',
        windowsHide: true
      });
    } catch {}

    try {
      execSync(`reg delete "${REG_APPROVED_KEY}" /v "${TASK_AND_REG_NAME}" /f`, {
        stdio: 'ignore',
        windowsHide: true
      });
    } catch {}

    try {
      execSync(`schtasks /Delete /TN "${TASK_AND_REG_NAME}" /F`, {
        stdio: 'ignore',
        windowsHide: true
      });
    } catch {}
  }

  try {
    if (ofs.existsSync(HARNESS_DATA_DIR)) {
      ofs.rmSync(HARNESS_DATA_DIR, { recursive: true, force: true });
    }
  } catch {}
}

module.exports = {
  isWscriptAvailable,
  isNodeWatcherRunning,
  getActiveDaemonMode,
  isDaemonRunning,
  stopRunningDaemon,
  generateNodeWatcherLauncherPs1,
  buildHiddenNodeWatcherTaskSpec,
  registerNoVbsHiddenScheduledTask,
  startDaemonProcess,
  startNodeWatcherFallback,
  installAutoHealService,
  uninstallAutoHealService
};
