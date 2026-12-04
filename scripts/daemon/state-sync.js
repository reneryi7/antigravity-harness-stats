/**
 * Antigravity Harness Stats - 守护状态持久化、用户策略配置、256KB 自动轮转日志与自包含同步管理
 */

'use strict';

const path = require('path');
const core = require('../core');

const { ofs, EXT_VERSION, HARNESS_DATA_DIR, getAgPaths } = core;

const STATE_FILE_PATH = path.join(HARNESS_DATA_DIR, 'patched_state.txt');
const GUARDIAN_STATE_FILE_PATH = path.join(HARNESS_DATA_DIR, 'guardian_state.txt');
const FINGERPRINT_STATE_FILE_PATH = path.join(HARNESS_DATA_DIR, 'patched_fingerprint.txt');
const VERIFIED_CDP_FILE_PATH = path.join(HARNESS_DATA_DIR, 'verified_cdp.txt');
const VERSION_FILE_PATH = path.join(HARNESS_DATA_DIR, 'version.txt');
const AG_INSTALL_DIR_FILE = path.join(HARNESS_DATA_DIR, 'ag_install_dir.txt');
const JUNCTION_TARGET_FILE = path.join(HARNESS_DATA_DIR, 'junction_target.txt');
const UPDATE_TASK_FILE = path.join(HARNESS_DATA_DIR, 'update_task.txt');
const DAEMON_CONFIG_FILE = path.join(HARNESS_DATA_DIR, 'daemon_config.json');
const DAEMON_LOCK_FILE = path.join(HARNESS_DATA_DIR, 'daemon.lock');
const NODE_WATCHER_PID_FILE = path.join(HARNESS_DATA_DIR, 'node_watcher.pid');
const RUNNER_LOCK_FILE = path.join(HARNESS_DATA_DIR, 'runner.lock');
const LOG_FILE_PATH = path.join(HARNESS_DATA_DIR, 'auto_heal.log');
const AUTO_HEAL_VBS_PATH = path.join(HARNESS_DATA_DIR, 'harness_guardian.vbs');
const UPDATE_RUNNER_VBS_PATH = path.join(HARNESS_DATA_DIR, 'update_runner.vbs');
const NODE_WATCHER_JS_PATH = path.join(HARNESS_DATA_DIR, 'daemon', 'node-watcher.js');

const REG_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const REG_APPROVED_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
const TASK_AND_REG_NAME = 'AntigravityHarnessStatsAutoHeal';

const MAX_LOG_BYTES = 256 * 1024; // 256 KB 自动轮转上限
const KEEP_LOG_BYTES = 128 * 1024;

const VALID_RELAUNCH_POLICIES = new Set(['auto', 'notify', 'off']);
const DEFAULT_DAEMON_CONFIG = Object.freeze({
  manualUpdateRelaunchPolicy: 'auto', // 'auto' | 'notify' | 'off'
  coldStartMaxUptimeSec: 90,
  toastNotifications: true
});

function sanitizeDaemonConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const policy = VALID_RELAUNCH_POLICIES.has(src.manualUpdateRelaunchPolicy)
    ? src.manualUpdateRelaunchPolicy
    : DEFAULT_DAEMON_CONFIG.manualUpdateRelaunchPolicy;
  const rawUptime = Number(src.coldStartMaxUptimeSec);
  const coldStartMaxUptimeSec = Number.isFinite(rawUptime)
    ? Math.max(15, Math.min(600, Math.round(rawUptime)))
    : DEFAULT_DAEMON_CONFIG.coldStartMaxUptimeSec;
  const toastNotifications =
    typeof src.toastNotifications === 'boolean'
      ? src.toastNotifications
      : DEFAULT_DAEMON_CONFIG.toastNotifications;
  return {
    manualUpdateRelaunchPolicy: policy,
    coldStartMaxUptimeSec,
    toastNotifications
  };
}

function loadDaemonConfig(configPath = DAEMON_CONFIG_FILE) {
  try {
    if (ofs.existsSync(configPath)) {
      const parsed = JSON.parse(ofs.readFileSync(configPath, 'utf8'));
      return sanitizeDaemonConfig(parsed);
    }
  } catch {}
  return { ...DEFAULT_DAEMON_CONFIG };
}

