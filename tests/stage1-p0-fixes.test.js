'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createMockEnvironment } = require('./mock-dom');

const { withPatchTxnLock } = require('../scripts/core/constants-and-paths');
const {
  isCurrentProcessHostingAgExe,
  isAuxScriptCommandLine,
  classifyAgProcesses,
  isRobocopySuccess,
  isAgRunning,
  ensureProgramDirectoryJunction,
  gracefulRelaunchAntigravity
} = require('../scripts/core/process-and-junction');
const {
  generateSharedVbsHelpers,
  generateAutoHealVbs,
  generateUpdateRunnerVbs
} = require('../scripts/daemon/vbs-templates');
const { isWscriptAvailable } = require('../scripts/daemon/service-manager');

// ---------------------------------------------------------------------------
// 1. 汇总模态窗 mouseover 误复制 Bug 回归测试
// ---------------------------------------------------------------------------
test('汇总模态窗 mouseover 仅响应热力图日期格悬停，不再误触发趋势指标与筛选器状态切换', () => {
  const { document } = createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');
  const { clearGlobalIndexCache } = require('../src/frontend/engines/global-usage/cache-store');
  const { ensureSummaryModal, SUMMARY_MODAL_ID } = require('../src/frontend/ui/summary-modal/modal');

  clearGlobalIndexCache();
  appState.isDisposed = false;
  appState.summaryState.open = true;
  appState.summaryState.activeTab = 'dashboard';
  appState.summaryState.preset = '30d';
  appState.summaryState.trendMetric = 'tokens';
  appState.summaryState.accountFilterId = '';
  appState.summaryState.workspaceFilter = 'proj-a';
  appState.summaryState.selectedDayKey = null;

  ensureSummaryModal();
  const modal = document.getElementById(SUMMARY_MODAL_ID);
  assert.ok(modal, '应创建汇总模态窗节点');

  // 构造用于事件委托测试的真实子节点树
  const trendBtn = document.createElement('button');
  trendBtn.setAttribute('data-hs-trend-metric', 'calls');
  const acctBtn = document.createElement('button');
  acctBtn.setAttribute('data-hs-account-filter', 'acct-2');
  const wsBtn = document.createElement('button');
  wsBtn.setAttribute('data-hs-workspace-filter', 'proj-b');
  const clearWsBtn = document.createElement('button');
  clearWsBtn.setAttribute('data-hs-clear-workspace', '1');
  const dayCell = document.createElement('div');
  dayCell.setAttribute('data-hs-day-key', '2026-12-20');
  const inspector = document.createElement('div');
  inspector.id = 'agy-hs-hm-inspector';

  modal.appendChild(trendBtn);
  modal.appendChild(acctBtn);
  modal.appendChild(wsBtn);
  modal.appendChild(clearWsBtn);
  modal.appendChild(dayCell);
  modal.appendChild(inspector);

  // 悬停 trend / account / workspace / clear-workspace 均不得修改任何状态，也不得重绘销毁子节点
  modal.dispatchEvent({ type: 'mouseover', target: trendBtn });
  assert.equal(appState.summaryState.trendMetric, 'tokens', 'mouseover 不得切换趋势指标');
  modal.dispatchEvent({ type: 'mouseover', target: acctBtn });
  assert.equal(appState.summaryState.accountFilterId, '', 'mouseover 不得切换账号筛选');
  modal.dispatchEvent({ type: 'mouseover', target: wsBtn });
  assert.equal(appState.summaryState.workspaceFilter, 'proj-a', 'mouseover 不得切换工作区筛选');
  modal.dispatchEvent({ type: 'mouseover', target: clearWsBtn });
  assert.equal(appState.summaryState.workspaceFilter, 'proj-a', 'mouseover 不得清除工作区筛选');
  assert.equal(modal.innerHTML, '', 'mouseover 非热力图按钮不得触发全量 innerHTML 重绘');

  // 悬停热力图日期格应正常更新 selectedDayKey 与就地检视条
  modal.dispatchEvent({ type: 'mouseover', target: dayCell });
  assert.equal(appState.summaryState.selectedDayKey, '2026-12-20', 'mouseover 应保留热力图日期格悬停检视');
  assert.ok(dayCell.classList.contains('selected'), '命中的热力图日期格应就地标记 selected');

  // 校验 click 交互仍正常工作
  modal.dispatchEvent({ type: 'click', target: trendBtn });
  assert.equal(appState.summaryState.trendMetric, 'calls', 'click 仍应正常切换趋势指标');
  modal.dispatchEvent({ type: 'click', target: acctBtn });
  assert.equal(appState.summaryState.accountFilterId, 'acct-2', 'click 仍应正常切换账号筛选');
  modal.dispatchEvent({ type: 'click', target: clearWsBtn });
  assert.equal(appState.summaryState.workspaceFilter, '', 'click 仍应正常清除工作区筛选');
});

