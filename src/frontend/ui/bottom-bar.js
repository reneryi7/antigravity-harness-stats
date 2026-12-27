'use strict';

const {
  BOTTOM_BAR_ID,
  BOTTOM_BAR_CLASS,
  BOTTOM_BAR_HOST_CLASS
} = require('../core/constants');
const { INSTANCE_ID, appState } = require('../core/state');
const { getSettings } = require('../core/settings-store');
const {
  formatCompactTokens,
  formatPercent1,
  formatTps1
} = require('../core/formatters');
const { ICONS } = require('../core/icons');
const { resolveQuotaViewModel } = require('../engines/official-quota');
const { hasMeaningfulStats } = require('../engines/trajectory-stats');
const { applyColorSchemeToRoot } = require('./theme-sync');
const {
  createPillButton,
  isAnchorPopoverOpen,
  hidePopoverImmediate,
  updateOpenPopoverInPlace,
  renderAccountQuotaPopover,
  renderSessionStatsPopover,
  renderGlobalTokenPopover,
  renderContextWindowPopover
} = require('./popover');

/** 清理单个宿主输入容器及其直接外层的边距收敛标记 */
function cleanupSingleHostSpacingMarks(inputBox) {
  if (!inputBox) return;
  inputBox.removeAttribute('data-agy-hs-bar-mounted');
  const outer = inputBox.parentElement;
  if (outer && outer !== document.body) {
    outer.removeAttribute('data-agy-hs-outer-compact');
    outer.removeAttribute('data-agy-hs-outer-checked');
  }
}

/** 清理全部宿主输入容器上的边距收敛标记，无损恢复原生留白 */
function cleanupBottomBarHostMarks() {
  if (typeof document === 'undefined') return;
  document
    .querySelectorAll('[data-agy-hs-bar-mounted], [data-agy-hs-outer-compact], [data-agy-hs-outer-checked]')
    .forEach((el) => {
      el.removeAttribute('data-agy-hs-bar-mounted');
      el.removeAttribute('data-agy-hs-outer-compact');
      el.removeAttribute('data-agy-hs-outer-checked');
    });
}

/** 同步单个宿主输入区与外层底部包裹层的边距收敛状态（局部作用域，不影响其他分屏） */
function syncHostSpacingMarks(inputBox, hasVisiblePills) {
  if (!inputBox) return;
  if (!hasVisiblePills) {
    if (inputBox.hasAttribute('data-agy-hs-bar-mounted')) {
      cleanupSingleHostSpacingMarks(inputBox);
    }
    return;
  }

  if (inputBox.getAttribute('data-agy-hs-bar-mounted') !== 'true') {
    inputBox.setAttribute('data-agy-hs-bar-mounted', 'true');
    const outer = inputBox.parentElement;
    if (outer && outer !== document.body && !outer.hasAttribute('data-agy-hs-outer-checked')) {
      outer.setAttribute('data-agy-hs-outer-checked', '1');
      try {
        const pb = parseFloat(getComputedStyle(outer).paddingBottom || '0');
        if (Number.isFinite(pb) && pb >= 14) {
          outer.setAttribute('data-agy-hs-outer-compact', 'true');
        }
      } catch {}
    }
  }
}

/** 移除所有已挂载的底部胶囊栏（用于热卸载与清理） */
function removeAllBottomBars() {
  if (typeof document === 'undefined') return;
  document
    .querySelectorAll(`.${BOTTOM_BAR_HOST_CLASS}, .${BOTTOM_BAR_CLASS}, #${BOTTOM_BAR_ID}`)
    .forEach((el) => el.remove());
  cleanupBottomBarHostMarks();
}

