/**
 * Antigravity Harness Stats - 单次全链路自愈协调器
 */

'use strict';

const core = require('../core');
const {
  appendLog,
  recordPatchedState,
  recordGuardianState,
  recordVerifiedCdpState,
  clearVerifiedCdpState,
  resolvePersistedExtSource
} = require('./state-sync');

const { ofs, getAgPaths } = core;

/**
 * 执行单次全链路自愈：
 *   1. 被动检查并恢复已有的系统目录联接（若用户未设置系统联接则自动跳过）
 *   2. 若本机安装了中文汉化补丁但因更新丢失，先协同恢复汉化
 *   3. 检查并无损注入 Harness Stats 三通道引导器与外置 resources/harness-stats.js
 *      （若主进程钩子已在运行，写 resources/harness-stats.js 将自动触发主进程 fs.watchFile 原生热推！）
 *   4. 若开启了本地 CDP 端口，额外校验并热加载至活动窗口
 */
async function executeHealOnce(options = {}) {
  const { allowLiveHotInject = true, verifyLiveOnly = false, syncHooks = false } = options;

  const juncRes = core.ensureProgramDirectoryJunction({
    allowLiveEvict: !verifyLiveOnly,
    skipSyncIfAsarMatches: verifyLiveOnly
  });
  if (juncRes.status.startsWith('repaired')) {
    appendLog(`系统目录联接已恢复 (${juncRes.status}): -> ${juncRes.target}`);
  }

  const agPaths = getAgPaths();
  if (!ofs.existsSync(agPaths.asarPath)) {
    return { ok: false, reason: 'asar_not_found' };
  }

  const extSourceCode = resolvePersistedExtSource();

  // 协同恢复本地中文汉化补丁（若用户安装了汉化补丁）
  const zhRes = core.healChinesePatchIfInstalled(agPaths);
  if (zhRes.healed) {
    appendLog('已协同恢复本地中文汉化补丁');
  }

  const asarInfo = core.inspectAsarFile(agPaths.asarPath);
  let scriptOutdated = !ofs.existsSync(agPaths.deployScriptPath);
  if (!scriptOutdated) {
    try {
      scriptOutdated = ofs.readFileSync(agPaths.deployScriptPath, 'utf8') !== extSourceCode;
    } catch {
      scriptOutdated = true;
    }
  }
  let patchedNow = false;

  if (!asarInfo.hasHarness || !asarInfo.hasHarnessUtils || scriptOutdated || syncHooks) {
    const injectRes = core.injectHarnessIntoAsar(extSourceCode, agPaths);
    patchedNow = injectRes.asarModified || scriptOutdated;
    if (injectRes.asarModified) {
      appendLog(
        `已完成 app.asar 三通道扩展注入 (v${injectRes.version || '未知'}, size=${injectRes.asarSize})`
      );
    } else if (scriptOutdated) {
      appendLog(`已同步更新外置扩展脚本 resources/harness-stats.js (v${core.EXT_VERSION})`);
    }
  } else {
    core.syncZhPatchStateIfPresent(agPaths.asarPath);
  }

  recordPatchedState(agPaths.asarPath);
  recordGuardianState(agPaths.asarPath);

  if (!allowLiveHotInject) {
    clearVerifiedCdpState();
  }

  // 若存在 DevToolsActivePort，通过 CDP 辅助热注入（v2.35+ 默认无 CDP 时由主进程钩子 watchFile 自动原生推送）
  let hotInjected = 0;
  let missingElectronNativeCount = 0;
  const activePort = core.getActiveDevToolsPort();
  if (allowLiveHotInject && activePort && core.isAgRunning(agPaths)) {
    const maxAttempts = verifyLiveOnly ? 6 : 8;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const liveState = await core.inspectLiveWindowsState();
      if (liveState.port && liveState.pages.length > 0) {
        const missingHarness = liveState.pages.some((p) => p.version !== core.EXT_VERSION);
        const missingZh = liveState.pages.some((p) => !p.hasZhFrontend);
        if (!missingHarness && !missingZh && verifyLiveOnly) {
          recordVerifiedCdpState(core.getDevToolsPortSignature());
          missingElectronNativeCount = liveState.pages.filter((p) => !p.hasElectronNative).length;
          break;
        }

        const cdpRes = await core.hotInjectRunningWindows(extSourceCode, {
          forceReload: missingHarness,
          alsoInjectZhIfMissing: true
        });
        if (cdpRes.injected > 0) {
          hotInjected = cdpRes.injected;
          missingElectronNativeCount = cdpRes.missingElectronNativeCount || 0;
          appendLog(
            `已通过本地 CDP (端口 ${cdpRes.port}) 实时热加载到 ${hotInjected}/${cdpRes.totalPages} 个活动窗口`
          );
          if (cdpRes.injected >= cdpRes.totalPages) {
            recordVerifiedCdpState(core.getDevToolsPortSignature());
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
    hotInjected,
    missingElectronNativeCount
  };
}

module.exports = {
  executeHealOnce
};