// ---------------------------------------------------------------------------
// 2. 无 Node.js (ELECTRON_RUN_AS_NODE=1) 自锁与自杀根治测试
// ---------------------------------------------------------------------------
test('ELECTRON_RUN_AS_NODE=1 自锁防护：isAgRunning 优先基于进程表排除自身/脚本进程，且自宿主时禁用 agExe 文件锁', () => {
  const agExe = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe';
  const agPaths = {
    installDir: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity',
    agExePath: agExe,
    lsExeV2Path: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity\\resources\\bin\\language_server.exe',
    lsExeV1Path: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity\\resources\\app\\extensions\\antigravity\\bin\\language_server_windows_x64.exe'
  };

  assert.equal(
    isCurrentProcessHostingAgExe(agExe, 'c:\\users\\alice\\appdata\\local\\programs\\antigravity\\antigravity.exe'),
    true
  );
  assert.equal(isCurrentProcessHostingAgExe(agExe, 'C:\\Program Files\\nodejs\\node.exe'), false);
  assert.equal(isAuxScriptCommandLine(`"${agExe}" "C:\\Users\\Alice\\AppData\\Roaming\\AntigravityHarnessStats\\auto-heal-daemon.js" --live`), true);
  assert.equal(isAuxScriptCommandLine(`"${agExe}" "C:\\repo\\scripts\\cli\\install.js"`), true);
  assert.equal(isAuxScriptCommandLine(`"${agExe}" -p "process.version"`), true, '-p 简写参数应识别为 Node 辅助脚本');
  assert.equal(isAuxScriptCommandLine(`"${agExe}" --updated`), false);
  assert.equal(isAuxScriptCommandLine(`"${agExe}" "D:\\workspace\\index.js"`), false, '打开普通用户 JS 文件的 IDE 实例不得误判为辅助脚本');
  assert.equal(isAuxScriptCommandLine(`"${agExe}" "C:\\projects\\AntigravityHarnessStats"`), false, '打开同名仓库目录的 Antigravity GUI 不得误判为辅助脚本');
  assert.equal(isAuxScriptCommandLine(`"${agExe}" "D:\\code\\AntigravityChinesePatch"`), false, '打开汉化仓库目录的 Antigravity GUI 不得误判为辅助脚本');

  // 场景 A：进程表中仅有当前自宿主进程 (9000) 与兄弟守护进程 (9100)，无 GUI / LS -> 必须返回 false
  const onlyScriptsProcs = [
    {
      pid: 9000,
      ppid: 8000,
      name: 'Antigravity.exe',
      executablePath: agExe,
      commandLine: `"${agExe}" "C:\\Users\\Alice\\AppData\\Roaming\\AntigravityHarnessStats\\auto-heal-daemon.js" --live`
    },
    {
      pid: 9100,
      ppid: 8001,
      name: 'Antigravity.exe',
      executablePath: agExe,
      commandLine: `"${agExe}" "C:\\Users\\Alice\\AppData\\Roaming\\AntigravityChinesePatch\\auto_heal_daemon.js" --once`
    }
  ];
  assert.equal(
    isAgRunning(agPaths, {
      _platform: 'win32',
      _selfPid: 9000,
      _execPath: agExe,
      _queryProcessTable: () => ({ supported: true, protectedPids: [9000, 8000], procs: onlyScriptsProcs })
    }),
    false,
    '仅有自身及守护脚本进程时不得误判为 GUI 运行中'
  );

  // 场景 B：进程表中存在真实 GUI 主进程 (5000) -> 返回 true
  const withGuiProcs = [
    ...onlyScriptsProcs,
    { pid: 5000, ppid: 1200, name: 'Antigravity.exe', executablePath: agExe, commandLine: `"${agExe}" --updated` }
  ];
  assert.equal(
    isAgRunning(agPaths, {
      _platform: 'win32',
      _selfPid: 9000,
      _execPath: agExe,
      _queryProcessTable: () => ({ supported: true, protectedPids: [9000, 8000], procs: withGuiProcs })
    }),
    true
  );

  // 场景 C：进程表不可用，且 process.execPath === agPaths.agExePath -> 严禁探测 isFileLocked(agExePath)
  const lockProbeCalls = [];
  assert.equal(
    isAgRunning(agPaths, {
      _platform: 'win32',
      _selfPid: 9000,
      _execPath: agExe,
      _queryProcessTable: () => ({ supported: false, protectedPids: [9000], procs: [] }),
      _isFileLocked: (p) => {
        lockProbeCalls.push(p);
        if (p === agPaths.agExePath) {
          throw new Error('自宿主模式下禁止调用 isFileLocked(agExePath)');
        }
        return false;
      }
    }),
    false
  );
  assert.equal(lockProbeCalls.includes(agPaths.agExePath), false, '自宿主兜底不得探测 agExePath 文件锁');

  // 场景 D：进程表不可用，但 language_server.exe 被锁 -> 依然返回 true
  assert.equal(
    isAgRunning(agPaths, {
      _platform: 'win32',
      _selfPid: 9000,
      _execPath: agExe,
      _queryProcessTable: () => ({ supported: false, protectedPids: [9000], procs: [] }),
      _isFileLocked: (p) => p === agPaths.lsExeV2Path
    }),
    true
  );
});