/** 创建单个分屏的底部胶囊栏 DOM 结构（外层启用 container-type: inline-size 实现纯 CSS 窄栏自适应） */
function createBottomBarHost(paneKey) {
  const host = document.createElement('div');
  host.className = `${BOTTOM_BAR_HOST_CLASS} notranslate`;
  host._hsInstanceId = INSTANCE_ID;
  host.dataset.agyHsBarHost = '1';
  host.dataset.hsPaneKey = paneKey || '';
  host.setAttribute('translate', 'no');
  host.setAttribute('data-i18n-translated', 'skip');
  applyColorSchemeToRoot(host);

  const bar = document.createElement('div');
  bar.className = `${BOTTOM_BAR_CLASS} notranslate`;
  bar._hsInstanceId = INSTANCE_ID;
  bar.setAttribute('translate', 'no');
  bar.setAttribute('data-i18n-translated', 'skip');

  // 严格保持顺序：[1. 账号额度 5h/周] -> [2. 会话统计] -> [3. Token 用量] -> [4. 上下文已用]
  const pillQuota = createPillButton('quota');
  const pillSession = createPillButton('session');
  const pillToken = createPillButton('token');
  const pillContext = createPillButton('context');

  bar.appendChild(pillQuota);
  bar.appendChild(pillSession);
  bar.appendChild(pillToken);
  bar.appendChild(pillContext);
  host.appendChild(bar);
  host._hsBar = bar;
  host._hsPills = [pillQuota, pillSession, pillToken, pillContext];
  return host;
}

/** 查找已有且归属本扩展实例的底栏宿主元素 */
function findExistingHostInContainer(mountContainer) {
  if (!mountContainer) return null;
  const directChildren = mountContainer.children || [];
  for (let i = 0; i < directChildren.length; i++) {
    const ch = directChildren[i];
    if (ch.classList?.contains(BOTTOM_BAR_HOST_CLASS)) {
      if (ch._hsInstanceId === INSTANCE_ID) return ch;
      ch.remove();
    } else if (ch.id === BOTTOM_BAR_ID || ch.classList?.contains(BOTTOM_BAR_CLASS)) {
      ch.remove();
    }
  }
  return null;
}

/**
 * 为单个面板挂载或刷新底部悬浮胶囊栏：
 * - 常规对话分屏：显示完整 4 联胶囊（方案 A）；
 * - 新建会话首页：仅显示「账号额度」胶囊，绝不残留上一会话数据；
 * - 子代理执行界面：直接挂载于其输入框下方（无多余「子代理」文字标识）；
 *   与其他常规分屏同屏时仅展示子代理独有的 3 联统计胶囊，单独全屏查看时保留额度胶囊。
 */
