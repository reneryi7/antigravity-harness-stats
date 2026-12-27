/**
 * Antigravity Harness Stats - 运行态信标校验、手动更新冷启动重载决策、Toast 通知与精准 PID 优雅重启
 */

'use strict';

const path = require('path');
const { spawn, spawnSync } = require('child_process');
const {
  ofs,
  HOME_DIR,
  LIVE_MAIN_HOOK_FILE,
  ZH_LIVE_MAIN_HOOK_FILE,
  SHARED_RELAUNCH_GUARD_FILE,
  sleepSync,
  resolveAgInstallDir,
  getAgPaths
} = require('./constants-and-paths');
const {
  classifyAgProcesses,
  queryWindowsAgProcessSnapshot,
  isAgRunning,
  cleanupOrphanedSidecarsIfMainExited
} = require('./process-inspector');
const { ensureProgramDirectoryJunction } = require('./junction-manager');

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
  const platform = options._platform || process.platform;

  if (platform !== 'win32') {
    return {
      supported: false,
      mainRunning: false,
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
      lsAlive: false
    };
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
    const nowMs = Number(snap.nowMs) || Date.now();
    const primary = classified.guiMains.length > 0 ? classified.guiMains[0] : null;
    const mainPid = primary ? Number(primary.pid) : null;
    const mainStartedAt = primary && Number(primary.startMs) > 0 ? Number(primary.startMs) : null;
    const mainUptimeMs = mainStartedAt ? Math.max(0, nowMs - mainStartedAt) : null;
    const allMainPids = classified.guiMains.map((m) => Number(m.pid)).filter((id) => id > 0);
    const mainHookActive = Boolean(hookBeacon && allMainPids.includes(Number(hookBeacon.pid)));
    const zhHookActive = Boolean(zhBeacon && allMainPids.includes(Number(zhBeacon.pid)));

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
      installerRunning: classified.installerPids.length > 0,
      installerPids: classified.installerPids,
      lsAlive: classified.lsPids.length > 0
    };
  }

  const fallbackRunning = isAgRunning(getAgPaths(installDir), options);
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
 * 优雅关闭刚刚被手动安装包拉起的冷启动未补丁 Antigravity，顺手恢复目录联接并重新拉起已补丁版本；
 * 严格按精准 GUI / 关联 PID 终止（排除当前进程自身、完整祖先链与脚本宿主进程），严禁按镜像名 taskkill /IM 盲杀自身。
 */