test('gracefulRelaunchAntigravity：严禁 taskkill /IM 盲杀，按精准 GUI/关联 PID 终止并严格排除自身、祖先链与脚本进程', () => {
  const agDir = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity';
  const agExe = path.join(agDir, 'Antigravity.exe');
  const lsExe = path.join(agDir, 'resources', 'bin', 'language_server.exe');

  // 构造完整进程表：祖先链 8800 -> 8900 -> 9000 (self)，兄弟脚本 9100，目标 GUI 5000 + renderer 5001 + LS 5002
  const makeSnapshot = (guiAlive) => ({
    supported: true,
    nowMs: Date.now(),
    protectedPids: [9000, 8900, 8800],
    procs: [
      { pid: 8900, ppid: 8800, name: 'Antigravity.exe', executablePath: agExe, commandLine: `"${agExe}" "C:\\repo\\scripts\\cli\\install.js"` },
      { pid: 9000, ppid: 8900, name: 'Antigravity.exe', executablePath: agExe, commandLine: `"${agExe}" "C:\\Users\\Alice\\AppData\\Roaming\\AntigravityHarnessStats\\auto-heal-daemon.js" --live` },
      { pid: 9100, ppid: 7777, name: 'Antigravity.exe', executablePath: agExe, commandLine: `"${agExe}" "C:\\Users\\Alice\\AppData\\Roaming\\AntigravityChinesePatch\\auto_heal_daemon.js" --once` },
      ...(guiAlive
        ? [
            { pid: 5000, ppid: 1000, name: 'Antigravity.exe', executablePath: agExe, commandLine: `"${agExe}" --updated`, startMs: Date.now() - 5000 },
            { pid: 5001, ppid: 5000, name: 'Antigravity.exe', executablePath: agExe, commandLine: `"${agExe}" --type=renderer`, startMs: Date.now() - 4000 },
            { pid: 5002, ppid: 5000, name: 'language_server.exe', executablePath: lsExe, commandLine: `"${lsExe}" --port 1234`, startMs: Date.now() - 3500 }
          ]
        : [])
    ]
  });

  // 1. 验证超时强杀分支：只杀精准目标 [5000, 5001, 5002]，绝不调用 taskkill /IM，绝不误杀 8900/9000/9100
  let guiAlive = true;
  const spawnSyncCalls = [];
  const launchedCalls = [];
  const res = gracefulRelaunchAntigravity(agDir, {
    mainPids: [5000, 9000, 8900, 9100, 77777], // 故意混入自身、祖先、兄弟脚本与陈旧复用 PID，验证强制过滤
    _deps: {
      platform: 'win32',
      selfPid: 9000,
      execPath: agExe,
      env: { ELECTRON_RUN_AS_NODE: '1', ANTIGRAVITY_PATCH_NO_PAUSE: '1', PATH: 'C:\\Windows' },
      ofs: { existsSync: () => true },
      getAgPaths: () => ({ installDir: agDir, agExePath: agExe, lsExeV2Path: lsExe, lsExeV1Path: '' }),
      resolveAgInstallDir: () => agDir,
      sleepSync: () => {},
      cleanupOrphanedSidecarsIfMainExited: () => ({ cleaned: 0, mainAlive: guiAlive }),
      ensureProgramDirectoryJunction: () => ({ status: 'already_junction', target: 'E:\\Antigravity' }),
      queryProcessTable: () => makeSnapshot(guiAlive),
      spawnSync: (cmd, args) => {
        spawnSyncCalls.push({ cmd, args });
        const joined = `${cmd} ${(args || []).join(' ')}`;
        if (joined.includes('Stop-Process')) {
          guiAlive = false;
        }
        return { status: 0, stdout: '' };
      },
      spawn: (exe, args, opts) => {
        launchedCalls.push({ exe, args, opts });
        return { unref: () => {} };
      }
    }
  });

  assert.equal(res.ok, true);
  assert.equal(launchedCalls.length, 1);
  assert.equal(launchedCalls[0].exe, agExe);
  assert.equal(launchedCalls[0].opts.env.ELECTRON_RUN_AS_NODE, undefined, '重启前必须清除 ELECTRON_RUN_AS_NODE');

  for (const call of spawnSyncCalls) {
    const full = `${call.cmd} ${(call.args || []).join(' ')}`;
    assert.doesNotMatch(full, /taskkill/i, '严禁调用 taskkill /IM 盲杀进程');
    assert.doesNotMatch(full, /\b9000\b/, '严禁终止当前进程自身 (9000)');
    assert.doesNotMatch(full, /\b8900\b/, '严禁终止祖先进程 (8900)');
    assert.doesNotMatch(full, /\b8800\b/, '严禁终止祖先进程 (8800)');
    assert.doesNotMatch(full, /\b9100\b/, '严禁终止兄弟守护脚本进程 (9100)');
    assert.doesNotMatch(full, /\b77777\b/, '进程表可用时严禁向未在表中的陈旧/复用 PID (77777) 发关闭信号');
  }
  const closeCall = spawnSyncCalls.find((c) => (c.args || []).join(' ').includes('CloseMainWindow'));
  assert.ok(closeCall, '应先尝试优雅 CloseMainWindow');
  assert.match(closeCall.args.join(' '), /@\(5000\)/, 'CloseMainWindow 仅针对非受保护 GUI 主进程 5000');

  const stopCall = spawnSyncCalls.find((c) => (c.args || []).join(' ').includes('Stop-Process'));
  assert.ok(stopCall, '超时后应按精准 PID 执行 Stop-Process');
  assert.match(stopCall.args.join(' '), /\b5000\b/);
  assert.match(stopCall.args.join(' '), /\b5001\b/);
  assert.match(stopCall.args.join(' '), /\b5002\b/);

  // 2. 若目标 GUI 是当前进程的祖先（真实内置终端/Agent Shell 场景，同会话存在大量非祖先的兄弟 renderer / GPU / LS），
  // 必须立即安全拒绝，严禁终止兄弟 renderer/LS 或拉起重复窗口！
  let ancSpawnSyncCalled = false;
  let ancLaunched = false;
  const ancRes = gracefulRelaunchAntigravity(agDir, {
    _deps: {
      platform: 'win32',
      selfPid: 9000,
      ofs: { existsSync: () => true },
      getAgPaths: () => ({ installDir: agDir, agExePath: agExe, lsExeV2Path: lsExe, lsExeV1Path: '' }),
      resolveAgInstallDir: () => agDir,
      sleepSync: () => {},
      cleanupOrphanedSidecarsIfMainExited: () => ({ cleaned: 0, mainAlive: true }),
      ensureProgramDirectoryJunction: () => ({ status: 'skipped' }),
      spawnSync: () => {
        ancSpawnSyncCalled = true;
        return { status: 0 };
      },
      spawn: () => {
        ancLaunched = true;
        return { unref: () => {} };
      },
      queryProcessTable: () => ({
        supported: true,
        nowMs: Date.now(),
        protectedPids: [9000, 5001, 5000],
        procs: [
          { pid: 5000, ppid: 1000, name: 'Antigravity.exe', executablePath: agExe, commandLine: `"${agExe}"` },
          { pid: 5001, ppid: 5000, name: 'Antigravity.exe', executablePath: agExe, commandLine: `"${agExe}" --type=utility` },
          { pid: 5002, ppid: 5000, name: 'Antigravity.exe', executablePath: agExe, commandLine: `"${agExe}" --type=renderer` },
          { pid: 5003, ppid: 5000, name: 'Antigravity.exe', executablePath: agExe, commandLine: `"${agExe}" --type=gpu-process` },
          { pid: 5004, ppid: 5000, name: 'language_server.exe', executablePath: lsExe, commandLine: `"${lsExe}" --standalone` }
        ]
      })
    }
  });
  assert.equal(ancRes.ok, false);
  assert.equal(ancRes.reason, 'target_is_ancestor_process');
  assert.equal(ancSpawnSyncCalled, false, '祖先 GUI 保护命中时严禁调用 Stop-Process 杀死兄弟 renderer/LS');
  assert.equal(ancLaunched, false, '祖先 GUI 保护命中时严禁拉起重复客户端');

  // 2b. 若目标进程未能退出（例如禁用超时强杀或强杀权限不足），必须如实返回 target_failed_to_exit 且不得误拉起重复实例
  let failExitLaunched = false;
  let failExitJunctionCalled = false;
  const failExitRes = gracefulRelaunchAntigravity(agDir, {
    forceTerminateOnTimeout: false,
    _deps: {
      platform: 'win32',
      selfPid: 9000,
      ofs: { existsSync: () => true },
      getAgPaths: () => ({ installDir: agDir, agExePath: agExe, lsExeV2Path: lsExe, lsExeV1Path: '' }),
      resolveAgInstallDir: () => agDir,
      sleepSync: () => {},
      cleanupOrphanedSidecarsIfMainExited: () => ({ cleaned: 0, mainAlive: true }),
      ensureProgramDirectoryJunction: () => {
        failExitJunctionCalled = true;
        return { status: 'skipped' };
      },
      queryProcessTable: () => makeSnapshot(true),
      spawnSync: () => ({ status: 0 }),
      spawn: () => {
        failExitLaunched = true;
        return { unref: () => {} };
      }
    }
  });
  assert.equal(failExitRes.ok, false);
  assert.equal(failExitRes.reason, 'target_failed_to_exit');
  assert.equal(failExitLaunched, false, '旧客户端未退出时严禁拉起重复实例');
  assert.equal(failExitJunctionCalled, false, '旧客户端未退出时严禁恢复目录联接');

  // 3. 进程表不可用且应用仍在运行时，严禁盲杀回退到 taskkill，返回明确错误原因
  const unavailRes = gracefulRelaunchAntigravity(agDir, {
    _deps: {
      platform: 'win32',
      selfPid: 9000,
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      ofs: { existsSync: () => true },
      getAgPaths: () => ({ installDir: agDir, agExePath: agExe, lsExeV2Path: lsExe, lsExeV1Path: '' }),
      resolveAgInstallDir: () => agDir,
      sleepSync: () => {},
      cleanupOrphanedSidecarsIfMainExited: () => ({ cleaned: 0, mainAlive: true }),
      queryProcessTable: () => ({ supported: false, protectedPids: [9000], procs: [] }),
      isFileLocked: () => true,
      spawnSync: (cmd) => {
        if (/taskkill/i.test(cmd)) throw new Error('严禁在进程表不可用时回退到 taskkill');
        return { status: 0 };
      },
      spawn: () => {
        throw new Error('强杀中止时不应误拉起新进程');
      }
    }
  });
  assert.equal(unavailRes.ok, false);
  assert.equal(unavailRes.reason, 'process_table_unavailable_for_safe_terminate');

  // 4. 验证 classifyAgProcesses 的多跳祖先链保护与孤儿 sidecar 识别
  const cls = classifyAgProcesses(
    [
      { pid: 700, ppid: 1, name: 'Antigravity.exe', commandLine: `"${agExe}"` },
      { pid: 701, ppid: 700, name: 'Antigravity.exe', commandLine: `"${agExe}" sidecar_sdk` },
      { pid: 702, ppid: 99999, name: 'Antigravity.exe', commandLine: `"${agExe}" sidecar_sdk` }
    ],
    { installDir: agDir, selfPid: 9000 }
  );
  assert.deepEqual(cls.orphanSidecarPids, [702], '仅无存活根进程的 sidecar 702 应被归类为孤儿');

  // 5. Windows 实机验证 queryWindowsAgProcessSnapshot 真实执行（防 PowerShell 5.1 语法/CLR 类型回退）
  if (process.platform === 'win32') {
    const { queryWindowsAgProcessSnapshot } = require('../scripts/core/process-and-junction');
    const liveSnap = queryWindowsAgProcessSnapshot();
    assert.equal(liveSnap.supported, true, 'Windows PowerShell 进程快照必须实机执行成功');
    assert.ok(liveSnap.protectedPids.includes(process.pid), '受保护祖先链必须包含当前 process.pid');
    if (process.ppid > 0) {
      assert.ok(liveSnap.protectedPids.includes(process.ppid), '受保护祖先链必须包含父进程 process.ppid');
    }
  }
});

