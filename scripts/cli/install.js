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

  // [2/5] 被动系统目录联接检测与安装路径自动寻址
  const juncRes = core.ensureProgramDirectoryJunction({ allowLiveEvict: true });
  if (juncRes.status === 'already_junction') {
    console.log(`[2/5] 检测到系统已有目录联接并保持完好 -> ${juncRes.target}`);
  } else if (
    juncRes.status === 'repaired_live' ||
    juncRes.status === 'repaired_offline' ||
    juncRes.status === 'repaired_missing'
  ) {
    console.log(`[2/5] 已自动恢复系统原有目录联接 -> ${juncRes.target}`);
  } else if (juncRes.status === 'deferred_to_daemon') {
    console.log(`[2/5] 已同步原有联接目标盘数据 -> ${juncRes.target}（退出客户端后自动恢复联接）`);
  }

  const agPaths = core.getAgPaths();
  if (!ofs.existsSync(agPaths.asarPath)) {
    console.error(`\n[错误] 未能自动定位到 Antigravity 安装归档 (app.asar)！`);
    console.error(`  已尝试路径: ${agPaths.asarPath}`);
    console.error(`  提示：请确认已安装 Google Antigravity 客户端，或设置环境变量 ANTIGRAVITY_INSTALL_DIR 指向安装目录。`);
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

  // [3/5] 本地中文汉化补丁无损协同检测 + 三通道 ASAR 引导注入
  const zhRes = core.healChinesePatchIfInstalled(agPaths);
  const injectRes = core.injectHarnessIntoAsar(extSourceCode, agPaths);
  const zhNote =
    zhRes.healed || injectRes.hadZhPatch ? '（已与本地中文汉化补丁无损共存）' : '';
  const asarModeDesc = injectRes.asarModified
    ? '已注入三通道静态引导器并重算 4MB 分块 SHA256 Integrity'
    : 'app.asar 静态引导已是最新（零偏移改动，已更新外置扩展脚本）';
  console.log(
    `[3/5] ${asarModeDesc} [Antigravity v${injectRes.version || '未知'}]${zhNote}`
  );

  // [4/5] 部署自适应低功耗守护服务（含 VBS 禁用 / 杀软拦截无损容错降级）
  if (!NO_DAEMON && process.platform === 'win32') {
    const svcRes = daemon.installAutoHealService(WORKSPACE_ROOT);
    if (svcRes.installed) {
      console.log(
        `[4/5] 已部署自适应低功耗更新自愈守护服务 (状态: ${
          svcRes.running ? '后台静默运行中' : '已注册启动项'
        })`
      );
    } else if (svcRes.degraded) {
      console.log(
        `[4/5] 提示：当前系统环境限制了后台 VBS 守护 (${svcRes.reason})，已自动启用纯静态三通道引导模式（正常启动依然 100% 自动生效）`
      );
    }
  } else {
    daemon.recordInstallMetadata(agPaths.installDir);
    daemon.recordPatchedState(agPaths.asarPath);
    console.log('[4/5] 已采用纯静态三通道安装模式');
  }

  // [5/5] 实时热生效反馈（兼容 CDP 端口热加载 & v2.35+ 主进程 watchFile 原生热推）
  const agRunningNow = core.isAgRunning(agPaths);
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
  } else if (agRunningNow && injectRes.hadMainHookBefore && !injectRes.asarModified) {
    console.log(
      '[5/5] 已通过主进程原生热重载通道推送至当前打开的 Antigravity 窗口（约 1~2 秒自动刷新生效）！'
    );
  } else if (agRunningNow && injectRes.asarModified) {
    console.log(
      '[5/5] 检测到首次写入三通道引导时 Antigravity 正在运行：请完全关闭并重新打开一次 Antigravity 使其永久激活生效！'
    );
  } else {
    console.log('[5/5] 全通道持久化部署就绪，现在打开 Antigravity 即可自动生效！');
  }

  if (injectRes.runningWhileModified || hotRes.missingElectronNativeCount > 0) {
    console.log('');
    console.log('💡 温馨提示：由于安装期间客户端处于打开状态并首次更新了引导头，');
    console.log('   建议您随时重启一次 Antigravity，以完整启用主进程原生秒级热更与顶部菜单栏桥接。');
  }

  const elapsed = Date.now() - startTs;
  console.log('================================================================');
  console.log(`  ✓ 安装成功！（耗时 ${elapsed} ms · 软件内按 Alt+Shift+S 可随时打开汇总与设置）`);
  console.log('================================================================');
}

main().catch((err) => {
  console.error('\n[安装失败]:', err?.message || err);
  process.exit(1);
});
