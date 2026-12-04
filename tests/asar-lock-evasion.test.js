'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  computeAsarIntegrity,
  parseAsarBuffer,
  readAsarEntryText,
  inspectAsarFile,
  cleanupStaleAsarSideFiles,
  writeAsarWithLockEvasion
} = require('../scripts/core/asar-archive');
const { injectHarnessIntoAsar } = require('../scripts/core/asar-injector');

/** 在内存中构建最小合法 Chromium Pickle ASAR 归档供隔离测试使用 */
function buildMockAsarBuffer(filesMap) {
  const chunks = [];
  let offset = 0;

  function insertEntry(root, relPath, buf) {
    const parts = relPath.split('/').filter(Boolean);
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!cur.files[parts[i]]) cur.files[parts[i]] = { files: {} };
      cur = cur.files[parts[i]];
    }
    const name = parts[parts.length - 1];
    cur.files[name] = {
      size: buf.length,
      offset: String(offset),
      integrity: computeAsarIntegrity(buf)
    };
    chunks.push(buf);
    offset += buf.length;
  }

  const header = { files: {} };
  for (const [rel, text] of Object.entries(filesMap)) {
    insertEntry(header, rel, Buffer.from(text, 'utf8'));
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

test('writeAsarWithLockEvasion：存在陈旧 .old 占用文件时连续原子写入不冲突且自动清理残留', () => {
  const tmpDir = makeTempDir('agy-hs-asar-test-');
  try {
    const asarPath = path.join(tmpDir, 'app.asar');
    const staleOld = path.join(tmpDir, 'app.asar.old');
    const staleOld2 = path.join(tmpDir, 'app.asar.old.99999.123');
    const staleTmp = path.join(tmpDir, 'app.asar.tmp.99999.123');

    const bufV1 = buildMockAsarBuffer({
      'package.json': JSON.stringify({ name: 'antigravity', version: '2.38.0' }),
      'dist/preload.js': '// v1 preload',
      'dist/main.js': 'const electron_1 = require("electron");\n// v1 main'
    });
    const bufV2 = buildMockAsarBuffer({
      'package.json': JSON.stringify({ name: 'antigravity', version: '2.38.1' }),
      'dist/preload.js': '// v2 preload',
      'dist/main.js': 'const electron_1 = require("electron");\n// v2 main'
    });

    fs.writeFileSync(asarPath, bufV1);
    fs.writeFileSync(staleOld, 'stale-old-content');
    fs.writeFileSync(staleOld2, 'stale-old-content-2');
    fs.writeFileSync(staleTmp, 'stale-tmp-content');

    // 连续两次原子写入
    writeAsarWithLockEvasion(asarPath, bufV2);
    writeAsarWithLockEvasion(asarPath, bufV1);

    const parsed = parseAsarBuffer(fs.readFileSync(asarPath));
    assert.equal(JSON.parse(readAsarEntryText(fs.readFileSync(asarPath), parsed, 'package.json')).version, '2.38.0');

    // 确认历史未锁定残留均已清扫干净
    const remaining = fs.readdirSync(tmpDir);
    assert.deepEqual(remaining, ['app.asar']);
    assert.equal(cleanupStaleAsarSideFiles(asarPath), 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('injectHarnessIntoAsar：注入主进程运行态信标 (app ready 保护) 且跨版本刷新备份', () => {
  const tmpDir = makeTempDir('agy-hs-inject-test-');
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
      lsExeV1Path: path.join(resDir, 'language_server_v1.exe')
    };

    const rawV237 = buildMockAsarBuffer({
      'package.json': JSON.stringify({ name: 'antigravity', version: '2.37.0' }),
      'dist/preload.js': '/* orig preload */\n',
      'dist/main.js': '"use strict";\nconst electron_1 = require("electron");\nconsole.log("boot");\n',
      'dist/utils.js': 'async function f(win, url) {\n        await win.loadURL(url);\n}\n'
    });
    fs.writeFileSync(agPaths.asarPath, rawV237);

    const res1 = injectHarnessIntoAsar('// ext v1.6.0', agPaths, {
      skipJunctionSync: true,
      skipStateSync: true,
      skipAuditLog: true
    });
    assert.equal(res1.asarModified, true);
    assert.equal(res1.version, '2.37.0');
    assert.equal(inspectAsarFile(agPaths.backupAsarPath).version, '2.37.0');

    // 验证主进程钩子包含 live_main_hook.json 信标与 app ready / will-quit 单实例保护
    const patchedBuf = fs.readFileSync(agPaths.asarPath);
    const parsedPatched = parseAsarBuffer(patchedBuf);
    const mainCode = readAsarEntryText(patchedBuf, parsedPatched, 'dist/main.js');
    assert.match(mainCode, /live_main_hook\.json/);
    assert.match(mainCode, /once\('ready'/);
    assert.match(mainCode, /once\('will-quit'/);

    // 模拟官方更新覆盖为 v2.38.0（且带有同版本汉化原包备份）
    const rawV238 = buildMockAsarBuffer({
      'package.json': JSON.stringify({ name: 'antigravity', version: '2.38.0' }),
      'dist/preload.js': '/* orig 2.38 preload */\n',
      'dist/main.js': '"use strict";\nconst electron_1 = require("electron");\nconsole.log("boot 2.38");\n',
      'dist/utils.js': 'async function f(win, url) {\n        await win.loadURL(url);\n}\n'
    });
    fs.writeFileSync(agPaths.asarPath, rawV238);
    fs.writeFileSync(agPaths.zhBackupAsarPath, rawV238);

    const res2 = injectHarnessIntoAsar('// ext v1.6.0', agPaths, {
      skipJunctionSync: true,
      skipStateSync: true,
      skipAuditLog: true
    });
    assert.equal(res2.asarModified, true);
    assert.equal(res2.version, '2.38.0');
    // 备份必须已刷新为 2.38.0 纯净版，不再停留在旧版 2.37.0
    const bakInfo = inspectAsarFile(agPaths.backupAsarPath);
    assert.equal(bakInfo.version, '2.38.0');
    assert.equal(bakInfo.hasHarness, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
