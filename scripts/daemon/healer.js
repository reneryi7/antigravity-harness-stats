/**
 * Antigravity Harness Stats - Patch-First 单次全链路自愈协调器
 *
 * 架构原则（彻底解决手动安装包更新抢跑竞态）：
 *   Stage 1: 仅当安装目录完全缺失时 10ms 恢复 NTFS 目录联接，绝不在补丁前执行耗时的 500MB 跨盘 robocopy；
 *   Stage 2: 若手动/自动安装包仍在运行则安全退让；否则立即以 Patch-First (~300ms) 完成汉化 v4.x 协同与 Harness 原子注入；
 *   Stage 3: 通过 live_main_hook.json 精确校验当前运行的 Antigravity 主进程是否已加载补丁：
 *            - 若为安装包抢跑拉起的冷启动未补丁实例（存活 <= 90s 且策略为 auto）-> 自动平滑重启 + 瞬间恢复目录联接 + Toast 通知；
 *            - 若为长期运行实例（存活 > 90s）或策略为 notify -> 绝不中断工作流，仅发 Toast 提醒重启生效；
 *   Stage 4: 后置执行跨盘目录联接恢复 / 镜像同步，并在存在外部 CDP 端口时执行热加载兜底。
 */

'use strict';

const core = require('../core');
const {
  loadDaemonConfig,
  appendLog,
  recordPatchedState,
  recordGuardianState,
  recordVerifiedCdpState,
  clearVerifiedCdpState,
  resolvePersistedExtSource
} = require('./state-sync');

/**
 * 执行单次 Patch-First 全链路自愈
 */
