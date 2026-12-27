'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');

const { createMockEnvironment } = require('./mock-dom');
const {
  MARKER_START,
  MARKER_END,
  appendRotatingLog
} = require('../scripts/core/constants-and-paths');
const {
  computeAsarIntegrity,
  parseAsarBuffer,
  inspectAsarHeaderOnly,
  inspectAsarFile
} = require('../scripts/core/asar-archive');
const {
  stripHarnessBlock,
  findSafeMainPrologueEnd,
  insertMainHookSafely,
  buildMainProcessInjectionBlock,
  buildUtilsInjectionSnippet,
  injectHarnessIntoAsar
} = require('../scripts/core/asar-injector');
const processAndJunction = require('../scripts/core/process-and-junction');
const processInspector = require('../scripts/core/process-inspector');
const junctionManager = require('../scripts/core/junction-manager');
const relaunchPolicy = require('../scripts/core/relaunch-policy');
const { CSS_ORDER, buildBundle } = require('../scripts/build/bundle-compiler');
const cssOrderSource = require('../src/frontend/styles/css-order');
const {
  hasHardcodedUserPath,
  auditStageDirectory
} = require('../scripts/build/release-packer');

const UUID_1 = '1111aaaa-1111-4111-8111-111111111111';
const UUID_2 = '2222bbbb-2222-4222-8222-222222222222';
const UUID_3 = '3333cccc-3333-4333-8333-333333333333';

/** 在内存中构建最小合法 ASAR Buffer（支持大二进制填充文件与符号链接/unpacked 条目） */
function buildMockAsarBufferWithExtras(filesMap, extraNodes = {}) {
  const chunks = [];
  let offset = 0;

  function insertEntry(root, relPath, val) {
    const parts = relPath.split('/').filter(Boolean);
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cur.files[parts[i]]) cur.files[parts[i]] = { files: {} };
      cur = cur.files[parts[i]];
    }
    const name = parts[parts.length - 1];
    if (Buffer.isBuffer(val) || typeof val === 'string') {
      const buf = Buffer.isBuffer(val) ? val : Buffer.from(val, 'utf8');
      cur.files[name] = {
        size: buf.length,
        offset: String(offset),
        integrity: computeAsarIntegrity(buf)
      };
      chunks.push(buf);
      offset += buf.length;
    } else {
      cur.files[name] = val;
    }
  }

  const header = { files: {} };
  for (const [rel, val] of Object.entries(filesMap)) {
    insertEntry(header, rel, val);
  }
  for (const [rel, node] of Object.entries(extraNodes)) {
    insertEntry(header, rel, node);
  }

  const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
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
  return Buffer.concat([prefix, ...chunks]);
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function attachFocusTracking(doc, el) {
  el.focus = () => {
    doc.activeElement = el;
  };
  return el;
}

