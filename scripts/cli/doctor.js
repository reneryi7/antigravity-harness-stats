/**
 * Antigravity Harness Stats - 全维度环境诊断与一键修复工具 (doctor.js)
 * 支持参数：
 *   --fix             执行编译与 Patch-First 自动修复
 *   --relaunch        搭配 --fix 使用，在需要时平滑重启客户端激活新信标
 *   --check-bundle    校验源码与 src/harness-stats.js 及已部署 resources/harness-stats.js 字节一致性
 *   --reset-junction  安全清除扩展持久化的 junction_target.txt 联接记忆并汇报当前系统联接状态
 */

'use strict';

const crypto = require('crypto');
const path = require('path');
const { execSync } = require('child_process');
const core = require('../core');
const daemon = require('../daemon');
const { buildBundle } = require('../build/bundle-compiler');

const { ofs } = core;
const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');

function sha256Short(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
}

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

function formatUptimeHuman(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '未知';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分 ${sec % 60} 秒`;
  const hr = Math.floor(min / 60);
  return `${hr} 小时 ${min % 60} 分`;
}

function precheckDoctorFixWritable(agPaths, coreApi = core) {
  const fsApi = coreApi.ofs || ofs;
  if (!fsApi.existsSync(agPaths.asarPath)) {
    coreApi.ensureProgramDirectoryJunction?.({ allowLiveEvict: true });
    agPaths = coreApi.getAgPaths ? coreApi.getAgPaths() : agPaths;
  }
  const writeCheck = coreApi.checkResourcesDirectoryWritable(agPaths.resourcesDir);
  return { agPaths, writeCheck };
}

/**
 * 校验工作区前端源码 -> src/harness-stats.js -> 已部署 resources/harness-stats.js 双段字节一致性
 */
function checkBundleConsistency(options = {}) {
  const workspaceRoot = path.resolve(options.workspaceRoot || WORKSPACE_ROOT);
  const coreApi = options.coreApi || core;
  const fsApi = options._fs || coreApi.ofs || ofs;
  const buildBundleFn = options.buildBundleFn || buildBundle;
  const agPaths = options.agPaths || coreApi.getAgPaths();

  const bootstrapPath = path.join(workspaceRoot, 'src', 'frontend', 'bootstrap.js');
  const bundlePath = path.join(workspaceRoot, 'src', 'harness-stats.js');
  const deployPath = agPaths.deployScriptPath;

  let sourceVsBundle;
  if (fsApi.existsSync(bootstrapPath)) {
    try {
      const checkRes = buildBundleFn({ silent: true, check: true });
      sourceVsBundle = {
        ok: true,
        status: 'matched',
        moduleCount: checkRes.moduleCount,
        bytes: checkRes.bytes,
        version: checkRes.version
      };
    } catch (err) {
      sourceVsBundle = {
        ok: false,
        status: 'mismatch',
        error: err?.message || String(err)
      };
    }
  } else {
    sourceVsBundle = {
      ok: true,
      status: 'no_source',
      reason: '未检测到 src/frontend 源码目录（纯发布包环境，跳过源码编译校验）'
    };
  }

  let bundleVsDeploy;
  if (!fsApi.existsSync(bundlePath)) {
    bundleVsDeploy = {
      ok: false,
      status: 'bundle_missing',
      bundlePath,
      deployPath,
      error: `工作区缺少编译产物: ${bundlePath}`
    };
  } else {
    const bundleBuf = fsApi.readFileSync(bundlePath);
    const bundleSha256 = sha256Short(bundleBuf);
    if (!fsApi.existsSync(deployPath)) {
      bundleVsDeploy = {
        ok: false,
        status: 'deploy_missing',
        bundlePath,
        deployPath,
        bundleBytes: bundleBuf.length,
        bundleSha256,
        error: `未找到已部署脚本: ${deployPath}`
      };
    } else {
      const deployBuf = fsApi.readFileSync(deployPath);
      const deploySha256 = sha256Short(deployBuf);
      const matched = bundleBuf.equals(deployBuf);
      bundleVsDeploy = {
        ok: matched,
        status: matched ? 'matched' : 'mismatch',
        bundlePath,
        deployPath,
        bundleBytes: bundleBuf.length,
        deployBytes: deployBuf.length,
        bundleSha256,
        deploySha256
      };
    }
  }

  return {
    ok: Boolean(sourceVsBundle.ok && bundleVsDeploy.ok),
    sourceVsBundle,
    bundleVsDeploy
  };
}

function printBundleConsistencyReport(res, logFn = console.log) {
  logFn('【产物一致性校验 (--check-bundle)】:');
  const s = res.sourceVsBundle;
  if (s.status === 'matched') {
    logFn(
      `  ✓ [工作区源码 <-> src/harness-stats.js] 字节完全一致 (${s.moduleCount} 模块, v${s.version}, ${(s.bytes / 1024).toFixed(1)} KB)`
    );
  } else if (s.status === 'no_source') {
    logFn(`  ℹ [工作区源码 <-> src/harness-stats.js] ${s.reason}`);
  } else {
    logFn(`  ✗ [工作区源码 <-> src/harness-stats.js] 不一致: ${s.error}`);
    logFn('    ↳ 建议执行: npm run build 重新编译单文件产物');
  }

  const d = res.bundleVsDeploy;
  if (d.status === 'matched') {
    logFn(
      `  ✓ [src/harness-stats.js <-> 已部署脚本] 字节完全一致 (${(d.bundleBytes / 1024).toFixed(1)} KB, sha256:${d.bundleSha256})`
    );
    logFn(`    - 已部署路径: ${d.deployPath}`);
  } else if (d.status === 'bundle_missing') {
    logFn(`  ✗ [src/harness-stats.js <-> 已部署脚本] 缺少工作区产物: ${d.bundlePath}`);
    logFn('    ↳ 建议执行: npm run build');
  } else if (d.status === 'deploy_missing') {
    logFn(`  ✗ [src/harness-stats.js <-> 已部署脚本] 已部署脚本缺失: ${d.deployPath}`);
    logFn('    ↳ 建议执行: npm run install-ext 或 npm run doctor:fix');
  } else {
    logFn(
      `  ✗ [src/harness-stats.js <-> 已部署脚本] 字节不一致 (工作区 ${d.bundleBytes}B sha256:${d.bundleSha256} vs 已部署 ${d.deployBytes}B sha256:${d.deploySha256})`
    );
    logFn(`    - 已部署路径: ${d.deployPath}`);
    logFn('    ↳ 建议执行: npm run doctor:fix 同步最新产物至客户端目录');
  }

  logFn('\n================================================================');
  if (res.ok) {
    logFn('  ✓ 检查结论：源码、工作区产物与已部署脚本 100% 字节一致！');
  } else {
    logFn('  ✗ 检查结论：检测到产物不一致或部署缺失，请按上方建议执行构建/修复。');
  }
  logFn('================================================================');
}

function runResetJunctionAction(options = {}) {
  const coreApi = options.coreApi || core;
  const logFn = options.logFn || console.log;
  const res = coreApi.resetPersistedJunctionMemory(options);

  logFn('【重置扩展目录联接记忆 (--reset-junction)】:');
  logFn(`  - 扩展记忆文件 : ${res.filePath}`);
  if (!res.ok) {
    logFn(`  ✗ 安全中止：记忆文件路径异常 (${res.reason})，未执行任何删除操作`);
  } else if (res.removed) {
    logFn(
      `  ✓ 已安全清除扩展持久化的 junction_target.txt 联接记忆${res.previousTarget ? ` (原记录目标: ${res.previousTarget})` : ''}`
    );
  } else {
    logFn('  ℹ 未发现已保存的扩展联接记忆文件（无需清理）');
  }
  logFn('  ℹ 安全保障：严禁且未删除/修改任何已有安装目录或真实 NTFS 系统目录联接。');

  if (res.companionFileExists) {
    logFn(
      `  ℹ 只读提示：检测到伴随汉化补丁目录仍存在独立记忆文件 (${res.companionFilePath}${res.companionTarget ? ` -> ${res.companionTarget}` : ''})，未越权改动。`
    );
  }

  logFn('\n  当前系统目录联接实测状态:');
  if (res.platform !== 'win32') {
    logFn('  ℹ 非 Windows 平台无 NTFS 目录联接项。');
  } else if (!res.currentLinks || res.currentLinks.length === 0) {
    logFn('  ℹ 未检测到相关目录。');
  } else {
    for (const item of res.currentLinks) {
      if (!item.exists) {
        logFn(`  - [不存在] ${item.label}: ${item.path}`);
      } else if (item.isLink && item.targetExists) {
        logFn(`  ✓ [真实系统联接保留完好] ${item.label} -> ${item.target}`);
      } else if (item.isLink && !item.targetExists) {
        logFn(`  ⚠ [系统联接目标缺失] ${item.label}: ${item.path} -> ${item.target}`);
      } else {
        logFn(`  ✓ [标准本地目录] ${item.label}: ${item.path}`);
      }
    }
  }

  logFn('\n================================================================');
  logFn(
    res.ok
      ? '  ✓ 联接记忆重置完成（已完整保留用户安装目录与真实系统联接）。'
      : '  ✗ 联接记忆重置未完成，请检查上述提示。'
  );
  logFn('================================================================');
  return res;
}

async function runDoctor(argv = process.argv.slice(2), deps = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const shouldFix = args.includes('--fix');
  const shouldRelaunch = args.includes('--relaunch');
  const shouldCheckBundle = args.includes('--check-bundle');
  const shouldResetJunction = args.includes('--reset-junction');
  const coreApi = deps.coreApi || core;
  const daemonApi = deps.daemonApi || daemon;
  const fsApi = deps._fs || coreApi.ofs || ofs;
  const buildBundleFn = deps.buildBundleFn || buildBundle;
  const workspaceRoot = path.resolve(deps.workspaceRoot || WORKSPACE_ROOT);
  const logFn = deps.logFn || console.log;
  const errFn = deps.errFn || console.error;

  logFn('================================================================');
  logFn(`  Antigravity Harness Stats v${coreApi.EXT_VERSION} - 全维度环境诊断与修复`);
  logFn('================================================================\n');

  let resetResult = null;
  if (shouldResetJunction) {
    resetResult = runResetJunctionAction({
      ...deps,
      coreApi,
      _fs: fsApi,
      logFn
    });
    if (!shouldFix && !shouldCheckBundle) {
      return { ok: resetResult.ok, resetResult };
    }
    logFn('');
  }

  if (shouldFix) {
    const precheck = precheckDoctorFixWritable(coreApi.getAgPaths(), coreApi);
    if (!precheck.writeCheck.writable) {
      errFn('================================================================');
      errFn('  [权限不足] 当前安装目录位于受系统保护路径，--fix 需要写入权限：');
      errFn(`  目标目录: ${precheck.agPaths.resourcesDir}`);
      errFn(`  详细信息: ${precheck.writeCheck.code || precheck.writeCheck.reason}`);
      errFn('  解决方法: 请右键点击「一键体检与修复.bat」，选择「以管理员身份运行」！');
      errFn('================================================================');
      if (deps.noProcessExit) {
        return { ok: false, reason: 'not_writable' };
      }
      process.exit(1);
    }

    logFn('▶ 正在执行编译与 Patch-First 自动修复 (--fix)...\n');
    if (fsApi.existsSync(path.join(workspaceRoot, 'src', 'frontend', 'bootstrap.js'))) {
      buildBundleFn({ silent: true });
    }
    daemonApi.installAutoHealService(workspaceRoot);
    await daemonApi.executeHealOnce({
      allowLiveHotInject: true,
      syncHooks: true,
      allowAutoRelaunch: false
    });
    if (shouldRelaunch) {
      const agPathsNow = coreApi.getAgPaths();
      const liveNow = coreApi.inspectLiveAntigravityState(agPathsNow.installDir);
      if (liveNow.mainRunning && !liveNow.mainHookActive) {
        logFn('▶ 检测到显式 --relaunch 参数且当前客户端尚未激活新主进程信标，正在平滑重启...');
        const r = coreApi.gracefulRelaunchAntigravity(agPathsNow.installDir, {
          mainPids: liveNow.allMainPids
        });
        logFn(r.ok ? '✓ 客户端平滑重启完成' : `⚠ 重启未能完成: ${r.reason}`);
      }
    }
    logFn('✓ 自动修复执行完毕，开始复核各项健康指标：\n');
  }

  if (shouldCheckBundle) {
    const bundleRes = checkBundleConsistency({
      workspaceRoot,
      coreApi,
      _fs: fsApi,
      buildBundleFn,
      agPaths: deps.agPaths || coreApi.getAgPaths()
    });
    printBundleConsistencyReport(bundleRes, logFn);
    const combinedOk = Boolean((resetResult ? resetResult.ok : true) && bundleRes.ok);
    return { ok: combinedOk, bundleResult: bundleRes, ...(resetResult ? { resetResult } : {}) };
  }

  const agPaths = coreApi.getAgPaths();

  // 1. 安装路径与目录联接状态
  logFn('【1】Antigravity 安装路径与系统目录联接状态:');
  logFn(`  - 识别安装目录 : ${agPaths.installDir}`);
  const writeCheck = coreApi.checkResourcesDirectoryWritable(agPaths.resourcesDir);
  logFn(
    `  - 目录写入权限 : ${
      writeCheck.writable
        ? '✓ 正常可写'
        : `⚠ 受限 (${writeCheck.code || writeCheck.reason}，需管理员权限)`
    }`
  );

  let brokenCriticalLinks = 0;
  if (process.platform === 'win32') {
    const links = coreApi.inspectAllCrossDriveLinks();
    for (const item of links) {
      if (!item.exists) {
        continue;
      } else if (item.isLink && item.targetExists) {
        logFn(`  ✓ [系统联接正常] ${item.label} -> ${item.target}`);
      } else if (item.isLink && !item.targetExists) {
        logFn(`  ✗ [联接目标缺失] ${item.label}: ${item.path} -> ${item.target}`);
        if (item.critical) brokenCriticalLinks++;
      } else {
        const configuredTarget = item.path.toLowerCase().endsWith('\\programs\\antigravity')
          ? coreApi.detectAndSaveJunctionTarget()
          : null;
        if (configuredTarget) {
          logFn(
            `  ⏳ [待退出自动恢复联接] ${item.label} (原系统联接指向 ${configuredTarget})`
          );
        } else {
          logFn(`  ✓ [标准本地目录] ${item.label}`);
        }
      }
    }
  }

  // 2. 安装包与 ASAR 三通道注入体检
  logFn('\n【2】核心归档 (app.asar) 与三通道引导状态:');
  const asarInfo = coreApi.inspectAsarFile(agPaths.asarPath);
  const deployJsExists = fsApi.existsSync(agPaths.deployScriptPath);
  const zhTarget = coreApi.detectZhPatchInstallTarget();
  if (!asarInfo.exists) {
    logFn(`  ✗ 未找到 app.asar: ${agPaths.asarPath}`);
  } else {
    logFn(
      `  - 客户端版本     : v${asarInfo.version || '未知'} (${(asarInfo.size / 1024 / 1024).toFixed(2)} MB)`
    );
    logFn(
      `  - 外置扩展脚本   : ${deployJsExists ? '✓ 已就绪 (resources/harness-stats.js)' : '✗ 缺失'}`
    );
    logFn(`  - 通道1 Preload  : ${asarInfo.hasHarnessPreload ? '✓ 已注入' : '✗ 未注入'}`);
    logFn(
      `  - 通道2 Main全局 : ${asarInfo.hasHarnessMain ? '✓ 已注入 (含运行态信标、原生热重载 & 更新接管)' : '✗ 未注入'}`
    );
    logFn(
      `  - 通道3 Utils窗口: ${asarInfo.hasHarnessUtils ? '✓ 已注入 (兼容 v2.35 ~ v2.38+)' : '✗ 未注入'}`
    );
    logFn(
      `  - 本地汉化协同   : ${
        asarInfo.hasZhPatch
          ? `✓ 已检测到汉化补丁并无损共存 (${zhTarget ? zhTarget.generation + ' 入口已对齐' : 'ASAR 已汉化'})`
          : zhTarget
            ? `⚠ 检测到本地汉化 ${zhTarget.generation} 但当前 ASAR 未汉化（运行 --fix 可协同修复）`
            : 'ℹ 标准独立模式（扩展自身原生全中文）'
      }`
    );
  }

  const fuseInfo = coreApi.inspectElectronFuses(agPaths);
  if (fuseInfo.found) {
    const asarIntegText =
      fuseInfo.enableEmbeddedAsarIntegrityValidation === true
        ? '⚠ 已启用 (可能阻止修改后的 app.asar 启动)'
        : '✓ 未启用';
    const runAsNodeText =
      fuseInfo.runAsNode === true
        ? '✓ 已启用 (支持无 Node.js 兜底)'
        : '⚠ 已禁用 (无独立 Node.js 时无法复用客户端运行脚本)';
    logFn(`  - Electron Fuses : AsarIntegrity=${asarIntegText} | RunAsNode=${runAsNodeText}`);
  } else {
    logFn(`  - Electron Fuses : ℹ 未探测到 (${fuseInfo.reason || 'unknown'})`);
  }

  const macSignInfo = coreApi.inspectMacCodeSigningStatus(agPaths);
  if (macSignInfo.applicable) {
    logFn(
      `  - macOS 代码签名 : ${
        !macSignInfo.signed
          ? 'ℹ 未签名'
          : macSignInfo.adhoc
            ? `✓ 临时签名 (ad-hoc${macSignInfo.signatureValid ? '' : ', 校验未通过'})`
            : `⚠ 正式签名 (${macSignInfo.authority || 'Signed'}, 校验=${macSignInfo.signatureValid ? '有效' : '已失效'})`
      }`
    );
    if (macSignInfo.warning) {
      logFn(`    ↳ 提示: ${macSignInfo.warning}`);
    }
  }

  // 3. 后台更新接管与高敏低功耗守护状态
  logFn('\n【3】后台更新接管与高敏自愈守护状态:');
  const daemonCfg = daemonApi.loadDaemonConfig();
  if (process.platform === 'win32') {
    const wscriptOk = daemonApi.isWscriptAvailable();
    const daemonMode = daemonApi.getActiveDaemonMode();
    const daemonAlive = daemonMode !== 'none';
    const hasRegRun = checkRegistryRunExists(daemonApi.TASK_AND_REG_NAME);
    const hasTask = checkScheduledTaskExists(daemonApi.TASK_AND_REG_NAME);
    const hasRunnerVbs = fsApi.existsSync(daemonApi.UPDATE_RUNNER_VBS_PATH);
    logFn(
      `  - 系统 VBScript 支持               : ${wscriptOk ? '✓ 可用' : 'ℹ 已禁用 (自动切换原生 Node 守护)'}`
    );
    logFn(
      `  - 后台自愈守护进程                 : ${
        daemonAlive
          ? `✓ 运行中 (${daemonMode === 'vbs' ? 'VBS 2.5s稳态/350ms战备' : '原生 Node 守护'})`
          : '✗ 未运行'
      }`
    );
    logFn(
      `  - 软件内静默更新代理 (update_runner): ${hasRunnerVbs ? '✓ 已就绪' : wscriptOk ? '✗ 未部署' : 'ℹ 无 VBS 模式下由原生守护接管'}`
    );
    logFn(
      `  - 开机自启项 & 计划任务保活        : ${hasRegRun || hasTask ? '✓ 已启用' : 'ℹ 未注册'}`
    );
    logFn(
      `  - 手动更新自动重载策略             : ${daemonCfg.manualUpdateRelaunchPolicy} (冷启动阈值 ${daemonCfg.coldStartMaxUptimeSec}s · Toast通知=${daemonCfg.toastNotifications ? '开' : '关'})`
    );
  } else {
    logFn('  ℹ 非 Windows 平台采用纯 ASAR 三通道静态引导模式');
  }

  // 4. 当前运行实例状态（基于 live_main_hook.json 主进程运行态真值核验）
  logFn('\n【4】当前运行实例状态（运行态信标真值核验）:');
  const liveProc = coreApi.inspectLiveAntigravityState(agPaths.installDir);
  const running = liveProc.mainRunning || coreApi.isAgRunning(agPaths);
  const live = await coreApi.inspectLiveWindowsState();

  if (liveProc.installerRunning) {
    logFn(`  ⏳ 检测到 Antigravity 安装包正在运行 (PID: ${liveProc.installerPids.join(', ')})`);
  }

  if (!running && !live.port) {
    logFn('  ℹ 当前未检测到正在运行的 Antigravity 客户端实例');
  } else {
    if (liveProc.supported && liveProc.mainRunning) {
      const uptimeStr = formatUptimeHuman(liveProc.mainUptimeMs);
      logFn(`  - 客户端主进程   : PID ${liveProc.mainPid} (已运行 ${uptimeStr})`);
      if (liveProc.mainHookActive) {
        const hb = liveProc.hookBeacon;
        logFn(
          `  - 主进程补丁信标 : ✓ 已激活 (扩展 v${hb?.extVersion || '?'} · 客户端 v${hb?.appVersion || '?'} · watchFile 原生热推在线)`
        );
      } else {
        logFn(
          '  - 主进程补丁信标 : ⚠ 未激活（当前客户端实例启动于旧版引导或原版 ASAR；重启一次即可完整激活，或运行 npm run doctor:fix -- --relaunch）'
        );
      }
      if (zhTarget) {
        logFn(
          `  - 汉化主进程信标 : ${liveProc.zhHookActive ? '✓ 已激活' : 'ℹ 待下次重启激活（或当前运行旧版 v4.0 钩子）'}`
        );
      }
    } else if (running && !live.port) {
      logFn('  ℹ Antigravity 正在运行（当前平台不支持 CIM 进程信标核验）');
    }

    if (live.port) {
      logFn(`  - DevToolsActivePort : ${live.port} (检测到 ${live.pages.length} 个主界面窗口)`);
      live.pages.forEach((p, idx) => {
        const barInfo = p.hasBottomBar
          ? p.bottomBarsCount > 1
            ? `✓ (${p.bottomBarsCount}分屏)`
            : '✓'
          : '待加载';
        logFn(
          `  - 窗口 #${idx + 1}: 扩展=${p.version ? '✓ v' + p.version : '✗ 未加载'} | 顶栏按钮=${
            p.hasTopSummaryBtn ? '✓' : '隐藏/待加载'
          } | 底部胶囊栏=${barInfo}`
        );
      });
    }
  }

  const recentLogs = daemonApi.readRecentLogs(3);
  if (recentLogs.length > 0) {
    logFn('\n【5】最近自愈日志摘要:');
    recentLogs.forEach((line) => logFn(`  ${line}`));
  }

  const allHealthy =
    brokenCriticalLinks === 0 &&
    asarInfo.exists &&
    asarInfo.hasHarnessPreload &&
    asarInfo.hasHarnessMain &&
    asarInfo.hasHarnessUtils &&
    deployJsExists;

  logFn('\n================================================================');
  if (allHealthy && (!liveProc.mainRunning || liveProc.mainHookActive || !liveProc.supported)) {
    logFn('  ✓ 体检结论：全部核心指标 100% 健康！任意启动与手动更新均可稳定自动生效。');
  } else if (allHealthy && liveProc.mainRunning && !liveProc.mainHookActive) {
    logFn('  ⚠ 体检结论：磁盘补丁与后台守护已 100% 就绪，请重启一次 Antigravity 以激活新版主进程信标！');
  } else {
    logFn('  ⚠ 体检结论：发现待修复项，请双击「一键安装.bat」或「一键体检与修复.bat」完成修复。');
  }
  logFn('================================================================');
  return { ok: allHealthy };
}

const isDoctorCliEntry =
  require.main === module ||
  Boolean(
    require.main &&
      require.main.filename &&
      path.resolve(require.main.filename) === path.resolve(__dirname, '..', 'doctor.js')
  );

if (isDoctorCliEntry) {
  runDoctor(process.argv.slice(2))
    .then((res) => {
      if (res && res.ok === false && (process.argv.includes('--check-bundle') || process.argv.includes('--reset-junction'))) {
        process.exit(1);
      }
    })
    .catch((err) => {
      console.error('体检异常:', err);
      process.exit(1);
    });
}

module.exports = {
  precheckDoctorFixWritable,
  checkBundleConsistency,
  printBundleConsistencyReport,
  runResetJunctionAction,
  runDoctor
};
