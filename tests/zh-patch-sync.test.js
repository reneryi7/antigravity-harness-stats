'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  detectZhPatchInstallTarget,
  healChinesePatchIfInstalled,
  loadZhFrontendInjectScript
} = require('../scripts/core/zh-patch-sync');
const { computeAsarIntegrity } = require('../scripts/core/asar-archive');

function buildTinyAsar(mainContent = 'const electron_1 = require("electron");') {
  const pkgBuf = Buffer.from(JSON.stringify({ version: '2.38.0' }), 'utf8');
  const preBuf = Buffer.from('// preload', 'utf8');
  const mainBuf = Buffer.from(mainContent, 'utf8');
  const header = {
    files: {
      'package.json': { size: pkgBuf.length, offset: '0', integrity: computeAsarIntegrity(pkgBuf) },
      dist: {
        files: {
          'preload.js': { size: preBuf.length, offset: String(pkgBuf.length), integrity: computeAsarIntegrity(preBuf) },
          'main.js': {
            size: mainBuf.length,
            offset: String(pkgBuf.length + preBuf.length),
            integrity: computeAsarIntegrity(mainBuf)
          }
        }
      }
    }
  };
  const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const aligned = Math.ceil(jsonBuf.length / 4) * 4;
  const prefix = Buffer.alloc(16 + aligned, 0);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(8 + aligned, 4);
  prefix.writeUInt32LE(4 + aligned, 8);
  prefix.writeUInt32LE(jsonBuf.length, 12);
  jsonBuf.copy(prefix, 16);
  return Buffer.concat([prefix, pkgBuf, preBuf, mainBuf]);
}

test('zh-patch-sync：优先识别汉化 v4.x src/cli.js 与 ag-zh-i18n.js，同时向下兼容 v3.x', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-zh-sync-'));
  try {
    const zhDataV4 = path.join(tmpRoot, 'v4-data');
    fs.mkdirSync(path.join(zhDataV4, 'src'), { recursive: true });
    fs.writeFileSync(path.join(zhDataV4, 'src', 'cli.js'), '// v4 cli');
    fs.writeFileSync(path.join(zhDataV4, 'ag-zh-i18n.js'), '// v4 frontend i18n');

    const targetV4 = detectZhPatchInstallTarget({ zhDataDir: zhDataV4, sourceDir: null });
    assert.ok(targetV4);
    assert.equal(targetV4.generation, 'v4');
    assert.deepEqual(targetV4.buildArgs('C:\\Apps\\Antigravity'), [
      path.join(zhDataV4, 'src', 'cli.js'),
      'install',
      '--auto-heal',
      '--no-daemon',
      '--path=C:\\Apps\\Antigravity'
    ]);
    assert.equal(loadZhFrontendInjectScript({ zhDataDir: zhDataV4, sourceDir: null, agPaths: {} }), '// v4 frontend i18n');

    // v3.x 兼容回退
    const zhDataV3 = path.join(tmpRoot, 'v3-data');
    fs.mkdirSync(zhDataV3, { recursive: true });
    fs.writeFileSync(path.join(zhDataV3, 'install_patch.js'), '// v3 cli');
    fs.writeFileSync(path.join(zhDataV3, 'i18n_inject.js'), '// v3 frontend i18n');

    const targetV3 = detectZhPatchInstallTarget({ zhDataDir: zhDataV3, sourceDir: null });
    assert.ok(targetV3);
    assert.equal(targetV3.generation, 'v3');
    assert.deepEqual(targetV3.buildArgs('C:\\Apps\\Antigravity'), [
      path.join(zhDataV3, 'install_patch.js'),
      '--auto-heal'
    ]);
    assert.equal(loadZhFrontendInjectScript({ zhDataDir: zhDataV3, sourceDir: null, agPaths: {} }), '// v3 frontend i18n');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('healChinesePatchIfInstalled：透传 ANTIGRAVITY_COMPANION_CALL=1 防递归且子调用自动跳过', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-zh-heal-'));
  const prevEnv = process.env.ANTIGRAVITY_COMPANION_CALL;
  try {
    delete process.env.ANTIGRAVITY_COMPANION_CALL;
    const zhData = path.join(tmpRoot, 'zh');
    fs.mkdirSync(path.join(zhData, 'src'), { recursive: true });
    fs.writeFileSync(path.join(zhData, 'src', 'cli.js'), '// v4 cli');

    const asarPath = path.join(tmpRoot, 'app.asar');
    fs.writeFileSync(asarPath, buildTinyAsar('const electron_1 = require("electron");'));

    let capturedCall = null;
    const res = healChinesePatchIfInstalled(
      { installDir: tmpRoot, asarPath },
      {
        zhDataDir: zhData,
        sourceDir: null,
        spawnSyncFn: (exe, args, opts) => {
          capturedCall = { exe, args, env: opts.env };
          // 模拟汉化完成
          fs.writeFileSync(asarPath, buildTinyAsar('__agyMainHookInstalled = true;'));
          return { status: 0 };
        }
      }
    );

    assert.equal(res.installed, true);
    assert.equal(res.healed, true);
    assert.equal(res.generation, 'v4');
    assert.equal(capturedCall.env.ANTIGRAVITY_COMPANION_CALL, '1');
    assert.equal(capturedCall.env.ELECTRON_RUN_AS_NODE, '1');
    assert.ok(capturedCall.args.includes('--no-daemon'));

    // 处于伴生子调用环境下应自动跳过，杜绝双向死循环
    process.env.ANTIGRAVITY_COMPANION_CALL = '1';
    const skipped = healChinesePatchIfInstalled({ installDir: tmpRoot, asarPath }, { zhDataDir: zhData, sourceDir: null });
    assert.equal(skipped.skippedCompanionRecursion, true);
    assert.equal(skipped.healed, false);
  } finally {
    if (prevEnv === undefined) delete process.env.ANTIGRAVITY_COMPANION_CALL;
    else process.env.ANTIGRAVITY_COMPANION_CALL = prevEnv;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
