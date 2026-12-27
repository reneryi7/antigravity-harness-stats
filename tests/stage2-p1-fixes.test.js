'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { createMockEnvironment } = require('./mock-dom');

const {
  buildMainProcessInjectionBlock
} = require('../scripts/core/asar-injector');
const {
  computeAsarIntegrity,
  parseAsarBuffer,
  readAsarEntryText,
  buildModifiedAsarBuffer,
  ELECTRON_FUSE_SENTINEL,
  parseElectronFusesFromBuffer,
  inspectElectronFuses,
  inspectMacCodeSigningStatus
} = require('../scripts/core/asar-archive');
const {
  WS_GUID,
  computeWsAcceptKey,
  validateWsHandshakeResponse,
  sendCdpCommandsOverRawWs,
  hotInjectRunningWindows
} = require('../scripts/core/cdp-client');
const {
  extractStaticRequires,
  compileStylesModule,
  decodeJsStringLiteral
} = require('../scripts/build/bundle-compiler');
const {
  generateSharedVbsHelpers,
  generateUpdateRunnerVbs
} = require('../scripts/daemon/vbs-templates');
const {
  isWscriptAvailable,
  generateNodeWatcherLauncherPs1,
  buildHiddenNodeWatcherTaskSpec,
  registerNoVbsHiddenScheduledTask
} = require('../scripts/daemon/service-manager');
const {
  acquireSingletonPidLock,
  releaseSingletonPidLock,
  parsePidLockContent,
  runWatcherTick
} = require('../scripts/daemon/node-watcher');
const { precheckDoctorFixWritable } = require('../scripts/cli/doctor');

function buildCustomMockAsar(headerObj, dataBuffers) {
  const jsonBuf = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const jsonLen = jsonBuf.length;
  const aligned = Math.ceil(jsonLen / 4) * 4;
  const strPickleSize = 4 + aligned;
  const payloadSize = 4 + strPickleSize;
  const prefix = Buffer.alloc(8 + payloadSize, 0);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(payloadSize, 4);
  prefix.writeUInt32LE(strPickleSize, 8);
  prefix.writeUInt32LE(jsonLen, 12);
  jsonBuf.copy(prefix, 16);
  return Buffer.concat([prefix, ...(dataBuffers || [])]);
}

