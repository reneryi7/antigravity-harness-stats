/**
 * Antigravity Harness Stats - 一键编译、全环境寻址安装、权限预检与全场景自愈部署脚本
 */

'use strict';

const path = require('path');
const core = require('../core');
const daemon = require('../daemon');
const { buildBundle } = require('../build/bundle-compiler');

const { ofs, EXT_VERSION } = core;

const NO_DAEMON = process.argv.includes('--no-daemon');
const DRY_CHECK = process.argv.includes('--dry-check');
const NO_TOAST = process.argv.includes('--no-toast');

function parsePolicyArg(argv = process.argv) {
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i++) {
    const a = String(list[i] || '');
    if (a.startsWith('--relaunch-policy=')) {
      const val = a.slice('--relaunch-policy='.length).trim().toLowerCase();
      if (['auto', 'notify', 'off'].includes(val)) return val;
    } else if (a === '--relaunch-policy' && i + 1 < list.length) {
      // 兼容 cmd.exe 将未加引号的 --relaunch-policy=notify 按 '=' 拆分为 ['--relaunch-policy', 'notify']
      const val = String(list[i + 1] || '').trim().toLowerCase();
      if (['auto', 'notify', 'off'].includes(val)) return val;
    }
  }
  return null;
}

const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');
const FRONTEND_ENTRY_PATH = path.join(WORKSPACE_ROOT, 'src', 'frontend', 'bootstrap.js');
const SOURCE_SCRIPT_PATH = path.join(WORKSPACE_ROOT, 'src', 'harness-stats.js');

