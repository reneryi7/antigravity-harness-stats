/**
 * Antigravity Harness Stats - 与中文汉化补丁 (AntigravityChinesePatch) 协同工具
 */

'use strict';

const path = require('path');
const { spawnSync } = require('child_process');
const { ofs, ZH_PATCH_DATA_DIR, getAgPaths } = require('./constants-and-paths');
const { inspectAsarFile } = require('./asar-archive');

function findZhPatchInstallScript() {
  const candidates = [];
  const zhSourceFile = path.join(ZH_PATCH_DATA_DIR, 'source_dir.txt');
  if (ofs.existsSync(zhSourceFile)) {
    try {
      const srcDir = ofs.readFileSync(zhSourceFile, 'utf8').trim();
      if (srcDir) candidates.push(path.join(srcDir, 'install_patch.js'));
    } catch {}
  }
  candidates.push(path.join(ZH_PATCH_DATA_DIR, 'install_patch.js'));

  for (const c of candidates) {
    if (ofs.existsSync(c)) return c;
  }
  return null;
}

/**
 * 若检测到用户安装了中文汉化补丁，但当前 app.asar 因版本更新变回了未汉化原版，则先触发重汉化
 */
function healChinesePatchIfInstalled(agPaths = getAgPaths()) {
  try {
    const zhInstallScript = findZhPatchInstallScript();
    if (!zhInstallScript || !ofs.existsSync(agPaths.asarPath)) {
      return { installed: false, healed: false };
    }
    const info = inspectAsarFile(agPaths.asarPath);
    if (info.hasZhPatch) {
      return { installed: true, healed: false, alreadyPatched: true };
    }

    const res = spawnSync(process.execPath, [zhInstallScript, '--auto-heal'], {
      cwd: path.dirname(zhInstallScript),
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ANTIGRAVITY_PATCH_NO_PAUSE: '1'
      },
      windowsHide: true,
      encoding: 'utf8',
      timeout: 30000
    });

    const afterInfo = inspectAsarFile(agPaths.asarPath);
    return {
      installed: true,
      healed: res.status === 0 && afterInfo.hasZhPatch,
      exitCode: res.status
    };
  } catch (err) {
    return { installed: true, healed: false, error: err.message };
  }
}

function syncZhPatchStateIfPresent(asarPath) {
  try {
    if (!ofs.existsSync(ZH_PATCH_DATA_DIR) || !ofs.existsSync(asarPath)) return;
    const info = inspectAsarFile(asarPath);
    if (info.hasZhPatch) {
      ofs.writeFileSync(path.join(ZH_PATCH_DATA_DIR, 'patched_state.txt'), String(info.size), 'utf8');
      ofs.writeFileSync(path.join(ZH_PATCH_DATA_DIR, 'guardian_state.txt'), String(info.size), 'utf8');
    }
  } catch {}
}

function loadZhFrontendInjectScript() {
  const candidates = [];
  const zhSourceFile = path.join(ZH_PATCH_DATA_DIR, 'source_dir.txt');
  if (ofs.existsSync(zhSourceFile)) {
    try {
      const srcDir = ofs.readFileSync(zhSourceFile, 'utf8').trim();
      if (srcDir) candidates.push(path.join(srcDir, 'i18n_inject.js'));
    } catch {}
  }
  candidates.push(path.join(ZH_PATCH_DATA_DIR, 'i18n_inject.js'));
  for (const c of candidates) {
    if (ofs.existsSync(c)) {
      try {
        return ofs.readFileSync(c, 'utf8');
      } catch {}
    }
  }
  return null;
}

module.exports = {
  findZhPatchInstallScript,
  healChinesePatchIfInstalled,
  syncZhPatchStateIfPresent,
  loadZhFrontendInjectScript
};
