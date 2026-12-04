'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { evaluateManualUpdateLiveAction } = require('../scripts/core/process-and-junction');
const { executeHealOnce } = require('../scripts/daemon/healer');
const { updateSettings, resetSettings } = require('../src/frontend/core/settings-store');
const { appState } = require('../src/frontend/core/state');
const { renderAccountQuotaPopover } = require('../src/frontend/ui/popover/cards');

test('evaluateManualUpdateLiveAction：冷启动自动重载 / 长期运行仅通知 / 冷却防重护栏决策矩阵', () => {
  const now = 1_800_000_000_000;
  const baseLive = {
    supported: true,
    mainRunning: true,
    mainPid: 43210,
    mainStartedAt: now - 12_000,
    mainUptimeMs: 12_000,
    mainHookActive: false,
    installerRunning: false
  };

  // 1. 刚被手动安装包抢跑启动的未补丁冷启动实例 (12s <= 90s) -> auto 自动重载
  assert.equal(
    evaluateManualUpdateLiveAction({
      liveState: baseLive,
      policy: 'auto',
      coldStartMaxUptimeMs: 90_000,
      asarSize: 8_703_128,
      asarMtimeMs: now - 2_000,
      wasUnpatchedReset: true,
      nowMs: now
    }).action,
    'relaunch'
  );

  // 2. 兄弟项目刚刚补好盘 (!wasUnpatchedReset)，但进程启动早于补丁写入时间 -> 依然精准触发 relaunch
  assert.equal(
    evaluateManualUpdateLiveAction({
      liveState: baseLive,
      policy: 'auto',
      coldStartMaxUptimeMs: 90_000,
      asarSize: 8_703_128,
      asarMtimeMs: now - 2_000,
      wasUnpatchedReset: false,
      nowMs: now
    }).action,
    'relaunch'
  );

  // 3. 主进程钩子信标已激活 -> 绝不重启或打扰
  assert.equal(
    evaluateManualUpdateLiveAction({
      liveState: { ...baseLive, mainHookActive: true },
      policy: 'auto',
      wasUnpatchedReset: true,
      nowMs: now
    }).action,
    'none'
  );

  // 4. 手动安装包仍在运行 -> 主动让路
  assert.equal(
    evaluateManualUpdateLiveAction({
      liveState: { ...baseLive, installerRunning: true },
      policy: 'auto',
      wasUnpatchedReset: true,
      nowMs: now
    }).reason,
    'installer_still_running'
  );

  // 5. 长期运行实例 (> 90s) -> 绝不强杀，改为仅 Toast 通知提醒
  assert.equal(
    evaluateManualUpdateLiveAction({
      liveState: { ...baseLive, mainStartedAt: now - 300_000, mainUptimeMs: 300_000 },
      policy: 'auto',
      coldStartMaxUptimeMs: 90_000,
      asarSize: 8_703_128,
      asarMtimeMs: now - 1_000,
      wasUnpatchedReset: true,
      nowMs: now
    }).action,
    'notify'
  );

  // 6. policy='notify' 永不自动重启；policy='off' 完全静默
  assert.equal(
    evaluateManualUpdateLiveAction({
      liveState: baseLive,
      policy: 'notify',
      wasUnpatchedReset: true,
      nowMs: now
    }).action,
    'notify'
  );
  assert.equal(
    evaluateManualUpdateLiveAction({
      liveState: baseLive,
      policy: 'off',
      wasUnpatchedReset: true,
      nowMs: now
    }).action,
    'none'
  );

  // 7. 共享防重复重启护栏：同 PID 或 5 分钟内同 asarSize 绝不二次重启
  assert.equal(
    evaluateManualUpdateLiveAction({
      liveState: baseLive,
      policy: 'auto',
      guardInfo: { action: 'relaunch', handledPid: 43210, asarSize: 8_703_128, triggeredAt: now - 5_000 },
      asarSize: 8_703_128,
      wasUnpatchedReset: true,
      nowMs: now
    }).action,
    'none'
  );
  assert.equal(
    evaluateManualUpdateLiveAction({
      liveState: { ...baseLive, mainPid: 55555 },
      policy: 'auto',
      guardInfo: { action: 'relaunch', handledPid: 43210, asarSize: 8_703_128, triggeredAt: now - 30_000 },
      asarSize: 8_703_128,
      wasUnpatchedReset: true,
      nowMs: now
    }).reason,
    'relaunch_cooldown_active'
  );
});