async function main() {
  const startTs = Date.now();
  console.log('================================================================');
  console.log(`  Antigravity Harness Stats 扩展一键部署程序 v${EXT_VERSION}`);
  console.log('================================================================');

  if (ofs.existsSync(FRONTEND_ENTRY_PATH)) {
    const buildRes = buildBundle({ silent: true, dryRun: DRY_CHECK });
    console.log(
      `[1/5] 前端模块化编译完成 (${buildRes.moduleCount} 个模块 -> src/harness-stats.js, ${(
        buildRes.bytes / 1024
      ).toFixed(1)} KB)`
    );
  }

  if (DRY_CHECK) {
    console.log('[Dry Check] 模块拓扑与语法预检通过，未修改任何安装目录文件。');
    return;
  }

  if (!ofs.existsSync(SOURCE_SCRIPT_PATH)) {
    throw new Error(`未找到编译产物: ${SOURCE_SCRIPT_PATH}`);
  }
  const extSourceCode = ofs.readFileSync(SOURCE_SCRIPT_PATH, 'utf8');

  // 应用可选守护策略配置
  const policyOverride = parsePolicyArg();
  if (policyOverride || NO_TOAST) {
    const patch = {};
    if (policyOverride) patch.manualUpdateRelaunchPolicy = policyOverride;
    if (NO_TOAST) patch.toastNotifications = false;
    daemon.saveDaemonConfig(patch);
  }
  const daemonCfg = daemon.loadDaemonConfig();

  // [2/5] 安装路径自动寻址（缺失目录时先秒级恢复联接，有文件则遵循 Patch-First 优先完成注入）
  let agPaths = core.getAgPaths();
  if (!ofs.existsSync(agPaths.asarPath)) {
    const missingJunc = core.ensureProgramDirectoryJunction({ allowLiveEvict: true });
    if (missingJunc.status && missingJunc.status.startsWith('repaired')) {
      console.log(`[2/5] 已自动恢复缺失的系统目录联接 -> ${missingJunc.target}`);
    }
    agPaths = core.getAgPaths();
  }

  if (!ofs.existsSync(agPaths.asarPath)) {
    console.error(`\n[错误] 未能自动定位到 Antigravity 安装归档 (app.asar)！`);
    console.error(`  已尝试路径: ${agPaths.asarPath}`);
    console.error(
      `  提示：请确认已安装 Google Antigravity 客户端，或设置环境变量 ANTIGRAVITY_INSTALL_DIR 指向安装目录。`
    );
    process.exit(1);
  }

  console.log(`[2/5] 已定位 Antigravity 安装目录: ${agPaths.installDir}`);

  // 权限预检：若用户将软件安装在 C:\Program Files 等受保护系统目录下，友好提示以管理员身份运行
  const writeCheck = core.checkResourcesDirectoryWritable(agPaths.resourcesDir);
  if (!writeCheck.writable) {
    console.error('\n================================================================');
    console.error('  [权限不足] 当前安装目录位于受系统保护路径，需要写入权限：');
    console.error(`  目标目录: ${agPaths.resourcesDir}`);
    console.error('  解决方法: 请右键点击「一键安装.bat」，选择「以管理员身份运行」！');
    console.error('================================================================');
    process.exit(1);
  }

  // Electron Fuses 与 macOS 代码签名兼容性预检告警
  const fuseInfo = core.inspectElectronFuses(agPaths);
  if (fuseInfo.found && Array.isArray(fuseInfo.warnings) && fuseInfo.warnings.length > 0) {
    for (const w of fuseInfo.warnings) {
      console.warn(`      ⚠ [Electron Fuses 告警] ${w}`);
    }
  }
  const macSignInfo = core.inspectMacCodeSigningStatus(agPaths);
  if (macSignInfo.applicable && macSignInfo.warning) {
    console.warn(`      ⚠ [macOS 代码签名告警] ${macSignInfo.warning}`);
  }

  // [3/5] Patch-First 本地中文汉化补丁 (v3/v4) 无损协同检测 + 三通道 ASAR 原子引导注入
  const zhRes = core.healChinesePatchIfInstalled(agPaths);
  const injectRes = core.injectHarnessIntoAsar(extSourceCode, agPaths, {
    skipJunctionSync: true,
    skipAuditLog: true
  });
  const zhNote =
    zhRes.healed || injectRes.hadZhPatch
      ? `（已与本地中文汉化补丁${zhRes.generation ? ' ' + zhRes.generation : ''}无损共存）`
      : '';
  const asarModeDesc = injectRes.asarModified
    ? '已原子注入三通道静态引导器（含主进程运行态信标）并重算 4MB 分块 SHA256'
    : 'app.asar 静态引导已是最新（零偏移改动，已更新外置扩展脚本）';
  console.log(
    `[3/5] ${asarModeDesc} [Antigravity v${injectRes.version || '未知'}]${zhNote}`
  );
  if (Array.isArray(injectRes.warnings) && injectRes.warnings.length > 0) {
    for (const w of injectRes.warnings) {
      console.warn(`      ⚠ [注入告警] ${w}`);
    }
  }

  // 后置校验/恢复系统已有目录联接（不阻塞核心补丁）
  const juncRes = core.ensureProgramDirectoryJunction({ allowLiveEvict: true });
  if (juncRes.status === 'already_junction') {
    console.log(`      ✓ 检测到系统已有目录联接并保持完好 -> ${juncRes.target}`);
  } else if (
    juncRes.status === 'repaired_live' ||
    juncRes.status === 'repaired_offline' ||
    juncRes.status === 'repaired_missing'
  ) {
    console.log(`      ✓ 已自动恢复系统原有目录联接 -> ${juncRes.target}`);
  } else if (juncRes.status === 'deferred_to_daemon') {
    console.log(`      ⏳ 已同步联接目标盘数据 -> ${juncRes.target}（退出客户端后自动恢复联接）`);
  }

  // [4/5] 部署高敏低功耗自愈守护服务（兼容 VBS 守护与 Win11 无 VBS 原生 Node 守护降级）
  if (!NO_DAEMON && process.platform === 'win32') {
    const svcRes = daemon.installAutoHealService(WORKSPACE_ROOT);
    const policyText =
      daemonCfg.manualUpdateRelaunchPolicy === 'auto'
        ? '手动更新冷启动自动平滑重载 + Toast 通知'
        : daemonCfg.manualUpdateRelaunchPolicy === 'notify'
          ? '手动更新仅后台补丁 + Toast 提醒'
          : '仅后台补丁（关闭自动重载与通知）';
    if (svcRes.installed) {
      const modeLabel =
        svcRes.mode === 'node-watcher' ? '原生 Node 无 VBS 守护' : '高敏低功耗 VBS 守护 (2.5s/350ms)';
      console.log(
        `[4/5] 已部署${modeLabel} (状态: ${
          svcRes.running ? '后台静默运行中' : '已注册自启任务'
        } · 策略: ${policyText})`
      );
    } else if (svcRes.degraded) {
      console.log(
        `[4/5] 提示：当前系统环境限制了后台守护 (${svcRes.reason})，已启用纯静态三通道引导模式`
      );
    }
  } else {
    daemon.recordInstallMetadata(agPaths.installDir);
    daemon.recordPatchedState(agPaths.asarPath);
    console.log('[4/5] 已采用纯静态三通道安装模式');
  }

  // [5/5] 精准运行态校验与实时热生效反馈
  const liveProc = core.inspectLiveAntigravityState(agPaths.installDir);
  const agRunningNow = liveProc.mainRunning || core.isAgRunning(agPaths);
  const hotRes = await core.hotInjectRunningWindows(extSourceCode, {
    forceReload: true,
    alsoInjectZhIfMissing: true
  });

  if (hotRes.injected > 0) {
    if (!NO_DAEMON && hotRes.injected >= (hotRes.totalPages || 0)) {
      daemon.recordVerifiedCdpState();
    }
    console.log(
      `[5/5] 已通过本地 CDP 实时热加载至 ${hotRes.injected} 个活动窗口，无需重启立即生效！`
    );
  } else if (agRunningNow && liveProc.mainHookActive && !injectRes.asarModified) {
    console.log(
      `[5/5] 主进程钩子信标在线 (PID ${liveProc.mainPid})，已通过 watchFile 通道原生热推送至活动窗口（约 1~2 秒自动刷新）！`
    );
  } else if (agRunningNow && injectRes.hadMainHookBefore && !injectRes.asarModified) {
    console.log(
      '[5/5] 已通过主进程原生热重载通道推送至当前打开的 Antigravity 窗口（约 1~2 秒自动刷新生效）！'
    );
  } else if (agRunningNow && injectRes.asarModified) {
    console.log(
      `[5/5] 已写入最新三通道引导（含主进程运行态信标）；当前客户端 (PID ${
        liveProc.mainPid || '运行中'
      }) 仍运行在旧引导镜像上，重启一次 Antigravity 即可完整激活！`
    );
  } else {
    console.log('[5/5] 全通道持久化部署就绪，现在打开 Antigravity 即可自动生效！');
  }

  if ((agRunningNow && injectRes.asarModified) || hotRes.missingElectronNativeCount > 0) {
    console.log('');
    console.log('💡 温馨提示：由于本次安装更新了 app.asar 主进程引导头，');
    console.log(`   建议在方便时重启一次 Antigravity，以启用 v${EXT_VERSION} 主进程运行态信标与后续手动更新无感自愈。`);
  }

  const elapsed = Date.now() - startTs;
  console.log('================================================================');
  console.log(`  ✓ 安装成功！（耗时 ${elapsed} ms · 软件内按 Alt+Shift+S 可随时打开汇总与设置）`);
  console.log('================================================================');
}

const isInstallCliEntry =
  require.main === module ||
  Boolean(
    require.main &&
      require.main.filename &&
      path.resolve(require.main.filename) === path.resolve(__dirname, '..', 'install.js')
  );

if (isInstallCliEntry) {
  main().catch((err) => {
    console.error('\n[安装失败]:', err?.message || err);
    process.exit(1);
  });
}

module.exports = {
  parsePolicyArg,
  main
};
