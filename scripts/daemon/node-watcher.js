/**
 * Antigravity Harness Stats - Win11 24H2+ 无 VBScript 环境的零依赖原生 Node 自愈守护器
 *
 * 当系统禁用或移除了 vbscript.dll / WSH 时，由无黑框计划任务 / 主进程自检托管运行：
 *   - 采用 2500ms 轻量元数据巡检（仅 stat app.asar），检测到更新/安装器/联接异常时切入 400ms~600ms 高敏模式；
 *   - 通过原子 'wx' PID 锁 + 所有权 token 保证单实例互斥，杜绝多进程并发竞态；
 *   - 校验 live_main_hook.json 信标 PID 真实存活，防止陈旧死进程信标掩盖未补丁新实例；
 *   - 完整支持缺失目录联接恢复与客户端退出后的离线联接恢复。
 */

'use strict';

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

const { ofs, HARNESS_DATA_DIR, LOCAL_APPDATA, LIVE_MAIN_HOOK_FILE, getAgPaths } = core;

const ownedLockTokens = new Map();

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function parsePidLockContent(raw) {
  const lines = String(raw || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim());
  const pid = parseInt(lines[0] || '', 10);
  const token = lines[1] || '';
  return {
    pid: Number.isInteger(pid) && pid > 0 ? pid : 0,
    token
  };
}

/**
 * 原子排他 ('wx') 单实例 PID 锁：
 * 写入 `<pid>\n<token>`（首行为纯整数，完全向下兼容 parseInt 读取），
 * 仅在既有 PID 已死亡或为陈旧空锁时原子清理并重试，杜绝并发启动 TOCTOU 竞态。
 */