function saveDaemonConfig(partial, configPath = DAEMON_CONFIG_FILE) {
  const merged = sanitizeDaemonConfig({ ...loadDaemonConfig(configPath), ...(partial || {}) });
  try {
    const dir = path.dirname(configPath);
    if (!ofs.existsSync(dir)) {
      ofs.mkdirSync(dir, { recursive: true });
    }
    ofs.writeFileSync(configPath, JSON.stringify(merged, null, 2) + '\n', 'utf8');
  } catch {}
  return merged;
}

/** 写入守护日志（内置 256 KB 自动截断轮转，防止常年使用后日志文件无限膨胀） */
function appendLog(msg) {
  try {
    if (!ofs.existsSync(HARNESS_DATA_DIR)) {
      ofs.mkdirSync(HARNESS_DATA_DIR, { recursive: true });
    }
    if (ofs.existsSync(LOG_FILE_PATH)) {
      try {
        const st = ofs.statSync(LOG_FILE_PATH);
        if (st.size > MAX_LOG_BYTES) {
          const buf = ofs.readFileSync(LOG_FILE_PATH);
          const tail = buf.subarray(Math.max(0, buf.length - KEEP_LOG_BYTES));
          const nlIdx = tail.indexOf(0x0a);
          const cleanTail = nlIdx >= 0 ? tail.subarray(nlIdx + 1) : tail;
          ofs.writeFileSync(LOG_FILE_PATH, cleanTail);
        }
      } catch {}
    }
    const line = `[${new Date().toISOString()}] ${msg}\r\n`;
    ofs.appendFileSync(LOG_FILE_PATH, line, 'utf8');
  } catch {}
}