// ---------------------------------------------------------------------------
// 3. 全局汇总 KPI 环比（Period-over-Period）回溯窗口对称性测试
// ---------------------------------------------------------------------------
test('KPI 环比回溯窗口扩展：24h/7d/30d 均覆盖上一等长周期起点，且深扫判定与发现缓存新鲜度准确', async () => {
  createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');
  const { clearGlobalIndexCache } = require('../src/frontend/engines/global-usage/cache-store');
  const {
    resolveSyncLookbackBounds,
    syncGlobalUsageData,
    discoverAllConversations
  } = require('../src/frontend/engines/global-usage/indexer');
  const { aggregateGlobalStatsForRange } = require('../src/frontend/engines/global-usage/aggregator');
  const { triggerSummarySync } = require('../src/frontend/ui/summary-modal/state-and-sync');

  const HOUR = 3600000;
  const DAY = 86400000;
  const now = Date.now();

  // 单元测试 resolveSyncLookbackBounds 边界与异常输入
  const b24 = resolveSyncLookbackBounds({ rangeStartMs: now - 24 * HOUR, rangeEndMs: now, includePreviousPeriod: true, nowMs: now });
  assert.equal(b24.effectiveLookbackStartMs, now - 48 * HOUR);
  const b7 = resolveSyncLookbackBounds({ rangeStartMs: now - 7 * DAY, rangeEndMs: now, includePreviousPeriod: true, nowMs: now });
  assert.equal(b7.effectiveLookbackStartMs, now - 14 * DAY);
  const b30 = resolveSyncLookbackBounds({ rangeStartMs: now - 30 * DAY, rangeEndMs: now, includePreviousPeriod: true, nowMs: now });
  assert.equal(b30.effectiveLookbackStartMs, now - 60 * DAY);
  const bNull = resolveSyncLookbackBounds({ rangeStartMs: null, rangeEndMs: null, includePreviousPeriod: true, nowMs: now });
  assert.equal(bNull.effectiveLookbackStartMs, now - 48 * HOUR, 'null 边界不得退化为 1970 纪元 0');

  // 构造 3 个会话：
  // - convCur: 4h 前（落在当前 24h）
  // - convPrev24Early: 42h 前（落在上一 24h 前半段；修复前 lookbackFloor = now - 36h 会彻底漏扫！）
  // - convPrev7d: 12d 前（落在上一 7d 周期；修复前 7d 窗口与深扫阈值会彻底漏扫！）
  const convCurId = 'aaaa1111-1111-4111-8111-111111111111';
  const convPrev24Id = 'bbbb2222-2222-4222-8222-222222222222';
  const convPrev7Id = 'cccc3333-3333-4333-8333-333333333333';

  const tsCur = now - 4 * HOUR;
  const tsPrev24 = now - 42 * HOUR;
  const tsPrev7 = now - 12 * DAY;

  const convTsMap = {
    [convCurId]: tsCur,
    [convPrev24Id]: tsPrev24,
    [convPrev7Id]: tsPrev7
  };

  const rpcLog = [];
  appState.originalFetch = async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init?.body || '{}');
    rpcLog.push({ method, body });

    let payload = {};
    if (method === 'GetStandaloneDir') {
      payload = { standaloneDir: 'C:\\mock\\.gemini\\antigravity\\scratch' };
    } else if (method === 'SearchConversations') {
      if (body.filters?.archivedOnly) {
        payload = { results: [] };
      } else {
        payload = {
          results: Object.entries(convTsMap).map(([id, ts]) => ({
            cascadeId: id,
            title: `Conv ${id.slice(0, 4)}`,
            workspaceName: 'demo-ws',
            lastModifiedTime: new Date(ts).toISOString()
          }))
        };
      }
    } else if (method === 'GetAllCascadeTrajectories') {
      payload = { trajectorySummaries: {} };
    } else if (method === 'ReadDir') {
      payload = { entries: [] };
    } else if (method === 'GetConversationMetadata') {
      const ts = convTsMap[body.conversationId] || now;
      payload = {
        numSteps: 2,
        metadata: {
          createdAt: new Date(ts - 60000).toISOString(),
          lastModifiedTime: new Date(ts).toISOString()
        }
      };
    } else if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
      const tok = body.cascadeId === convCurId ? '2000' : '1000';
      payload = {
        generatorMetadata: [
          {
            stepIndices: [1],
            chatModel: {
              responseModel: 'gemini-4-neon',
              timeToFirstToken: '1.0s',
              streamingDuration: '1.0s',
              usage: { inputTokens: tok, cacheReadTokens: '0', outputTokens: '500' }
            }
          }
        ]
      };
    }

    return { ok: true, status: 200, json: async () => payload };
  };

  clearGlobalIndexCache();
  appState.sessionCaches.clear();
  appState.visibleCascadeIds.clear();
  appState.activeCascadeId = null;
  appState.summaryState.open = false;
  appState.summaryState.preset = '24h';

  // 1. 通过 triggerSummarySync (24h) 同步，必须索引到 42h 前的上一周期会话
  await triggerSummarySync(false);
  const stats24 = aggregateGlobalStatsForRange(now - 24 * HOUR, now, { includePreviousPeriod: true });
  assert.equal(stats24.totalTokens, 2500, '当前 24h 应统计 2500 tokens');
  assert.equal(stats24.previousPeriod.totalTokens, 1500, '上一 24h (42h 前) 必须被完整索引并计入环比上期');
  assert.equal(Boolean(appState.globalIndexCache.convs[convPrev7Id]), false, '24h 同步不应过度索引 12 天前会话');

  // 2. 切到 7d 环比同步：须触发 needDeepFsScan (limit=2500) 并索引 12 天前的上一 7d 会话
  rpcLog.length = 0;
  await syncGlobalUsageData({
    rangeStartMs: now - 7 * DAY,
    rangeEndMs: now,
    includePreviousPeriod: true,
    forceRefresh: false
  });
  const search7d = rpcLog.find((r) => r.method === 'SearchConversations' && !r.body.filters?.archivedOnly);
  assert.ok(search7d, '从 24h 切换到 7d 环比必须穿透缓存重新发现');
  assert.equal(search7d.body.limit, 2500, '7d 环比跨度达 14 天，必须触发深扫 limit=2500');
  const stats7 = aggregateGlobalStatsForRange(now - 7 * DAY, now, { includePreviousPeriod: true });
  assert.equal(stats7.totalTokens, 4000, '当前 7d 包含 4h 前 + 42h 前会话');
  assert.equal(stats7.previousPeriod.totalTokens, 1500, '上一 7d (12d 前) 必须被完整索引并计入环比上期');

  // 3. 45s 内再切到 30d 环比 (跨度 60 天 > 14 天)：必须穿透 7d 缓存重新发现，不复用窄窗口缓存
  rpcLog.length = 0;
  await discoverAllConversations({
    rangeStartMs: now - 30 * DAY,
    rangeEndMs: now,
    includePreviousPeriod: true
  });
  assert.ok(
    rpcLog.some((r) => r.method === 'SearchConversations'),
    '从 7d 环比切换到更宽的 30d 环比必须失效发现缓存'
  );

  // 4. 45s 内从 30d 切回更窄的 7d 环比：应命中缓存零冗余 RPC
  rpcLog.length = 0;
  await discoverAllConversations({
    rangeStartMs: now - 7 * DAY,
    rangeEndMs: now,
    includePreviousPeriod: true
  });
  assert.equal(
    rpcLog.filter((r) => r.method === 'SearchConversations').length,
    0,
    '更宽窗口缓存有效期内切回更窄窗口应直接命中缓存'
  );

  // 4b. 7d 环比以今日零点为起点、Date.now() 为终点：短暂时间推进后重复同步应命中 45s 发现缓存，不发生缓存击穿
  clearGlobalIndexCache();
  const todayMidnight = new Date(now);
  todayMidnight.setHours(0, 0, 0, 0);
  const start7dFixed = todayMidnight.getTime() - 6 * DAY;
  rpcLog.length = 0;
  await discoverAllConversations({
    rangeStartMs: start7dFixed,
    rangeEndMs: now,
    includePreviousPeriod: true
  });
  assert.ok(rpcLog.some((r) => r.method === 'SearchConversations'), '首次 7d 环比应执行发现');
  rpcLog.length = 0;
  await discoverAllConversations({
    rangeStartMs: start7dFixed,
    rangeEndMs: now + 5000,
    includePreviousPeriod: true
  });
  assert.equal(
    rpcLog.filter((r) => r.method === 'SearchConversations').length,
    0,
    '7d 环比 5s 后重复查询（2*start-end 前移 5s）仍应命中 45s 发现缓存'
  );

  // 5. 并发更宽环比窗口续跑：飞行中的 24h 无环比同步期间收到 24h 环比请求，
  // 必须严格等到续跑真正完成后 pWide 才 resolve（绝不提前以窄窗口结果返回！）
  clearGlobalIndexCache();
  let releaseFirstFetch;
  const firstFetchGate = new Promise((r) => {
    releaseFirstFetch = r;
  });
  let gatedOnce = false;
  const origMockFetch = appState.originalFetch;
  appState.originalFetch = async (url, init) => {
    if (!gatedOnce && String(url).endsWith('/SearchConversations')) {
      gatedOnce = true;
      await firstFetchGate;
    }
    return origMockFetch(url, init);
  };
  const pNarrow = syncGlobalUsageData({
    rangeStartMs: now - 24 * HOUR,
    rangeEndMs: now,
    includePreviousPeriod: false
  });
  const pWide = syncGlobalUsageData({
    rangeStartMs: now - 24 * HOUR,
    rangeEndMs: now,
    includePreviousPeriod: true
  });
  releaseFirstFetch();
  const rWide = await pWide;
  assert.equal(
    Boolean(appState.globalIndexCache.convs[convPrev24Id]),
    true,
    'pWide resolve 时必须已完成 42h 前环比上期会话索引，不得提前返回窄窗口结果'
  );
  assert.ok(rWide.syncedCount >= 2, `pWide 合并后的 syncedCount 应 >= 2，实际=${rWide.syncedCount}`);
  const rNarrow = await pNarrow;
  assert.ok(rNarrow.syncedCount >= 1);
  appState.originalFetch = origMockFetch;
});

