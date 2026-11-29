/**
 * Antigravity Harness Stats - 全维度环境诊断与一键修复工具 (doctor.js)
 */

'use strict';

const path = require('path');
const { execSync } = require('child_process');
const core = require('../core');
const daemon = require('../daemon');
const { buildBundle } = require('../build/bundle-compiler');

const { ofs } = core;
const SHOULD_FIX = process.argv.includes('--fix');
const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');

function checkScheduledTaskExists(taskName) {
  if (process.platform !== 'win32') return false;
  try {
    execSync(`schtasks /Query /TN "${taskName}"`, { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function checkRegistryRunExists(valName) {
  if (process.platform !== 'win32') return false;
  try {
    execSync(
      `reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run" /v "${valName}"`,
      { stdio: 'ignore', windowsHide: true }
    );
    return true;
  } catch {
    return false;
  }
}

async function runDoctor() {
  console.log('================================================================');
  console.log(`  Antigravity Harness Stats v${core.EXT_VERSION} - 全维度环境诊断与修复`);
  console.log('================================================================\n');

  if (SHOULD_FIX) {
    console.log('▶ 正在执行编译与自动修复 (--fix)...\n');
    if (ofs.existsSync(path.join(WORKSPACE_ROOT, 'src', 'frontend', 'bootstrap.js'))) {
      buildBundle({ silent: true });
    }
    daemon.installAutoHealService(WORKSPACE_ROOT);
    await daemon.executeHealOnce({ allowLiveHotInject: true, syncHooks: true });
    console.log('✓ 自动修复执行完毕，开始复核各项健康指标：\n');
  }

  const agPaths = core.getAgPaths();

  // 1. 安装路径与目录联接状态
  console.log('【1】Antigravity 安装路径与系统目录联接状态:');
  console.log(`  - 识别安装目录 : ${agPaths.installDir}`);
  const writeCheck = core.checkResourcesDirectoryWritable(agPaths.resourcesDir);
  console.log(
    `  - 目录写入权限 : ${writeCheck.writable ? '✓ 正常可写' : `⚠ 受限 (${writeCheck.code || writeCheck.reason}，需管理员权限)`}`
  );

  let brokenCriticalLinks = 0;
  if (process.platform === 'win32') {
    const links = core.inspectAllCrossDriveLinks();
    for (const item of links) {
      if (!item.exists) {
        continue;
      } else if (item.isLink && item.targetExists) {
        console.log(`  ✓ [系统联接正常] ${item.label} -> ${item.target}`);
      } else if (item.isLink && !item.targetExists) {
        console.log(`  ✗ [联接目标缺失] ${item.label}: ${item.path} -> ${item.target}`);
        if (item.critical) brokenCriticalLinks++;
      } else {
        const configuredTarget = item.path.toLowerCase().endsWith('\\programs\\antigravity')
          ? core.detectAndSaveJunctionTarget()
          : null;
        if (configuredTarget) {
          console.log(
            `  ⏳ [待退出自动恢复联接] ${item.label} (原系统联接指向 ${configuredTarget})`
          );
        } else {
          console.log(`  ✓ [标准本地目录] ${item.label}`);
        }
      }
    }
  }

  // 2. 安装包与 ASAR 三通道注入体检
  console.log('\n【2】核心归档 (app.asar) 与三通道引导状态:');
  const asarInfo = core.inspectAsarFile(agPaths.asarPath);
  const deployJsExists = ofs.existsSync(agPaths.deployScriptPath);
  if (!asarInfo.exists) {
    console.log(`  ✗ 未找到 app.asar: ${agPaths.asarPath}`);
  } else {
    console.log(
      `  - 客户端版本     : v${asarInfo.version || '未知'} (${(asarInfo.size / 1024 / 1024).toFixed(2)} MB)`
    );
    console.log(
      `  - 外置扩展脚本   : ${deployJsExists ? '✓ 已就绪 (resources/harness-stats.js)' : '✗ 缺失'}`
    );
    console.log(`  - 通道1 Preload  : ${asarInfo.hasHarnessPreload ? '✓ 已注入' : '✗ 未注入'}`);
    console.log(
      `  - 通道2 Main全局 : ${asarInfo.hasHarnessMain ? '✓ 已注入 (含原生热重载 & 更新接管)' : '✗ 未注入'}`
    );
    console.log(
      `  - 通道3 Utils窗口: ${asarInfo.hasHarnessUtils ? '✓ 已注入 (兼容 v2.35+)' : '✗ 未注入'}`
    );
    console.log(
      `  - 本地汉化协同   : ${asarInfo.hasZhPatch ? '✓ 已检测到汉化补丁并无损共存' : 'ℹ 标准独立模式（扩展自身原生全中文）'}`
    );
  }

  // 3. 后台更新接管与自适应低功耗守护状态
  console.log('\n【3】后台更新接管与低功耗自愈守护状态:');
  if (process.platform === 'win32') {
    const wscriptOk = daemon.isWscriptAvailable();
    const daemonAlive = daemon.isDaemonRunning();
    const hasRegRun = checkRegistryRunExists(daemon.TASK_AND_REG_NAME);
    const hasTask = checkScheduledTaskExists(daemon.TASK_AND_REG_NAME);
    const hasRunnerVbs = ofs.existsSync(daemon.UPDATE_RUNNER_VBS_PATH);
    console.log(`  - 系统 VBScript 支持               : ${wscriptOk ? '✓ 可用' : 'ℹ 系统已禁用 (自动采用纯静态模式)'}`);
    console.log(`  - 低功耗自适应守护 (8s 休眠巡检)   : ${daemonAlive ? '✓ 运行中' : '✗ 未运行'}`);
    console.log(`  - 软件内静默更新代理 (update_runner): ${hasRunnerVbs ? '✓ 已就绪' : '✗ 未部署'}`);
    console.log(`  - 开机自启项 & 计划任务保活        : ${hasRegRun || hasTask ? '✓ 已启用' : 'ℹ 未注册'}`);
  } else {
    console.log('  ℹ 非 Windows 平台采用纯 ASAR 三通道静态引导模式');
  }

  // 4. 活动窗口状态
  console.log('\n【4】当前运行实例状态:');
  const running = core.isAgRunning(agPaths);
  const live = await core.inspectLiveWindowsState();
  if (!running && !live.port) {
    console.log('  ℹ 当前未检测到正在运行的 Antigravity 客户端实例');
  } else if (running && !live.port) {
    console.log('  ✓ Antigravity 正在运行（v2.35+ 安全关闭外部 CDP 端口，由主进程三通道与 watchFile 原生驱动）');
  } else {
    console.log(`  - DevToolsActivePort : ${live.port} (检测到 ${live.pages.length} 个主界面窗口)`);
    live.pages.forEach((p, idx) => {
      const barInfo = p.hasBottomBar
        ? p.bottomBarsCount > 1
          ? `✓ (${p.bottomBarsCount}分屏)`
          : '✓'
        : '待加载';
      console.log(
        `  - 窗口 #${idx + 1}: 扩展=${p.version ? '✓ v' + p.version : '✗ 未加载'} | 顶栏按钮=${
          p.hasTopSummaryBtn ? '✓' : '隐藏/待加载'
        } | 底部胶囊栏=${barInfo}`
      );
    });
  }

  const allHealthy =
    brokenCriticalLinks === 0 &&
    asarInfo.exists &&
    asarInfo.hasHarnessPreload &&
    asarInfo.hasHarnessMain &&
    asarInfo.hasHarnessUtils &&
    deployJsExists;

  console.log('\n================================================================');
  if (allHealthy) {
    console.log('  ✓ 体检结论：全部核心指标 100% 健康！任意方式启动均可稳定自动生效。');
  } else {
    console.log('  ⚠ 体检结论：发现待修复项，请运行双击「一键安装.bat」或「一键体检与修复.bat」完成修复。');
  }
  console.log('================================================================');
}

runDoctor().catch((err) => {
  console.error('体检异常:', err);
  process.exit(1);
});