async function executeHealOnce(options = {}) {
  const {
    allowLiveHotInject = true,
    verifyLiveOnly = false,
    syncHooks = false,
    allowAutoRelaunch = true,
    _deps = null
  } = options;

  const deps = {
    ofs: core.ofs,
    getAgPaths: core.getAgPaths,
    ensureProgramDirectoryJunction: core.ensureProgramDirectoryJunction,
    inspectLiveAntigravityState: core.inspectLiveAntigravityState,
    healChinesePatchIfInstalled: core.healChinesePatchIfInstalled,
    inspectAsarFile: core.inspectAsarFile,
    injectHarnessIntoAsar: core.injectHarnessIntoAsar,
    syncZhPatchStateIfPresent: core.syncZhPatchStateIfPresent,
    readSharedRelaunchGuard: core.readSharedRelaunchGuard,
    writeSharedRelaunchGuard: core.writeSharedRelaunchGuard,
    evaluateManualUpdateLiveAction: core.evaluateManualUpdateLiveAction,
    gracefulRelaunchAntigravity: core.gracefulRelaunchAntigravity,
    sendWindowsToastNotification: core.sendWindowsToastNotification,
    getActiveDevToolsPort: core.getActiveDevToolsPort,
    getDevToolsPortSignature: core.getDevToolsPortSignature,
    inspectLiveWindowsState: core.inspectLiveWindowsState,
    hotInjectRunningWindows: core.hotInjectRunningWindows,
    isAgRunning: core.isAgRunning,
    resolvePersistedExtSource,
    loadDaemonConfig,
    appendLog,
    recordPatchedState,
    recordGuardianState,
    recordVerifiedCdpState,
    clearVerifiedCdpState,
    EXT_VERSION: core.EXT_VERSION,
    ...(_deps || {})
  };

  let agPaths = deps.getAgPaths();

  // Stage 1: 仅当安装目录不存在（被卸载/删空）时，秒级恢复缺失联接；有文件时不在这里做耗时的 500MB robocopy！
  let juncRes = { status: 'deferred_patch_first', target: null };
  if (!deps.ofs.existsSync(agPaths.asarPath)) {
    juncRes = deps.ensureProgramDirectoryJunction({
      allowLiveEvict: false,
      skipSyncIfAsarMatches: true
    });
    if (juncRes.status && juncRes.status.startsWith('repaired')) {
      deps.appendLog(`系统目录联接已快速恢复 (${juncRes.status}): -> ${juncRes.target}`);
    }
    agPaths = deps.getAgPaths();
    if (!deps.ofs.existsSync(agPaths.asarPath)) {
      return { ok: false, reason: 'asar_not_found', junction: juncRes };
    }
  }

  // Stage 2a: 若手动安装包仍在写入运行，主动让路避免抢锁破坏官方安装
  const preLiveState = deps.inspectLiveAntigravityState(agPaths.installDir);
  if (preLiveState.installerRunning) {
    return {
      ok: false,
      reason: 'installer_running',
      installerPids: preLiveState.installerPids
    };
  }

  // Stage 2b: Patch-First 极速双补丁注入 (~300ms 抢跑落盘，领先于 500MB 跨盘同步)
  const extSourceCode = deps.resolvePersistedExtSource();
  const preAsarInfo = deps.inspectAsarFile(agPaths.asarPath);
  const wasUnpatchedReset = Boolean(preAsarInfo.exists && (!preAsarInfo.hasHarness || !preAsarInfo.hasHarnessMain));

  const zhRes = deps.healChinesePatchIfInstalled(agPaths);
  if (zhRes.healed) {
    deps.appendLog(
      `已协同恢复本地中文汉化补丁 (${zhRes.generation || 'auto'})`
    );
  }

  const asarInfo = deps.inspectAsarFile(agPaths.asarPath);
  let scriptOutdated = !deps.ofs.existsSync(agPaths.deployScriptPath);
  if (!scriptOutdated) {
    try {
      scriptOutdated = deps.ofs.readFileSync(agPaths.deployScriptPath, 'utf8') !== extSourceCode;
    } catch {
      scriptOutdated = true;
    }
  }

  let patchedNow = false;
  let injectedVersion = asarInfo.version || preAsarInfo.version || '';

  if (!asarInfo.hasHarness || !asarInfo.hasHarnessUtils || scriptOutdated || syncHooks) {
    const injectRes = deps.injectHarnessIntoAsar(extSourceCode, agPaths, {
      skipJunctionSync: true,
      skipAuditLog: true
    });
    patchedNow = Boolean(injectRes.asarModified || scriptOutdated);
    if (injectRes.version) injectedVersion = injectRes.version;
    if (Array.isArray(injectRes.warnings) && injectRes.warnings.length > 0) {
      for (const warnMsg of injectRes.warnings) {
        deps.appendLog(`[注入告警] ${warnMsg} (v${injectedVersion || '未知'})`);
      }
    }
    if (injectRes.asarModified) {
      deps.appendLog(
        `[Patch-First] 已完成 app.asar 三通道扩展注入 (v${injectedVersion || '未知'}, size=${injectRes.asarSize})`
      );
    } else if (scriptOutdated) {
      deps.appendLog(`已同步更新外置扩展脚本 resources/harness-stats.js (v${deps.EXT_VERSION})`);
    }
  } else {
    deps.syncZhPatchStateIfPresent(agPaths.asarPath);
  }

  deps.recordPatchedState(agPaths.asarPath);
  deps.recordGuardianState(agPaths.asarPath);

  if (!allowLiveHotInject) {
    deps.clearVerifiedCdpState();
  }

  // Stage 3: 运行态真值核验 + 手动更新冷启动实例智能重载 / Toast 通知
  let liveActionResult = { action: 'none', reason: 'not_applicable' };
  const isCompanionSubcall = process.env.ANTIGRAVITY_COMPANION_CALL === '1';

  if (allowLiveHotInject && !verifyLiveOnly && allowAutoRelaunch && !isCompanionSubcall) {
    const postAsarInfo = deps.inspectAsarFile(agPaths.asarPath);
    const liveState = deps.inspectLiveAntigravityState(agPaths.installDir);
    const cfg = deps.loadDaemonConfig();
    const guardInfo = deps.readSharedRelaunchGuard();

    const decision = deps.evaluateManualUpdateLiveAction({
      liveState,
      policy: cfg.manualUpdateRelaunchPolicy,
      coldStartMaxUptimeMs: (cfg.coldStartMaxUptimeSec || 90) * 1000,
      guardInfo,
      asarSize: postAsarInfo.size || 0,
      asarMtimeMs: postAsarInfo.mtimeMs || 0,
      wasUnpatchedReset: wasUnpatchedReset || Boolean(zhRes.healed)
    });
    liveActionResult = decision;

    const verLabel = injectedVersion ? `v${injectedVersion}` : '最新版本';
    const hasZh = Boolean(postAsarInfo.hasZhPatch || zhRes.installed);
    const patchDesc = hasZh ? '扩展与中文汉化补丁' : 'Harness Stats 扩展补丁';

    if (decision.action === 'relaunch') {
      deps.writeSharedRelaunchGuard({
        action: 'relaunch',
        handledPid: liveState.mainPid,
        asarSize: postAsarInfo.size || 0,
        version: injectedVersion || '',
        triggeredAt: Date.now(),
        owner: 'harness'
      });
      const uptimeSec = Math.round((liveState.mainUptimeMs || 0) / 1000);
      deps.appendLog(
        `检测到手动更新抢跑拉起的未补丁冷启动实例 (PID=${liveState.mainPid}, 已运行 ${uptimeSec}s)，正在执行自动平滑重载并恢复目录联接...`
      );
      const relaunchRes = deps.gracefulRelaunchAntigravity(agPaths.installDir, {
        mainPids: liveState.allMainPids
      });
      liveActionResult = { ...decision, relaunch: relaunchRes };
      if (relaunchRes.ok) {
        if (relaunchRes.junction && relaunchRes.junction.status) {
          juncRes = relaunchRes.junction;
        }
        deps.appendLog(
          `自动平滑重载成功 (${verLabel}, junction=${juncRes.status || 'ok'})，已重新拉起完整生效的新版客户端`
        );
        if (cfg.toastNotifications) {
          deps.sendWindowsToastNotification(
            `Antigravity 已更新至 ${verLabel}`,
            `已自动重注${patchDesc}并为您平滑重启生效，无需手动重装。`
          );
        }
      } else {
        deps.appendLog(`自动平滑重载未能完成 (${relaunchRes.reason || 'unknown'})，已转为通知提醒重启`);
        if (cfg.toastNotifications) {
          deps.sendWindowsToastNotification(
            `Antigravity ${verLabel} 补丁已就绪`,
            `后台已自动完成${patchDesc}，重启一次 Antigravity 即可生效。`
          );
        }
      }
    } else if (decision.action === 'notify') {
      deps.writeSharedRelaunchGuard({
        action: 'notify',
        handledPid: liveState.mainPid,
        asarSize: postAsarInfo.size || 0,
        version: injectedVersion || '',
        triggeredAt: Date.now(),
        owner: 'harness'
      });
      deps.appendLog(
        `后台已完成 ${verLabel} 磁盘补丁（当前客户端已运行较久或策略为仅通知: ${decision.reason}），等待用户方便时重启生效`
      );
      if (cfg.toastNotifications) {
        deps.sendWindowsToastNotification(
          `Antigravity ${verLabel} 补丁已就绪`,
          `后台已自动完成${patchDesc}，方便时重启一次客户端即可生效（无需手动重装）。`
        );
      }
    }
  }

  // Stage 4a: 后置执行系统目录联接维护 / 镜像同步（绝不抢占补丁写入前的黄金窗口）
  if (!juncRes.status || !juncRes.status.startsWith('repaired')) {
    juncRes = deps.ensureProgramDirectoryJunction({
      allowLiveEvict: !verifyLiveOnly,
      skipSyncIfAsarMatches: verifyLiveOnly
    });
    if (juncRes.status && juncRes.status.startsWith('repaired')) {
      deps.appendLog(`系统目录联接已恢复 (${juncRes.status}): -> ${juncRes.target}`);
    }
  }

  // Stage 4b: 若存在 DevToolsActivePort，保留 CDP 辅助热注入兜底
  let hotInjected = 0;
  let missingElectronNativeCount = 0;
  const activePort = deps.getActiveDevToolsPort();
  if (
    allowLiveHotInject &&
    liveActionResult.action !== 'relaunch' &&
    activePort &&
    deps.isAgRunning(agPaths)
  ) {
    const maxAttempts = verifyLiveOnly ? 6 : 8;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const liveState = await deps.inspectLiveWindowsState();
      if (liveState.port && liveState.pages.length > 0) {
        const missingHarness = liveState.pages.some((p) => p.version !== deps.EXT_VERSION);
        const missingZh = liveState.pages.some((p) => !p.hasZhFrontend);
        if (!missingHarness && !missingZh && verifyLiveOnly) {
          deps.recordVerifiedCdpState(deps.getDevToolsPortSignature());
          missingElectronNativeCount = liveState.pages.filter((p) => !p.hasElectronNative).length;
          break;
        }

        const cdpRes = await deps.hotInjectRunningWindows(extSourceCode, {
          forceReload: missingHarness,
          alsoInjectZhIfMissing: true
        });
        if (cdpRes.injected > 0) {
          hotInjected = cdpRes.injected;
          missingElectronNativeCount = cdpRes.missingElectronNativeCount || 0;
          deps.appendLog(
            `已通过本地 CDP (端口 ${cdpRes.port}) 实时热加载到 ${hotInjected}/${cdpRes.totalPages} 个活动窗口`
          );
          if (cdpRes.injected >= cdpRes.totalPages) {
            deps.recordVerifiedCdpState(deps.getDevToolsPortSignature());
          }
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 600));
    }
  }

  return {
    ok: true,
    junction: juncRes,
    zhPatch: zhRes,
    patchedNow,
    wasUnpatchedReset,
    liveAction: liveActionResult,
    hotInjected,
    missingElectronNativeCount
  };
}

module.exports = {
  executeHealOnce
};