// ---------------------------------------------------------------------------
// 4. 跨进程事务锁 withPatchTxnLock 加固测试
// ---------------------------------------------------------------------------
test('withPatchTxnLock：锁超时或非 EEXIST 异常严禁无锁裸奔执行 fn()，且保留可重入与过期死锁清理', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hs-lock-test-'));
  try {
    const lockFile = path.join(tmpDir, 'txn.lock');

    // 1. 正常加锁、同进程可重入计数与退出释放
    let innerRan = false;
    const ret = withPatchTxnLock(
      () => {
        assert.equal(fs.existsSync(lockFile), true, '执行期间锁文件必须存在');
        return withPatchTxnLock(
          () => {
            innerRan = true;
            assert.equal(fs.existsSync(lockFile), true, '重入期间锁文件必须保持');
            return 'ok-reentrant';
          },
          { lockFile, timeoutMs: 200 }
        );
      },
      { lockFile, timeoutMs: 200 }
    );
    assert.equal(ret, 'ok-reentrant');
    assert.equal(innerRan, true);
    assert.equal(fs.existsSync(lockFile), false, '最外层退出后锁文件必须清理');

    // 2. 外部进程持有新鲜锁文件 -> 超时抛 EPATCH_TXN_LOCK_TIMEOUT，严禁执行 fn() 且不删他人锁文件
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, ts: Date.now(), owner: 'other' }), 'utf8');
    let ranDuringTimeout = false;
    assert.throws(
      () => {
        withPatchTxnLock(
          () => {
            ranDuringTimeout = true;
          },
          { lockFile, timeoutMs: 90, pollMs: 15, staleMs: 35000 }
        );
      },
      (err) => err && err.code === 'EPATCH_TXN_LOCK_TIMEOUT'
    );
    assert.equal(ranDuringTimeout, false, '锁超时时严禁裸奔执行 fn()');
    assert.equal(fs.existsSync(lockFile), true, '超时退出不得误删其他进程持有的锁文件');

    // 3. 过期死锁 (> staleMs) 自动清理并正常获取执行
    const past = new Date(Date.now() - 60000);
    fs.utimesSync(lockFile, past, past);
    let ranAfterStale = false;
    withPatchTxnLock(
      () => {
        ranAfterStale = true;
      },
      { lockFile, timeoutMs: 200, staleMs: 35000 }
    );
    assert.equal(ranAfterStale, true, '过期死锁应被自动清理并正常执行');
    assert.equal(fs.existsSync(lockFile), false);

    // 3b. timeoutMs === 0 且存在过期死锁：清理后仍须立刻重试一次并成功获锁
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999998, ts: Date.now() - 60000, owner: 'dead' }), 'utf8');
    fs.utimesSync(lockFile, past, past);
    let ranAtZeroTimeout = false;
    withPatchTxnLock(
      () => {
        ranAtZeroTimeout = true;
      },
      { lockFile, timeoutMs: 0, staleMs: 35000 }
    );
    assert.equal(ranAtZeroTimeout, true, 'timeoutMs=0 清理过期死锁后应立即重试获取锁成功');
    assert.equal(fs.existsSync(lockFile), false);

    // 3c. 所有权 token 校验：若锁文件在执行期间被他进程接管重写，退出时不得误删新持有者的锁文件
    let foreignTokenContent = '';
    withPatchTxnLock(
      () => {
        foreignTokenContent = JSON.stringify({
          pid: 888888,
          ts: Date.now(),
          owner: 'other-proc',
          token: 'foreign-token-xyz'
        });
        fs.writeFileSync(lockFile, foreignTokenContent, 'utf8');
      },
      { lockFile, timeoutMs: 200, staleMs: 35000 }
    );
    assert.equal(fs.existsSync(lockFile), true, 'token 不匹配时不得误删其他进程的新锁文件');
    assert.equal(fs.readFileSync(lockFile, 'utf8'), foreignTokenContent);
    fs.unlinkSync(lockFile);

    // 4. 非 EEXIST 异常（如 EACCES / 目录不存在 ENOENT）-> 抛 EPATCH_TXN_LOCK_FAILED，严禁执行 fn()
    let ranOnFatalErr = false;
    assert.throws(
      () => {
        withPatchTxnLock(
          () => {
            ranOnFatalErr = true;
          },
          {
            lockFile: path.join(tmpDir, 'non-existent-sub', 'txn.lock'),
            timeoutMs: 200
          }
        );
      },
      (err) => err && err.code === 'EPATCH_TXN_LOCK_FAILED'
    );
    assert.equal(ranOnFatalErr, false, '非 EEXIST 异常时严禁裸奔执行 fn()');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. robocopy 退出码严格校验与防误删源目录测试