function runMainHookInSandbox({
  platform = 'win32',
  env = {},
  execPath = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe',
  existingPaths = new Set(),
  files = new Map(),
  livePids = new Set(),
  captureTimers = true
}) {
  const spawnCalls = [];
  const writtenFiles = new Map(files);
  const deletedFiles = [];
  const timers = [];

  const mockCp = {
    spawn(cmd, args, options) {
      spawnCalls.push({ cmd, args, options });
      return { unref() {} };
    }
  };
  const norm = (p) => String(p || '').replace(/\//g, '\\').toLowerCase();
  const existsSet = new Set([...existingPaths].map(norm));
  const contentMap = new Map();
  for (const [k, v] of writtenFiles.entries()) {
    contentMap.set(norm(k), v);
    existsSet.add(norm(k));
  }

  const mockFs = {
    existsSync: (p) => existsSet.has(norm(p)),
    mkdirSync: () => {},
    statSync: () => ({ size: 1234, mtimeMs: 1000 }),
    readFileSync: (p) => {
      const k = norm(p);
      if (!contentMap.has(k)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return contentMap.get(k);
    },
    writeFileSync: (p, data) => {
      const k = norm(p);
      contentMap.set(k, String(data));
      existsSet.add(k);
      writtenFiles.set(p, String(data));
    },
    unlinkSync: (p) => {
      const k = norm(p);
      existsSet.delete(k);
      contentMap.delete(k);
      deletedFiles.push(p);
    },
    openSync: () => 1,
    closeSync: () => {},
    watchFile: () => {}
  };

  const mockElectron = {
    app: {
      isReady: () => false,
      once: () => {},
      on: () => {},
      getVersion: () => '2.38.0'
    },
    ipcMain: {
      removeHandler: () => {},
      handle: () => {}
    }
  };

  const mockProcess = {
    platform,
    pid: 4242,
    execPath,
    resourcesPath: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity\\resources',
    env: {
      APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      ProgramFiles: 'C:\\Program Files',
      SystemRoot: 'C:\\Windows',
      PATH: '',
      ...env
    },
    kill: (pid, sig) => {
      if (sig === 0) {
        if (livePids.has(pid)) return true;
        throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
      }
      return true;
    }
  };

  const sandbox = {
    require: (id) => {
      if (id === 'electron') return mockElectron;
      if (id === 'fs') return mockFs;
      if (id === 'path') return path.win32;
      if (id === 'child_process') return mockCp;
      throw new Error(`unexpected require: ${id}`);
    },
    process: mockProcess,
    console: { error: () => {}, log: () => {}, warn: () => {} },
    setTimeout: (fn, ms) => {
      if (captureTimers) timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeout: () => {}
  };

  const hookCode = buildMainProcessInjectionBlock();
  new vm.Script(hookCode).runInNewContext(sandbox);

  return {
    mockCp,
    spawnCalls,
    writtenFiles,
    deletedFiles,
    timers,
    readWritten: (p) => contentMap.get(norm(p))
  };
}

// ---------------------------------------------------------------------------
// 1. 软件内自动更新接管：/D=<customDir> 透传与 elevate.exe 提权放行
// ---------------------------------------------------------------------------
test('自动更新接管：elevate.exe 提权更新直接放行不降级，普通自定义目录更新保留透传 /D=<customDir>', () => {
  const hsDir = 'C:\\Users\\Alice\\AppData\\Roaming\\AntigravityHarnessStats';
  const runnerVbs = `${hsDir}\\update_runner.vbs`;
  const vbsDll = 'C:\\Windows\\System32\\vbscript.dll';
  const stateFile = `${hsDir}\\patched_state.txt`;

  const env = runMainHookInSandbox({
    existingPaths: new Set([runnerVbs, vbsDll, stateFile]),
    files: new Map([[stateFile, '123456']])
  });

  // 场景 A：通过 elevate.exe 发起的 C:\Program Files 提权更新 -> 必须原样放行，严禁剥离提权链降级为 wscript.exe
  const elevateExe = 'C:\\Program Files\\Antigravity\\resources\\elevate.exe';
  const elevateArgs = [
    'C:\\Users\\Alice\\AppData\\Local\\antigravity-updater\\installer.exe',
    '--updated',
    '--force-run',
    '/S',
    '/D=C:\\Program Files\\Antigravity'
  ];
  env.mockCp.spawn(elevateExe, elevateArgs, { detached: true });
  assert.equal(env.spawnCalls.length, 1);
  assert.equal(env.spawnCalls[0].cmd, elevateExe, 'elevate.exe 必须直接透传原样执行');
  assert.deepEqual(env.spawnCalls[0].args, elevateArgs, 'elevate.exe 参数必须保持完整无损');
  assert.equal(env.readWritten(`${hsDir}\\update_task.txt`), undefined, '放行提权更新时不得写入 update_task.txt');
  assert.equal(env.deletedFiles.length, 0, '放行提权更新时不得删除 patched_state.txt');

  // 场景 B：非提权自定义盘符目录更新（含空格与引号保护） -> 保留并透传 /D=<customDir> 至 update_task.txt 第 6 行
  const installerExe = 'C:\\Users\\Alice\\AppData\\Local\\antigravity-updater\\installer.exe';
  env.mockCp.spawn(
    installerExe,
    ['--updated', '--force-run', '/S', '/currentuser', '/D="D:\\My Apps\\Antigravity"'],
    {}
  );
  assert.equal(env.spawnCalls.length, 2);
  assert.equal(env.spawnCalls[1].cmd, 'wscript.exe');
  assert.deepEqual(Array.from(env.spawnCalls[1].args), ['//B', runnerVbs]);

  const taskText = env.readWritten(`${hsDir}\\update_task.txt`);
  assert.ok(taskText, '应生成 update_task.txt');
  const lines = taskText.split('\r\n');
  assert.equal(lines[0], installerExe);
  assert.equal(lines[1], '1', '--force-run 应标记重启');
  assert.equal(lines[2], '/currentuser', '附加参数保留且不混入 /D=');
  assert.equal(lines[5], 'D:\\My Apps\\Antigravity', '自定义安装目录应剥离多余引号并写入第 6 行');
});

test('update_runner.vbs 模板：保留 NSIS /D=<customDir> 置末无引号并传递 ANTIGRAVITY_INSTALL_DIR', () => {
  const runner = generateUpdateRunnerVbs();
  assert.match(runner, /customInstallDir/i);
  assert.match(runner, /" \/D=" & customInstallDir/i, '/D= 必须无引号追加在命令行最末尾');
  assert.match(runner, /ANTIGRAVITY_INSTALL_DIR/i);

  if (process.platform === 'win32' && isWscriptAvailable()) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hs-upd-vbs-'));
    try {
      const customDir = path.join(tmp, '自定义 目录', 'Antigravity');
      const installerExe = path.join(tmp, 'installer.exe');
      const taskFile = path.join(tmp, 'update_task.txt');
      const logFile = path.join(tmp, 'auto_heal.log');
      const capturedCmdFile = path.join(tmp, 'captured_cmd.txt');
      const capturedEnvFile = path.join(tmp, 'captured_env.txt');

      fs.mkdirSync(path.join(customDir, 'resources'), { recursive: true });
      fs.writeFileSync(path.join(customDir, 'Antigravity.exe'), 'exe', 'utf8');
      fs.writeFileSync(path.join(customDir, 'resources', 'app.asar'), 'a'.repeat(1_200_000), 'utf8');
      fs.writeFileSync(installerExe, 'setup', 'utf8');
      fs.writeFileSync(
        taskFile,
        [installerExe, '0', '/currentuser', '0', '0', customDir].join('\r\n'),
        'utf8'
      );

      // 从生成的 update_runner.vbs 中提取 ExecuteUpdateTransaction 本体实机执行
      const subMatch = runner.match(/Sub ExecuteUpdateTransaction\(\)[\s\S]*?End Sub/);
      assert.ok(subMatch, '应能提取 ExecuteUpdateTransaction');

      const q = (s) => s.replace(/"/g, '""');
      const harnessVbs = [
        'Option Explicit',
        'Class MockEnv',
        '  Private d',
        '  Private Sub Class_Initialize()',
        '    Set d = CreateObject("Scripting.Dictionary")',
        '  End Sub',
        '  Public Default Property Get Item(k)',
        '    If d.Exists(k) Then Item = d(k) Else Item = ""',
        '  End Property',
        '  Public Property Let Item(k, v)',
        '    d(k) = v',
        '  End Property',
        '  Public Sub Remove(k)',
        '    If d.Exists(k) Then d.Remove(k)',
        '  End Sub',
        'End Class',
        'Class MockShell',
        '  Public CurrentDirectory',
        '  Private envObj',
        '  Private Sub Class_Initialize()',
        '    Set envObj = New MockEnv',
        '  End Sub',
        '  Public Function Environment(kind)',
        '    Set Environment = envObj',
        '  End Function',
        '  Public Function ExpandEnvironmentStrings(s)',
        '    ExpandEnvironmentStrings = ""',
        '  End Function',
        '  Public Function Run(cmd, style, waitFlag)',
        '    If InStr(1, cmd, "--updated /S", 1) > 0 Then',
        `      Call SaveUtf8("${q(capturedCmdFile)}", cmd)`,
        '    ElseIf InStr(1, cmd, "--offline-update", 1) > 0 Then',
        `      Call SaveUtf8("${q(capturedEnvFile)}", envObj("ANTIGRAVITY_INSTALL_DIR"))`,
        '    End If',
        '    Run = 0',
        '  End Function',
        'End Class',
        'Sub SaveUtf8(p, txt)',
        '  Dim s: Set s = CreateObject("ADODB.Stream")',
        '  s.Type = 2: s.Charset = "utf-8": s.Open: s.WriteText txt: s.SaveToFile p, 2: s.Close',
        'End Sub',
        'Dim fso, shell, appData, localAppData, userProfile, hsDir, defaultAgDir, agDir, agInstallDirFile, asarPath, deployJsPath, stateFile, junctionFile',
        'Dim taskFile, runnerLockFile, vbsTxnLockFile, daemonLockFile, autoHealVbs, logFile, daemonJs',
        'Dim agExe, lsExeV2, lsExeV1, uninstExe',
        'Set fso = CreateObject("Scripting.FileSystemObject")',
        'Set shell = New MockShell',
        `hsDir = "${q(tmp)}"`,
        `defaultAgDir = "${q(path.join(tmp, 'default_ag'))}"`,
        `agDir = defaultAgDir`,
        `agInstallDirFile = "${q(path.join(tmp, 'missing_ag_dir.txt'))}"`,
        `junctionFile = "${q(path.join(tmp, 'missing_junc.txt'))}"`,
        `taskFile = "${q(taskFile)}"`,
        `logFile = "${q(logFile)}"`,
        `daemonJs = "${q(path.join(tmp, 'auto-heal-daemon.js'))}"`,
        `autoHealVbs = "${q(path.join(tmp, 'missing_guardian.vbs'))}"`,
        `daemonLockFile = "${q(path.join(tmp, 'daemon.lock'))}"`,
        `userProfile = "${q(tmp)}"`,
        `localAppData = "${q(tmp)}"`,
        generateSharedVbsHelpers(),
        subMatch[0],
        'Call ExecuteUpdateTransaction()'
      ].join('\r\n');

      const vbsPath = path.join(tmp, 'test_update_runner.vbs');
      fs.writeFileSync(vbsPath, harnessVbs, 'ascii');
      const runRes = spawnSync('cscript.exe', ['//Nologo', vbsPath], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000
      });
      assert.equal(runRes.status, 0, `cscript 执行失败: ${runRes.stderr || runRes.stdout}`);

      const instCmd = fs.readFileSync(capturedCmdFile, 'utf8').replace(/^\uFEFF/, '');
      assert.equal(
        instCmd,
        `"${installerExe}" --updated /S /currentuser /D=${customDir}`,
        'NSIS 静默命令必须将无引号 /D=<customDir> 放在最末尾且无乱码'
      );
      const passedEnvDir = fs.readFileSync(capturedEnvFile, 'utf8').replace(/^\uFEFF/, '');
      assert.equal(passedEnvDir, customDir, '离线自愈前应透传 ANTIGRAVITY_INSTALL_DIR');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// 2. 解耦模型配置与账号身份拉取与 showQuotaPill 门禁
// ---------------------------------------------------------------------------
test('关闭 showQuotaPill 后：仍自动初始化模型上下文上限与当前账号身份，且不请求配额接口', async () => {
  createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');
  const { updateSettings, resetSettings } = require('../src/frontend/core/settings-store');
  const { clearAccountUsageStore } = require('../src/frontend/engines/account-usage');
  const {
    initQuotaSyncService,
    disposeQuotaSyncService
  } = require('../src/frontend/services/quota-sync');
  const { computeTrajectoryStats } = require('../src/frontend/engines/trajectory-stats');

  disposeQuotaSyncService();
  clearAccountUsageStore();
  resetSettings();
  updateSettings({ showQuotaPill: false }, { persist: false });

  appState.isDisposed = false;
  appState.modelContextLimits.clear();
  appState.activeAccountId = '';
  appState.activeAccountInfo = null;
  appState.globalQuotaCache = {
    data: null,
    fetchedAt: 0,
    stale: true,
    fetchingPromise: null,
    error: ''
  };

  const calledMethods = [];
  appState.originalFetch = async (url) => {
    const method = String(url).split('/').pop();
    calledMethods.push(method);
    if (method === 'GetCascadeModelConfigData') {
      return {
        ok: true,
        json: async () => ({
          clientModelConfigs: [
            {
              modelOrAlias: { model: 'MODEL_GEMINI_4_NEON', alias: 'gemini-4-neon' },
              maxContextTokens: 1000000
            }
          ]
        })
      };
    }
    if (method === 'GetUserStatus') {
      return {
        ok: true,
        json: async () => ({
          userStatus: {
            email: 'dev.hidden@example.com',
            name: 'Hidden Quota User',
            userTier: { name: 'Pro' }
          }
        })
      };
    }
    return { ok: true, json: async () => ({}) };
  };

  initQuotaSyncService();
  await new Promise((r) => setTimeout(r, 220));
  disposeQuotaSyncService();

  assert.equal(
    calledMethods.includes('RetrieveUserQuotaSummary'),
    false,
    '关闭 showQuotaPill 时不得发起 RetrieveUserQuotaSummary 配额请求'
  );
  assert.ok(calledMethods.includes('GetCascadeModelConfigData'), '必须独立拉取模型上下文配置');
  assert.ok(calledMethods.includes('GetUserStatus'), '必须独立拉取账号身份用于多账号归因');
  assert.equal(appState.modelContextLimits.get('gemini-4-neon'), 1000000);
  assert.equal(appState.activeAccountId, 'dev.hidden@example.com');
  assert.equal(appState.activeAccountInfo?.planName, 'Pro');

  // 验证 computeTrajectoryStats 自动采用动态上下文上限 1,000,000（而非默认 256,000）
  const stats = computeTrajectoryStats(
    [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE' }],
    [
      {
        stepIndices: [0],
        chatModel: {
          responseModel: 'gemini-4-neon',
          usage: { inputTokens: '10000', cacheReadTokens: '40000', outputTokens: '500' }
        }
      }
    ]
  );
  assert.equal(stats.maxContextTokens, 1000000);

  resetSettings();
});

// ---------------------------------------------------------------------------
// 3. 全局索引缓存跨窗口同步、增量合并、防墓碑复活与退出/热重载同步 flush
// ---------------------------------------------------------------------------
test('cache-store 增量合并与清空墓碑防护：多窗口按 syncedAt 无损合并且已清空缓存永不复活', () => {
  const { window, localStorage } = createMockEnvironment('http://localhost:8908/');
  const {
    GLOBAL_CACHE_STORAGE_KEY,
    DB_STAT_CACHE_STORAGE_KEY
  } = require('../src/frontend/core/constants');
  const { appState, runtimeHooks } = require('../src/frontend/core/state');
  const { installCrossWindowSyncListener } = require('../src/frontend/core/cross-window-sync');
  const {
    loadGlobalIndexCache,
    flushGlobalIndexCacheNow,
    scheduleSaveGlobalIndexCache,
    reloadGlobalIndexCacheFromStorage,
    loadDbStatCache,
    reloadDbStatCacheFromStorage,
    scheduleSaveDbStatCache,
    clearGlobalIndexCache,
    disposeGlobalCacheTimers
  } = require('../src/frontend/engines/global-usage/cache-store');
  const {
    clearAccountUsageStore,
    observeCurrentAccount,
    recordLiveAccountTokenDelta,
    disposeAccountUsageTimers,
    loadAccountUsageStore
  } = require('../src/frontend/engines/account-usage');

  clearGlobalIndexCache();
  clearAccountUsageStore();
  appState.isDisposed = false;

  // 1. 模拟窗口 A 已落盘 { c1(syncedAt=500), cShared(syncedAt=600, acct='alice@x.com') }
  const baseEpoch = loadGlobalIndexCache().clearEpoch;
  localStorage.setItem(
    GLOBAL_CACHE_STORAGE_KEY,
    JSON.stringify({
      v: 3,
      clearEpoch: baseEpoch,
      clearedAt: 0,
      convs: {
        c1: { m: 1000, syncedAt: 500, t: 'From A', w: 'ws-a', b: [] },
        cShared: { m: 2000, syncedAt: 600, t: 'Shared Newer', w: 'ws-s', acct: 'alice@x.com', b: [[1]] }
      }
    })
  );

  // 窗口 B 内存仅有 { c2(syncedAt=400), cShared(syncedAt=450) }，落盘时应无损合并并保留更鲜的 cShared(600)
  appState.globalIndexCache = {
    v: 3,
    clearEpoch: baseEpoch,
    clearedAt: 0,
    convs: {
      c2: { m: 1500, syncedAt: 400, t: 'From B', w: 'ws-b', b: [] },
      cShared: { m: 1800, syncedAt: 450, t: 'Shared Stale', w: '未绑定工作区', acct: '', b: [] }
    }
  };
  flushGlobalIndexCacheNow();
  const afterMerge = JSON.parse(localStorage.getItem(GLOBAL_CACHE_STORAGE_KEY));
  assert.ok(afterMerge.convs.c1, '合并落盘不得覆盖窗口 A 写入的 c1');
  assert.ok(afterMerge.convs.c2, '合并落盘应保留窗口 B 写入的 c2');
  assert.equal(afterMerge.convs.cShared.syncedAt, 600, '同会话应保留 syncedAt 更大的版本');
  assert.equal(afterMerge.convs.cShared.t, 'Shared Newer');
  assert.equal(afterMerge.convs.cShared.acct, 'alice@x.com');

  // 2. 模拟窗口 B 执行「重建统计缓存」(clearGlobalIndexCache)，窗口 A 仍持有旧代次内存并尝试落盘
  const staleWindowAMem = {
    v: 3,
    clearEpoch: baseEpoch,
    clearedAt: 0,
    convs: {
      zombieConv: { m: 9999, syncedAt: Date.now() + 1000, t: 'Zombie', w: 'ws', b: [] }
    }
  };
  clearGlobalIndexCache(); // 磁盘 clearEpoch 递增为 baseEpoch + 1
  const clearedDisk = JSON.parse(localStorage.getItem(GLOBAL_CACHE_STORAGE_KEY));
  assert.equal(clearedDisk.clearEpoch, baseEpoch + 1);
  assert.deepEqual(clearedDisk.convs, {});

  appState.globalIndexCache = staleWindowAMem;
  flushGlobalIndexCacheNow();
  const diskAfterStaleFlush = JSON.parse(localStorage.getItem(GLOBAL_CACHE_STORAGE_KEY));
  assert.deepEqual(diskAfterStaleFlush.convs, {}, '旧代次窗口落盘严禁让已清空缓存复活');
  assert.equal(appState.globalIndexCache.clearEpoch, baseEpoch + 1);

  // 3. 跨窗口 storage 事件同步 GLOBAL_CACHE_STORAGE_KEY 与 DB_STAT_CACHE_STORAGE_KEY
  runtimeHooks.onGlobalCacheStorageChanged = (raw) => reloadGlobalIndexCacheFromStorage(raw);
  runtimeHooks.onDbStatCacheStorageChanged = (raw) => reloadDbStatCacheFromStorage(raw);
  const disposeSync = installCrossWindowSyncListener();

  const peerGlobalPayload = JSON.stringify({
    v: 3,
    clearEpoch: baseEpoch + 1,
    clearedAt: clearedDisk.clearedAt,
    convs: {
      cPeer: { m: 5000, syncedAt: Date.now() + 50, t: 'Peer Conv', w: 'ws-p', b: [] }
    }
  });
  window.dispatchEvent({
    type: 'storage',
    key: GLOBAL_CACHE_STORAGE_KEY,
    newValue: peerGlobalPayload
  });
  assert.equal(appState.globalIndexCache.convs.cPeer?.t, 'Peer Conv', '应跨窗口同步 GLOBAL_CACHE_STORAGE_KEY');

  const clearedDb = JSON.parse(localStorage.getItem(DB_STAT_CACHE_STORAGE_KEY));
  const peerDbPayload = JSON.stringify({
    v: 2,
    clearEpoch: clearedDb.clearEpoch,
    clearedAt: clearedDb.clearedAt,
    stats: { cPeer: { m: 5000, s: 4096 } }
  });
  window.dispatchEvent({
    type: 'storage',
    key: DB_STAT_CACHE_STORAGE_KEY,
    newValue: peerDbPayload
  });
  assert.equal(loadDbStatCache().cPeer?.s, 4096, '应跨窗口同步 DB_STAT_CACHE_STORAGE_KEY');
  disposeSync();

  // 4. 热重载清理 disposeGlobalCacheTimers / disposeAccountUsageTimers 必须同步 flush 未落盘增量
  appState.globalIndexCache.convs.cUnsaved = {
    m: 8888,
    syncedAt: Date.now() + 200,
    t: 'Unsaved',
    w: 'ws-u',
    b: []
  };
  scheduleSaveGlobalIndexCache(false);
  loadDbStatCache().cUnsaved = { m: 8888, s: 2048 };
  scheduleSaveDbStatCache(false);
  observeCurrentAccount({ id: 'flush@test.com', email: 'flush@test.com' });
  recordLiveAccountTokenDelta('cUnsaved', { calls: 1, uncachedInputTokens: 321, outputTokens: 111 });

  // 故意设置 isDisposed = true（模拟 bootstrap.__AGY_HARNESS_STATS_CLEANUP__ 调用顺序）后再执行 dispose*Timers
  appState.isDisposed = true;
  disposeGlobalCacheTimers();
  disposeAccountUsageTimers();

  const flushedGlobal = JSON.parse(localStorage.getItem(GLOBAL_CACHE_STORAGE_KEY));
  const flushedDb = JSON.parse(localStorage.getItem(DB_STAT_CACHE_STORAGE_KEY));
  assert.equal(flushedGlobal.convs.cUnsaved?.t, 'Unsaved', 'disposeGlobalCacheTimers 必须同步刷写全局索引');
  assert.equal(flushedDb.stats.cUnsaved?.s, 2048, 'disposeGlobalCacheTimers 必须同步刷写 dbStat 缓存');
  const acctStoreAfter = loadAccountUsageStore();
  assert.ok(acctStoreAfter.accounts['flush@test.com'], 'disposeAccountUsageTimers 必须同步刷写账号账本');
  const rawAcctDisk = localStorage.getItem(require('../src/frontend/core/constants').ACCOUNT_USAGE_STORAGE_KEY);
  assert.match(rawAcctDisk || '', /flush@test\.com/, '账号账本未落盘增量必须已持久化至 localStorage');
  appState.isDisposed = false;
});

// ---------------------------------------------------------------------------
// 4. 数据契约与统计口径修复
// ---------------------------------------------------------------------------
test('trajectory-stats：补导出 latestCallThinkingTokens 激活正文细分，且 parseTokenBreakdownTree 递归 0-token 容器父节点', () => {
  createMockEnvironment('http://localhost:8908/');
  const {
    computeTrajectoryStats,
    parseTokenBreakdownTree
  } = require('../src/frontend/engines/trajectory-stats');
  const { renderContextAdvancedBodyHtml } = require('../src/frontend/ui/popover/cards');

  // 1. 0-token 容器父节点递归 + 类别继承 + 非零父节点不重复累加
  const bd = parseTokenBreakdownTree({
    children: [
      {
        type: 'PROMPT_BREAKDOWN',
        numTokens: 0,
        children: [
          { type: 'SYSTEM_INSTRUCTION', numTokens: 4000, children: [{ type: 'SUB_RULE', numTokens: 4000 }] },
          {
            type: 'TOOLS_GROUP',
            numTokens: 0,
            children: [
              { name: 'read_file', numTokens: 1200 },
              { name: 'run_cmd', numTokens: 800 }
            ]
          },
          {
            type: 'CONVERSATION_CONTAINER',
            numTokens: 0,
            children: [
              { type: 'USER_MESSAGE', numTokens: 1500 },
              { type: 'ASSISTANT_TURN', numTokens: 2500 }
            ]
          }
        ]
      }
    ]
  });
  assert.equal(bd.system, 4000, 'SYSTEM_INSTRUCTION 非零父节点应计 4000 且不重复累加子节点');
  assert.equal(bd.tools, 2000, '0-token TOOLS_GROUP 父节点应递归并将无关键字子叶继承归入 tools');
  assert.equal(bd.messages, 4000, '0-token CONVERSATION_CONTAINER 父节点应递归汇总消息 Token');
  assert.equal(bd.other, 0);
  assert.equal(bd.total, 10000);

  // 2. latestCallThinkingTokens 导出并激活 cards.js 中 "(正文 ...)" 渲染
  const stats = computeTrajectoryStats(
    [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE' }],
    [
      {
        stepIndices: [0],
        chatModel: {
          responseModel: 'gemini-4-neon',
          usage: {
            inputTokens: '10000',
            cacheReadTokens: '20000',
            outputTokens: '3000',
            thinkingOutputTokens: '1800'
          }
        }
      }
    ]
  );
  assert.equal(stats.latestCallOutputTokens, 3000);
  assert.equal(stats.latestCallThinkingTokens, 1800, '必须补导出 latestCallThinkingTokens');
  assert.equal(stats.latestVisibleOutputTokens, 1200);
  const advHtml = renderContextAdvancedBodyHtml(stats);
  assert.match(advHtml, /正文 1\.2K/, '上下文高级面板必须渲染正文 Token 细分');
});

test('popover/controller：点击 quota 胶囊仅触发单轮云端配额刷新，不再叠加 2 轮重复刷新', async () => {
  createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');
  const { updateSettings, resetSettings } = require('../src/frontend/core/settings-store');
  const { disposeQuotaSyncService } = require('../src/frontend/services/quota-sync');
  const { createPillButton, disposePopoverState } = require('../src/frontend/ui/popover/controller');

  resetSettings();
  updateSettings({ showQuotaPill: true }, { persist: false });
  appState.isDisposed = false;
  appState.globalQuotaCache = {
    data: null,
    fetchedAt: 0,
    stale: true,
    fetchingPromise: null,
    error: ''
  };

  let quotaRpcCount = 0;
  appState.originalFetch = async (url) => {
    if (String(url).endsWith('/RetrieveUserQuotaSummary')) {
      quotaRpcCount++;
      await new Promise((r) => setTimeout(r, 20));
      return {
        ok: true,
        json: async () => ({
          groups: [{ id: 'g5h', displayName: '5h', window: '5h', remainingFraction: 0.8 }]
        })
      };
    }
    return { ok: true, json: async () => ({}) };
  };

  const quotaBtn = createPillButton('quota');
  quotaBtn._getPopoverHtml = () => '<span data-hs-qpop-time="1">等待同步</span>';
  quotaBtn.dispatchEvent({ type: 'click', stopPropagation: () => {} });

  // 等待超过 QUOTA_INFLIGHT_FOLLOWUP_MS (350ms)，确认不会排入第二轮重复刷新
  await new Promise((r) => setTimeout(r, 460));
  disposePopoverState();
  disposeQuotaSyncService();

  assert.equal(quotaRpcCount, 1, '点击 quota 胶囊必须只发起 1 轮 RetrieveUserQuotaSummary');
});

test('多账号筛选隔离与未归因分组：指定账号视图严禁被未归因历史/后台会话污染，且支持显式未归因分组', () => {
  const { document } = createMockEnvironment('http://localhost:8908/');
  const { QUARTER_HOUR_MS } = require('../src/frontend/core/constants');
  const { appState } = require('../src/frontend/core/state');
  const { clearGlobalIndexCache, loadGlobalIndexCache } = require('../src/frontend/engines/global-usage/cache-store');
  const {
    UNATTRIBUTED_ACCOUNT_ID,
    aggregateGlobalStatsForRange
  } = require('../src/frontend/engines/global-usage/aggregator');
  const {
    clearAccountUsageStore,
    observeCurrentAccount
  } = require('../src/frontend/engines/account-usage');
  const {
    ensureSummaryModal,
    renderSummaryModalContent,
    SUMMARY_MODAL_ID
  } = require('../src/frontend/ui/summary-modal/modal');

  clearGlobalIndexCache();
  clearAccountUsageStore();
  appState.isDisposed = false;
  appState.sessionCaches.clear();

  const now = Date.now();
  const qNow = Math.floor((now - 600000) / QUARTER_HOUR_MS);
  const qOld = Math.floor((now - 6 * 3600000) / QUARTER_HOUR_MS);

  observeCurrentAccount({ id: 'alice@test.com', email: 'alice@test.com' }, now - 4 * 3600000);
  observeCurrentAccount({ id: 'bob@test.com', email: 'bob@test.com' }, now - 2 * 3600000);

  const mkBucket = (q, inTok) => [q, 'gemini-4-neon', '', 'google-gemini', 1, inTok, 0, 0, 0, 0, 100, 1, 100, 0, 200, [100], 0];
  const cache = loadGlobalIndexCache();
  cache.convs = {
    'conv-alice': { m: now - 3600000, t: 'Alice Conv', w: 'ws', acct: 'alice@test.com', syncedAt: now, b: [mkBucket(qNow, 1000)] },
    'conv-bob': { m: now - 1800000, t: 'Bob Conv', w: 'ws', acct: 'bob@test.com', syncedAt: now, b: [mkBucket(qNow, 2000)] },
    'conv-unattr-old': { m: now - 6 * 3600000, t: 'Old Unattr', w: 'ws', acct: '', syncedAt: now, b: [mkBucket(qOld, 5000)] },
    'conv-unattr-new': { m: now - 600000, t: 'Bg Unattr', w: 'ws', acct: '', syncedAt: now, b: [mkBucket(qNow, 3000)] }
  };

  const rangeStart = now - 24 * 3600000;
  const statsAll = aggregateGlobalStatsForRange(rangeStart, now);
  assert.equal(statsAll.totalTokens, 11000);
  assert.equal(statsAll.unattributedConvCount, 2);
  assert.equal(statsAll.unattributedTokens, 8000);

  // 严格筛选 Alice / Bob：不带 activeSinceMs 或开启 strictAccountAttribution 时均不得混入未归因会话
  const statsAlice = aggregateGlobalStatsForRange(rangeStart, now, {
    accountFilterId: 'alice@test.com',
    strictAccountAttribution: true
  });
  assert.equal(statsAlice.totalTokens, 1000, 'Alice 视图不得混入未归因历史或后台会话');
  assert.equal(statsAlice.unattributedConvCount, 2, '筛选单账号时仍须返回全时段未归因会话数以保留未归因分组按钮');

  const statsBobNoSince = aggregateGlobalStatsForRange(rangeStart, now, { accountFilterId: 'bob@test.com' });
  assert.equal(statsBobNoSince.totalTokens, 2000, '未传 activeSinceMs 时指定账号不得被未归因会话污染');

  // 显式查看未归因分组
  const statsUnattr = aggregateGlobalStatsForRange(rangeStart, now, {
    accountFilterId: UNATTRIBUTED_ACCOUNT_ID
  });
  assert.equal(statsUnattr.totalTokens, 8000, '未归因分组应仅汇总无账号归属会话');

  // account-usage 风格：传入 accountActiveSinceMs（非 strict）时排除旧未归因历史，仅计入生效后会话
  const statsBobWindow = aggregateGlobalStatsForRange(rangeStart, now, {
    accountFilterId: 'bob@test.com',
    accountActiveSinceMs: now - 2 * 3600000
  });
  assert.equal(statsBobWindow.totalTokens, 5000, '传入 activeSinceMs 应精准过滤早于切换时刻的未归因历史会话');

  // 汇总弹窗应渲染「未归因 (2)」筛选芯片
  appState.summaryState.open = true;
  appState.summaryState.activeTab = 'dashboard';
  appState.summaryState.preset = '24h';
  appState.summaryState.accountFilterId = 'alice@test.com';
  ensureSummaryModal();
  renderSummaryModalContent();
  const modalHtml = document.getElementById(SUMMARY_MODAL_ID).innerHTML;
  assert.match(modalHtml, /data-hs-account-filter="__unattributed__"/);
  assert.match(modalHtml, /未归因 \(2\)/);
  assert.match(modalHtml, /精确: 1,000 tok/, '选中 Alice 时弹窗 KPI 仅展示 Alice 自身 1,000 tok');
});

test('indexer 历史 /compact 补采：脱离前端 LRU 内存后重索引不丢失 checkpoint 压缩步统计，且普通会话 0 额外 RPC', async () => {
  createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');
  const { clearGlobalIndexCache } = require('../src/frontend/engines/global-usage/cache-store');
  const {
    indexSingleConversation,
    detectCompactFetchRanges
  } = require('../src/frontend/engines/global-usage/indexer');

  clearGlobalIndexCache();
  appState.sessionCaches.clear();

  const now = Date.now();
  const iso = (offsetSec) => new Date(now + offsetSec * 1000).toISOString();
  const compactCid = 'dddd4444-4444-4444-8444-444444444444';
  const normalCid = 'eeee5555-5555-4555-8555-555555555555';
  const stepsCalls = [];

  const compactStepsFull = [
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { createdAt: iso(-300) } },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      metadata: {
        completedAt: iso(-250),
        modelUsage: { messageId: 'm-1', inputTokens: '40000', outputTokens: '500' }
      }
    },
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { createdAt: iso(-200) } },
    {
      type: 'CORTEX_STEP_TYPE_CHECKPOINT',
      checkpoint: { sessionSummary: 'compacted summary' },
      metadata: {
        startedAt: iso(-190),
        completedAt: iso(-180),
        modelUsage: {
          messageId: 'cp-msg-1',
          inputTokens: '35000',
          cacheReadTokens: '0',
          outputTokens: '1500'
        }
      }
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      metadata: {
        completedAt: iso(-100),
        modelUsage: { messageId: 'm-2', inputTokens: '8000', outputTokens: '600' }
      }
    }
  ];

  appState.originalFetch = async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init?.body || '{}');
    if (method === 'GetConversationMetadata') {
      return {
        ok: true,
        json: async () => ({
          numSteps: body.conversationId === compactCid ? 5 : 2,
          metadata: { createdAt: iso(-300), lastModifiedTime: iso(-100) }
        })
      };
    }
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
      if (body.cascadeId === compactCid) {
        return {
          ok: true,
          json: async () => ({
            generatorMetadata: [
              {
                stepIndices: [1],
                chatModel: {
                  responseModel: 'gemini-4-neon',
                  usage: { messageId: 'm-1', inputTokens: '40000', outputTokens: '500' }
                }
              },
              {
                stepIndices: [4],
                chatModel: {
                  responseModel: 'gemini-4-neon',
                  usage: { messageId: 'm-2', inputTokens: '8000', outputTokens: '600' }
                }
              }
            ]
          })
        };
      }
      return {
        ok: true,
        json: async () => ({
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                responseModel: 'gemini-4-neon',
                usage: { messageId: 'n-1', inputTokens: '2000', outputTokens: '300' }
              }
            }
          ]
        })
      };
    }
    if (method === 'GetCascadeTrajectorySteps') {
      stepsCalls.push(body);
      const off = Number(body.stepOffset || 0);
      return {
        ok: true,
        json: async () => ({ steps: compactStepsFull.slice(off) })
      };
    }
    return { ok: true, json: async () => ({}) };
  };

  // 1. 历史 /compact 会话不在 sessionCaches（已离开 LRU 内存），冷重索引必须按需补采 step 3 且不重算 step 4
  const indexedCompact = await indexSingleConversation({
    id: compactCid,
    modTimeMs: now - 100000,
    sizeBytes: 1024,
    title: 'Compact Conv',
    workspaceName: 'demo'
  });
  assert.equal(stepsCalls.length, 1, '应按需发起 1 次精确区间 GetCascadeTrajectorySteps');
  assert.equal(stepsCalls[0].stepOffset, 2, '应从 Prompt 断崖间隙起点 stepOffset=2 拉取');
  const sumTok = indexedCompact.b.reduce((s, b) => s + b[5] + b[6] + b[7] + b[8], 0);
  const sumCalls = indexedCompact.b.reduce((s, b) => s + b[4], 0);
  assert.equal(sumTok, 40500 + 36500 + 8600, '总 Token 必须包含 /compact 检查点步 36,500 且不重复计算 step 4');
  assert.equal(sumCalls, 3);
  assert.equal(indexedCompact.cp, 1, '应持久化 checkpoint 标记 cp=1');
  assert.deepEqual(indexedCompact.cpIdx, [3], '应持久化精确 checkpoint 步号 [3]');

  // 2. 普通未压缩会话：0 次 GetCascadeTrajectorySteps，且不误标 cp
  stepsCalls.length = 0;
  const indexedNormal = await indexSingleConversation({
    id: normalCid,
    modTimeMs: now - 100000,
    sizeBytes: 512,
    title: 'Normal Conv',
    workspaceName: 'demo'
  });
  assert.equal(stepsCalls.length, 0, '普通会话严禁发起冗余 GetCascadeTrajectorySteps');
  assert.equal(indexedNormal.cp, undefined, '普通会话不得标记 cp');

  // 3. detectCompactFetchRanges 覆盖尾部 /compact 与 LRU 淘汰后的 computed.compactionCount 信号
  const tailRanges = detectCompactFetchRanges(
    [{ stepIndices: [1], chatModel: { usage: { inputTokens: '5000', outputTokens: '200' } } }],
    { numSteps: 4, metadata: {} },
    null,
    null,
    3
  );
  assert.deepEqual(tailRanges, [[2, 3]], '末尾存在未覆盖步时应补采尾部区间');

  const lruRanges = detectCompactFetchRanges(
    [{ stepIndices: [1], chatModel: { usage: { inputTokens: '5000', outputTokens: '200' } } }],
    { numSteps: 2, metadata: {} },
    null,
    { evictedRaw: true, computed: { compactionCount: 1 } },
    1
  );
  assert.deepEqual(lruRanges, [[0, 1]], 'LRU 淘汰但保留 compactionCount>0 时应触发补采');
});