function mountOrUpdateBottomBarForPane(pane, stats, options = {}) {
  if (!pane) return null;
  const mountContainer = pane.inputBoxEl || pane.rootEl;
  if (!mountContainer) return null;
  const isDockedFallback = !pane.inputBoxEl;

  const settings = getSettings();
  const isNewChat = pane.paneKind === 'new-chat' || !pane.cascadeId;
  const isSubagent = pane.paneKind === 'subagent';
  const validStats = !isNewChat && hasMeaningfulStats(stats) ? stats : null;

  // 常规对话默认显示账号额度；空白新建页遵循 showQuotaOnNewChat 设置；子代理在同屏已有常规分屏时隐藏重复额度胶囊，单独全屏时保留
  const allowQuotaInThisPane = isNewChat
    ? !!settings.showQuotaOnNewChat
    : !isSubagent || !options.hasPrimaryNormalPane;
  const showQuota = allowQuotaInThisPane && !!settings.showQuotaPill;
  const showSession = Boolean(validStats) && !!settings.showSessionPill;
  const showToken = Boolean(validStats) && !!settings.showTokenPill;
  const hasContextData = Boolean(
    validStats && (validStats.usedContextTokens > 0 || (validStats.requestSteps?.length || 0) > 0)
  );
  const showContext = hasContextData && !!settings.showContextPill;
  const anyVisible = showQuota || showSession || showToken || showContext;

  let host = findExistingHostInContainer(mountContainer);

  if (!anyVisible) {
    if (host) {
      const pills = host._hsPills || [];
      for (let i = 0; i < pills.length; i++) {
        if (isAnchorPopoverOpen(pills[i])) hidePopoverImmediate();
      }
      host.style.display = 'none';
    }
    if (pane.inputBoxEl) {
      syncHostSpacingMarks(pane.inputBoxEl, false);
    }
    return host;
  }

  if (!host) {
    host = createBottomBarHost(pane.paneKey);
    mountContainer.appendChild(host);
  } else if (host.parentElement !== mountContainer) {
    mountContainer.appendChild(host);
  }

  if (host.style.display === 'none') {
    host.style.display = 'block';
  }
  applyColorSchemeToRoot(host);
  host.dataset.hsPaneKey = pane.paneKey || '';
  host.dataset.hsCascadeId = pane.cascadeId || '';

  const bar = host._hsBar || host.querySelector(`.${BOTTOM_BAR_CLASS}`);
  if (!bar) return host;
  bar.dataset.hsCascadeId = pane.cascadeId || '';
  bar.classList.toggle('agy-hs-bottom-bar-docked', isDockedFallback);

  if (pane.inputBoxEl) {
    syncHostSpacingMarks(pane.inputBoxEl, true);
  }

  const [pillQuota, pillSession, pillToken, pillContext] = host._hsPills || bar.children;
  if (!pillQuota || !pillSession || !pillToken || !pillContext) return host;

  const cid = pane.cascadeId || '';
  pillQuota._hsCascadeId = cid;
  pillSession._hsCascadeId = cid;
  pillToken._hsCascadeId = cid;
  pillContext._hsCascadeId = cid;
  pillQuota.dataset.hsCascadeId = cid;
  pillSession.dataset.hsCascadeId = cid;
  pillToken.dataset.hsCascadeId = cid;
  pillContext.dataset.hsCascadeId = cid;

  // 1. 账号额度胶囊（最左侧）：5h 85% · 周 92%
  if (showQuota) {
    pillQuota.style.display = 'inline-flex';
    const quotaVm = resolveQuotaViewModel(appState.globalQuotaCache.data, { settings });
    const quotaHtml = `${ICONS.quotaBolt}<span>${quotaVm.pillText}</span>`;
    if (pillQuota._lastHtml !== quotaHtml) {
      pillQuota.innerHTML = quotaHtml;
      pillQuota._lastHtml = quotaHtml;
    }
    pillQuota.classList.toggle('agy-hs-pill-warn', quotaVm.statusLevel === 'warn');
    pillQuota.classList.toggle('agy-hs-pill-danger', quotaVm.statusLevel === 'danger');
    pillQuota._getPopoverHtml = () => {
      const latestVm = resolveQuotaViewModel(appState.globalQuotaCache.data, {
        settings: getSettings()
      });
      return renderAccountQuotaPopover(latestVm, !!appState.globalQuotaCache.fetchingPromise);
    };
    if (isAnchorPopoverOpen(pillQuota)) {
      updateOpenPopoverInPlace('quota', quotaVm, pillQuota);
    }
  } else {
    if (isAnchorPopoverOpen(pillQuota)) hidePopoverImmediate();
    pillQuota.style.display = 'none';
  }

  // 2. 会话统计胶囊：1 轮 55 步 · 82.0 tok/s
  if (showSession && validStats) {
    pillSession.style.display = 'inline-flex';
    const sessionHtml = `${ICONS.gauge}<span>${validStats.turnsCount} 轮 ${validStats.stepsCount} 步 · ${formatTps1(validStats.avgTps)}</span>`;
    if (pillSession._lastHtml !== sessionHtml) {
      pillSession.innerHTML = sessionHtml;
      pillSession._lastHtml = sessionHtml;
    }
    pillSession._getPopoverHtml = () => renderSessionStatsPopover(validStats);
    if (isAnchorPopoverOpen(pillSession)) {
      updateOpenPopoverInPlace('session', validStats, pillSession, cid);
    }
  } else {
    if (isAnchorPopoverOpen(pillSession)) hidePopoverImmediate();
    pillSession.style.display = 'none';
  }

  // 3. Token 用量胶囊：1.3M tok · 缓存命中 81.0%（窄分屏自动缩写为 缓 81.0%）
  if (showToken && validStats) {
    pillToken.style.display = 'inline-flex';
    const hitRateText = formatPercent1(validStats.cacheHitRate);
    const tokenHtml = `${ICONS.database}<span>${formatCompactTokens(validStats.totalTokens, 1)} tok · <span class="agy-hs-pill-verbose">缓存命中 </span><span class="agy-hs-pill-short">缓 </span>${hitRateText}</span>`;
    if (pillToken._lastHtml !== tokenHtml) {
      pillToken.innerHTML = tokenHtml;
      pillToken._lastHtml = tokenHtml;
    }
    pillToken._getPopoverHtml = () => renderGlobalTokenPopover(validStats);
    if (isAnchorPopoverOpen(pillToken)) {
      updateOpenPopoverInPlace('token', validStats, pillToken, cid);
    }
  } else {
    if (isAnchorPopoverOpen(pillToken)) hidePopoverImmediate();
    pillToken.style.display = 'none';
  }

  // 4. 上下文已用胶囊：24.5%（可选附带简写用量 24.5% · 125.4K）
  if (showContext && validStats) {
    pillContext.style.display = 'inline-flex';
    const frac =
      validStats.maxContextTokens > 0
        ? validStats.usedContextTokens / validStats.maxContextTokens
        : 0;
    const isEst =
      validStats.contextSource === 'estimated' ||
      validStats.contextSource === 'post-compact-estimated';
    const compactPart = settings.showContextTokensInPill
      ? ` · ${isEst ? '~' : ''}${formatCompactTokens(validStats.usedContextTokens, 1)}`
      : '';
    const ctxHtml = `${ICONS.ring(frac)}<span>${formatPercent1(validStats.contextUsedPercent)}${compactPart}</span>`;
    if (pillContext._lastHtml !== ctxHtml) {
      pillContext.innerHTML = ctxHtml;
      pillContext._lastHtml = ctxHtml;
    }
    pillContext.classList.toggle(
      'agy-hs-pill-warn',
      validStats.contextUsedPercent >= 80 && validStats.contextUsedPercent < 95
    );
    pillContext.classList.toggle('agy-hs-pill-danger', validStats.contextUsedPercent >= 95);
    pillContext._getPopoverHtml = () => renderContextWindowPopover(validStats);
    if (isAnchorPopoverOpen(pillContext)) {
      updateOpenPopoverInPlace('context', validStats, pillContext, cid);
    }
  } else {
    if (isAnchorPopoverOpen(pillContext)) hidePopoverImmediate();
    pillContext.style.display = 'none';
  }

  return host;
}