// ---------------------------------------------------------------------------
test('robocopy 校验：exitCode < 8 为成功，>= 8 或异常/超时中止且严禁执行 rd /s /q 或删源目录', () => {
  for (let code = 0; code <= 7; code++) {
    assert.equal(isRobocopySuccess({ status: code }), true, `robocopy 退出码 ${code} 应判定成功`);
  }
  for (const bad of [
    { status: 8 },
    { status: 9 },
    { status: 16 },
    { status: -1 },
    { status: null },
    { status: 0, error: new Error('ETIMEDOUT') },
    { status: 0, signal: 'SIGTERM' },
    null
  ]) {
    assert.equal(isRobocopySuccess(bad), false, `robocopy 异常结果 ${JSON.stringify(bad)} 必须判定失败`);
  }

  const agDir = 'C:\\Mock\\Local\\Programs\\Antigravity';
  const targetDir = 'E:\\Mock\\Antigravity';

  // 场景 A：全量 /MIR 同步返回退出码 8 -> 立即失败中止，严禁 rd /s /q / renameSync / liveEvict
  const cmdsMirrorFail = [];
  let renameCalled = false;
  let liveEvictCalled = false;
  const mirrorFailRes = ensureProgramDirectoryJunction({
    allowLiveEvict: true,
    _deps: {
      platform: 'win32',
      skipCleanupStaleLiveEvict: true,
      agDir,
      detectAndSaveJunctionTarget: () => targetDir,
      isDirectoryJunction: () => false,
      withPatchTxnLock: (fn) => fn(),
      getAgPaths: (d) => ({ installDir: d, agExePath: path.join(d, 'Antigravity.exe') }),
      isAgRunning: () => false,
      cleanupOrphanedSidecarsIfMainExited: () => ({ cleaned: 0, mainAlive: false }),
      tryLiveEvictDirectoryOnSameVolume: () => {
        liveEvictCalled = true;
        return { ok: true };
      },
      ofs: {
        existsSync: () => true,
        renameSync: () => {
          renameCalled = true;
        }
      },
      spawnSync: (cmd, args) => {
        cmdsMirrorFail.push(`${cmd} ${(args || []).join(' ')}`);
        if (cmd === 'robocopy.exe') return { status: 8 };
        return { status: 0 };
      }
    }
  });

  assert.equal(mirrorFailRes.status, 'failed');
  assert.equal(mirrorFailRes.exitCode, 8);
  assert.equal(renameCalled, false, 'robocopy 失败时严禁重命名/删除源目录');
  assert.equal(liveEvictCalled, false, 'robocopy 失败时严禁 live-evict 源目录');
  assert.equal(
    cmdsMirrorFail.some((c) => /\brd\b/i.test(c) || /\bmklink\b/i.test(c)),
    false,
    'robocopy 失败时严禁执行 rd /s /q 或 mklink'
  );

  // 场景 B：局部残留 /E 同步（严禁使用 /MOVE）返回退出码 16 -> 立即失败中止，严禁 rd /s /q
  const cmdsPartialFail = [];
  const partialFailRes = ensureProgramDirectoryJunction({
    allowLiveEvict: false,
    _deps: {
      platform: 'win32',
      skipCleanupStaleLiveEvict: true,
      agDir,
      detectAndSaveJunctionTarget: () => targetDir,
      isDirectoryJunction: () => false,
      withPatchTxnLock: (fn) => fn(),
      getAgPaths: (d) => ({ installDir: d, agExePath: path.join(d, 'Antigravity.exe') }),
      isAgRunning: () => false,
      cleanupOrphanedSidecarsIfMainExited: () => ({ cleaned: 0, mainAlive: false }),
      ofs: {
        existsSync: (p) => p === targetDir || p === agDir || p.startsWith(targetDir),
        renameSync: () => {
          throw new Error('robocopy 失败时不得 renameSync');
        }
      },
      spawnSync: (cmd, args) => {
        cmdsPartialFail.push(`${cmd} ${(args || []).join(' ')}`);
        if (cmd === 'robocopy.exe') return { status: 16 };
        return { status: 0 };
      }
    }
  });
  assert.equal(partialFailRes.status, 'failed');
  assert.equal(partialFailRes.mode, 'partial_cleanup');
  assert.equal(partialFailRes.exitCode, 16);
  assert.equal(
    cmdsPartialFail.some((c) => /robocopy\.exe/i.test(c) && /\s\/MOVE\b/i.test(c)),
    false,
    'partial_cleanup robocopy 严禁携带 /MOVE，防止中途失败破坏源目录'
  );
  assert.equal(
    cmdsPartialFail.some((c) => /\brd\b/i.test(c)),
    false,
    'partial_cleanup robocopy 失败时严禁执行 rd /s /q'
  );

  // 场景 C：全量 /MIR 返回退出码 3 (< 8，有复制且目标有额外文件) -> 正常继续删空目录并重建联接
  let junctionCreated = false;
  let agDirDeleted = false;
  const mirrorOkRes = ensureProgramDirectoryJunction({
    allowLiveEvict: false,
    _deps: {
      platform: 'win32',
      skipCleanupStaleLiveEvict: true,
      agDir,
      detectAndSaveJunctionTarget: () => targetDir,
      isDirectoryJunction: () => junctionCreated,
      withPatchTxnLock: (fn) => fn(),
      getAgPaths: (d) => ({ installDir: d, agExePath: path.join(d, 'Antigravity.exe') }),
      isAgRunning: () => false,
      cleanupOrphanedSidecarsIfMainExited: () => ({ cleaned: 0, mainAlive: false }),
      ofs: {
        existsSync: (p) => {
          if (p === agDir) return !agDirDeleted;
          return true;
        }
      },
      spawnSync: (cmd, args) => {
        const joined = `${cmd} ${(args || []).join(' ')}`;
        if (cmd === 'robocopy.exe') return { status: 3 };
        if (joined.includes('rd /s /q')) agDirDeleted = true;
        if (joined.includes('mklink /J')) junctionCreated = true;
        return { status: 0 };
      }
    }
  });
  assert.equal(mirrorOkRes.status, 'repaired_offline');

  // 场景 D：事务锁超时时 ensureProgramDirectoryJunction 安全返回 failed，不崩溃且不删目录
  const lockBusyRes = ensureProgramDirectoryJunction({
    allowLiveEvict: false,
    _deps: {
      platform: 'win32',
      skipCleanupStaleLiveEvict: true,
      agDir,
      detectAndSaveJunctionTarget: () => targetDir,
      isDirectoryJunction: () => false,
      withPatchTxnLock: () => {
        const e = new Error('lock timeout');
        e.code = 'EPATCH_TXN_LOCK_TIMEOUT';
        throw e;
      },
      spawnSync: () => {
        throw new Error('未获锁时不得执行任何子进程命令');
      }
    }
  });
  assert.equal(lockBusyRes.status, 'failed');
  assert.equal(lockBusyRes.code, 'EPATCH_TXN_LOCK_TIMEOUT');
});