// ---------------------------------------------------------------------------
// 1. 后端轻量 ASAR 头部读取：跳过大文件全量读盘，仅定向 readSync 四个小文件
// ---------------------------------------------------------------------------
test('inspectAsarHeaderOnly 与 inspectAsarFile：不调用 readFileSync，仅定向读取头部与 4 个小文件', () => {
  const tmpDir = makeTempDir('agy-hs-stage3-asar-');
  try {
    const asarPath = path.join(tmpDir, 'app.asar');
    const bigAsset = Buffer.alloc(4 * 1024 * 1024, 0x41); // 4MB 模拟无关大资源
    const asarBuf = buildMockAsarBufferWithExtras(
      {
        'package.json': JSON.stringify({ name: 'antigravity', version: '2.39.0' }),
        'assets/huge.bin': bigAsset,
        'dist/preload.js': `// preload\n${MARKER_START}\n// Antigravity 中文汉化补丁\n`,
        'dist/main.js': `const electron_1 = require("electron");\n${MARKER_START}\n`,
        'dist/utils.js': `await win.loadURL(url);\n${MARKER_START}\n`
      },
      {
        'dist/symlink.js': { link: 'dist/main.js' },
        'native/mod.node': { size: 128, unpacked: true }
      }
    );
    fs.writeFileSync(asarPath, asarBuf);

    let readFileSyncCalls = 0;
    let totalBytesRead = 0;
    let openCount = 0;
    let closeCount = 0;
    const spyFs = {
      existsSync: (p) => fs.existsSync(p),
      statSync: (p) => fs.statSync(p),
      fstatSync: (fd) => fs.fstatSync(fd),
      openSync: (p, flags) => {
        openCount++;
        return fs.openSync(p, flags);
      },
      readSync: (fd, buf, offset, len, pos) => {
        const n = fs.readSync(fd, buf, offset, len, pos);
        totalBytesRead += n;
        return n;
      },
      closeSync: (fd) => {
        closeCount++;
        return fs.closeSync(fd);
      },
      readFileSync: () => {
        readFileSyncCalls++;
        throw new Error('inspectAsarHeaderOnly 严禁调用整包 readFileSync');
      }
    };

    const info = inspectAsarFile(asarPath, { _fs: spyFs });
    const headerOnly = inspectAsarHeaderOnly(asarPath, { _fs: spyFs });

    assert.equal(readFileSyncCalls, 0, '严禁触发整包 readFileSync');
    assert.equal(openCount, closeCount, 'fd 必须严格配对关闭无泄漏');
    assert.ok(
      totalBytesRead < 16 * 1024,
      `两次检查合计读取字节应远小于 4MB 归档（实际 ${totalBytesRead}B）`
    );
    assert.deepEqual(info, headerOnly);
    assert.equal(info.exists, true);
    assert.equal(info.size, asarBuf.length);
    assert.equal(info.version, '2.39.0');
    assert.equal(info.hasHarnessPreload, true);
    assert.equal(info.hasHarnessMain, true);
    assert.equal(info.hasHarnessUtils, true);
    assert.equal(info.hasHarness, true);
    assert.equal(info.hasZhPatch, true);

    // 边界：损坏/截断头部抛错且依然关闭 fd
    const badPath = path.join(tmpDir, 'bad.asar');
    fs.writeFileSync(badPath, Buffer.alloc(10, 0));
    const prevClose = closeCount;
    assert.throws(() => inspectAsarHeaderOnly(badPath, { _fs: spyFs }), /长度不足 16 字节/);
    assert.equal(closeCount, prevClose + 1, '异常路径下也必须关闭 fd');

    assert.deepEqual(inspectAsarHeaderOnly(path.join(tmpDir, 'missing.asar')), { exists: false });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. 主进程脚本内存缓存 + 单 webContents 幂等去重 + 通道 3 复用
// ---------------------------------------------------------------------------
test('主进程钩子脚本缓存与单 webContents 去重：8 次触发仅 1 次读盘与 1 次注入，重载/更新后正确刷新', async () => {
  const tmpDir = makeTempDir('agy-hs-stage3-mainhook-');
  try {
    const resDir = path.join(tmpDir, 'resources');
    const appDataDir = path.join(tmpDir, 'appdata');
    fs.mkdirSync(resDir, { recursive: true });
    fs.mkdirSync(appDataDir, { recursive: true });
    const scriptPath = path.join(resDir, 'harness-stats.js');
    fs.writeFileSync(scriptPath, 'window.__V = 1;', 'utf8');

    let readFileCalls = 0;
    let watchCb = null;
    const mockFs = {
      existsSync: (p) => fs.existsSync(p),
      mkdirSync: (p, o) => fs.mkdirSync(p, o),
      statSync: (p) => fs.statSync(p),
      writeFileSync: (p, d, e) => fs.writeFileSync(p, d, e),
      unlinkSync: (p) => fs.unlinkSync(p),
      readFileSync: (p, e) => {
        if (path.resolve(p) === path.resolve(scriptPath)) readFileCalls++;
        return fs.readFileSync(p, e);
      },
      watchFile: (p, _opts, cb) => {
        if (path.resolve(p) === path.resolve(scriptPath)) watchCb = cb;
      }
    };

    const appEmitter = new EventEmitter();
    appEmitter.isReady = () => false;
    appEmitter.getVersion = () => '2.39.0';
    const ipcHandlers = new Map();
    const mockElectron = {
      app: appEmitter,
      ipcMain: {
        removeHandler: (ch) => ipcHandlers.delete(ch),
        handle: (ch, fn) => ipcHandlers.set(ch, fn)
      }
    };

    const customRequire = (mod) => {
      if (mod === 'electron') return mockElectron;
      if (mod === 'fs') return mockFs;
      if (mod === 'path') return path;
      if (mod === 'child_process') return { spawn: () => ({ unref() {} }) };
      throw new Error(`unexpected require: ${mod}`);
    };

    const sandbox = {
      require: customRequire,
      process: {
        pid: process.pid,
        platform: 'linux', // 禁用启动定时守护拉起，聚焦测试脚本缓存与去重
        resourcesPath: resDir,
        env: { HOME: appDataDir, XDG_CONFIG_HOME: appDataDir }
      },
      console,
      setTimeout,
      clearTimeout,
      Promise
    };

    const mainHookCode = buildMainProcessInjectionBlock();
    vm.runInNewContext(mainHookCode, sandbox);

    const wc = new EventEmitter();
    const executedCodes = [];
    let rejectNextExec = false;
    wc.isDestroyed = () => false;
    wc.getType = () => 'window';
    wc.getURL = () => 'http://127.0.0.1:8908/';
    wc.isLoadingMainFrame = () => false;
    wc.executeJavaScript = (code) => {
      if (rejectNextExec) {
        rejectNextExec = false;
        return Promise.reject(new Error('dom not ready'));
      }
      executedCodes.push(code);
      return Promise.resolve();
    };

    // 绑定主进程 web-contents-created
    appEmitter.emit('web-contents-created', {}, wc);

    // 同时运行通道 3 (dist/utils.js 片段)
    const utilsSandbox = {
      ...sandbox,
      win: { webContents: wc },
      getHubWebContents: (w) => w.webContents
    };
    vm.runInNewContext(buildUtilsInjectionSnippet(''), utilsSandbox);

    // 模拟单窗口加载期间 3 通道共 8 次密集事件触发
    wc.emit('dom-ready');
    wc.emit('did-finish-load');
    wc.emit('did-navigate');
    const ipcHandler = ipcHandlers.get('__agy_harness_stats_get_script__');
    assert.equal(typeof ipcHandler, 'function');
    assert.equal(ipcHandler(), 'window.__V = 1;');
    assert.equal(ipcHandler(), 'window.__V = 1;');

    assert.equal(readFileCalls, 1, '单窗口加载 8 次触发必须仅同步读盘 1 次（其余命中 mtimeMs/size 缓存）');
    assert.equal(executedCodes.length, 1, '同一 webContents 同一页面加载周期内必须幂等去重至 1 次注入');

    // 整页刷新 (did-start-loading)：清除去重并复用内存缓存重新注入（0 新增读盘）
    wc.emit('did-start-loading');
    wc.emit('dom-ready');
    wc.emit('did-finish-load');
    assert.equal(readFileCalls, 1, '页面刷新但脚本未变动时应继续命中内存缓存（0 新增读盘）');
    assert.equal(executedCodes.length, 2, '页面刷新后应重新注入 1 次且仍对 did-finish-load 去重');

    // 模拟 executeJavaScript 失败时回滚去重标记，确保后续事件自动重试成功
    wc.emit('did-start-loading');
    rejectNextExec = true;
    wc.emit('dom-ready');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(executedCodes.length, 2);
    wc.emit('did-finish-load');
    assert.equal(executedCodes.length, 3, '早期注入失败后应允许后续 did-finish-load 重试成功');

    // 脚本内容更新后由 watchFile 热推强制刷新
    const prevStat = fs.statSync(scriptPath);
    fs.writeFileSync(scriptPath, 'window.__V = 2; /* updated */', 'utf8');
    const nextStat = fs.statSync(scriptPath);
    assert.equal(typeof watchCb, 'function');
    watchCb(
      { mtimeMs: nextStat.mtimeMs + 100, size: nextStat.size, nlink: 1 },
      { mtimeMs: prevStat.mtimeMs, size: prevStat.size, nlink: 1 }
    );
    assert.equal(readFileCalls, 2, '文件变更后应重新读盘 1 次刷新缓存');
    assert.equal(executedCodes.length, 4);
    assert.match(executedCodes[3], /__AGY_HARNESS_STATS_FORCE_RELOAD__ = true/);
    assert.match(executedCodes[3], /window\.__V = 2;/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. dist/main.js 安全序言注入与 dist/utils.js 锚点未命中显式告警
// ---------------------------------------------------------------------------
test('dist/main.js 未命中默认锚点保留 shebang 与 strict 序言；dist/utils.js 未命中返回显式告警', async () => {
  const shebangStrict = "#!/usr/bin/env node\n/* header */\n'use strict';\nconst app = 1;\n";
  const endPos = findSafeMainPrologueEnd(shebangStrict);
  assert.equal(shebangStrict.slice(0, endPos), "#!/usr/bin/env node\n/* header */\n'use strict';\n");

  const inserted = insertMainHookSafely(shebangStrict, `\n${MARKER_START}\n;(() => {})();\n${MARKER_END}`);
  assert.equal(inserted.matchedDefaultAnchor, false);
  assert.ok(inserted.code.startsWith("#!/usr/bin/env node\n/* header */\n'use strict';\n"));
  assert.ok(
    inserted.code.indexOf("'use strict';") < inserted.code.indexOf(MARKER_START),
    '钩子必须位于 use strict 序言之后'
  );
  // 语法校验（去掉 shebang 后编译）
  assert.doesNotThrow(() => new vm.Script(inserted.code.replace(/^#!.*\n/, '')));
  // 剥离后无损恢复
  assert.equal(stripHarnessBlock(inserted.code), shebangStrict);

  // 带 UTF-8 BOM 与双引号 "use strict"
  const bomStrict = '\uFEFF"use strict";\nconst x = 42;\n';
  const insertedBom = insertMainHookSafely(bomStrict, `\n${MARKER_START}\n;(() => {})();\n${MARKER_END}`);
  assert.ok(insertedBom.code.startsWith('\uFEFF"use strict";\n'));
  assert.equal(stripHarnessBlock(insertedBom.code), bomStrict);

  // 压缩单行 "use strict";Object.defineProperty(...) 与 shebang + 压缩单行：严禁插在 use strict 之前导致严格模式失效
  const minifiedStrict = '"use strict";Object.defineProperty(exports,"__esModule",{value:!0});const a=1;';
  assert.equal(findSafeMainPrologueEnd(minifiedStrict), '"use strict";'.length);
  const insertedMin = insertMainHookSafely(minifiedStrict, `\n${MARKER_START}\n;(() => {})();\n${MARKER_END}`);
  assert.equal(insertedMin.matchedDefaultAnchor, false);
  assert.ok(insertedMin.code.startsWith('"use strict";\n'), '压缩单行 main.js 必须保留 "use strict"; 在文件最前');
  assert.doesNotThrow(() => new vm.Script(insertedMin.code));

  const shebangMin = "#!/usr/bin/env node\n'use strict';const app=require('electron');";
  const insertedShebangMin = insertMainHookSafely(shebangMin, `\n${MARKER_START}\n;(() => {})();\n${MARKER_END}`);
  assert.ok(insertedShebangMin.code.startsWith("#!/usr/bin/env node\n'use strict';\n"));
  assert.doesNotThrow(() => new vm.Script(insertedShebangMin.code.replace(/^#!.*\n/, '')));

  // 端到端 injectHarnessIntoAsar：main 无默认锚点 + utils 无 loadURL 锚点
  const tmpDir = makeTempDir('agy-hs-stage3-anchor-');
  try {
    const resDir = path.join(tmpDir, 'resources');
    fs.mkdirSync(resDir, { recursive: true });
    const agPaths = {
      installDir: tmpDir,
      resourcesDir: resDir,
      asarPath: path.join(resDir, 'app.asar'),
      backupAsarPath: path.join(resDir, 'app.asar.pre-harness.backup'),
      zhBackupAsarPath: path.join(resDir, 'app.asar.backup'),
      deployScriptPath: path.join(resDir, 'harness-stats.js'),
      agExePath: path.join(tmpDir, 'Antigravity.exe'),
      lsExeV2Path: path.join(resDir, 'bin', 'language_server.exe'),
      lsExeV1Path: path.join(resDir, 'v1.exe')
    };

    const mockBuf = buildMockAsarBufferWithExtras({
      'package.json': JSON.stringify({ name: 'antigravity', version: '2.40.0' }),
      'dist/preload.js': '// preload\n',
      'dist/main.js': shebangStrict,
      'dist/utils.js': 'function loadOther() { return 1; }\n'
    });
    fs.writeFileSync(agPaths.asarPath, mockBuf);

    const res = injectHarnessIntoAsar('// ext', agPaths, {
      skipJunctionSync: true,
      skipStateSync: true,
      skipAuditLog: true
    });
    assert.equal(res.asarModified, true);
    assert.equal(res.mainAnchorFallback, true);
    assert.equal(res.utilsAnchorMatched, false);
    assert.ok(res.warnings.some((w) => w.includes('dist/main.js')));
    assert.ok(res.warnings.some((w) => w.includes('dist/utils.js')));

    // 验证 healer.js 即使向 injectHarnessIntoAsar 传 skipAuditLog: true，也会显式将 warnings 写入守护日志
    const { executeHealOnce } = require('../scripts/daemon/healer');
    const healLogs = [];
    const healRes = await executeHealOnce({
      allowLiveHotInject: false,
      allowAutoRelaunch: false,
      syncHooks: true,
      _deps: {
        ofs: fs,
        getAgPaths: () => agPaths,
        ensureProgramDirectoryJunction: () => ({ status: 'unconfigured', target: null }),
        inspectLiveAntigravityState: () => ({ supported: true, installerRunning: false, mainRunning: false }),
        resolvePersistedExtSource: () => '// ext',
        inspectAsarFile: (p) => inspectAsarFile(p),
        healChinesePatchIfInstalled: () => ({ installed: false, healed: false }),
        injectHarnessIntoAsar: (src, p, o) => injectHarnessIntoAsar(src, p, { ...o, skipStateSync: true }),
        syncZhPatchStateIfPresent: () => {},
        recordPatchedState: () => {},
        recordGuardianState: () => {},
        clearVerifiedCdpState: () => {},
        appendLog: (m) => healLogs.push(m),
        EXT_VERSION: '1.7.0'
      }
    });
    assert.equal(healRes.ok, true);
    assert.ok(
      healLogs.some((line) => line.includes('[注入告警]') && line.includes('dist/utils.js')),
      'healer.js 必须将 dist/utils.js 锚点未命中告警写入守护日志，不得吞掉'
    );

    const patchedInfo = inspectAsarFile(agPaths.asarPath);
    assert.equal(patchedInfo.hasHarnessMain, true);
    assert.equal(patchedInfo.hasHarnessUtils, false);
    const parsed = parseAsarBuffer(fs.readFileSync(agPaths.asarPath));
    const mainText = fs
      .readFileSync(agPaths.asarPath)
      .subarray(
        parsed.dataOffset + Number(parsed.header.files.dist.files['main.js'].offset),
        parsed.dataOffset +
          Number(parsed.header.files.dist.files['main.js'].offset) +
          Number(parsed.header.files.dist.files['main.js'].size)
      )
      .toString('utf8');
    assert.ok(mainText.startsWith("#!/usr/bin/env node\n/* header */\n'use strict';\n"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. 前端空闲零轮询、DOMContentLoaded 前卸载防复活、fetch 身份校验与非字符串 body 容错
// ---------------------------------------------------------------------------
test('bootstrap：空闲稳态自动完全停表、DOMContentLoaded 前热卸载不复活、fetch 校验身份且兼容非字符串 body', async () => {
  const origMO = globalThis.MutationObserver;
  let observeCalls = 0;
  globalThis.MutationObserver = class MockMO {
    observe() {
      observeCalls++;
    }
    disconnect() {}
    takeRecords() {
      return [];
    }
  };

  try {
    // 4a. DOMContentLoaded 之前热卸载，后续 DOMContentLoaded 触发不得复活
    const { window, document } = createMockEnvironment('http://localhost:8908/');
    document.readyState = 'loading';
    const baseFetch = async () => ({ ok: true, json: async () => ({}) });
    window.fetch = baseFetch;

    const { appState } = require('../src/frontend/core/state');
    appState.isDisposed = false;
    appState.originalFetch = baseFetch;
    appState.sessionCaches.clear();
    appState.visibleCascadeIds.clear();
    appState.activePanes = [];

    const { bootstrap, extractSafeFetchBodyText } = require('../src/frontend/bootstrap');
    bootstrap();
    assert.equal(observeCalls, 0, 'loading 阶段尚未启动观察器');

    // 模拟第三方在我们的 wrapper 之外再包一层 window.fetch
    const ourWrapper = window.fetch;
    assert.notEqual(ourWrapper, baseFetch);
    const thirdPartyFetch = function () {
      return ourWrapper.apply(this, arguments);
    };
    window.fetch = thirdPartyFetch;

    // 热卸载后，第三方 fetch wrapper 必须保留不被误覆盖
    window.__AGY_HARNESS_STATS_CLEANUP__();
    assert.equal(window.fetch, thirdPartyFetch, 'window.fetch 已被外部包装时卸载不得暴力覆盖');

    // 触发迟到的 DOMContentLoaded：不得复活
    const dclSet = document._listeners.get('DOMContentLoaded');
    if (dclSet) {
      for (const fn of [...dclSet]) fn({});
    }
    assert.equal(observeCalls, 0, '热卸载后迟到的 DOMContentLoaded 严禁复活启动');

    // 4b. 正常空闲页：零轮询停表；标准卸载时精准还原 window.fetch；非字符串 body 安全处理
    const env2 = createMockEnvironment('http://localhost:8908/');
    env2.document.readyState = 'complete';
    const seenBodies = [];
    const origFetch2 = async (_url, init) => {
      seenBodies.push(init?.body);
      return { ok: true, json: async () => ({ steps: [], generatorMetadata: [] }) };
    };
    env2.window.fetch = origFetch2;
    appState.isDisposed = false;
    appState.originalFetch = origFetch2;
    appState.visibleCascadeIds.clear();
    appState.activePanes = [];

    bootstrap();
    assert.equal(
      env2.window.__AGY_HARNESS_STATS__.isPollingActive(),
      false,
      '空闲无可见对话分屏时应保持零轮询停表状态'
    );

    // 测试非字符串 body (Uint8Array / ArrayBuffer / URLSearchParams / FormData-like 对象) 不抛错且能识别 cascadeId
    const enc = new TextEncoder().encode(JSON.stringify({ cascadeId: UUID_1 }));
    assert.equal(extractSafeFetchBodyText(enc).includes(UUID_1), true);
    assert.equal(extractSafeFetchBodyText(enc.buffer).includes(UUID_1), true);
    assert.equal(extractSafeFetchBodyText(new URLSearchParams({ cascadeId: UUID_1 })).includes(UUID_1), true);
    assert.equal(extractSafeFetchBodyText({ rawObj: true }), '');

    await env2.window.fetch('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage', {
      method: 'POST',
      body: enc
    });
    await env2.window.fetch('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage', {
      method: 'POST',
      body: { notAString: 123 }
    });
    assert.equal(seenBodies.length, 2);
    assert.equal(
      env2.window.__AGY_HARNESS_STATS__.isPollingActive(),
      true,
      '收到发消息事件后应唤醒短周期活跃轮询'
    );

    // 稳态会话在离开 4.5s 尾窗且无未完成步/无生成态时，一次轮询 tick 后自动彻底停表
    const paneRoot = env2.document.createElement('div');
    const inputBox = env2.document.createElement('div');
    inputBox.setAttribute('data-testid', 'agent-input-box');
    paneRoot.appendChild(inputBox);
    env2.document.body.appendChild(paneRoot);
    appState.activePanes = [
      {
        paneKey: 'pane-idle',
        paneKind: 'conversation',
        rootEl: paneRoot,
        inputBoxEl: inputBox,
        cascadeId: UUID_1,
        isGenerating: false
      }
    ];
    appState.visibleCascadeIds = new Set([UUID_1]);
    appState.sessionCaches.set(UUID_1, {
      cascadeId: UUID_1,
      steps: [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE' }],
      generatorMetadata: [],
      computed: { stepsCount: 1, totalTokens: 100 },
      evictedRaw: false,
      lastFetchAt: Date.now() - 10000,
      lastChangedAt: Date.now() - 10000
    });
    await new Promise((r) => setTimeout(r, 720));
    assert.equal(
      env2.window.__AGY_HARNESS_STATS__.isPollingActive(),
      false,
      '稳态空闲会话经过一次核验 tick 后必须自动彻底停表（零后台轮询）'
    );

    // 身份匹配时卸载应精准还原 originalFetch
    env2.window.__AGY_HARNESS_STATS_CLEANUP__();
    assert.equal(env2.window.fetch, origFetch2);
  } finally {
    if (origMO === undefined) delete globalThis.MutationObserver;
    else globalThis.MutationObserver = origMO;
  }
});

// ---------------------------------------------------------------------------
// 5. 配额空闲退避至 5 分钟且传 forceRefresh: false
// ---------------------------------------------------------------------------
test('quota-sync：空闲退避 5 分钟且非强制轮询，仅消耗 stale 或显式刷新才传 forceRefresh: true', async () => {
  createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');
  const {
    QUOTA_ACTIVE_INTERVAL_MS,
    QUOTA_IDLE_INTERVAL_MS,
    getNextQuotaPeriodicDelayMs,
    refreshQuotaOnVisibleIfNeeded,
    markOfficialQuotaStale,
    disposeQuotaSyncService
  } = require('../src/frontend/services/quota-sync');

  const recordedForceFlags = [];
  appState.isDisposed = false;
  appState.activePanes = [];
  appState.globalQuotaCache = {
    data: { groups: [], fetchedAt: Date.now() - 60000 },
    fetchedAt: Date.now() - 60000,
    stale: false,
    fetchingPromise: null,
    error: ''
  };
  appState.originalFetch = async (url, init) => {
    if (String(url).endsWith('/RetrieveUserQuotaSummary')) {
      const body = JSON.parse(init?.body || '{}');
      recordedForceFlags.push(Boolean(body.forceRefresh));
      return { ok: true, json: async () => ({ groups: [] }) };
    }
    return { ok: true, json: async () => ({}) };
  };

  disposeQuotaSyncService();

  // 空闲启动（默认状态与超过 15s 的本地共享缓存）：立即进入 5 分钟退避且 boot/前台恢复均传 forceRefresh: false
  const { initQuotaSyncService } = require('../src/frontend/services/quota-sync');
  appState.globalQuotaCache = {
    data: null,
    fetchedAt: 0,
    stale: false,
    fetchingPromise: null,
    error: ''
  };
  localStorage.setItem(
    'agy_hs_shared_quota_v1',
    JSON.stringify({ groups: [], fetchedAt: Date.now() - 60000 })
  );
  initQuotaSyncService();
  assert.equal(
    getNextQuotaPeriodicDelayMs(),
    QUOTA_IDLE_INTERVAL_MS,
    '空闲启动即使共享快照已超 15s 也不得误标消费 stale，应立即退避至 5 分钟'
  );
  await new Promise((r) => setTimeout(r, 160));
  disposeQuotaSyncService();
  assert.deepEqual(recordedForceFlags, [false], '启动时自动补拉必须传 forceRefresh: false');

  // 前台恢复但非 stale：传 forceRefresh: false
  appState.globalQuotaCache.fetchedAt = Date.now() - 60000;
  appState.globalQuotaCache.stale = false;
  refreshQuotaOnVisibleIfNeeded();
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(recordedForceFlags, [false, false]);

  // 模拟发消息产生消耗 -> 切回 30s 活跃周期并传 forceRefresh: true
  markOfficialQuotaStale();
  assert.equal(getNextQuotaPeriodicDelayMs(), QUOTA_ACTIVE_INTERVAL_MS);
  await new Promise((r) => setTimeout(r, 560));
  disposeQuotaSyncService();
  assert.deepEqual(recordedForceFlags, [false, false, true]);
});

// ---------------------------------------------------------------------------
// 6. sync-scheduler：切回前台仅唤醒仍可见/活跃会话，不唤醒已离开的旧会话
// ---------------------------------------------------------------------------
test('sync-scheduler：切回前台时仅唤醒当前可见会话集合中的 deferredHiddenIds，丢弃已离开旧会话', async () => {
  const { document } = createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');
  const {
    triggerSync,
    flushDeferredSyncOnVisible,
    disposeSyncScheduler
  } = require('../src/frontend/services/sync-scheduler');

  const requestedIds = new Set();
  appState.isDisposed = false;
  appState.activeCascadeId = UUID_1;
  appState.visibleCascadeIds = new Set([UUID_1, UUID_2]);
  appState.originalFetch = async (_url, init) => {
    const body = JSON.parse(init?.body || '{}');
    if (body.cascadeId) requestedIds.add(body.cascadeId);
    return { ok: true, json: async () => ({ steps: [], generatorMetadata: [] }) };
  };

  document.visibilityState = 'hidden';
  triggerSync(UUID_1, 10);
  triggerSync(UUID_2, 10);
  triggerSync(UUID_3, 10);

  // 切回前台前：用户已离开 UUID_2 和 UUID_3，当前仅保留 UUID_1 可见
  appState.visibleCascadeIds = new Set([UUID_1]);
  appState.activeCascadeId = UUID_1;
  document.visibilityState = 'visible';
  flushDeferredSyncOnVisible();

  await new Promise((r) => setTimeout(r, 150));
  disposeSyncScheduler();

  assert.equal(requestedIds.has(UUID_1), true, '当前仍可见会话应被唤醒');
  assert.equal(requestedIds.has(UUID_2), false, '已离开的旧会话 UUID_2 不得被唤醒');
  assert.equal(requestedIds.has(UUID_3), false, '已离开的旧会话 UUID_3 不得被唤醒');
});

// ---------------------------------------------------------------------------
// 7. cascade-sync：分支/回退变短正确截断旧尾部、统一 prevBaseline.calls 口径、对齐 GM 40 页上限
// ---------------------------------------------------------------------------
test('cascade-sync：会话分支回退变短时重拉截断尾部、prevBaseline.calls 对齐 validCallCount 且 GM 支持 25 页分页', async () => {
  createMockEnvironment('http://localhost:8908/');
  const { appState, runtimeHooks } = require('../src/frontend/core/state');
  const { syncCascadeData } = require('../src/frontend/services/cascade-sync');

  appState.isDisposed = false;
  appState.sessionCaches.clear();

  let serverSteps = Array.from({ length: 12 }, (_, i) => ({
    type: i === 0 ? 'CORTEX_STEP_TYPE_USER_INPUT' : 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata:
      i === 5
        ? {
            // 仅在 4.3b 计入的非 checkpoint modelUsage：使 validCallCount 与 requestSteps.length 不同
            modelUsage: { messageId: 'extra-43b', inputTokens: '100', outputTokens: '50' }
          }
        : {}
  }));
  let serverGms = Array.from({ length: 4 }, (_, i) => ({
    stepIndices: [i + 1],
    chatModel: {
      responseModel: 'gemini-4-neon',
      usage: { messageId: `gm-${i}`, inputTokens: '500', cacheReadTokens: '0', outputTokens: '100' }
    }
  }));

  const recordedSnapshots = [];
  runtimeHooks.onLiveAccountTokenDelta = (_cid, snap) => recordedSnapshots.push(snap);
  runtimeHooks.onQuotaStale = () => {};

  appState.originalFetch = async (url, init) => {
    const body = JSON.parse(init?.body || '{}');
    if (String(url).endsWith('/GetCascadeTrajectorySteps')) {
      return { ok: true, json: async () => ({ steps: serverSteps.slice(body.stepOffset || 0) }) };
    }
    if (String(url).endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
      return {
        ok: true,
        json: async () => ({ generatorMetadata: serverGms.slice(body.generatorMetadataOffset || 0) })
      };
    }
    return { ok: true, json: async () => ({}) };
  };

  // 第一次同步：12 步 + 4 GM + 1 个 4.3b 步 -> validCallCount = 5, requestSteps.length = 4
  const c1 = await syncCascadeData(UUID_1, true);
  assert.equal(c1.stepsCount, 12);
  assert.equal(c1.validCallCount, 5);
  assert.equal(c1.requestSteps.length, 4);

  // 追加一步触发增量，验证 prevBaseline.calls 与 validCallCount 口径严格一致 (均为 5，而非 requestSteps.length=4)
  serverGms.push({
    stepIndices: [12],
    chatModel: {
      responseModel: 'gemini-4-neon',
      usage: { messageId: 'gm-4', inputTokens: '500', cacheReadTokens: '0', outputTokens: '100' }
    }
  });
  serverSteps.push({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {}
  });
  await syncCascadeData(UUID_1, false);
  const lastSnap = recordedSnapshots[recordedSnapshots.length - 1];
  assert.equal(lastSnap.prevBaseline.calls, 5, 'prevBaseline.calls 必须采用 validCallCount 口径');
  assert.equal(lastSnap.calls, 6);

  // 会话分支/回退变短至 3 步 + 1 GM（远短于 stepStart=7 与 gmStart=3）
  serverSteps = serverSteps.slice(0, 3);
  serverGms = serverGms.slice(0, 1);
  const cRevert = await syncCascadeData(UUID_1, false);
  const cacheEntry = appState.sessionCaches.get(UUID_1);
  assert.equal(cacheEntry.steps.length, 3, '回退变短后应彻底截断旧尾部步骤');
  assert.equal(cacheEntry.generatorMetadata.length, 1, '回退变短后应彻底截断旧尾部 GM');
  assert.equal(cRevert.stepsCount, 3);

  // 空/null 响应在 stepStart === 0 / gmStart === 0 时严禁误清空已有缓存
  appState.originalFetch = async () => ({ ok: true, json: async () => null });
  await syncCascadeData(UUID_1, false);
  assert.equal(appState.sessionCaches.get(UUID_1).steps.length, 3, 'null RPC 响应不得误清空已有 steps');
  assert.equal(appState.sessionCaches.get(UUID_1).generatorMetadata.length, 1, 'null RPC 响应不得误清空已有 GM');

  // 验证 GM 分页上限已对齐至 40 页（25 页 * 50 条 = 1250 条可完整拉齐，旧上限 21 页会截断在 1050）
  const bigGms = Array.from({ length: 1250 }, (_, i) => ({
    stepIndices: [0],
    chatModel: {
      responseModel: 'gemini-4-neon',
      usage: { messageId: `big-${i}`, inputTokens: '10', outputTokens: '5' }
    }
  }));
  appState.originalFetch = async (url, init) => {
    const body = JSON.parse(init?.body || '{}');
    if (String(url).endsWith('/GetCascadeTrajectorySteps')) {
      return { ok: true, json: async () => ({ steps: [{ type: 'CORTEX_STEP_TYPE_USER_INPUT' }] }) };
    }
    const off = body.generatorMetadataOffset || 0;
    return { ok: true, json: async () => ({ generatorMetadata: bigGms.slice(off, off + 50) }) };
  };
  await syncCascadeData(UUID_2, true);
  assert.equal(
    appState.sessionCaches.get(UUID_2).generatorMetadata.length,
    1250,
    'GM 分页上限对齐 40 页后应完整拉取 1250 条记录'
  );
  runtimeHooks.onLiveAccountTokenDelta = null;
});

// ---------------------------------------------------------------------------
// 8. 增量 computeTrajectoryStats 前缀快照缓存与全量计算 100% 一致性
// ---------------------------------------------------------------------------
test('trajectory-stats：前缀增量快照缓存命中且推进 rebase，所有场景与全量计算结果 100% 一致', () => {
  createMockEnvironment('http://localhost:8908/');
  const {
    computeTrajectoryStats,
    getTrajectoryPrefixCacheStats,
    clearTrajectoryPrefixCache
  } = require('../src/frontend/engines/trajectory-stats');

  clearTrajectoryPrefixCache();

  const steps = [];
  const gmList = [];
  let baseTs = Date.parse('2026-12-20T10:00:00Z');

  function appendTurnBatch(turnNo, extraSteps = 8, withCompact = false) {
    const execId = `exec-t${turnNo}`;
    const startIdx = steps.length;
    steps.push({
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      userInput: { items: [{ text: `question ${turnNo}` }] },
      metadata: { executionId: execId, createdAt: new Date(baseTs).toISOString() }
    });
    baseTs += 1000;

    for (let k = 0; k < extraSteps; k++) {
      const sIdx = steps.length;
      if (k % 3 === 1) {
        steps.push({
          type: 'CORTEX_STEP_TYPE_TOOL',
          status: k % 6 === 1 ? 'CORTEX_STEP_STATUS_ERROR' : 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            executionId: execId,
            toolCall: { name: k % 2 === 0 ? 'read_file' : 'run_command' },
            startedAt: new Date(baseTs).toISOString(),
            completedAt: new Date(baseTs + 2500).toISOString()
          }
        });
        baseTs += 1200; // 故意制造重叠并发工具区间
      } else {
        steps.push({
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: {
            executionId: execId,
            completedAt: new Date(baseTs + 1500).toISOString()
          }
        });
        gmList.push({
          executionId: execId,
          stepIndices: [sIdx],
          chatModel: {
            responseModel: turnNo % 2 === 0 ? 'claude-sonnet-4-5' : 'gemini-4-neon',
            model: turnNo % 2 === 0 ? 'MODEL_CLAUDE_SONNET' : 'MODEL_GEMINI_4',
            timeToFirstToken: `${(0.6 + (k % 4) * 0.3).toFixed(1)}s`,
            streamingDuration: `${(1.2 + (k % 3) * 0.5).toFixed(1)}s`,
            usage: {
              messageId: `m-${turnNo}-${k}`,
              inputTokens: String(1200 + turnNo * 100),
              cacheReadTokens: String(8000 + sIdx * 50),
              cacheCreationInputTokens: '300',
              outputTokens: String(320 + k * 20),
              thinkingOutputTokens: String(80 + k * 5),
              apiProvider:
                turnNo % 2 === 0 ? 'API_PROVIDER_ANTHROPIC' : 'API_PROVIDER_GOOGLE_GEMINI'
            },
            chatStartMetadata: {
              contextWindowMetadata: {
                estimatedTokensUsed: 15000 + sIdx * 600,
                maxContextTokens: 256000,
                tokenBreakdown: {
                  children: [
                    { type: 'TOKEN_TYPE_SYSTEM_PROMPT', numTokens: 10000 },
                    { type: 'TOKEN_TYPE_TOOLS', numTokens: 3000 },
                    { type: 'TOKEN_TYPE_CHAT_MESSAGES', numTokens: 2000 + sIdx * 600 }
                  ]
                }
              }
            }
          }
        });
        baseTs += 2000;
      }
    }

    // 穿插一次 0-token 失败重试
    gmList.push({
      executionId: execId,
      stepIndices: [steps.length - 1],
      chatModel: {
        responseModel: 'gemini-4-neon',
        timeToFirstToken: '3.0s',
        streamingDuration: '0.0s',
        usage: { inputTokens: '0', outputTokens: '0' }
      }
    });

    if (withCompact) {
      steps.push({
        type: 'CORTEX_STEP_TYPE_CHECKPOINT',
        status: 'CORTEX_STEP_STATUS_DONE',
        checkpoint: { sessionSummary: 'summary '.repeat(200) },
        metadata: {
          executionId: execId,
          startedAt: new Date(baseTs).toISOString(),
          completedAt: new Date(baseTs + 1500).toISOString(),
          modelUsage: {
            messageId: `cp-${turnNo}`,
            inputTokens: '2000',
            cacheReadTokens: '0',
            outputTokens: '900'
          }
        }
      });
      baseTs += 2000;
    }

    return startIdx;
  }

  // 1. 构造 24 步（触发首次建立前缀快照）
  appendTurnBatch(1, 10, false);
  appendTurnBatch(2, 12, true);
  assert.deepEqual(
    computeTrajectoryStats(steps, gmList),
    computeTrajectoryStats(steps, gmList, { disablePrefixCache: true })
  );

  // 2. 持续追加尾部步骤（模拟流式生成期间逐帧递增），验证每次命中缓存且与全量 100% 一致
  for (let round = 3; round <= 7; round++) {
    appendTurnBatch(round, 7, round === 5);
    const inc = computeTrajectoryStats(steps, gmList);
    const full = computeTrajectoryStats(steps, gmList, { disablePrefixCache: true });
    assert.deepEqual(inc, full, `第 ${round} 轮增量结果必须与全量计算逐字段一致`);
  }

  const cacheStats = getTrajectoryPrefixCacheStats();
  assert.ok(cacheStats.hits >= 4, `应命中前缀快照缓存至少 4 次，实际 ${cacheStats.hits}`);
  assert.ok(cacheStats.rebases >= 1, `长会话增长过程中应触发前缀推进 rebase，实际 ${cacheStats.rebases}`);

  // 3. 对抗场景：分支回退截断变短
  steps.splice(14);
  gmList.splice(6);
  assert.deepEqual(
    computeTrajectoryStats(steps, gmList),
    computeTrajectoryStats(steps, gmList, { disablePrefixCache: true }),
    '分支回退变短后增量引擎必须安全回退并与全量结果一致'
  );

  // 4. 对抗场景：尾部 GM 突然补全前缀中未解析枚举的真实 responseModel
  clearTrajectoryPrefixCache();
  const enumSteps = Array.from({ length: 22 }, (_, i) => ({
    type: i === 0 ? 'CORTEX_STEP_TYPE_USER_INPUT' : 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { executionId: 'e-enum' }
  }));
  const enumGms = Array.from({ length: 6 }, (_, i) => ({
    executionId: 'e-enum',
    stepIndices: [i + 1],
    chatModel: {
      model: 'MODEL_PLACEHOLDER_M99',
      usage: { messageId: `em-${i}`, inputTokens: '400', outputTokens: '100' }
    }
  }));
  computeTrajectoryStats(enumSteps, enumGms); // 冻结前缀（含未解析枚举 MODEL_PLACEHOLDER_M99）
  enumSteps.push({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { executionId: 'e-enum' }
  });
  enumGms.push({
    executionId: 'e-enum',
    stepIndices: [22],
    chatModel: {
      model: 'MODEL_PLACEHOLDER_M99',
      responseModel: 'gemini-5-ultra',
      usage: { messageId: 'em-resolve', inputTokens: '400', outputTokens: '100' }
    }
  });
  assert.deepEqual(
    computeTrajectoryStats(enumSteps, enumGms),
    computeTrajectoryStats(enumSteps, enumGms, { disablePrefixCache: true }),
    '尾部补全前缀未知枚举型号时必须自动失效重算并与全量 100% 一致'
  );

  // 5. 对抗场景：乱序尾部 GM 回指前缀 stepIdx，必须自动失效回退全量并与全量 100% 一致
  enumGms.push({
    executionId: 'e-enum',
    stepIndices: [2],
    chatModel: {
      responseModel: 'gemini-5-ultra',
      usage: { messageId: 'em-out-of-order', inputTokens: '900', outputTokens: '250' }
    }
  });
  assert.deepEqual(
    computeTrajectoryStats(enumSteps, enumGms),
    computeTrajectoryStats(enumSteps, enumGms, { disablePrefixCache: true }),
    '乱序尾部 GM 回指前缀步骤时必须自动失效重算并与全量 100% 一致'
  );

  // 6. 对抗场景：尾部新 GM 变更已在前缀映射过的枚举版本/思考等级，以及反向防覆盖（前缀确立后尾部新版本不得反向改写）
  clearTrajectoryPrefixCache();
  const enumOverwriteSteps = Array.from({ length: 22 }, (_, i) => ({
    type: i === 0 ? 'CORTEX_STEP_TYPE_USER_INPUT' : 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { executionId: 'e-ov' }
  }));
  const enumOverwriteGms = [
    { executionId: 'e-ov', stepIndices: [1], chatModel: { model: 'MODEL_A', usage: { messageId: 'ov-1', inputTokens: '100', outputTokens: '50' } } },
    { executionId: 'e-ov', stepIndices: [2], chatModel: { model: 'MODEL_A', responseModel: 'gemini-3-pro', thinkingLevel: 'Low', usage: { messageId: 'ov-2', inputTokens: '100', outputTokens: '50' } } },
    { executionId: 'e-ov', stepIndices: [3], chatModel: { model: 'MODEL_A', responseModel: 'gemini-3-pro', thinkingLevel: 'Low', usage: { messageId: 'ov-3', inputTokens: '100', outputTokens: '50' } } },
    { executionId: 'e-ov', stepIndices: [18], chatModel: { model: 'MODEL_A', responseModel: 'gemini-3-pro', thinkingLevel: 'Low', usage: { messageId: 'ov-4', inputTokens: '100', outputTokens: '50' } } },
    { executionId: 'e-ov', stepIndices: [19], chatModel: { model: 'MODEL_A', responseModel: 'gemini-3-pro', thinkingLevel: 'Low', usage: { messageId: 'ov-5', inputTokens: '100', outputTokens: '50' } } }
  ];
  computeTrajectoryStats(enumOverwriteSteps, enumOverwriteGms);
  enumOverwriteSteps.push({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', metadata: { executionId: 'e-ov' } });
  enumOverwriteGms.push({
    executionId: 'e-ov',
    stepIndices: [22],
    chatModel: { model: 'MODEL_A', responseModel: 'gemini-3-pro-v2', thinkingLevel: 'High', usage: { messageId: 'ov-6', inputTokens: '100', outputTokens: '50' } }
  });
  assert.deepEqual(
    computeTrajectoryStats(enumOverwriteSteps, enumOverwriteGms),
    computeTrajectoryStats(enumOverwriteSteps, enumOverwriteGms, { disablePrefixCache: true }),
    '尾部覆写已映射枚举的型号或思考等级时必须与全量 100% 一致'
  );

  // 7. 对抗场景：stepIndices 含负值 [-1] 及尾部步骤补全前缀轮次 executionId
  clearTrajectoryPrefixCache();
  const negSteps = Array.from({ length: 22 }, (_, i) => ({
    type: i === 0 || i === 10 ? 'CORTEX_STEP_TYPE_USER_INPUT' : 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: i === 0 ? { executionId: 'e0' } : i === 18 ? { executionId: 'e1-late' } : {}
  }));
  const negGms = [
    { stepIndices: [-1], chatModel: { responseModel: 'gemini-4', usage: { messageId: 'n1', inputTokens: '100', outputTokens: '50' } } },
    { executionId: 'e1-late', stepIndices: [2], chatModel: { responseModel: 'gemini-4', usage: { messageId: 'n2', inputTokens: '100', outputTokens: '50' } } },
    { executionId: 'e1-late', stepIndices: [19], chatModel: { responseModel: 'gemini-4', usage: { messageId: 'n3', inputTokens: '100', outputTokens: '50' } } },
    { executionId: 'e1-late', stepIndices: [20], chatModel: { responseModel: 'gemini-4', usage: { messageId: 'n4', inputTokens: '100', outputTokens: '50' } } }
  ];
  assert.deepEqual(
    computeTrajectoryStats(negSteps, negGms),
    computeTrajectoryStats(negSteps, negGms, { disablePrefixCache: true }),
    '负 stepIndices 与尾部补全 executionId 场景下增量与全量必须 100% 一致'
  );
});

// ---------------------------------------------------------------------------
// 9. aggregator：上期环比递归复用 liveOverrides，不重复重建活跃会话 15 分钟桶
// ---------------------------------------------------------------------------
test('aggregator：includePreviousPeriod=true 时仅构建 1 次 liveOverrides 并复用于上期环比计算', () => {
  createMockEnvironment('http://localhost:8908/');
  const { QUARTER_HOUR_MS } = require('../src/frontend/core/constants');
  const { appState } = require('../src/frontend/core/state');
  const { aggregateGlobalStatsForRange } = require('../src/frontend/engines/global-usage/aggregator');

  const baseMs = Math.floor(Date.parse('2026-12-20T12:00:00Z') / QUARTER_HOUR_MS) * QUARTER_HOUR_MS;
  let stepsReadCount = 0;
  const rawSteps = [
    { metadata: { completedAt: new Date(baseMs - 120_000).toISOString() } },
    { metadata: { completedAt: new Date(baseMs + 120_000).toISOString() } }
  ];
  const liveCacheEntry = {
    cascadeId: UUID_1,
    evictedRaw: false,
    lastFetchAt: baseMs + 180_000,
    get steps() {
      stepsReadCount++;
      return rawSteps;
    },
    generatorMetadata: [
      {
        stepIndices: [0],
        chatModel: {
          responseModel: 'gemini-4-neon',
          usage: { inputTokens: '1000', cacheReadTokens: '1000', outputTokens: '200' }
        }
      },
      {
        stepIndices: [1],
        chatModel: {
          responseModel: 'gemini-4-neon',
          usage: { inputTokens: '2000', cacheReadTokens: '2000', outputTokens: '400' }
        }
      }
    ]
  };

  appState.sessionCaches.clear();
  appState.sessionCaches.set(UUID_1, liveCacheEntry);
  appState.visibleCascadeIds = new Set([UUID_1]);
  appState.activeCascadeId = UUID_1;
  appState.globalIndexCache = { v: 3, convs: {} };

  const stats = aggregateGlobalStatsForRange(baseMs, baseMs + QUARTER_HOUR_MS, {
    includePreviousPeriod: true
  });

  // buildLiveOverrideEntry 仅执行 1 次（每次 buildLiveOverrideEntry 中读取一次 liveCache.steps）
  assert.equal(stepsReadCount, 1, '上期环比递归调用必须复用单次 liveOverrides，严禁重复构建 15 分钟桶');
  assert.equal(stats.totalTokens, 4400);
  assert.equal(stats.previousPeriod.totalTokens, 2200);
});

// ---------------------------------------------------------------------------
// 10. CSS color-scheme 主题同步、无裸 outline: none、Popover Escape 与原生滚轮保留
// ---------------------------------------------------------------------------
test('主题同步与 Popover a11y：检测宿主背景明暗同步 color-scheme、Escape 关闭并还原焦点、不强劫持原生 wheel', () => {
  const { window, document } = createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');
  const {
    parseCssColorLuminance,
    detectHostColorScheme,
    syncAllInjectedRootColorSchemes
  } = require('../src/frontend/ui/theme-sync');
  const {
    ensurePopover,
    showPopover,
    hidePopoverImmediate,
    disposePopoverState
  } = require('../src/frontend/ui/popover/controller');

  // 10a. 颜色亮度解析与宿主明暗探测
  assert.ok(parseCssColorLuminance('rgb(13, 17, 23)') < 0.2);
  assert.ok(parseCssColorLuminance('#ffffff') > 0.95);
  assert.equal(parseCssColorLuminance('rgba(0, 0, 0, 0)'), null);
  assert.equal(parseCssColorLuminance('rgba(0, 0, 0, 0.05)'), null, '近透明蒙层不应误判为不透明深色');
  assert.ok(parseCssColorLuminance('222.2 84% 4.9%') < 0.1);
  assert.ok(parseCssColorLuminance('oklch(0.95 0.01 240)') > 0.9);
  assert.ok(parseCssColorLuminance('color(srgb 0.96 0.97 0.98)') > 0.9);
  assert.equal(parseCssColorLuminance('white'), 1);

  // Tailwind dark:bg-zinc-900 / font-light 工具类不得误判主题（按完整类名 token 匹配）
  document.documentElement.className = 'bg-white text-black dark:bg-zinc-900 font-light';
  window.matchMedia = (q) => ({ matches: q.includes('light') });
  globalThis.getComputedStyle = () => ({
    backgroundColor: 'rgba(0, 0, 0, 0)',
    colorScheme: 'normal',
    getPropertyValue: () => ''
  });
  assert.equal(
    detectHostColorScheme(),
    'light',
    'Tailwind dark:bg-zinc-900 响应式前缀类在浅色页下严禁误判为 dark'
  );
  document.documentElement.className = '';
  delete window.matchMedia;

  // 宿主未设 color-scheme 但实际深色背景时应精确识别为 dark
  globalThis.getComputedStyle = () => ({
    backgroundColor: 'rgb(13, 17, 23)',
    colorScheme: 'normal',
    getPropertyValue: () => ''
  });
  assert.equal(detectHostColorScheme(), 'dark');

  // 宿主切换为浅色背景时应识别为 light
  globalThis.getComputedStyle = () => ({
    backgroundColor: '#f8fafc',
    colorScheme: 'normal',
    getPropertyValue: () => ''
  });
  assert.equal(detectHostColorScheme(), 'light');

  // 10b. Popover 打开时同步 color-scheme、不强劫持 wheel、Escape 关闭并还原焦点
  appState.isDisposed = false;
  const anchor = attachFocusTracking(document, document.createElement('button'));
  anchor.dataset.hsKey = 'token';
  document.body.appendChild(anchor);
  anchor.focus();

  const pop = ensurePopover();
  showPopover(anchor, '<div class="agy-hs-scroll-list">items</div>', 'token');
  assert.equal(pop.style.display, 'block');
  assert.equal(pop.getAttribute('data-agy-hs-theme'), 'light');
  assert.equal(pop.style.colorScheme, 'light');

  // 模拟在 Popover 内的滚轮事件：严禁 preventDefault()，保留触控板原生惯性滚动
  const scrollList = document.createElement('div');
  scrollList.className = 'agy-hs-scroll-list';
  scrollList.scrollTop = 0;
  pop.appendChild(scrollList);
  let wheelPrevented = false;
  pop.dispatchEvent({
    type: 'wheel',
    target: scrollList,
    deltaY: 120,
    deltaMode: 0,
    preventDefault: () => {
      wheelPrevented = true;
    },
    stopPropagation: () => {}
  });
  assert.equal(wheelPrevented, false, 'Popover 严禁 preventDefault 劫持原生滚轮事件');
  assert.equal(scrollList.scrollTop, 0, '不得通过 JS 强行改写 scrollTop');
  assert.equal(scrollList._userScrolled, true, 'passive wheel 应标记用户手动滚动意图');

  // Escape 键关闭 Popover 并还原触发按钮焦点
  const innerBtn = attachFocusTracking(document, document.createElement('button'));
  pop.appendChild(innerBtn);
  innerBtn.focus();
  let escPrevented = false;
  for (const fn of [...(document._listeners.get('keydown') || [])]) {
    fn({
      key: 'Escape',
      preventDefault: () => {
        escPrevented = true;
      },
      stopPropagation: () => {}
    });
  }
  assert.equal(escPrevented, true);
  assert.equal(pop.style.display, 'none', '按 Escape 应立即关闭 Popover');
  assert.equal(document.activeElement, anchor, 'Escape 关闭 Popover 后应还原焦点到触发胶囊');

  // 10c. 切换回深色并同步所有扩展根节点
  globalThis.getComputedStyle = () => ({
    backgroundColor: 'rgb(18, 20, 26)',
    colorScheme: 'normal',
    getPropertyValue: () => ''
  });
  syncAllInjectedRootColorSchemes();
  assert.equal(pop.getAttribute('data-agy-hs-theme'), 'dark');
  assert.equal(pop.style.colorScheme, 'dark');

  hidePopoverImmediate();
  disposePopoverState();

  // 10d. 静态校验 CSS：0 处裸 outline: none、含 :focus-visible 与 overscroll-behavior: contain、单一 CSS_ORDER 数据源
  const stylesDir = path.join(__dirname, '..', 'src', 'frontend', 'styles');
  assert.deepEqual([...CSS_ORDER], [...cssOrderSource], 'CSS_ORDER 必须共用唯一数据源');
  for (const cssFile of CSS_ORDER) {
    const css = fs.readFileSync(path.join(stylesDir, cssFile), 'utf8');
    assert.equal(/outline\s*:\s*none/i.test(css), false, `${cssFile} 不得再包含裸 outline: none`);
  }
  const popoverCss = fs.readFileSync(path.join(stylesDir, 'popover.css'), 'utf8');
  assert.match(popoverCss, /overscroll-behavior\s*:\s*contain/);
  const baseCss = fs.readFileSync(path.join(stylesDir, 'base.css'), 'utf8');
  assert.match(baseCss, /:focus-visible/);
  assert.match(baseCss, /\[data-agy-hs-theme="dark"\]/);
});

// ---------------------------------------------------------------------------
// 11. 汇总模态窗初始焦点、Tab/Shift+Tab 焦点陷阱、关闭还原焦点与设置页就地更新
// ---------------------------------------------------------------------------
test('summary-modal：打开初始聚焦、Tab/Shift+Tab 焦点陷阱、关闭还原焦点、设置页就地更新不丢焦点与清缓存定时器纳管', () => {
  const { document } = createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');
  const { getSettings, resetSettings } = require('../src/frontend/core/settings-store');
  const {
    SUMMARY_MODAL_ID,
    openSummaryModal,
    closeSummaryModal,
    onSummaryKeyDown,
    syncSettingsViewInPlace,
    renderSummaryModalContent
  } = require('../src/frontend/ui/summary-modal/modal');
  const { disposeSummaryModalTimers } = require('../src/frontend/ui/summary-modal/state-and-sync');

  appState.isDisposed = false;
  appState.summaryState.open = false;
  resetSettings();

  // 触发按钮当前处于聚焦态
  const triggerBtn = attachFocusTracking(document, document.createElement('button'));
  triggerBtn.id = 'agy-hs-global-summary-btn';
  document.body.appendChild(triggerBtn);
  triggerBtn.focus();

  openSummaryModal('settings');
  const modal = document.getElementById(SUMMARY_MODAL_ID);
  attachFocusTracking(document, modal);
  assert.equal(appState.summaryState.open, true);
  assert.equal(modal.getAttribute('tabindex'), '-1');

  // 构造真实的交互子控件树（因为 mock-dom 不会解析 innerHTML 字符串为子元素）
  const wrap = document.createElement('div');
  wrap.className = 'agy-hs-settings-wrap';
  const closeBtn = attachFocusTracking(document, document.createElement('button'));
  closeBtn.setAttribute('data-hs-action', 'close');
  const swQuota = attachFocusTracking(document, document.createElement('button'));
  swQuota.setAttribute('role', 'switch');
  swQuota.setAttribute('data-hs-setting-toggle', 'showQuotaPill');
  swQuota.setAttribute('aria-checked', 'true');
  swQuota.className = 'agy-hs-switch on';
  const clearBtn = attachFocusTracking(document, document.createElement('button'));
  clearBtn.setAttribute('data-hs-action', 'clear-cache');
  const indexedCountEl = document.createElement('strong');
  indexedCountEl.setAttribute('data-hs-indexed-count', '1');
  indexedCountEl.textContent = '5';

  wrap.appendChild(swQuota);
  wrap.appendChild(indexedCountEl);
  wrap.appendChild(clearBtn);
  modal.appendChild(closeBtn);
  modal.appendChild(wrap);

  // 焦点陷阱：在最后一个控件按 Tab -> 跳回首个控件；在首个控件按 Shift+Tab -> 跳到最后一个控件
  clearBtn.focus();
  let tabPrevented = false;
  onSummaryKeyDown({
    key: 'Tab',
    shiftKey: false,
    preventDefault: () => {
      tabPrevented = true;
    },
    stopPropagation: () => {}
  });
  assert.equal(tabPrevented, true);
  assert.equal(document.activeElement, closeBtn, '末控件按 Tab 必须循环回到首控件');

  let shiftTabPrevented = false;
  onSummaryKeyDown({
    key: 'Tab',
    shiftKey: true,
    preventDefault: () => {
      shiftTabPrevented = true;
    },
    stopPropagation: () => {}
  });
  assert.equal(shiftTabPrevented, true);
  assert.equal(document.activeElement, clearBtn, '首控件按 Shift+Tab 必须循环回到末控件');

  // 设置页就地局部更新：聚焦开关并切换设置，严禁重建 modal.innerHTML 或丢失焦点
  swQuota.focus();
  const prevRawHtml = modal.innerHTML;
  modal.dispatchEvent({
    type: 'click',
    target: swQuota
  });
  assert.equal(getSettings().showQuotaPill, false);
  assert.equal(syncSettingsViewInPlace(), true);
  renderSummaryModalContent();
  assert.equal(modal.innerHTML, prevRawHtml, '设置页开关切换必须就地更新，不得整块重建 modal.innerHTML');
  assert.equal(swQuota.getAttribute('aria-checked'), 'false');
  assert.equal(swQuota.classList.contains('on'), false);
  assert.equal(document.activeElement, swQuota, '切换开关后必须完整保留当前按钮焦点');

  // 点击清缓存按钮：定时器纳入 summaryState.clearCacheTimer 管理，并在 dispose 时清理
  modal.dispatchEvent({
    type: 'click',
    target: clearBtn
  });
  assert.ok(appState.summaryState.clearCacheTimer, '清缓存恢复定时器必须纳管');
  assert.equal(clearBtn.disabled, true);
  assert.equal(indexedCountEl.textContent, '0');

  // 关闭模态窗后焦点还原给触发按钮
  closeSummaryModal();
  assert.equal(document.activeElement, triggerBtn, '关闭汇总模态窗后必须还原焦点至触发元素');

  disposeSummaryModalTimers();
  assert.equal(appState.summaryState.clearCacheTimer, null);
  assert.equal(appState.summaryState.closeTimer, null);
  resetSettings();
});

// ---------------------------------------------------------------------------
// 12. 门面拆分兼容性、统一日志轮转、脱敏正则、Markdown/HTML 转义与产物一致性校验
// ---------------------------------------------------------------------------
test('工程化加固：门面拆分 100% 兼容、统一日志轮转、跨平台脱敏正则、表格与单引号转义、产物一致性校验', () => {
  // 12a. process-and-junction 门面完整兼容所有子模块导出
  const expectedExports = [
    ...Object.keys(processInspector),
    ...Object.keys(junctionManager),
    ...Object.keys(relaunchPolicy)
  ].sort();
  assert.deepEqual(Object.keys(processAndJunction).sort(), expectedExports);
  for (const k of expectedExports) {
    assert.equal(typeof processAndJunction[k], 'function', `导出 ${k} 应为函数`);
  }

  // 12b. 统一 appendRotatingLog 轮转行为
  const tmpDir = makeTempDir('agy-hs-stage3-log-');
  try {
    const logPath = path.join(tmpDir, 'audit.log');
    fs.writeFileSync(logPath, `${'A'.repeat(200)}\n${'B'.repeat(200)}\n${'C'.repeat(200)}\n`, 'utf8');
    appendRotatingLog('final-entry', { logPath, maxBytes: 300, keepBytes: 250 });
    const after = fs.readFileSync(logPath, 'utf8');
    assert.ok(after.includes('final-entry'));
    assert.ok(after.length < 400, '超限日志应截断保留尾部完整行');
    assert.equal(after.startsWith('A'), false, '最旧头部行应已轮转裁剪');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 12c. release-packer 脱敏正则：覆盖 Windows / macOS / Linux 及空格与中文用户名，且自身无误报
  const mustMatch = [
    'C:\\Users\\alice\\Desktop\\a.txt',
    'C:\\Users\\john.doe\\AppData\\file.js',
    'D:/Users/John Doe/AppData/file.js',
    'C:\\Users\\张三\\project\\app.js',
    'const h = "C:\\\\Users\\\\alice"',
    'const p = "/Users/bob/Library/Application Support/app"',
    "const p = '/Users/李 四/Documents/test'",
    'const p = "/home/ubuntu"',
    'file:///Users/alice/foo.js',
    'file://localhost/Users/alice/foo.js',
    'const d = "/home/ubuntu/workspace/a.js"',
    'const d = "/home/王五/dev/b.js"',
    'file:///home/dev user/c.js'
  ];
  for (const sample of mustMatch) {
    assert.equal(hasHardcodedUserPath(sample), true, `应拦截敏感路径: ${sample}`);
  }

  const mustNotMatch = [
    'https://example.com/home/docs/guide',
    'C:\\Users\\<username>\\AppData',
    'C:\\Users\\%USERNAME%\\AppData',
    'C:/Users/...（保留盘符冒号，逐段 percent-encode 空格/',
    '/home/$USER/config',
    'Visit /home/page and click a/b'
  ];
  for (const safe of mustNotMatch) {
    assert.equal(hasHardcodedUserPath(safe), false, `不应误报安全文本: ${safe}`);
  }

  // 校验 scripts/ 与 src/ 源码目录整体通过脱敏审计（无误报且无个人路径残留）
  assert.doesNotThrow(() => {
    auditStageDirectory(path.join(__dirname, '..', 'scripts'));
    auditStageDirectory(path.join(__dirname, '..', 'src'));
  });

  // 12d. Markdown 表格单元格转义 `|` 与换行、escapeHtmlAttr 单引号转义
  const { escapeHtmlAttr } = require('../src/frontend/core/formatters');
  const {
    escapeMarkdownTableCell,
    buildSummaryMarkdownReport
  } = require('../src/frontend/ui/summary-modal/panels');

  assert.equal(escapeHtmlAttr("a'b\"c<d>&"), 'a&#39;b&quot;c&lt;d&gt;&amp;');
  assert.equal(escapeMarkdownTableCell('model|v2\nnext'), 'model\\|v2 next');

  const md = buildSummaryMarkdownReport(
    {
      activeSessionsCount: 1,
      totalCalls: 2,
      totalFailedCalls: 0,
      totalTokens: 1000,
      uncachedInputTokens: 200,
      cacheReadTokens: 600,
      cacheCreationTokens: 0,
      outputTokens: 200,
      cacheHitRate: 75,
      avgTtftSec: 1.0,
      p50TtftSec: 1.0,
      p90TtftSec: 1.0,
      p95TtftSec: 1.0,
      avgReqDurSec: 2.0,
      totalModelDurationSec: 4.0,
      avgTps: 50,
      tpsIsEndToEnd: false,
      modelBreakdown: [
        {
          exactModel: 'custom|pipe|model',
          thinkingLevel: 'High|Max',
          calls: 2,
          totalTokens: 1000,
          sharePercent: 100,
          cacheHitRate: 75,
          avgTtftSec: 1.0,
          avgTps: 50,
          avgReqDurSec: 2.0
        }
      ]
    },
    { presetLabel: '最近 24h', startMs: Date.now() - 86400000, endMs: Date.now() }
  );
  assert.ok(md.includes('custom\\|pipe\\|model'), 'Markdown 表格模型名中的竖线必须转义');
  assert.ok(md.includes('High\\|Max'), 'Markdown 表格思考等级中的竖线必须转义');

  // 12e. 产物字节级一致性校验
  const checkRes = buildBundle({ check: true, silent: true });
  assert.equal(checkRes.matched, true);
});