// ---------------------------------------------------------------------------
// 5a. RFC 8089 file:// URI 规范构造与 ReadDir 编码
// ---------------------------------------------------------------------------
test('pathToFileUri 与 ReadDir：POSIX 不再拼出 file:////...，空格/中文/#/%% 规范 percent-encode', async () => {
  createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');
  const { clearGlobalIndexCache } = require('../src/frontend/engines/global-usage/cache-store');
  const {
    pathToFileUri,
    discoverAllConversations
  } = require('../src/frontend/engines/global-usage/indexer');

  assert.equal(
    pathToFileUri('/Users/alice/.gemini/antigravity/conversations'),
    'file:///Users/alice/.gemini/antigravity/conversations',
    'macOS/Linux POSIX 路径必须为 3 个斜杠 file:///Users/...'
  );
  assert.equal(
    pathToFileUri('/Users/张 三/my #1% dir/conversations'),
    'file:///Users/%E5%BC%A0%20%E4%B8%89/my%20%231%25%20dir/conversations'
  );
  assert.equal(
    pathToFileUri('C:\\Users\\张三\\App #1 (100%)\\conversations'),
    'file:///C:/Users/%E5%BC%A0%E4%B8%89/App%20%231%20%28100%25%29/conversations',
    'Windows 盘符冒号保留，其余段规范编码'
  );
  assert.equal(
    pathToFileUri('\\\\nas-host\\share dir\\sub#1'),
    'file://nas-host/share%20dir/sub%231',
    'Windows UNC 路径按 RFC 8089 编码'
  );

  // 端到端验证 discoverAllConversations 调用 ReadDir 传出的 URI
  clearGlobalIndexCache();
  let capturedReadDirUri = '';
  appState.originalFetch = async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init?.body || '{}');
    if (method === 'GetStandaloneDir') {
      return { ok: true, json: async () => ({ standaloneDir: '/Users/alice chen/app#1/.gemini/antigravity/scratch' }) };
    }
    if (method === 'ReadDir') {
      capturedReadDirUri = body.uri;
      return { ok: true, json: async () => ({ entries: [] }) };
    }
    return { ok: true, json: async () => ({}) };
  };
  await discoverAllConversations({ forceRefresh: true });
  assert.equal(
    capturedReadDirUri,
    'file:///Users/alice%20chen/app%231/.gemini/antigravity/conversations'
  );
});

