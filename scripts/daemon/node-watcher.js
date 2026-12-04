/**
 * Antigravity Harness Stats - Win11 24H2+ 无 VBScript 环境的零依赖原生 Node 自愈守护器
 *
 * 当系统禁用或移除了 vbscript.dll / WSH 时，由计划任务隐藏托管运行：
 *   - 采用 2500ms 轻量元数据巡检（仅 stat app.asar），检测到更新/安装器时切入 400ms 高敏战备模式；
 *   - 通过 PID 文件保证单实例互斥；
 *   - 检测到 app.asar 指纹变更、外置脚本缺失或冷启动未补丁实例时自动调用 Patch-First executeHealOnce。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const core = require('../core');
const {
  STATE_FILE_PATH,
  GUARDIAN_STATE_FILE_PATH,
  FINGERPRINT_STATE_FILE_PATH,
  NODE_WATCHER_PID_FILE,
  appendLog
} = require('./state-sync');
const { executeHealOnce } = require('./healer');

const { ofs, HARNESS_DATA_DIR, LIVE_MAIN_HOOK_FILE, getAgPaths } = core;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function acquireSingletonPidLock() {
  try {
    if (!ofs.existsSync(HARNESS_DATA_DIR)) {
      ofs.mkdirSync(HARNESS_DATA_DIR, { recursive: true });
    }
    if (ofs.existsSync(NODE_WATCHER_PID_FILE)) {
      const existingPid = parseInt(ofs.readFileSync(NODE_WATCHER_PID_FILE, 'utf8').trim(), 10);
      if (existingPid && existingPid !== process.pid && isPidAlive(existingPid)) {
        return false;
      }
    }
    ofs.writeFileSync(NODE_WATCHER_PID_FILE, String(process.pid), 'utf8');
    return true;
  } catch {
    return false;
  }
}

function releaseSingletonPidLock() {
  try {
    if (!ofs.existsSync(NODE_WATCHER_PID_FILE)) return;
    const curPid = parseInt(ofs.readFileSync(NODE_WATCHER_PID_FILE, 'utf8').trim(), 10);
    if (curPid === process.pid) {
      ofs.unlinkSync(NODE_WATCHER_PID_FILE);
    }
  } catch {}
}

function readTrimmed(filePath) {
  try {
    return ofs.existsSync(filePath) ? ofs.readFileSync(filePath, 'utf8').trim() : '';
  } catch {
    return '';
  }
}

async function runWatcherLoop() {
  if (!acquireSingletonPidLock()) {
    process.exit(0);
  }

  process.on('exit', releaseSingletonPidLock);
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));

  appendLog(`原生 Node 自愈守护进程已启动 (PID=${process.pid})`);

  let stableCycles = 0;
  let lastLiveCheckKey = '';
  let lastFailFp = '';
  let failCount = 0;

  while (true) {
    try {
      const agPaths = getAgPaths();
      if (ofs.existsSync(agPaths.asarPath) && ofs.existsSync(agPaths.agExePath)) {
        const st = ofs.statSync(agPaths.asarPath);
        const curSize = String(st.size);
        const curFp = `${st.size}|${Math.floor(st.mtimeMs || 0)}`;
        const expSize = readTrimmed(STATE_FILE_PATH);
        const guardSize = readTrimmed(GUARDIAN_STATE_FILE_PATH);
        const expFp = readTrimmed(FINGERPRINT_STATE_FILE_PATH);
        const missingScript = !ofs.existsSync(agPaths.deployScriptPath);

        const needPatch =
          !expSize ||
          curSize !== expSize ||
          !guardSize ||
          curSize !== guardSize ||
          (expFp && curFp !== expFp) ||
          missingScript;

        let needLiveAudit = false;
        if (!needPatch && core.isAgRunning(agPaths)) {
          const beacon = core.readLiveMainHookBeacon(LIVE_MAIN_HOOK_FILE);
          const liveKey = `${curFp}|${beacon ? beacon.pid : 'no-beacon'}`;
          if ((!beacon || beacon.asarSize !== st.size) && liveKey !== lastLiveCheckKey) {
            needLiveAudit = true;
            lastLiveCheckKey = liveKey;
          }
        }

        if (needPatch || needLiveAudit) {
          stableCycles = 0;
          if (!needPatch || curFp !== lastFailFp || failCount < 6) {
            const res = await executeHealOnce({ allowLiveHotInject: true });
            if (res && res.ok) {
              lastFailFp = '';
              failCount = 0;
            } else if (res && res.reason === 'installer_running') {
              // 安装包正在运行，保持 400ms 高敏模式等待安装落盘
            } else {
              failCount = lastFailFp === curFp ? failCount + 1 : 1;
              lastFailFp = curFp;
            }
          }
        } else if (stableCycles < 100) {
          stableCycles++;
        }
      }
    } catch (err) {
      appendLog(`原生 Node 守护巡检异常: ${err?.message || err}`);
    }

    const delayMs = stableCycles >= 6 ? 2500 : 400;
    await new Promise((r) => setTimeout(r, delayMs));
  }
}

if (require.main === module) {
  runWatcherLoop().catch((err) => {
    appendLog(`原生 Node 守护致命异常: ${err?.message || err}`);
    process.exit(1);
  });
}

module.exports = {
  isPidAlive,
  acquireSingletonPidLock,
  releaseSingletonPidLock,
  runWatcherLoop
};
