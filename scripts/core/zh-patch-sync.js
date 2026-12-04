/**
 * Antigravity Harness Stats - 与中文汉化补丁 (AntigravityChinesePatch v3.x / v4.x+) 双向协同工具
 */

'use strict';

const path = require('path');
const { spawnSync } = require('child_process');
const { ofs, ZH_PATCH_DATA_DIR, getAgPaths } = require('./constants-and-paths');
const { inspectAsarFile } = require('./asar-archive');

function readZhSourceDir(zhDataDir = ZH_PATCH_DATA_DIR) {
  const zhSourceFile = path.join(zhDataDir, 'source_dir.txt');
  if (!ofs.existsSync(zhSourceFile)) return null;
  try {
    const raw = ofs.readFileSync(zhSourceFile, 'utf8').trim();
    return raw || null;
  } catch {
    return null;
  }
}

/**
 * 探测本机安装的中文汉化补丁入口（优先 v4.x 模块化 CLI，向下兼容 v3.x install_patch.js）
 */
function detectZhPatchInstallTarget(options = {}) {
  const zhDataDir = options.zhDataDir || ZH_PATCH_DATA_DIR;
  const srcDir = options.sourceDir !== undefined ? options.sourceDir : readZhSourceDir(zhDataDir);

  // 1. 优先探测 v4.x 自包含 CLI (位于 %APPDATA%\AntigravityChinesePatch\src\cli.js 或 source_dir\src\cli.js)
  const v4Candidates = [
    path.join(zhDataDir, 'src', 'cli.js'),
    srcDir ? path.join(srcDir, 'src', 'cli.js') : null
  ].filter(Boolean);

  for (const scriptPath of v4Candidates) {
    if (ofs.existsSync(scriptPath)) {
      return {
        generation: 'v4',
        scriptPath,
        cwd: path.dirname(path.dirname(scriptPath)),
        buildArgs: (installDir) => [
          scriptPath,
          'install',
          '--auto-heal',
          '--no-daemon',
          ...(installDir ? [`--path=${installDir}`] : [])
        ]
      };
    }
  }

  // 2. 向下兼容 v3.x 单文件入口 install_patch.js
  const v3Candidates = [
    srcDir ? path.join(srcDir, 'install_patch.js') : null,
    path.join(zhDataDir, 'install_patch.js')
  ].filter(Boolean);

  for (const scriptPath of v3Candidates) {
    if (ofs.existsSync(scriptPath)) {
      return {
        generation: 'v3',
        scriptPath,
        cwd: path.dirname(scriptPath),
        buildArgs: () => [scriptPath, '--auto-heal']
      };
    }
  }

  return null;
}

function findZhPatchInstallScript(options = {}) {
  const target = detectZhPatchInstallTarget(options);
  return target ? target.scriptPath : null;
}

/**
 * 若检测到用户安装了中文汉化补丁，但当前 app.asar 因版本更新变回了未汉化原版，则先触发协同重汉化。
 * 传入 ANTIGRAVITY_COMPANION_CALL=1 避免汉化补丁在本次子事务内循环反向回调 Harness 或提前做耗时 robocopy。
 */
function healChinesePatchIfInstalled(agPaths = getAgPaths(), options = {}) {
  try {
    if (process.env.ANTIGRAVITY_COMPANION_CALL === '1' && !options.force) {
      return { installed: true, healed: false, skippedCompanionRecursion: true };
    }
    const target = detectZhPatchInstallTarget(options);
    if (!target || !ofs.existsSync(agPaths.asarPath)) {
      return { installed: false, healed: false, generation: null };
    }
    const info = inspectAsarFile(agPaths.asarPath);
    if (info.hasZhPatch) {
      return {
        installed: true,
        healed: false,
        alreadyPatched: true,
        generation: target.generation
      };
    }

    const args = target.buildArgs(agPaths.installDir);
    const runner = options.spawnSyncFn || spawnSync;
    const res = runner(process.execPath, args, {
      cwd: target.cwd,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ANTIGRAVITY_PATCH_NO_PAUSE: '1',
        ANTIGRAVITY_COMPANION_CALL: '1'
      },
      windowsHide: true,
      encoding: 'utf8',
      timeout: 35000
    });

    const afterInfo = inspectAsarFile(agPaths.asarPath);
    return {
      installed: true,
      healed: res.status === 0 && afterInfo.hasZhPatch,
      generation: target.generation,
      scriptPath: target.scriptPath,
      exitCode: res.status
    };
  } catch (err) {
    return { installed: true, healed: false, error: err.message };
  }
}

function syncZhPatchStateIfPresent(asarPath, options = {}) {
  try {
    const zhDataDir = options.zhDataDir || ZH_PATCH_DATA_DIR;
    if (!ofs.existsSync(zhDataDir) || !ofs.existsSync(asarPath)) return false;
    const info = inspectAsarFile(asarPath);
    if (info.hasZhPatch) {
      ofs.writeFileSync(path.join(zhDataDir, 'patched_state.txt'), String(info.size), 'utf8');
      ofs.writeFileSync(path.join(zhDataDir, 'guardian_state.txt'), String(info.size), 'utf8');
      if (info.fingerprint) {
        ofs.writeFileSync(
          path.join(zhDataDir, 'patched_fingerprint.txt'),
          info.fingerprint,
          'utf8'
        );
      }
      return true;
    }
  } catch {}
  return false;
}

/**
 * 加载中文汉化前端脚本（优先 v4.x ag-zh-i18n.js，向下兼容 v3.x i18n_inject.js）
 */
function loadZhFrontendInjectScript(options = {}) {
  const zhDataDir = options.zhDataDir || ZH_PATCH_DATA_DIR;
  const srcDir = options.sourceDir !== undefined ? options.sourceDir : readZhSourceDir(zhDataDir);
  const agPaths = options.agPaths || getAgPaths();

  const candidates = [
    path.join(zhDataDir, 'ag-zh-i18n.js'),
    agPaths?.resourcesDir ? path.join(agPaths.resourcesDir, 'ag-zh-i18n.js') : null,
    srcDir ? path.join(srcDir, 'ag-zh-i18n.js') : null,
    srcDir ? path.join(srcDir, 'i18n_inject.js') : null,
    path.join(zhDataDir, 'i18n_inject.js')
  ].filter(Boolean);

  for (const c of candidates) {
    if (ofs.existsSync(c)) {
      try {
        const text = ofs.readFileSync(c, 'utf8');
        if (text && text.trim()) return text;
      } catch {}
    }
  }
  return null;
}

module.exports = {
  detectZhPatchInstallTarget,
  findZhPatchInstallScript,
  healChinesePatchIfInstalled,
  syncZhPatchStateIfPresent,
  loadZhFrontendInjectScript
};