// ---------------------------------------------------------------------------
// 5b. asar-archive 完整保留 link / 目录 unpacked / 原始 blockSize & Electron Fuses / macOS 签名探测
// ---------------------------------------------------------------------------
test('asar-archive：保留 entry.link、目录 unpacked 与原始 blockSize，readAsarEntryText 排除 link', () => {
  const customBlockSize = 64 * 1024;
  const origMainBuf = Buffer.from('console.log("v1");', 'utf8');
  const origNativeBuf = Buffer.from('binary-data', 'utf8');

  const header = {
    files: {
      dist: {
        files: {
          'main.js': {
            size: origMainBuf.length,
            offset: '0',
            integrity: computeAsarIntegrity(origMainBuf, customBlockSize)
          },
          'alias.js': {
            link: 'dist/main.js'
          }
        }
      },
      'native-addon': {
        unpacked: true,
        files: {
          'addon.node': {
            size: origNativeBuf.length,
            unpacked: true
          }
        }
      }
    }
  };

  const srcAsar = buildCustomMockAsar(header, [origMainBuf]);
  const parsedSrc = parseAsarBuffer(srcAsar);
  assert.equal(readAsarEntryText(srcAsar, parsedSrc, 'dist/alias.js'), null, 'symlink 条目必须返回 null');

  const modifiedMain = 'console.log("v2");\n' + 'x'.repeat(70000);
  const nextAsar = buildModifiedAsarBuffer(srcAsar, parsedSrc, new Map([['dist/main.js', modifiedMain]]));
  const parsedNext = parseAsarBuffer(nextAsar);

  // 1. symlink 保留且未误增 offset/size
  assert.deepEqual(parsedNext.header.files.dist.files['alias.js'], { link: 'dist/main.js' });
  assert.equal(readAsarEntryText(nextAsar, parsedNext, 'dist/alias.js'), null);
  // 2. 目录节点 unpacked: true 保留
  assert.equal(parsedNext.header.files['native-addon'].unpacked, true);
  assert.equal(parsedNext.header.files['native-addon'].files['addon.node'].unpacked, true);
  // 3. 原始 blockSize (64KB) 保留且按 64KB 分块重算 (70019 bytes -> 2 blocks)
  const mainNode = parsedNext.header.files.dist.files['main.js'];
  assert.equal(mainNode.integrity.blockSize, customBlockSize);
  assert.equal(mainNode.integrity.blocks.length, 2);
  assert.equal(readAsarEntryText(nextAsar, parsedNext, 'dist/main.js'), modifiedMain);
});

