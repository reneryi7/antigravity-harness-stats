/**
 * Antigravity Harness Stats - 一键无损卸载与实时界面清理脚本
 */

'use strict';

const core = require('../core');
const daemon = require('../daemon');

const { ofs, EXT_VERSION } = core;

async function main() {
  console.log('================================================================');
  console.log(`  正在卸载 Antigravity Harness Stats v${EXT_VERSION}...`);
  console.log('================================================================');

  const agPaths = core.getAgPaths();
  if (ofs.existsSync(agPaths.resourcesDir)) {
    const writeCheck = core.checkResourcesDirectoryWritable(agPaths.resourcesDir);
    if (!writeCheck.writable) {
      console.error('\n[权限不足] 当前安装目录需要管理员权限才能还原：');
      console.error(`  目标目录: ${agPaths.resourcesDir}`);
      console.error('  请右键点击「一键卸载.bat」，选择「以管理员身份运行」！');
      process.exit(1);
    }
  }

  // 1. 停止并移除后台守护进程、自启项与持久化目录
  daemon.uninstallAutoHealService();
  console.log('[1/3] 已停止并清理后台守护进程、自启注册表项、计划任务与缓存配置');

  // 2. 从 app.asar 无损剥离扩展引导块（删除 resources/harness-stats.js 同时会触发已运行主进程自动卸载前端 UI）
  const rmRes = core.removeHarnessFromAsar(agPaths);
  if (ofs.existsSync(agPaths.backupAsarPath)) {
    try {
      ofs.unlinkSync(agPaths.backupAsarPath);
    } catch {}
  }
  if (rmRes.updated) {
    console.log('[2/3] 已从 app.asar 无损剥离扩展引导块（本地汉化补丁与目录联接保持完好）');
  } else {
    console.log('[2/3] app.asar 中未检测到扩展引导残留');
  }

  // 3. 实时清理正在运行窗口中的监控胶囊与浮层
  const cleanRes = await core.hotCleanupRunningWindows();
  if (cleanRes.cleaned > 0) {
    console.log(`[3/3] 已通过 CDP 实时清理 ${cleanRes.cleaned} 个活动窗口中的扩展界面`);
  } else if (core.isAgRunning(agPaths)) {
    console.log('[3/3] 已通知运行中的主进程钩子自动移除活动窗口扩展界面（重启后彻底释放主进程钩子）');
  } else {
    console.log('[3/3] 清理完成');
  }

  console.log('================================================================');
  console.log('  ✓ 卸载完成，已无损还原！');
  console.log('================================================================');
}

main().catch((err) => {
  console.error('\n[卸载出错]:', err?.message || err);
  process.exit(1);
});