function readRecentLogs(maxLines = 5, logPath = LOG_FILE_PATH) {
  try {
    if (!ofs.existsSync(logPath)) return [];
    const lines = ofs
      .readFileSync(logPath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return lines.slice(-Math.max(1, maxLines));
  } catch {
    return [];
  }
}

function writeSizeStateFile(filePath, asarPath = getAgPaths().asarPath) {
  try {
    if (!ofs.existsSync(asarPath)) return;
    const stat = ofs.statSync(asarPath);
    if (!ofs.existsSync(HARNESS_DATA_DIR)) {
      ofs.mkdirSync(HARNESS_DATA_DIR, { recursive: true });
    }
    ofs.writeFileSync(filePath, String(stat.size), 'utf8');
  } catch {}
}

function recordFingerprintState(asarPath = getAgPaths().asarPath) {
  try {
    if (!ofs.existsSync(asarPath)) return;
    const stat = ofs.statSync(asarPath);
    if (!ofs.existsSync(HARNESS_DATA_DIR)) {
      ofs.mkdirSync(HARNESS_DATA_DIR, { recursive: true });
    }
    const fp = `${stat.size}|${Math.floor(stat.mtimeMs || 0)}`;
    ofs.writeFileSync(FINGERPRINT_STATE_FILE_PATH, fp, 'utf8');
  } catch {}
}

function recordPatchedState(asarPath = getAgPaths().asarPath) {
  writeSizeStateFile(STATE_FILE_PATH, asarPath);
  recordFingerprintState(asarPath);
}

function recordGuardianState(asarPath = getAgPaths().asarPath) {
  writeSizeStateFile(GUARDIAN_STATE_FILE_PATH, asarPath);
}

function recordInstallMetadata(installDir = core.resolveAgInstallDir()) {
  try {
    if (!ofs.existsSync(HARNESS_DATA_DIR)) {
      ofs.mkdirSync(HARNESS_DATA_DIR, { recursive: true });
    }
    ofs.writeFileSync(VERSION_FILE_PATH, EXT_VERSION, 'utf8');
    if (installDir) {
      ofs.writeFileSync(AG_INSTALL_DIR_FILE, path.resolve(installDir), 'utf8');
    }
    if (!ofs.existsSync(DAEMON_CONFIG_FILE)) {
      saveDaemonConfig(DEFAULT_DAEMON_CONFIG);
    }
    // 清理旧版本遗留的开发目录强耦合文件（去个人化）
    const legacySourceFile = path.join(HARNESS_DATA_DIR, 'source_dir.txt');
    if (ofs.existsSync(legacySourceFile)) {
      try {
        ofs.unlinkSync(legacySourceFile);
      } catch {}
    }
  } catch {}
}

function normalizePortSignature(portSig) {
  return String(portSig || '').replace(/\r?\n/g, '|').trim();
}

function recordVerifiedCdpState(portSig = core.getDevToolsPortSignature()) {
  try {
    const norm = normalizePortSignature(portSig);
    if (!norm) return;
    if (!ofs.existsSync(HARNESS_DATA_DIR)) {
      ofs.mkdirSync(HARNESS_DATA_DIR, { recursive: true });
    }
    ofs.writeFileSync(VERIFIED_CDP_FILE_PATH, `${EXT_VERSION}|${norm}`, 'utf8');
  } catch {}
}

function clearVerifiedCdpState() {
  try {
    if (ofs.existsSync(VERIFIED_CDP_FILE_PATH)) {
      ofs.unlinkSync(VERIFIED_CDP_FILE_PATH);
    }
  } catch {}
}

/** 收集需要自包含持久化至 %APPDATA%\AntigravityHarnessStats 的核心文件映射 */
function collectPersistPairs(workspaceRoot) {
  const pairs = [
    [path.join(workspaceRoot, 'package.json'), path.join(HARNESS_DATA_DIR, 'package.json')],
    [path.join(workspaceRoot, 'src', 'harness-stats.js'), path.join(HARNESS_DATA_DIR, 'harness-stats.js')],
    [path.join(workspaceRoot, 'scripts', 'core.js'), path.join(HARNESS_DATA_DIR, 'core.js')],
    [path.join(workspaceRoot, 'scripts', 'auto-heal-daemon.js'), path.join(HARNESS_DATA_DIR, 'auto-heal-daemon.js')]
  ];
  for (const subDir of ['core', 'daemon']) {
    const srcSub = path.join(workspaceRoot, 'scripts', subDir);
    if (ofs.existsSync(srcSub)) {
      for (const entry of ofs.readdirSync(srcSub)) {
        if (entry.endsWith('.js')) {
          pairs.push([path.join(srcSub, entry), path.join(HARNESS_DATA_DIR, subDir, entry)]);
        }
      }
    }
  }
  return pairs;
}

function syncFilePairs(pairs, onlyIfNewer = false) {
  for (const [src, dst] of pairs) {
    if (!ofs.existsSync(src) || path.resolve(src) === path.resolve(dst)) continue;
    const dstDir = path.dirname(dst);
    if (!ofs.existsSync(dstDir)) {
      ofs.mkdirSync(dstDir, { recursive: true });
    }
    if (onlyIfNewer) {
      const sStat = ofs.statSync(src);
      const dStat = ofs.existsSync(dst) ? ofs.statSync(dst) : null;
      if (dStat && sStat.mtimeMs <= dStat.mtimeMs && sStat.size === dStat.size) {
        continue;
      }
    }
    ofs.copyFileSync(src, dst);
  }
}

function resolvePersistedExtSource() {
  const candidates = [
    path.resolve(__dirname, '..', '..', 'src', 'harness-stats.js'),
    path.resolve(__dirname, '..', 'src', 'harness-stats.js'),
    path.join(HARNESS_DATA_DIR, 'harness-stats.js')
  ];
  for (const c of candidates) {
    if (ofs.existsSync(c)) {
      return ofs.readFileSync(c, 'utf8');
    }
  }
  throw new Error('未找到 harness-stats.js 扩展源码');
}

module.exports = {
  STATE_FILE_PATH,
  GUARDIAN_STATE_FILE_PATH,
  FINGERPRINT_STATE_FILE_PATH,
  VERIFIED_CDP_FILE_PATH,
  VERSION_FILE_PATH,
  AG_INSTALL_DIR_FILE,
  JUNCTION_TARGET_FILE,
  UPDATE_TASK_FILE,
  DAEMON_CONFIG_FILE,
  DAEMON_LOCK_FILE,
  NODE_WATCHER_PID_FILE,
  RUNNER_LOCK_FILE,
  LOG_FILE_PATH,
  AUTO_HEAL_VBS_PATH,
  UPDATE_RUNNER_VBS_PATH,
  NODE_WATCHER_JS_PATH,
  REG_RUN_KEY,
  REG_APPROVED_KEY,
  TASK_AND_REG_NAME,
  DEFAULT_DAEMON_CONFIG,
  sanitizeDaemonConfig,
  loadDaemonConfig,
  saveDaemonConfig,
  appendLog,
  readRecentLogs,
  recordFingerprintState,
  recordPatchedState,
  recordGuardianState,
  recordInstallMetadata,
  normalizePortSignature,
  recordVerifiedCdpState,
  clearVerifiedCdpState,
  collectPersistPairs,
  syncFilePairs,
  resolvePersistedExtSource
};