test('executeHealOnce：严格遵守 Patch-First 顺序（先完成双补丁，再触发冷启动平滑重载与后置联接同步）', async () => {
  const order = [];
  const toasts = [];
  let asarPatched = false;
  const now = Date.now();

  const res = await executeHealOnce({
    allowLiveHotInject: true,
    _deps: {
      ofs: {
        existsSync: () => true,
        readFileSync: () => '// ext'
      },
      getAgPaths: () => ({
        installDir: 'C:\\Mock\\Antigravity',
        asarPath: 'C:\\Mock\\Antigravity\\resources\\app.asar',
        deployScriptPath: 'C:\\Mock\\Antigravity\\resources\\harness-stats.js'
      }),
      resolvePersistedExtSource: () => '// ext',
      inspectLiveAntigravityState: () => ({
        supported: true,
        mainRunning: true,
        mainPid: 8888,
        allMainPids: [8888],
        mainStartedAt: now - 5_000,
        mainUptimeMs: 5_000,
        mainHookActive: false,
        installerRunning: false,
        installerPids: []
      }),
      inspectAsarFile: () => ({
        exists: true,
        size: asarPatched ? 8_703_128 : 7_237_899,
        mtimeMs: now - 100,
        version: '2.38.0',
        hasHarness: asarPatched,
        hasHarnessMain: asarPatched,
        hasHarnessUtils: asarPatched,
        hasZhPatch: asarPatched
      }),
      healChinesePatchIfInstalled: () => {
        order.push('heal_zh');
        return { installed: true, healed: true, generation: 'v4' };
      },
      injectHarnessIntoAsar: () => {
        order.push('inject_harness');
        asarPatched = true;
        return { asarModified: true, asarSize: 8_703_128, version: '2.38.0' };
      },
      syncZhPatchStateIfPresent: () => {},
      recordPatchedState: () => order.push('record_state'),
      recordGuardianState: () => {},
      clearVerifiedCdpState: () => {},
      loadDaemonConfig: () => ({
        manualUpdateRelaunchPolicy: 'auto',
        coldStartMaxUptimeSec: 90,
        toastNotifications: true
      }),
      readSharedRelaunchGuard: () => null,
      writeSharedRelaunchGuard: () => order.push('write_guard'),
      evaluateManualUpdateLiveAction,
      gracefulRelaunchAntigravity: () => {
        order.push('graceful_relaunch');
        return { ok: true, junction: { status: 'repaired_offline', target: 'E:\\MockTarget' } };
      },
      sendWindowsToastNotification: (title, body) => {
        order.push('toast');
        toasts.push({ title, body });
      },
      ensureProgramDirectoryJunction: () => {
        order.push('post_junction');
        return { status: 'already_junction', target: 'E:\\MockTarget' };
      },
      getActiveDevToolsPort: () => null,
      isAgRunning: () => true,
      appendLog: () => {},
      EXT_VERSION: '1.6.0'
    }
  });

  assert.equal(res.ok, true);
  assert.equal(res.wasUnpatchedReset, true);
  assert.equal(res.liveAction.action, 'relaunch');
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].title, /2\.38\.0/);

  // 关键断言：补丁必须在重载/联接之前最先完成！
  assert.ok(order.indexOf('heal_zh') < order.indexOf('inject_harness'));
  assert.ok(order.indexOf('inject_harness') < order.indexOf('graceful_relaunch'));
  assert.equal(order.includes('post_junction'), false); // 已由 graceful_relaunch 内部恢复联接，不重复 robocopy
});

test('前端隐私保护模式 (maskAccountIdentity)：开启后配额浮窗隐藏账号姓名与邮箱', () => {
  resetSettings();
  appState.activeAccountInfo = {
    id: 'u-1',
    email: 'alice.secret@example.com',
    name: 'Alice Secret',
    displayName: 'alice.secret',
    planName: 'Pro'
  };
  const mockVm = {
    loaded: true,
    hasGroups: true,
    fetchedAt: Date.now(),
    bucket5h: { remainingPercent: 88, usedPercent: 12, statusLevel: 'normal', resetFullText: '3h 后重置' },
    bucketWeekly: { remainingPercent: 72, usedPercent: 28, statusLevel: 'normal', resetFullText: '5天后重置' }
  };

  // 默认关闭时正常展示账号标识
  const htmlNormal = renderAccountQuotaPopover(mockVm, false);
  assert.match(htmlNormal, /alice\.secret/);

  // 开启隐私保护模式后彻底不泄露邮箱和名称
  updateSettings({ maskAccountIdentity: true }, { persist: false });
  const htmlMasked = renderAccountQuotaPopover(mockVm, false);
  assert.doesNotMatch(htmlMasked, /alice\.secret/i);
  assert.doesNotMatch(htmlMasked, /example\.com/i);
  assert.match(htmlMasked, /已隐藏/);

  resetSettings();
});

test('VBS 守护模板完整性：纯 ASCII、高敏战备/低功耗稳态退避、全过程 On Error Resume Next', () => {
  const { generateAutoHealVbs, generateUpdateRunnerVbs } = require('../scripts/daemon/vbs-templates');
  const guardian = generateAutoHealVbs();
  const runner = generateUpdateRunnerVbs();
  assert.ok(guardian.includes('loopSleepMs = 2500'));
  assert.ok(guardian.includes('loopSleepMs = 350'));
  assert.ok(guardian.includes('IsManualInstallerActive'));
  assert.ok(guardian.includes('IsLiveHookOutdated'));

  for (const [name, content] of [['harness_guardian.vbs', guardian], ['update_runner.vbs', runner]]) {
    assert.ok(/^[\x00-\x7F]+$/.test(content), `${name} 必须为纯 ASCII`);
    const procRe = /^(Sub|Function)\s+([A-Za-z0-9_]+)\([^)]*\)([\s\S]*?)^End\s+\1/gm;
    let m;
    let count = 0;
    while ((m = procRe.exec(content)) !== null) {
      count++;
      const lines = m[3].split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("'"));
      assert.equal(lines[0], 'On Error Resume Next', `${name}::${m[2]} 首行必须声明 On Error Resume Next`);
    }
    assert.ok(count >= 10, `${name} 过程数量异常: ${count}`);
  }
});