function gracefulRelaunchAntigravity(installDir = resolveAgInstallDir(), options = {}) {
  const deps = options._deps || {};
  const platform = deps.platform || process.platform;
  if (platform !== 'win32') return { ok: false, reason: 'unsupported_os' };

  const fsApi = deps.ofs || ofs;
  const spawnSyncFn = deps.spawnSync || spawnSync;
  const spawnFn = deps.spawn || spawn;
  const sleepFn = deps.sleepSync || sleepSync;
  const getAgPathsFn = deps.getAgPaths || getAgPaths;
  const resolveAgInstallDirFn = deps.resolveAgInstallDir || resolveAgInstallDir;
  const querySnapshotFn = deps.queryProcessTable || queryWindowsAgProcessSnapshot;
  const cleanupSidecarsFn =
    deps.cleanupOrphanedSidecarsIfMainExited || cleanupOrphanedSidecarsIfMainExited;
  const ensureJunctionFn = deps.ensureProgramDirectoryJunction || ensureProgramDirectoryJunction;
  const selfPid = Number.isInteger(Number(deps.selfPid)) ? Number(deps.selfPid) : process.pid;

  const agPaths = getAgPathsFn(installDir);
  if (!fsApi.existsSync(agPaths.agExePath)) {
    return { ok: false, reason: 'exe_not_found' };
  }

  const readClassified = () => {
    const snap = querySnapshotFn({ selfPid });
    if (!snap || !snap.supported) return { supported: false, classified: null };
    return {
      supported: true,
      classified: classifyAgProcesses(snap.procs, {
        installDir: agPaths.installDir,
        selfPid,
        protectedPids: snap.protectedPids
      })
    };
  };

  try {
    const initial = readClassified();
    const parentPid = Number.isInteger(Number(deps.parentPid)) ? Number(deps.parentPid) : process.ppid;
    const protectedSet = new Set(
      initial.supported
        ? initial.classified.protectedPids
        : [selfPid, ...(parentPid > 0 ? [parentPid] : [])]
    );
    const auxSet = new Set(initial.supported ? initial.classified.auxScriptPids : []);

    // 若运行中的 GUI 主进程或任意 GUI 子进程属于当前进程祖先链（例如在客户端内置终端/Agent Shell 中运行），
    // 必须立即安全中止，严禁终止其同会话下的兄弟 renderer / GPU / LS 进程或自杀。
    if (
      initial.supported &&
      (initial.classified.guiMainPids.some((id) => protectedSet.has(id)) ||
        initial.classified.guiHelperPids.some((id) => protectedSet.has(id)))
    ) {
      return { ok: false, reason: 'target_is_ancestor_process' };
    }

    // 1. 优先向精准非受保护的 GUI 主进程 PID 发送 CloseMainWindow
    // 进程表可用时严格以实时验证的 killableGuiMainPids 为准，防止误向已退出并被系统复用的陈旧 PID 发关闭信号
    const requestedMainPids = Array.isArray(options.mainPids)
      ? options.mainPids.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)
      : [];
    const candidateClosePids = initial.supported
      ? initial.classified.killableGuiMainPids
      : requestedMainPids;
    const safeClosePids = candidateClosePids.filter(
      (id) => id !== selfPid && !protectedSet.has(id) && !auxSet.has(id)
    );

    if (safeClosePids.length > 0) {
      const closeCmd = `foreach ($id in @(${safeClosePids.join(',')})) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p -and $p.ProcessName -ieq 'Antigravity') { $null = $p.CloseMainWindow() } }`;
      spawnSyncFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', closeCmd],
        { stdio: 'ignore', windowsHide: true, timeout: 4000 }
      );
    }

    const inspectKillableRunning = () => {
      const cur = readClassified();
      if (cur.supported) {
        return {
          supported: true,
          running: cur.classified.killablePids.length > 0,
          classified: cur.classified
        };
      }
      return {
        supported: false,
        running: isAgRunning(agPaths, {
          _platform: platform,
          _queryProcessTable: querySnapshotFn,
          _selfPid: selfPid,
          _fs: fsApi,
          _execPath: deps.execPath,
          _isFileLocked: deps.isFileLocked
        }),
        classified: null
      };
    };

    // 2. 等待目标 GUI 与关联子进程优雅退出（最多 3.5 秒）
    let stateNow = inspectKillableRunning();
    for (let i = 0; i < 14 && stateNow.running; i++) {
      if (i === 6) cleanupSidecarsFn(installDir);
      sleepFn(250);
      stateNow = inspectKillableRunning();
    }

    // 3. 若冷启动进程仍未退出，按精准非受保护 PID 终止（绝不使用 taskkill /IM 盲杀自身）
    if (stateNow.running) {
      cleanupSidecarsFn(installDir);
      stateNow = inspectKillableRunning();
    }
    if (stateNow.running && options.forceTerminateOnTimeout !== false) {
      if (!stateNow.supported || !stateNow.classified) {
        return { ok: false, reason: 'process_table_unavailable_for_safe_terminate' };
      }
      const curProtected = new Set([
        ...protectedSet,
        ...(stateNow.classified.protectedPids || [])
      ]);
      if (
        stateNow.classified.guiMainPids.some((id) => curProtected.has(id)) ||
        stateNow.classified.guiHelperPids.some((id) => curProtected.has(id))
      ) {
        return { ok: false, reason: 'target_is_ancestor_process' };
      }
      const curAux = new Set([...auxSet, ...(stateNow.classified.auxScriptPids || [])]);
      const pidsToKill = stateNow.classified.killablePids.filter(
        (id) => id !== selfPid && !curProtected.has(id) && !curAux.has(id)
      );
      if (pidsToKill.length > 0) {
        const stopCmd = `foreach ($id in @(${pidsToKill.join(',')})) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p -and ($p.ProcessName -ieq 'Antigravity' -or $p.ProcessName -ieq 'language_server' -or $p.ProcessName -ieq 'language_server_windows_x64' -or $p.ProcessName -ieq 'cmd')) { Stop-Process -Id $id -Force -ErrorAction SilentlyContinue } }`;
        spawnSyncFn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', stopCmd],
          { stdio: 'ignore', windowsHide: true, timeout: 4000 }
        );
        for (let i = 0; i < 16; i++) {
          stateNow = inspectKillableRunning();
          if (!stateNow.running) break;
          sleepFn(200);
        }
      }
    }

    // 若目标进程仍未退出（如关闭被拒绝、权限不足或显式禁用超时强杀），必须如实返回失败而非盲目拉起重复实例
    if (stateNow.running) {
      return { ok: false, reason: 'target_failed_to_exit' };
    }

    // 4. 借着客户端已退出的瞬间，顺手恢复被安装包冲毁的 NTFS 目录联接
    let junctionRes = { status: 'skipped' };
    if (!options.skipJunctionRestore) {
      junctionRes = ensureJunctionFn({
        allowLiveEvict: false,
        skipSyncIfAsarMatches: false
      });
    }

    // 5. 清除 ELECTRON_RUN_AS_NODE 后，从 %USERPROFILE% 启动已打补丁的 Antigravity.exe
    const cleanEnv = { ...(deps.env || process.env) };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    delete cleanEnv.ANTIGRAVITY_PATCH_NO_PAUSE;
    delete cleanEnv.ANTIGRAVITY_COMPANION_CALL;

    const finalPaths = getAgPathsFn(resolveAgInstallDirFn(true));
    const exeToLaunch = fsApi.existsSync(finalPaths.agExePath)
      ? finalPaths.agExePath
      : agPaths.agExePath;
    const launchCwd = fsApi.existsSync(HOME_DIR) ? HOME_DIR : path.dirname(exeToLaunch);

    const child = spawnFn(exeToLaunch, [], {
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
  readLiveMainHookBeacon,
  inspectLiveAntigravityState,
  readSharedRelaunchGuard,
  writeSharedRelaunchGuard,
  evaluateManualUpdateLiveAction,
  sendWindowsToastNotification,
  gracefulRelaunchAntigravity
};