function acquireSingletonPidLock(options = {}) {
  const pidFile = options.pidFile || NODE_WATCHER_PID_FILE;
  const fsApi = options._fs || ofs;
  const isPidAliveFn = options._isPidAlive || isPidAlive;
  const sleepFn = options._sleepSync || core.sleepSync;
  const selfPid = Number.isInteger(Number(options.selfPid)) ? Number(options.selfPid) : process.pid;
  const lockKey = path.resolve(pidFile).toLowerCase();
  const lockToken = `${selfPid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  try {
    const dir = path.dirname(pidFile);
    if (dir && !fsApi.existsSync(dir)) {
      fsApi.mkdirSync(dir, { recursive: true });
    }
  } catch {
    return false;
  }

  for (let attempt = 0; attempt < 4; attempt++) {
    let fd = null;
    let created = false;
    try {
      fd = fsApi.openSync(pidFile, 'wx');
      created = true;
      fsApi.writeFileSync(fd, `${selfPid}\n${lockToken}\n`, 'utf8');
      fsApi.closeSync(fd);
      fd = null;
      ownedLockTokens.set(lockKey, { pid: selfPid, token: lockToken });
      return true;
    } catch (err) {
      if (fd !== null) {
        try {
          fsApi.closeSync(fd);
        } catch {}
        fd = null;
      }
      if (created) {
        try {
          fsApi.unlinkSync(pidFile);
        } catch {}
        return false;
      }
      if (!err || err.code !== 'EEXIST') {
        return false;
      }

      // 锁文件已存在：检查持有者是否仍存活
      let existing = { pid: 0, token: '' };
      let fileAgeMs = Infinity;
      try {
        const raw = fsApi.readFileSync(pidFile, 'utf8');
        existing = parsePidLockContent(raw);
        if (!existing.pid) {
          try {
            const st = fsApi.statSync(pidFile);
            fileAgeMs = Math.max(0, Date.now() - (st.mtimeMs || 0));
          } catch {}
        }
      } catch (readErr) {
        if (readErr && readErr.code === 'ENOENT') {
          continue;
        }
        return false;
      }

      if (existing.pid === selfPid) {
        const prevOwned = ownedLockTokens.get(lockKey);
        if (!prevOwned || !existing.token || existing.token === prevOwned.token) {
          ownedLockTokens.set(lockKey, { pid: selfPid, token: existing.token || lockToken });
          return true;
        }
      }

      if (existing.pid > 0 && isPidAliveFn(existing.pid)) {
        return false;
      }

      // 另一进程刚刚 open('wx') 尚未完成写入时短暂退避，避免误删新生锁文件
      if (!existing.pid && fileAgeMs < 500 && attempt < 3) {
        sleepFn(60);
        continue;
      }

      try {
        fsApi.unlinkSync(pidFile);
      } catch (unlinkErr) {
        if (!unlinkErr || unlinkErr.code !== 'ENOENT') {
          return false;
        }
      }
    }
  }
  return false;
}

function releaseSingletonPidLock(options = {}) {
  const pidFile = options.pidFile || NODE_WATCHER_PID_FILE;
  const fsApi = options._fs || ofs;
  const selfPid = Number.isInteger(Number(options.selfPid)) ? Number(options.selfPid) : process.pid;
  const lockKey = path.resolve(pidFile).toLowerCase();
  const owned = ownedLockTokens.get(lockKey);
  ownedLockTokens.delete(lockKey);

  try {
    if (!fsApi.existsSync(pidFile)) return;
    const cur = parsePidLockContent(fsApi.readFileSync(pidFile, 'utf8'));
    if (cur.pid !== selfPid) return;
    if (owned?.token && cur.token && cur.token !== owned.token) return;
    fsApi.unlinkSync(pidFile);
  } catch {}
}

function readTrimmed(filePath, fsApi = ofs) {
  try {
    return fsApi.existsSync(filePath) ? fsApi.readFileSync(filePath, 'utf8').trim() : '';
  } catch {
    return '';
  }
}

function normalizeWinDir(p) {
  if (!p || typeof p !== 'string') return '';
  return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
}

/**
 * 执行单轮守护巡检（支持依赖注入便于单元测试全分支验证）
 */
async function runWatcherTick(loopState, deps = {}) {
  const fsApi = deps.ofs || ofs;
  const getAgPathsFn = deps.getAgPaths || getAgPaths;
  const isAgRunningFn = deps.isAgRunning || core.isAgRunning;
  const isPidAliveFn = deps.isPidAlive || isPidAlive;
  const readBeaconFn = deps.readLiveMainHookBeacon || core.readLiveMainHookBeacon;
  const detectJunctionTargetFn = deps.detectAndSaveJunctionTarget || core.detectAndSaveJunctionTarget;
  const isDirectoryJunctionFn = deps.isDirectoryJunction || core.isDirectoryJunction;
  const ensureJunctionFn = deps.ensureProgramDirectoryJunction || core.ensureProgramDirectoryJunction;
  const executeHealOnceFn = deps.executeHealOnce || executeHealOnce;
  const appendLogFn = deps.appendLog || appendLog;
  const defaultAgDir = deps.defaultAgDir || path.join(LOCAL_APPDATA, 'Programs', 'Antigravity');
  const stateFilePath = deps.stateFilePath || STATE_FILE_PATH;
  const guardianStateFilePath = deps.guardianStateFilePath || GUARDIAN_STATE_FILE_PATH;
  const fingerprintStateFilePath = deps.fingerprintStateFilePath || FINGERPRINT_STATE_FILE_PATH;
  const liveHookFilePath = deps.liveHookFilePath || LIVE_MAIN_HOOK_FILE;

  let action = 'idle';
  let hasPendingJunctionRestore = false;

  try {
    const agPaths = getAgPathsFn();
    const junctionTarget = detectJunctionTargetFn();
    const hasConfiguredJunction = Boolean(
      junctionTarget &&
        normalizeWinDir(junctionTarget) !== normalizeWinDir(defaultAgDir) &&
        fsApi.existsSync(junctionTarget)
    );

    // 1. 缺失安装目录 / 缺失系统联接秒级自愈（与 harness_guardian.vbs Case 1 对齐）
    if (hasConfiguredJunction && !fsApi.existsSync(defaultAgDir)) {
      loopState.stableCycles = 0;
      action = 'restore_missing_junction';
      await executeHealOnceFn({ allowLiveHotInject: true });
      return { action, delayMs: 400 };
    }

    if (fsApi.existsSync(agPaths.asarPath) && fsApi.existsSync(agPaths.agExePath)) {
      const st = fsApi.statSync(agPaths.asarPath);
      const curSize = String(st.size);
      const curMtime = Math.floor(st.mtimeMs || 0);
      const curFp = `${st.size}|${curMtime}`;
      const expSize = readTrimmed(stateFilePath, fsApi);
      const guardSize = readTrimmed(guardianStateFilePath, fsApi);
      const expFp = readTrimmed(fingerprintStateFilePath, fsApi);
      const missingScript = !fsApi.existsSync(agPaths.deployScriptPath);

      const needPatch =
        !expSize ||
        curSize !== expSize ||
        !guardSize ||
        curSize !== guardSize ||
        (expFp && curFp !== expFp) ||
        missingScript;

      const agRunning = isAgRunningFn(agPaths);
      let needLiveAudit = false;
      let pendingLiveKey = '';

      if (!needPatch && agRunning) {
        const beacon = readBeaconFn(liveHookFilePath);
        const beaconPid = Number(beacon?.pid || 0);
        const beaconPidAlive = Number.isInteger(beaconPid) && beaconPid > 0 && isPidAliveFn(beaconPid);
        const beaconAsarMatches = Boolean(
          beacon &&
            beacon.asarSize === st.size &&
            (!beacon.asarMtimeMs || Math.abs(Number(beacon.asarMtimeMs) - curMtime) <= 2000)
        );
        const liveKey = `${curFp}|${beaconPidAlive ? beaconPid : 'no-live-beacon'}`;
        if ((!beacon || !beaconPidAlive || !beaconAsarMatches) && liveKey !== loopState.lastLiveCheckKey) {
          needLiveAudit = true;
          pendingLiveKey = liveKey;
        }
      } else if (!agRunning) {
        loopState.lastLiveCheckKey = '';
      }

      if (needPatch || needLiveAudit) {
        loopState.stableCycles = 0;
        if (!needPatch || curFp !== loopState.lastFailFp || loopState.failCount < 6) {
          action = needPatch ? 'heal_patch' : 'live_audit';
          const res = await executeHealOnceFn({ allowLiveHotInject: true });
          if (res && res.ok) {
            loopState.lastFailFp = '';
            loopState.failCount = 0;
            if (pendingLiveKey) loopState.lastLiveCheckKey = pendingLiveKey;
          } else if (res && res.reason === 'installer_running') {
            // 安装包运行中让路：不得锁死 lastLiveCheckKey，待安装包结束后须继续复核运行态信标
            action = 'installer_wait';
          } else {
            if (pendingLiveKey) loopState.lastLiveCheckKey = pendingLiveKey;
            loopState.failCount = loopState.lastFailFp === curFp ? loopState.failCount + 1 : 1;
            loopState.lastFailFp = curFp;
          }
        }
      } else if (
        hasConfiguredJunction &&
        fsApi.existsSync(defaultAgDir) &&
        !isDirectoryJunctionFn(defaultAgDir)
      ) {
        // 2. 离线目录联接恢复（与 harness_guardian.vbs Case 2 对齐）：客户端退出后立即恢复被冲毁的联接
        hasPendingJunctionRestore = true;
        if (!agRunning) {
          loopState.stableCycles = 0;
          action = 'restore_offline_junction';
          const jRes = ensureJunctionFn({
            allowLiveEvict: false,
            skipSyncIfAsarMatches: false
          });
          if (jRes && jRes.status && jRes.status.startsWith('repaired')) {
            appendLogFn(`原生 Node 守护已离线恢复系统目录联接 (${jRes.status}): -> ${jRes.target}`);
            hasPendingJunctionRestore = false;
          }
        }
      } else if (loopState.stableCycles < 100) {
        loopState.stableCycles++;
      }
    }
  } catch (err) {
    appendLogFn(`原生 Node 守护巡检异常: ${err?.message || err}`);
    action = 'error';
  }

  let delayMs = loopState.stableCycles >= 6 ? 2500 : 400;
  if (hasPendingJunctionRestore && delayMs > 600) {
    delayMs = 600;
  }
  return { action, delayMs };
}

async function runWatcherLoop() {
  if (!acquireSingletonPidLock()) {
    process.exit(0);
  }

  process.on('exit', () => releaseSingletonPidLock());
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));

  appendLog(`原生 Node 自愈守护进程已启动 (PID=${process.pid})`);

  const loopState = {
    stableCycles: 0,
    lastLiveCheckKey: '',
    lastFailFp: '',
    failCount: 0
  };

  while (true) {
    const { delayMs } = await runWatcherTick(loopState);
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
  parsePidLockContent,
  acquireSingletonPidLock,
  releaseSingletonPidLock,
  runWatcherTick,
  runWatcherLoop
};