test('Electron Fuses 探测（含跨分块边界）与 macOS 代码签名状态探测', () => {
  // 1. 内存解析：RunAsNode=false('0'), EnableEmbeddedAsarIntegrityValidation=true('1')
  const wire = Buffer.from([1, 9, 0x30, 0x30, 0x31, 0x31, 0x31, 0x31, 0x30, 0x31, 0x31]);
  const fakeBin = Buffer.concat([Buffer.alloc(32, 0xaa), ELECTRON_FUSE_SENTINEL, wire, Buffer.alloc(16, 0xbb)]);
  const parsed = parseElectronFusesFromBuffer(fakeBin);
  assert.equal(parsed.found, true);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.runAsNode, false);
  assert.equal(parsed.enableEmbeddedAsarIntegrityValidation, true);
  assert.equal(parsed.onlyLoadAppFromAsar, true);

  // 2. 流式分块边界测试（将 sentinel 精准切在 4MB 分块交界处）
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hs-fuse-test-'));
  try {
    const binPath = path.join(tmpDir, 'Antigravity.exe');
    const boundaryPad = Buffer.alloc(4 * 1024 * 1024 - 10, 0);
    fs.writeFileSync(binPath, Buffer.concat([boundaryPad, ELECTRON_FUSE_SENTINEL, wire, Buffer.alloc(64, 0)]));
    const res = inspectElectronFuses(binPath);
    assert.equal(res.found, true, '跨越 4MB 块边界的 Electron Fuse 必须精确检出');
    assert.equal(res.enableEmbeddedAsarIntegrityValidation, true);
    assert.equal(res.runAsNode, false);
    assert.equal(res.warnings.length, 2, '同时命中 AsarIntegrity 启用与 RunAsNode 禁用应产出 2 条告警');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3. macOS 代码签名探测（模拟正式签名与临时 ad-hoc 签名）
  const macSigned = inspectMacCodeSigningStatus(
    { installDir: '/Applications/Antigravity.app/Contents' },
    {
      platform: 'darwin',
      _spawnSync: (_cmd, args) => {
        if (args[0] === '-dvv') {
          return {
            status: 0,
            stderr: 'Identifier=com.google.antigravity\nAuthority=Developer ID Application: Google LLC\n'
          };
        }
        return { status: 0, stderr: '' };
      }
    }
  );
  assert.equal(macSigned.applicable, true);
  assert.equal(macSigned.signed, true);
  assert.equal(macSigned.adhoc, false);
  assert.match(macSigned.warning, /codesign --force --deep --sign -/);

  const macAdhoc = inspectMacCodeSigningStatus(
    { installDir: '/Applications/Antigravity.app/Contents' },
    {
      platform: 'darwin',
      _spawnSync: (_cmd, args) => {
        if (args[0] === '-dvv') {
          return { status: 0, stderr: 'Signature=adhoc\nIdentifier=com.google.antigravity\n' };
        }
        return { status: 0, stderr: '' };
      }
    }
  );
  assert.equal(macAdhoc.adhoc, true);
  assert.equal(macAdhoc.warning, '');
});