// ---------------------------------------------------------------------------
// 6. VBScript UTF-8 读取/日志尾部截断 & robocopy 校验测试（含 Windows 实机 cscript 执行验证）
// ---------------------------------------------------------------------------
test('VBScript 模板：ADODB.Stream UTF-8 读取与去 BOM、日志 >256KB 保留尾部、robocopy 退出码校验', () => {
  const guardian = generateAutoHealVbs();
  const runner = generateUpdateRunnerVbs();

  for (const [name, content] of [
    ['harness_guardian.vbs', guardian],
    ['update_runner.vbs', runner]
  ]) {
    assert.ok(/^[\x00-\x7F]+$/.test(content), `${name} 必须为纯 ASCII`);
    assert.match(content, /CreateObject\("ADODB\.Stream"\)/, `${name} 必须使用 ADODB.Stream`);
    assert.match(content, /Charset\s*=\s*"utf-8"/i, `${name} 必须指定 UTF-8 字符集`);
    assert.match(content, /ChrW\(&HFEFF\)/, `${name} 必须剥离 UTF-8 BOM`);
    assert.doesNotMatch(content, /fso\.DeleteFile\s+logFile/i, `${name} 严禁直接 DeleteFile 清空整份日志`);
    assert.match(content, /If\s+\(Not\s+fileExists\)\s+Or\s+readOk\s+Then/i, `${name} 读取失败时严禁覆盖清空既有日志`);
    assert.match(content, /roboRc\s*=\s*-1/i, `${name} 必须在每次 robocopy 前重置 roboRc = -1`);
    assert.match(content, /roboRc\s*=\s*shell\.Run\("robocopy\.exe/i, `${name} 必须捕获 robocopy 退出码`);
    assert.doesNotMatch(content, /robocopy\.exe[^\r\n]+\/MOVE\b/i, `${name} 严禁在校验退出码前使用 /MOVE 边拷边删源目录`);
    assert.match(content, /CLng\(roboRc\)\s*<\s*0\s*Or\s*CLng\(roboRc\)\s*>=\s*8/i, `${name} 必须校验退出码 < 8`);
    assert.match(content, /Function\s+TrimWhitespace\(/i, `${name} 必须使用 TrimWhitespace 剥离首尾 CR/LF/Tab`);
  }

  // 在可用 WSH 的 Windows 主机上直接用 cscript.exe 实机执行生成的 VBScript 辅助过程！
  if (process.platform === 'win32' && isWscriptAvailable()) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hs-vbs-live-'));
    try {
      const cnPath = 'E:\\中文安装目录\\用户张三\\Antigravity 扩展';
      const utf8NoBomFile = path.join(tmp, 'nobom.txt');
      const utf8WithBomFile = path.join(tmp, 'withbom.txt');
      const utf8CrlfFile = path.join(tmp, 'crlf.txt');
      const utf8MultilineFile = path.join(tmp, 'multiline.txt');
      const emptyFile = path.join(tmp, 'empty.txt');
      const logFile = path.join(tmp, 'auto_heal.log');
      const outNoBom = path.join(tmp, 'out_nobom.txt');
      const outWithBom = path.join(tmp, 'out_withbom.txt');
      const outCrlf = path.join(tmp, 'out_crlf.txt');
      const outMultiline = path.join(tmp, 'out_multiline.txt');
      const outEmpty = path.join(tmp, 'out_empty.txt');
      const mockDefaultDir = path.join(tmp, 'default_ag');
      const mockTargetDir = path.join(tmp, 'target_ag');
      const junctionCfg = path.join(tmp, 'junction_target.txt');
      const rdFlagFile = path.join(tmp, 'rd_called.txt');

      fs.mkdirSync(path.join(mockDefaultDir, 'resources'), { recursive: true });
      fs.writeFileSync(path.join(mockDefaultDir, 'Antigravity.exe'), 'exe', 'utf8');
      fs.writeFileSync(path.join(mockDefaultDir, 'resources', 'app.asar'), 'a'.repeat(1_200_000), 'utf8');
      fs.mkdirSync(path.join(mockDefaultDir, 'resources', 'bin'), { recursive: true });
      fs.writeFileSync(path.join(mockDefaultDir, 'resources', 'bin', 'language_server.exe'), 'ls', 'utf8');
      fs.mkdirSync(path.join(mockTargetDir, 'resources'), { recursive: true });
      fs.writeFileSync(path.join(mockTargetDir, 'Antigravity.exe'), 'exe', 'utf8');
      fs.writeFileSync(path.join(mockTargetDir, 'resources', 'app.asar'), 'a'.repeat(1_200_000), 'utf8');

      fs.writeFileSync(utf8NoBomFile, cnPath, 'utf8');
      fs.writeFileSync(utf8WithBomFile, '\uFEFF' + cnPath, 'utf8');
      fs.writeFileSync(utf8CrlfFile, `\uFEFF  \t${cnPath}\r\n\n`, 'utf8');
      fs.writeFileSync(utf8MultilineFile, `\r\n${cnPath}\r\n1\r\n--silent\r\n`, 'utf8');
      fs.writeFileSync(emptyFile, '', 'utf8');
      // 故意在 junction_target.txt 末尾附带 \r\n，验证 TrimWhitespace 后 fso.FolderExists 仍命中并进入 RepairJunctionIfNeeded
      fs.writeFileSync(junctionCfg, `${mockTargetDir}\r\n`, 'utf8');

      // 构造超过 256KB 的混合中英文日志，检验保留尾部而非 DeleteFile 清空
      const seedLines = [];
      for (let i = 1; i <= 4200; i++) {
        seedLines.push(`[2026-12-26T00:00:00Z] LINE_${String(i).padStart(5, '0')} 中文日志 ${cnPath}`);
      }
      fs.writeFileSync(logFile, seedLines.join('\r\n') + '\r\n', 'utf8');
      assert.ok(fs.statSync(logFile).size > 262144);

      const q = (s) => s.replace(/"/g, '""');
      const vbsScript = [
        'Option Explicit',
        'Class MockShell',
        '  Public Function Run(cmd, style, waitFlag)',
        '    If InStr(1, cmd, "robocopy.exe", 1) > 0 Then',
        '      Run = 8',
        '      Exit Function',
        '    End If',
        '    If InStr(1, cmd, "rd /s /q", 1) > 0 Then',
        `      Dim f: Set f = fso.CreateTextFile("${q(rdFlagFile)}", True)`,
        '      f.WriteLine cmd',
        '      f.Close',
        '    End If',
        '    Run = 0',
        '  End Function',
        'End Class',
        'Dim fso, shell, logFile, agDir, defaultAgDir, agInstallDirFile, asarPath, deployJsPath, agExe, lsExeV2, lsExeV1, uninstExe, hsDir, daemonJs, localAppData, junctionFile',
        'Set fso = CreateObject("Scripting.FileSystemObject")',
        'Set shell = New MockShell',
        `logFile = "${q(logFile)}"`,
        `defaultAgDir = "${q(mockDefaultDir)}"`,
        `agDir = "${q(mockDefaultDir)}"`,
        `agInstallDirFile = "${q(path.join(tmp, 'missing_dir.txt'))}"`,
        `junctionFile = "${q(junctionCfg)}"`,
        `localAppData = "${q(tmp)}"`,
        `hsDir = "${q(tmp)}"`,
        `daemonJs = "${q(path.join(tmp, 'd.js'))}"`,
        generateSharedVbsHelpers(),
        'Sub SaveUtf8Raw(p, txt)',
        '  Dim s: Set s = CreateObject("ADODB.Stream")',
        '  s.Type = 2: s.Charset = "utf-8": s.Open: s.WriteText txt: s.SaveToFile p, 2: s.Close',
        'End Sub',
        'Call RefreshAgPaths()',
        `Call SaveUtf8Raw("${q(outNoBom)}", ReadTextFile("${q(utf8NoBomFile)}"))`,
        `Call SaveUtf8Raw("${q(outWithBom)}", ReadTextFile("${q(utf8WithBomFile)}"))`,
        `Call SaveUtf8Raw("${q(outCrlf)}", ReadTextFile("${q(utf8CrlfFile)}"))`,
        `Call SaveUtf8Raw("${q(outMultiline)}", ReadTextFile("${q(utf8MultilineFile)}"))`,
        `Call SaveUtf8Raw("${q(outEmpty)}", ReadTextFile("${q(emptyFile)}"))`,
        `Call WriteVbsLog("VBS_NEW_TAIL " & ReadTextFile("${q(utf8NoBomFile)}"))`,
        'Call RepairJunctionIfNeeded()'
      ].join('\r\n');

      const vbsFile = path.join(tmp, 'verify_helpers.vbs');
      fs.writeFileSync(vbsFile, vbsScript, 'ascii');
      const execRes = spawnSync('cscript.exe', ['//Nologo', vbsFile], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000
      });
      assert.equal(execRes.status, 0, `cscript 执行失败: ${execRes.stderr || execRes.stdout}`);

      const readDecoded = (p) => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
      assert.equal(readDecoded(outNoBom), cnPath, 'ReadTextFile 必须精准解码无 BOM UTF-8 中文路径');
      assert.equal(readDecoded(outWithBom), cnPath, 'ReadTextFile 必须精准解码并剥离带 BOM UTF-8 中文路径');
      assert.equal(readDecoded(outCrlf), cnPath, 'ReadTextFile 必须剥离首尾 CR/LF/Tab/空格，防止 FolderExists 失效');
      assert.equal(readDecoded(outMultiline), `${cnPath}\r\n1\r\n--silent`, 'ReadTextFile 必须保留多行配置内部换行');
      assert.equal(readDecoded(outEmpty), '', 'ReadTextFile 读取空文件应返回空串');

      const logBuf = fs.readFileSync(logFile);
      const hasBom = logBuf.length >= 3 && logBuf[0] === 0xef && logBuf[1] === 0xbb && logBuf[2] === 0xbf;
      const logText = logBuf.toString('utf8');
      assert.equal(hasBom, false, 'WriteVbsLog 应输出无 BOM 纯 UTF-8 日志');
      assert.ok(logBuf.length > 64 * 1024 && logBuf.length < 220 * 1024, `日志轮转后应保留约 128KB 尾部，实际=${logBuf.length}`);
      assert.equal(logText.includes('LINE_00001'), false, '超出 256KB 后最旧头部日志应被裁掉');
      assert.equal(logText.includes('LINE_04200'), true, '超出 256KB 后尾部近期日志必须保留');
      assert.equal(logText.includes(`VBS_NEW_TAIL ${cnPath}`), true, '新写入的中文日志必须无乱码');
      assert.equal(logText.includes('\uFFFD'), false, '截断不得破坏 UTF-8 多字节字符导致乱码');

      // 验证 RepairJunctionIfNeeded 在 robocopy 返回 8 时严禁删除源目录，并记录中止日志
      assert.equal(fs.existsSync(rdFlagFile), false, 'VBS robocopy 返回 8 时严禁调用 rd /s /q');
      assert.equal(fs.existsSync(path.join(mockDefaultDir, 'Antigravity.exe')), true, '源目录必须完好保留');
      assert.match(logText, /Aborted Junction restore: robocopy failed with exit code 8/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});