/**
 * 批量挂载或更新当前全部可见分屏/子代理的底部胶囊栏，并自动清扫已关闭分屏的孤立底栏
 */
function mountOrUpdateBottomBars(panes = [], statsResolver = null) {
  if (typeof document === 'undefined') return;
  const activeHosts = new Set();
  const activeInputBoxes = new Set();
  const hasPrimaryNormalPane = panes.some((p) => p.paneKind !== 'subagent');

  for (let i = 0; i < panes.length; i++) {
    const pane = panes[i];
    if (pane.inputBoxEl) activeInputBoxes.add(pane.inputBoxEl);
    const stats =
      typeof statsResolver === 'function'
        ? statsResolver(pane)
        : pane.cascadeId
          ? appState.sessionCaches.get(pane.cascadeId)?.computed || null
          : null;
    const host = mountOrUpdateBottomBarForPane(pane, stats, {
      hasPrimaryNormalPane
    });
    if (host) activeHosts.add(host);
  }

  // 清理已关闭分屏或旧实例残留的孤立底栏宿主
  document.querySelectorAll(`.${BOTTOM_BAR_HOST_CLASS}, #${BOTTOM_BAR_ID}`).forEach((el) => {
    if (!activeHosts.has(el)) {
      const pills = el._hsPills || [];
      for (let i = 0; i < pills.length; i++) {
        if (isAnchorPopoverOpen(pills[i])) hidePopoverImmediate();
      }
      el.remove();
    }
  });

  // 清理已失效输入框上的宿主留白标记
  document.querySelectorAll('[data-agy-hs-bar-mounted]').forEach((box) => {
    if (!activeInputBoxes.has(box)) {
      cleanupSingleHostSpacingMarks(box);
    }
  });
}

/** 向后兼容单会话调用入口 */
function mountOrUpdateBottomBar(stats = null) {
  if (typeof document === 'undefined') return;
  const inputBox =
    document.querySelector('[data-testid="agent-input-box"]') ||
    document.getElementById('antigravity.agentSidePanelInputBox')?.parentElement;
  if (!inputBox) return;
  mountOrUpdateBottomBars(
    [
      {
        paneKey: 'pane-legacy',
        rootEl: inputBox.parentElement || inputBox,
        inputBoxEl: inputBox,
        cascadeId: appState.activeCascadeId || null,
        paneKind: appState.activeCascadeId ? 'conversation' : 'new-chat'
      }
    ],
    () => stats
  );
}

module.exports = {
  cleanupSingleHostSpacingMarks,
  cleanupBottomBarHostMarks,
  removeAllBottomBars,
  mountOrUpdateBottomBarForPane,
  mountOrUpdateBottomBars,
  mountOrUpdateBottomBar
};