// ---------------------------------------------------------------------------
// 5c. bundle-compiler 词法状态机与 CSS 完整打包校验
// ---------------------------------------------------------------------------
test('bundle-compiler：完整处理正则字面量、对象/类方法定义、字符串转义与 CSS 遗漏检测', () => {
  const sampleCode = `
    const re1 = /['"\`\\/\\*require('./fake1')]/g;
    const re2 = /[/]/;
    const ratio = (10 + 20) / 5;
    if (ratio > 1) /'quote'/.test('a');
    const obj = {
      require(a) {
        const inner = require('./from-method');
        return inner(a);
      },
      async require(b) { return b; },
      *require(c) { yield c; }
    };
    class Helper {
      require(x = ')') { return require('.\\/escaped\\/a\\'b'); }
      static require(y) { return y; }
    }
    function require(z) { return z; }
    const m = obj . require(dynamicVar);
    const hex = require('./\\x61\\u0062');
  `;
  const found = extractStaticRequires(sampleCode, 'e:/mock/src/frontend/test.js');
  assert.deepEqual(found, ['./from-method', "./escaped/a'b", './ab']);

  // decodeJsStringLiteral 单元测试
  assert.equal(decodeJsStringLiteral("'a\\/b\\'c\\\\d\\u{41}'", 0).value, "a/b'c\\dA");

  // 真正的动态 require 仍必须报错拒绝
  assert.throws(
    () => extractStaticRequires('const x = require(modName);', 'e:/mock/src/frontend/dyn.js'),
    /不支持的动态 require/
  );
  assert.throws(
    () => extractStaticRequires("const x = require('./a' + b);", 'e:/mock/src/frontend/dyn2.js'),
    /不支持的动态 require/
  );

  // CSS 遗漏未打包文件校验
  const tmpStyles = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hs-css-check-'));
  try {
    fs.writeFileSync(path.join(tmpStyles, 'a.css'), 'body{color:red}', 'utf8');
    fs.writeFileSync(path.join(tmpStyles, 'orphan.css'), 'div{display:block}', 'utf8');
    assert.throws(
      () => compileStylesModule(tmpStyles, ['a.css']),
      /orphan\.css/,
      '目录中存在未纳入 CSS_ORDER 的 .css 文件时必须报错'
    );
    const okOut = compileStylesModule(tmpStyles, ['a.css', 'orphan.css']);
    assert.match(okOut, /orphan\.css/);
  } finally {
    fs.rmSync(tmpStyles, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5d. CDP WebSocket RFC 6455 严格握手、分片重组、Ping/Pong 与移除无效 Page.addScriptToEvaluateOnNewDocument
// ---------------------------------------------------------------------------
test('cdp-client：严格 HTTP 101 握手校验、RFC 6455 多帧分片重组与 Ping/Pong 实时响应', async () => {
  const testKey = crypto.randomBytes(16).toString('base64');
  const validAccept = computeWsAcceptKey(testKey);

  // 1. 严格握手校验矩阵
  assert.equal(
    validateWsHandshakeResponse('HTTP/1.1 403 Forbidden\r\nContent-Length: 101\r\n', testKey).ok,
    false,
    '非 101 状态行即使含数字 101 也必须拒绝'
  );
  assert.equal(
    validateWsHandshakeResponse('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n', testKey).ok,
    false,
    '缺少 Connection / Sec-WebSocket-Accept 必须拒绝'
  );
  assert.equal(
    validateWsHandshakeResponse(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: wrong==\r\n',
      testKey
    ).ok,
    false,
    '错误的 Sec-WebSocket-Accept 必须拒绝'
  );
  assert.equal(
    validateWsHandshakeResponse(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: keep-alive, Upgrade\r\nSec-WebSocket-Accept: ${validAccept}\r\n`,
      testKey
    ).ok,
    true
  );

  // 2. 启动本地真实 TCP Mock WebSocket 服务端，验证分片重组 (FIN=0 + opcode=0x00) 与中间穿插 Ping/Pong
  let receivedPongPayload = null;
  let receivedPongMasked = false;
  let receivedClientCommands = [];

  function makeServerFrame(fin, opcode, payloadBuf) {
    const len = payloadBuf.length;
    const hdr = Buffer.alloc(len < 126 ? 2 : 4);
    hdr[0] = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
    if (len < 126) {
      hdr[1] = len;
    } else {
      hdr[1] = 126;
      hdr.writeUInt16BE(len, 2);
    }
    return Buffer.concat([hdr, payloadBuf]);
  }

  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let upgraded = false;
    let sentReply = false;

    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const sep = buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const reqHead = buf.subarray(0, sep).toString('utf8');
        buf = buf.subarray(sep + 4);
        const keyMatch = reqHead.match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i);
        const accept = crypto
          .createHash('sha1')
          .update((keyMatch ? keyMatch[1].trim() : '') + WS_GUID, 'ascii')
          .digest('base64');
        sock.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
        );
        upgraded = true;
      }

      // 解析客户端发来的 masked 帧
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        }
        const need = off + (masked ? 4 : 0) + len;
        if (buf.length < need) return;
        let pl = Buffer.from(buf.subarray(off + (masked ? 4 : 0), need));
        if (masked) {
          const m = buf.subarray(off, off + 4);
          for (let i = 0; i < pl.length; i++) pl[i] ^= m[i & 3];
        }
        buf = buf.subarray(need);

        if (opcode === 0x01) {
          receivedClientCommands.push(JSON.parse(pl.toString('utf8')));
          if (!sentReply) {
            sentReply = true;
            const jsonStr = JSON.stringify({ id: 1, result: { result: { value: 'hello-fragmented-world' } } });
            const p1 = Buffer.from(jsonStr.slice(0, 18), 'utf8');
            const p2 = Buffer.from(jsonStr.slice(18, 40), 'utf8');
            const p3 = Buffer.from(jsonStr.slice(40), 'utf8');
            // 分片 1 (FIN=0, Text) + 穿插控制帧 Ping (0x09) + 续片 2 (FIN=0, 0x00)
            sock.write(makeServerFrame(false, 0x01, p1));
            sock.write(makeServerFrame(true, 0x09, Buffer.from('ping-xyz', 'utf8')));
            sock.write(makeServerFrame(false, 0x00, p2));
            // 收到 Pong 或短暂延迟后再发送最终分片 3 (FIN=1, 0x00)
            setTimeout(() => {
              if (!sock.destroyed) sock.write(makeServerFrame(true, 0x00, p3));
            }, 40);
          }
        } else if (opcode === 0x0a) {
          receivedPongMasked = masked;
          receivedPongPayload = pl.toString('utf8');
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const res = await sendCdpCommandsOverRawWs(
      `ws://127.0.0.1:${port}/devtools/page/test`,
      [{ id: 1, method: 'Runtime.evaluate', params: { expression: '1+1' } }],
      3000
    );
    assert.equal(res.ok, true);
    assert.equal(res.responses.get(1)?.result?.result?.value, 'hello-fragmented-world');
    assert.equal(receivedPongMasked, true, '客户端回复的 Pong 帧必须遵守 RFC 6455 携带掩码');
    assert.equal(receivedPongPayload, 'ping-xyz', '客户端 Pong 必须原样回显 Ping 载荷');
  } finally {
    server.close();
  }

  // 3. 确认 hotInjectRunningWindows 不再调用无效的 Page.addScriptToEvaluateOnNewDocument
  const cdpSrc = fs.readFileSync(path.resolve(__dirname, '../scripts/core/cdp-client.js'), 'utf8');
  assert.doesNotMatch(
    cdpSrc,
    /method:\s*['"]Page\.addScriptToEvaluateOnNewDocument['"]/,
    '短连接下不得发送无效的 Page.addScriptToEvaluateOnNewDocument'
  );
  assert.equal(typeof hotInjectRunningWindows, 'function');
});

// ---------------------------------------------------------------------------
// 5e. doctor.js --fix 权限预检
// ---------------------------------------------------------------------------
test('doctor.js --fix 权限预检：resources 目录不可写时提前拦截并返回友好错误', () => {
  const resBlocked = precheckDoctorFixWritable(
    {
      installDir: 'C:\\Program Files\\Antigravity',
      resourcesDir: 'C:\\Program Files\\Antigravity\\resources',
      asarPath: 'C:\\Program Files\\Antigravity\\resources\\app.asar'
    },
    {
      ofs: { existsSync: () => true },
      checkResourcesDirectoryWritable: () => ({ writable: false, code: 'EACCES', reason: 'Permission denied' })
    }
  );
  assert.equal(resBlocked.writeCheck.writable, false);
  assert.equal(resBlocked.writeCheck.code, 'EACCES');

  const resOk = precheckDoctorFixWritable(
    {
      installDir: 'D:\\Antigravity',
      resourcesDir: 'D:\\Antigravity\\resources',
      asarPath: 'D:\\Antigravity\\resources\\app.asar'
    },
    {
      ofs: { existsSync: () => true },
      checkResourcesDirectoryWritable: () => ({ writable: true })
    }
  );
  assert.equal(resOk.writeCheck.writable, true);
});

// ---------------------------------------------------------------------------
// 5f. .bat 环境变量安全传参（防单引号/空格/特殊字符语法错与命令注入）
// ---------------------------------------------------------------------------
test('.bat 脚本：通过环境变量向 PowerShell 传参，消除单引号/空格/特殊字符路径与参数注入', () => {
  const repoRoot = path.resolve(__dirname, '..');
  const batFiles = ['一键安装.bat', '一键体检与修复.bat', '一键卸载.bat'];
  for (const name of batFiles) {
    const content = fs.readFileSync(path.join(repoRoot, name), 'utf8');
    assert.match(content, /set "AGY_HS_SCRIPT=%~dp0scripts\\cli\\/, `${name} 应通过 AGY_HS_SCRIPT 传递脚本路径`);
    assert.match(content, /set "AGY_HS_ARG_1=%~1"/, `${name} 应通过环境变量传递位置参数`);
    assert.match(content, /& \$exe \$env:AGY_HS_SCRIPT @cliArgs/, `${name} PowerShell 应从环境变量读取脚本与参数`);
    assert.doesNotMatch(content, /'%~dp0/, `${name} PowerShell -Command 中严禁直接内联 '%~dp0'`);
    const psLine = content.split(/\r?\n/).find((l) => l.trim().startsWith('powershell '));
    assert.ok(psLine, `${name} 应保留 PowerShell 兜底行`);
    assert.equal(psLine.includes('%*'), false, `${name} PowerShell -Command 中严禁直接内联 %*`);
  }

  // Windows 实机测试：在含单引号、空格、& 与中文字符的目录中测试 env 传参，同时传入恶意注入形态参数
  if (process.platform === 'win32') {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hs-bat-'));
    const weirdDir = path.join(tmpBase, "O'Brien & 测试 Dir");
    try {
      fs.mkdirSync(weirdDir, { recursive: true });
      const echoJs = path.join(weirdDir, 'echo.js');
      const outJson = path.join(weirdDir, 'argv.json');
      fs.writeFileSync(
        echoJs,
        `require('fs').writeFileSync(${JSON.stringify(outJson)}, JSON.stringify(process.argv.slice(2)), 'utf8');`,
        'utf8'
      );
      const testBat = path.join(weirdDir, 'run_test.bat');
      const batBody = [
        '@echo off',
        'setlocal',
        'chcp 65001 >nul',
        'set "AGY_HS_SCRIPT=%~dp0echo.js"',
        'set "AGY_HS_FIXED_ARG=--fix"',
        'set "AGY_HS_ARG_1=%~1"',
        'set "AGY_HS_ARG_2=%~2"',
        `powershell -NoProfile -ExecutionPolicy Bypass -Command "$exe = '${process.execPath.replace(/'/g, "''")}'; $cliArgs = @(); if ($env:AGY_HS_FIXED_ARG) { $cliArgs += $env:AGY_HS_FIXED_ARG }; for ($i = 1; $i -le 2; $i++) { $v = [Environment]::GetEnvironmentVariable(('AGY_HS_ARG_' + $i)); if ($v) { $cliArgs += $v } }; & $exe $env:AGY_HS_SCRIPT @cliArgs; exit $LASTEXITCODE"`,
        'exit /b %ERRORLEVEL%'
      ].join('\r\n');
      fs.writeFileSync(testBat, batBody, 'utf8');

      const dangerousArg = "'; Write-Error INJECTED; $(exit 99) '";
      const run = spawnSync(
        'cmd.exe',
        ['/d', '/c', `""${testBat}" "${dangerousArg}" "--relaunch-policy=notify""`],
        {
          encoding: 'utf8',
          windowsHide: true,
          windowsVerbatimArguments: true,
          timeout: 15000
        }
      );
      assert.equal(run.status, 0, `含特殊字符目录执行失败: ${run.stderr || run.stdout}`);
      const gotArgv = JSON.parse(fs.readFileSync(outJson, 'utf8'));
      assert.deepEqual(gotArgv, ['--fix', dangerousArg, '--relaunch-policy=notify']);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// 5g. Win11 24H2+ 无 VBS 降级闭环：node-watcher / service-manager / asar-injector
// ---------------------------------------------------------------------------
test('Win11 无 VBS 降级闭环：原子 wx PID 锁、死信标探测、缺失/离线联接恢复、无黑框计划任务与主进程自动拉起', async () => {
  // 1. node-watcher.js 原子 'wx' PID 锁测试
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hs-nw-lock-'));
  try {
    const pidFile = path.join(tmpDir, 'node_watcher.pid');
    // 写入存活 PID 7777 -> 新进程获取锁必须返回 false
    fs.writeFileSync(pidFile, '7777\ntoken-other\n', 'utf8');
    assert.equal(
      acquireSingletonPidLock({ pidFile, selfPid: 8888, _isPidAlive: (p) => p === 7777 }),
      false,
      '存在存活持有者 PID 时必须互斥拒绝'
    );

    // PID 7777 已死亡 -> 自动清理陈旧锁并原子获取成功
    assert.equal(
      acquireSingletonPidLock({ pidFile, selfPid: 8888, _isPidAlive: () => false }),
      true,
      '持有者 PID 已死亡时应清理并原子获取 PID 锁'
    );
    const parsed = parsePidLockContent(fs.readFileSync(pidFile, 'utf8'));
    assert.equal(parsed.pid, 8888);
    assert.ok(parsed.token.length > 0);
    // 兼容 parseInt 读取首行
    assert.equal(parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10), 8888);

    // 若文件被他进程替换了不同 token，释放时不得误删
    fs.writeFileSync(pidFile, '8888\nforeign-token\n', 'utf8');
    releaseSingletonPidLock({ pidFile, selfPid: 8888 });
    assert.equal(fs.existsSync(pidFile), true, 'token 不匹配时不得误删锁文件');

    // 重新获锁并正常释放
    fs.unlinkSync(pidFile);
    assert.equal(acquireSingletonPidLock({ pidFile, selfPid: 8888, _isPidAlive: () => false }), true);
    releaseSingletonPidLock({ pidFile, selfPid: 8888 });
    assert.equal(fs.existsSync(pidFile), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. runWatcherTick：死信标 PID 探测 + 缺失目录联接恢复 + 离线目录联接恢复
  const defaultAgDir = 'C:\\Mock\\Local\\Programs\\Antigravity';
  const targetDir = 'E:\\Mock\\Antigravity';
  const agPaths = {
    installDir: defaultAgDir,
    asarPath: `${defaultAgDir}\\resources\\app.asar`,
    agExePath: `${defaultAgDir}\\Antigravity.exe`,
    deployScriptPath: `${defaultAgDir}\\resources\\harness-stats.js`
  };

  // 2a. 缺失安装目录 -> 自动触发 executeHealOnce 恢复联接
  let healCalls = 0;
  const stMissing = { stableCycles: 5, lastLiveCheckKey: '', lastFailFp: '', failCount: 0 };
  const rMissing = await runWatcherTick(stMissing, {
    defaultAgDir,
    getAgPaths: () => agPaths,
    detectAndSaveJunctionTarget: () => targetDir,
    ofs: { existsSync: (p) => p === targetDir },
    executeHealOnce: async () => {
      healCalls++;
      return { ok: true };
    },
    appendLog: () => {}
  });
  assert.equal(rMissing.action, 'restore_missing_junction');
  assert.equal(healCalls, 1);

  // 2b. 信标 asarSize 一致但信标 PID 已死亡 -> 必须触发 live_audit！
  healCalls = 0;
  const stDeadBeacon = { stableCycles: 5, lastLiveCheckKey: '', lastFailFp: '', failCount: 0 };
  const rDeadBeacon = await runWatcherTick(stDeadBeacon, {
    defaultAgDir,
    getAgPaths: () => agPaths,
    detectAndSaveJunctionTarget: () => null,
    isAgRunning: () => true,
    isPidAlive: (pid) => pid !== 99999,
    readLiveMainHookBeacon: () => ({ pid: 99999, asarSize: 5000000, asarMtimeMs: 1000 }),
    ofs: {
      existsSync: () => true,
      statSync: () => ({ size: 5000000, mtimeMs: 1000 }),
      readFileSync: (p) => (p.includes('fingerprint') ? '5000000|1000' : '5000000')
    },
    executeHealOnce: async () => {
      healCalls++;
      return { ok: true };
    },
    appendLog: () => {}
  });
  assert.equal(rDeadBeacon.action, 'live_audit', '死信标 PID 必须触发运行态核验');
  assert.equal(healCalls, 1);

  // 2c. 客户端退出后被冲毁的普通目录 -> 自动执行离线联接恢复
  let offlineJuncCalls = 0;
  const stOfflineJunc = { stableCycles: 5, lastLiveCheckKey: '', lastFailFp: '', failCount: 0 };
  const rOffline = await runWatcherTick(stOfflineJunc, {
    defaultAgDir,
    getAgPaths: () => agPaths,
    detectAndSaveJunctionTarget: () => targetDir,
    isDirectoryJunction: () => false,
    isAgRunning: () => false,
    ofs: {
      existsSync: () => true,
      statSync: () => ({ size: 5000000, mtimeMs: 1000 }),
      readFileSync: (p) => (p.includes('fingerprint') ? '5000000|1000' : '5000000')
    },
    ensureProgramDirectoryJunction: () => {
      offlineJuncCalls++;
      return { status: 'repaired_offline', target: targetDir };
    },
    appendLog: () => {}
  });
  assert.equal(rOffline.action, 'restore_offline_junction');
  assert.equal(offlineJuncCalls, 1);

  // 3. service-manager.js 无黑框包装与 Antigravity.exe (ELECTRON_RUN_AS_NODE=1) 兼容
  const ps1 = generateNodeWatcherLauncherPs1();
  assert.match(ps1, /ELECTRON_RUN_AS_NODE\s*=\s*'1'/, '无 Node.js 时必须支持 Antigravity.exe ELECTRON_RUN_AS_NODE=1');
  assert.match(ps1, /-WindowStyle Hidden/, '启动守护必须使用隐藏窗口避免黑框闪屏');
  assert.match(ps1, /node_watcher\.pid/, '启动器应先检查 PID 存活防重复拉起');

  const spec = buildHiddenNodeWatcherTaskSpec('C:\\Users\\Alice\\AppData\\Roaming\\AntigravityHarnessStats\\launch_node_watcher.ps1');
  assert.match(spec.execute, /conhost\.exe$/i, '计划任务应采用原生 conhost.exe 宿主');
  assert.match(spec.arguments, /--headless/, '计划任务必须携带 --headless 参数彻底隐藏黑框');

  let psTaskCmd = '';
  const taskOk = registerNoVbsHiddenScheduledTask(
    'C:\\Users\\Alice\\AppData\\Roaming\\AntigravityHarnessStats\\launch_node_watcher.ps1',
    {
      spawnSync: (_cmd, args) => {
        psTaskCmd = (args || []).join(' ');
        return { status: 0 };
      }
    }
  );
  assert.equal(taskOk, true);
  assert.match(psTaskCmd, /New-ScheduledTaskAction/);
  assert.match(psTaskCmd, /--headless/);

  // 4. asar-injector.js 主进程启动自检：无 VBS 时自动静默拉起 node-watcher.js（无独立 node 时回退 process.execPath + ELECTRON_RUN_AS_NODE=1）
  const hsDir = 'C:\\Users\\Alice\\AppData\\Roaming\\AntigravityHarnessStats';
  const watcherJs = `${hsDir}\\daemon\\node-watcher.js`;
  const pidFile = `${hsDir}\\node_watcher.pid`;

  // 4a. 无 vbscript.dll、无独立 node.exe、PID 文件不存在 -> 自动以 Antigravity.exe + ELECTRON_RUN_AS_NODE=1 拉起
  const envNoVbs = runMainHookInSandbox({
    existingPaths: new Set([watcherJs])
  });
  assert.equal(envNoVbs.timers.length, 1);
  envNoVbs.timers[0].fn();
  assert.equal(envNoVbs.spawnCalls.length, 1);
  assert.equal(
    envNoVbs.spawnCalls[0].cmd,
    'C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe'
  );
  assert.deepEqual(Array.from(envNoVbs.spawnCalls[0].args), [watcherJs]);
  assert.equal(envNoVbs.spawnCalls[0].options.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(envNoVbs.spawnCalls[0].options.windowsHide, true);

  // 4b. node-watcher PID 已存活 -> 不重复拉起
  const envAlreadyAlive = runMainHookInSandbox({
    existingPaths: new Set([watcherJs, pidFile]),
    files: new Map([[pidFile, '55555\ntok\n']]),
    livePids: new Set([55555])
  });
  envAlreadyAlive.timers[0].fn();
  assert.equal(envAlreadyAlive.spawnCalls.length, 0, 'node-watcher 已存活时主进程自检不得重复拉起');
});

test('bootstrap 生命周期：pagehide 与 beforeunload 触发同步 flush，且热重载清理正确注销监听', () => {
  const { window, localStorage } = createMockEnvironment('http://localhost:8908/');
  // 补齐 bootstrap 所需的最小 MutationObserver mock
  const origMO = globalThis.MutationObserver;
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  };

  try {
    const {
      GLOBAL_CACHE_STORAGE_KEY,
      ACCOUNT_USAGE_STORAGE_KEY
    } = require('../src/frontend/core/constants');
    const { appState } = require('../src/frontend/core/state');
    const {
      clearGlobalIndexCache,
      scheduleSaveGlobalIndexCache
    } = require('../src/frontend/engines/global-usage/cache-store');
    const {
      clearAccountUsageStore,
      observeCurrentAccount,
      recordLiveAccountTokenDelta
    } = require('../src/frontend/engines/account-usage');
    const { bootstrap } = require('../src/frontend/bootstrap');

    clearGlobalIndexCache();
    clearAccountUsageStore();
    appState.isDisposed = false;
    appState.originalFetch = async () => ({ ok: true, json: async () => ({}) });

    bootstrap();

    // 写入未落盘的全局缓存与账号增量，触发 pagehide 验证同步落盘
    appState.globalIndexCache.convs.cPageHide = {
      m: 12345,
      syncedAt: Date.now() + 50,
      t: 'PageHide Conv',
      w: 'ws',
      b: []
    };
    scheduleSaveGlobalIndexCache(false);
    observeCurrentAccount({ id: 'exit@test.com', email: 'exit@test.com' });
    recordLiveAccountTokenDelta('cPageHide', { calls: 1, uncachedInputTokens: 99, outputTokens: 11 });

    window.dispatchEvent({ type: 'pagehide' });
    const afterPageHide = JSON.parse(localStorage.getItem(GLOBAL_CACHE_STORAGE_KEY));
    assert.equal(afterPageHide.convs.cPageHide?.t, 'PageHide Conv', 'pagehide 必须同步 flush 全局索引');
    assert.match(
      localStorage.getItem(ACCOUNT_USAGE_STORAGE_KEY) || '',
      /exit@test\.com/,
      'pagehide 必须同步 flush 账号账本'
    );

    // 再写入一笔未落盘增量，触发 beforeunload 验证同步落盘
    appState.globalIndexCache.convs.cBeforeUnload = {
      m: 12346,
      syncedAt: Date.now() + 60,
      t: 'BeforeUnload Conv',
      w: 'ws',
      b: []
    };
    scheduleSaveGlobalIndexCache(false);
    window.dispatchEvent({ type: 'beforeunload' });
    const afterBeforeUnload = JSON.parse(localStorage.getItem(GLOBAL_CACHE_STORAGE_KEY));
    assert.equal(afterBeforeUnload.convs.cBeforeUnload?.t, 'BeforeUnload Conv', 'beforeunload 必须同步 flush 全局索引');

    // 清理后重置 isDisposed，防止影响后续测试
    window.__AGY_HARNESS_STATS_CLEANUP__();
    appState.isDisposed = false;
  } finally {
    if (origMO === undefined) delete globalThis.MutationObserver;
    else globalThis.MutationObserver = origMO;
  }
});

// ---------------------------------------------------------------------------
// 6. 审校加固回归测试：覆盖多窗口并发同步竞态、PowerShell 5.1 空格路径启动器、词法对抗与边界防护
// ---------------------------------------------------------------------------
test('回归：launch_node_watcher.ps1 在含空格与单引号路径下通过 conhost --headless (Win32 CreateProcess) 正常拉起 node-watcher.js', () => {
  if (process.platform !== 'win32') return;
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hs-ps1-space-'));
  const weirdDir = path.join(tmpBase, "John's Dir With Spaces");
  try {
    const daemonDir = path.join(weirdDir, 'daemon');
    fs.mkdirSync(daemonDir, { recursive: true });
    const markerFile = path.join(weirdDir, 'watcher_ran.txt');
    fs.writeFileSync(
      path.join(daemonDir, 'node-watcher.js'),
      `require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'STARTED_OK', 'utf8');`,
      'utf8'
    );
    const ps1Path = path.join(weirdDir, 'launch_node_watcher.ps1');
    fs.writeFileSync(ps1Path, generateNodeWatcherLauncherPs1(), 'utf8');

    // 1. 直接执行 PowerShell 5.1 启动器，验证 Start-Process 参数引号在含空格+单引号路径下不截断
    const directRun = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1Path],
      { stdio: 'ignore', windowsHide: true, timeout: 10000 }
    );
    assert.equal(directRun.status, 0);
    let deadline = Date.now() + 3000;
    while (!fs.existsSync(markerFile) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    assert.equal(fs.existsSync(markerFile), true, '直接执行 launch_node_watcher.ps1 必须成功拉起含空格路径下的 node-watcher.js');
    assert.equal(fs.readFileSync(markerFile, 'utf8'), 'STARTED_OK');

    // 2. 通过 Win32_Process Create 模拟计划任务/HKCU Run 的真实 CreateProcess 启动 conhost --headless
    fs.unlinkSync(markerFile);
    const spec = buildHiddenNodeWatcherTaskSpec(ps1Path);
    const createRun = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${spec.commandLine.replace(/'/g, "''")}' }; exit ([int]$r.ReturnValue)`
      ],
      { stdio: 'ignore', windowsHide: true, timeout: 10000 }
    );
    assert.equal(createRun.status, 0, 'Win32_Process Create 启动 conhost --headless 应返回 0');
    deadline = Date.now() + 4000;
    while (!fs.existsSync(markerFile) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    assert.equal(fs.existsSync(markerFile), true, 'conhost --headless 包装命令必须成功拉起含空格与单引号路径下的 node-watcher.js');
    assert.equal(fs.readFileSync(markerFile, 'utf8'), 'STARTED_OK');
  } finally {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 15, retryDelay: 120 });
    } catch {}
  }
});

test('回归：多窗口异步 syncGlobalUsageData 期间并发跨窗口重载不丢数据，中途清空缓存自动中止不复活，外部 clear 后可接受新代次', async () => {
  const { window, localStorage } = createMockEnvironment('http://localhost:8908/');
  const { GLOBAL_CACHE_STORAGE_KEY } = require('../src/frontend/core/constants');
  const { appState, runtimeHooks } = require('../src/frontend/core/state');
  const { installCrossWindowSyncListener } = require('../src/frontend/core/cross-window-sync');
  const {
    clearGlobalIndexCache,
    loadGlobalIndexCache,
    reloadGlobalIndexCacheFromStorage,
    flushPendingGlobalCaches
  } = require('../src/frontend/engines/global-usage/cache-store');
  const { syncGlobalUsageData } = require('../src/frontend/engines/global-usage/indexer');

  clearGlobalIndexCache();
  appState.isDisposed = false;
  appState.sessionCaches.clear();
  runtimeHooks.onGlobalCacheStorageChanged = (raw) => reloadGlobalIndexCacheFromStorage(raw);
  const disposeSync = installCrossWindowSyncListener();

  try {
    const now = Date.now();
    const baseEpoch = loadGlobalIndexCache().clearEpoch;
    const cidA = 'aaaaaaaa-1111-4111-8111-111111111111';
    const cidB = 'bbbbbbbb-2222-4222-8222-222222222222';
    const cidC = 'cccccccc-3333-4333-8333-333333333333';

    let releaseA;
    const pausedA = new Promise((r) => {
      releaseA = r;
    });

    appState.originalFetch = async (url) => {
      const method = String(url).split('/').pop();
      if (method === 'SearchConversations') {
        return {
          ok: true,
          json: async () => ({
            results: [{ cascadeId: cidA, title: 'Conv A', lastModifiedTime: new Date(now - 1000).toISOString() }]
          })
        };
      }
      if (method === 'GetConversationMetadata') {
        await pausedA;
        return {
          ok: true,
          json: async () => ({
            numSteps: 2,
            metadata: {
              createdAt: new Date(now - 5000).toISOString(),
              lastModifiedTime: new Date(now - 1000).toISOString()
            }
          })
        };
      }
      if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
        return {
          ok: true,
          json: async () => ({
            generatorMetadata: [
              {
                stepIndices: [1],
                chatModel: { responseModel: 'gemini-4-neon', usage: { inputTokens: '1000', outputTokens: '200' } }
              }
            ]
          })
        };
      }
      return { ok: true, json: async () => ({}) };
    };

    // 1. 窗口 A 异步索引 cidA 途中，窗口 B 写入 cidB 并触发 storage 重载 -> 二者必须并存
    const syncP = syncGlobalUsageData({ rangeStartMs: now - 3600000, rangeEndMs: now });
    await new Promise((r) => setTimeout(r, 30));
    const peerPayload = JSON.stringify({
      v: 3,
      clearEpoch: baseEpoch,
      clearedAt: 0,
      convs: {
        [cidB]: { m: now - 500, syncedAt: now + 10, t: 'Conv B', w: 'ws-b', b: [] }
      }
    });
    localStorage.setItem(GLOBAL_CACHE_STORAGE_KEY, peerPayload);
    window.dispatchEvent({ type: 'storage', key: GLOBAL_CACHE_STORAGE_KEY, newValue: peerPayload });

    releaseA();
    await syncP;
    flushPendingGlobalCaches();
    const afterConcurrent = JSON.parse(localStorage.getItem(GLOBAL_CACHE_STORAGE_KEY));
    assert.ok(afterConcurrent.convs[cidA], '并发跨窗口重载后，窗口 A 正在索引的 cidA 不得丢失');
    assert.ok(afterConcurrent.convs[cidB], '窗口 B 写入的 cidB 必须保留');

    // 2. 窗口 A 正在异步索引 cidC 途中，窗口 B 执行 clearGlobalIndexCache 递增 clearEpoch -> 窗口 A 须中止写入防复活
    let releaseC;
    const pausedC = new Promise((r) => {
      releaseC = r;
    });
    appState.originalFetch = async (url) => {
      const method = String(url).split('/').pop();
      if (method === 'SearchConversations') {
        return {
          ok: true,
          json: async () => ({
            results: [{ cascadeId: cidC, title: 'Conv C', lastModifiedTime: new Date(now - 500).toISOString() }]
          })
        };
      }
      if (method === 'GetConversationMetadata') {
        await pausedC;
        return { ok: true, json: async () => ({ numSteps: 2, metadata: { createdAt: new Date(now - 2000).toISOString(), lastModifiedTime: new Date(now - 500).toISOString() } }) };
      }
      if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
        return { ok: true, json: async () => ({ generatorMetadata: [{ stepIndices: [1], chatModel: { responseModel: 'gemini-4-neon', usage: { inputTokens: '500', outputTokens: '100' } } }] }) };
      }
      return { ok: true, json: async () => ({}) };
    };
    const syncC = syncGlobalUsageData({ rangeStartMs: now - 3600000, rangeEndMs: now, forceRefresh: true });
    await new Promise((r) => setTimeout(r, 30));
    clearGlobalIndexCache();
    releaseC();
    await syncC;
    flushPendingGlobalCaches();
    const afterMidClear = JSON.parse(localStorage.getItem(GLOBAL_CACHE_STORAGE_KEY));
    assert.equal(afterMidClear.convs[cidC], undefined, '中途发生 clearGlobalIndexCache 后，旧代次索引结果不得写回复活');

    // 3. 外部 localStorage.clear() (newValue === null) 后应重置 epoch=0，不得拒收其他窗口新写入的 clearEpoch=0 数据
    localStorage.clear();
    reloadGlobalIndexCacheFromStorage(null);
    const peerAfterExternalClear = JSON.stringify({
      v: 3,
      clearEpoch: 0,
      clearedAt: 0,
      convs: { cFresh: { m: now, syncedAt: Date.now() + 500, t: 'Fresh After Clear', w: 'ws', b: [] } }
    });
    localStorage.setItem(GLOBAL_CACHE_STORAGE_KEY, peerAfterExternalClear);
    reloadGlobalIndexCacheFromStorage(peerAfterExternalClear);
    assert.equal(appState.globalIndexCache.convs.cFresh?.t, 'Fresh After Clear');
  } finally {
    disposeSync();
  }
});

test('回归：account-usage 周期性 observeCurrentAccount 落盘（空 delta 队列）严禁覆盖其他窗口已写入的 Token 桶', () => {
  const { localStorage } = createMockEnvironment('http://localhost:8908/');
  const { ACCOUNT_USAGE_STORAGE_KEY, QUARTER_HOUR_MS } = require('../src/frontend/core/constants');
  const {
    clearAccountUsageStore,
    observeCurrentAccount,
    flushAccountUsageStoreNow
  } = require('../src/frontend/engines/account-usage');

  clearAccountUsageStore();
  const now = Date.now();
  const qk = String(Math.floor(now / QUARTER_HOUR_MS));
  observeCurrentAccount({ id: 'alice@test.com', email: 'alice@test.com' }, now);
  flushAccountUsageStoreNow();

  // 模拟窗口 B 写入 5,000 tokens 至 localStorage
  const disk = JSON.parse(localStorage.getItem(ACCOUNT_USAGE_STORAGE_KEY));
  disk.accounts['alice@test.com'].quarterBuckets[qk] = [5, 3000, 1500, 0, 500, 0];
  disk.convAccountMap['conv-from-b'] = 'alice@test.com';
  localStorage.setItem(ACCOUNT_USAGE_STORAGE_KEY, JSON.stringify(disk));

  // 窗口 A 执行无 delta 的账号元数据刷新与落盘
  observeCurrentAccount({ id: 'alice@test.com', email: 'alice@test.com', planName: 'Pro' }, now + 60000);
  flushAccountUsageStoreNow();

  const after = JSON.parse(localStorage.getItem(ACCOUNT_USAGE_STORAGE_KEY));
  assert.deepEqual(
    after.accounts['alice@test.com'].quarterBuckets[qk],
    [5, 3000, 1500, 0, 500, 0],
    '空 delta 队列落盘不得擦除其他窗口写入的 quarterBuckets'
  );
  assert.equal(after.convAccountMap['conv-from-b'], 'alice@test.com');
  assert.equal(after.accounts['alice@test.com'].planName, 'Pro');
});

test('回归：bundle-compiler 词法对抗（属性名关键字除法、ASI after get/static、默认参数含正则右括号）', () => {
  const cases = [
    ["const r = obj.return / 2; const s = 'a'; const x = require('./real');", ['./real']],
    ["const r = obj.in / 2 + 'x'; const x = require('./real');", ['./real']],
    ["const z = obj.if(a) / 2; const s = 'require(\"./fake\")'; const x = require('./real');", ['./real']],
    ["const x = get\nrequire('./real')", ['./real']],
    ["const x = static\nrequire('./real')", ['./real']],
    ["class C { require(a = /)/) { return require('./real'); } }", ['./real']],
    ["const o = { a: 1, require(x = /\\)/) { return require('./real'); } };", ['./real']],
    ["const o = { require(a = `x ${f(')')}`) { return require('./real'); } };", ['./real']],
    ["if (a) /'require(\".\\/fake\")'/.test(b); const x = require('./real');", ['./real']]
  ];
  for (const [code, expected] of cases) {
    assert.deepEqual(
      extractStaticRequires(code, 'e:/mock/src/frontend/adv.js'),
      expected,
      `词法解析失败: ${code}`
    );
  }
});

test('回归：install.js 兼容 cmd.exe 按等号拆分的 --relaunch-policy 参数，与外围引号 /D=、POSIX //、CDP 提前 Close 及死信标退让重试', async () => {
  // 1. install.js parsePolicyArg 兼容 --relaunch-policy=notify 与 ['--relaunch-policy', 'notify']
  const { parsePolicyArg } = require('../scripts/cli/install');
  assert.equal(parsePolicyArg(['node', 'install.js', '--relaunch-policy=notify']), 'notify');
  assert.equal(parsePolicyArg(['node', 'install.js', '--relaunch-policy', 'off']), 'off');
  assert.equal(parsePolicyArg(['node', 'install.js', '--relaunch-policy', 'invalid']), null);

  // 2. asar-injector 支持外层带引号的 "/D=..." 以及被包装在 args 内的 elevate.exe
  const hsDir = 'C:\\Users\\Alice\\AppData\\Roaming\\AntigravityHarnessStats';
  const runnerVbs = `${hsDir}\\update_runner.vbs`;
  const vbsDll = 'C:\\Windows\\System32\\vbscript.dll';
  const env = runMainHookInSandbox({ existingPaths: new Set([runnerVbs, vbsDll]) });
  env.mockCp.spawn('C:\\installer.exe', ['--updated', '/S', '"/D=E:\\Space Dir\\Ag"'], {});
  assert.equal(env.readWritten(`${hsDir}\\update_task.txt`).split('\r\n')[5], 'E:\\Space Dir\\Ag');

  // 3. pathToFileUri 不将意外的 POSIX 双斜杠 //Users/... 误判为 UNC 主机名
  const { pathToFileUri } = require('../src/frontend/engines/global-usage/indexer');
  assert.equal(pathToFileUri('//Users/alice/conversations'), 'file:///Users/alice/conversations');

  // 4. node-watcher.js live_audit 遇到 installer_running 时不得锁死 lastLiveCheckKey，安装结束后须重试
  const loopState = { stableCycles: 0, lastLiveCheckKey: '', lastFailFp: '', failCount: 0 };
  let callNum = 0;
  const baseDeps = {
    defaultAgDir: 'C:\\Mock\\Ag',
    getAgPaths: () => ({
      installDir: 'C:\\Mock\\Ag',
      asarPath: 'C:\\Mock\\Ag\\resources\\app.asar',
      agExePath: 'C:\\Mock\\Ag\\Antigravity.exe',
      deployScriptPath: 'C:\\Mock\\Ag\\resources\\harness-stats.js'
    }),
    detectAndSaveJunctionTarget: () => null,
    isAgRunning: () => true,
    isPidAlive: () => false,
    readLiveMainHookBeacon: () => ({ pid: 99999, asarSize: 5000, asarMtimeMs: 1000 }),
    ofs: {
      existsSync: () => true,
      statSync: () => ({ size: 5000, mtimeMs: 1000 }),
      readFileSync: (p) => (p.includes('fingerprint') ? '5000|1000' : '5000')
    },
    executeHealOnce: async () => {
      callNum++;
      return callNum === 1 ? { ok: false, reason: 'installer_running' } : { ok: true };
    },
    appendLog: () => {}
  };
  const tick1 = await runWatcherTick(loopState, baseDeps);
  assert.equal(tick1.action, 'installer_wait');
  const tick2 = await runWatcherTick(loopState, baseDeps);
  assert.equal(tick2.action, 'live_audit', '安装包退出后下一轮巡检必须重试 live_audit');
  assert.equal(callNum, 2);

  // 5. cdp-client 收到服务端提前 Close 帧且尚有未响应命令时必须返回 ok: false
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let upgraded = false;
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const sep = buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const head = buf.subarray(0, sep).toString('utf8');
        buf = buf.subarray(sep + 4);
        const km = head.match(/Sec-WebSocket-Key:\s*([^\r\n]+)/i);
        const acc = crypto.createHash('sha1').update((km ? km[1].trim() : '') + WS_GUID, 'ascii').digest('base64');
        sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`);
        upgraded = true;
        // 仅回 id=1 后立刻发 Close 帧，遗漏 id=2
        const r1 = Buffer.from(JSON.stringify({ id: 1, result: {} }), 'utf8');
        sock.write(Buffer.concat([Buffer.from([0x81, r1.length]), r1]));
        sock.write(Buffer.from([0x88, 0x00]));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await sendCdpCommandsOverRawWs(
      `ws://127.0.0.1:${server.address().port}/devtools/page/close`,
      [{ id: 1, method: 'A' }, { id: 2, method: 'B' }],
      2000
    );
    assert.equal(res.ok, false, '尚有未完成的 pending 命令时收到 Close 帧不得误报 ok: true');
  } finally {
    server.close();
  }
});
