'use strict';

const { BOTTOM_BAR_ID } = require('../core/constants');
const { INSTANCE_ID, appState } = require('../core/state');
const { getSettings } = require('../core/settings-store');
const { formatCompactTokens } = require('../core/formatters');
const { ICONS } = require('../core/icons');
const { resolveQuotaViewModel } = require('../engines/official-quota');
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

/** 清理宿主输入容器上的边距收敛标记，无损恢复原生留白（含检查标记，便于重新开启时再次测量生效） */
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

/** 同步宿主输入区与外层底部包裹层的边距收敛状态（仅在首次挂载时做 1 次轻量测量，零高频重排） */
function syncHostSpacingMarks(inputBox, hasVisiblePills) {
  if (!inputBox) return;
  if (!hasVisiblePills) {
    if (inputBox.hasAttribute('data-agy-hs-bar-mounted')) {
      cleanupBottomBarHostMarks();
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

/**
 * 挂载或更新输入框正下方居中的四联悬浮胶囊栏：
 * 固定顺序：[1. 账号额度 5h/周 (最左)] -> [2. 会话统计] -> [3. Token 用量] -> [4. 上下文已用]
 * 支持空白新对话或首页（stats == null）独立展示账号额度胶囊！
 */
function mountOrUpdateBottomBar(stats = null) {
  const inputBox =
    document.querySelector('[data-testid="agent-input-box"]') ||
    document.getElementById('antigravity.agentSidePanelInputBox')?.parentElement;
  if (!inputBox) return;

  const settings = getSettings();
  const showQuota = !!settings.showQuotaPill;
  const showSession = Boolean(stats) && !!settings.showSessionPill;
  const showToken = Boolean(stats) && !!settings.showTokenPill;
  const showContext = Boolean(stats) && !!settings.showContextPill;
  const anyVisible = showQuota || showSession || showToken || showContext;

  let bar = document.getElementById(BOTTOM_BAR_ID);
  if (bar && bar._hsInstanceId !== INSTANCE_ID) {
    bar.remove();
    bar = null;
  }

  if (!anyVisible) {
    if (bar) {
      bar.style.display = 'none';
    }
    syncHostSpacingMarks(inputBox, false);
    return;
  }

  if (!bar) {
    bar = document.createElement('div');
    bar.id = BOTTOM_BAR_ID;
    bar._hsInstanceId = INSTANCE_ID;
    bar.className = 'notranslate';
    bar.setAttribute('translate', 'no');
    bar.setAttribute('data-i18n-translated', 'skip');

    // 严格按照指定顺序：账号额度 (5h / 周) 位于「会话统计」最左侧
    const pillQuota = createPillButton('quota');
    const pillSession = createPillButton('session');
    const pillToken = createPillButton('token');
    const pillContext = createPillButton('context');

    bar.appendChild(pillQuota);
    bar.appendChild(pillSession);
    bar.appendChild(pillToken);
    bar.appendChild(pillContext);
    inputBox.appendChild(bar);
  } else if (bar.parentElement !== inputBox) {
    inputBox.appendChild(bar);
  }

  if (bar.style.display === 'none') {
    bar.style.display = 'flex';
  }
  syncHostSpacingMarks(inputBox, true);

  const [pillQuota, pillSession, pillToken, pillContext] = bar.children;
  if (!pillQuota || !pillSession || !pillToken || !pillContext) return;

  // 1. 账号额度胶囊（最左侧）：仅显示 5h 与周额度，例如 "5h 85% · 周 92%"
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

  // 2. 会话统计胶囊：1 轮 55 步 · 82 tok/s
  if (showSession && stats) {
    pillSession.style.display = 'inline-flex';
    const sessionHtml = `${ICONS.gauge}<span>${stats.turnsCount} 轮 ${stats.stepsCount} 步 · ${stats.avgTps} tok/s</span>`;
    if (pillSession._lastHtml !== sessionHtml) {
      pillSession.innerHTML = sessionHtml;
      pillSession._lastHtml = sessionHtml;
    }
    pillSession._getPopoverHtml = () => renderSessionStatsPopover(stats);
    if (isAnchorPopoverOpen(pillSession)) {
      updateOpenPopoverInPlace('session', stats, pillSession);
    }
  } else {
    if (isAnchorPopoverOpen(pillSession)) hidePopoverImmediate();
    pillSession.style.display = 'none';
  }

  // 3. Token 用量胶囊：1.3M tok · 缓存命中 81%
  if (showToken && stats) {
    pillToken.style.display = 'inline-flex';
    const hitRateRounded = Math.round(stats.cacheHitRate);
    const tokenHtml = `${ICONS.database}<span>${formatCompactTokens(stats.totalTokens, 1)} tok · 缓存命中 ${hitRateRounded}%</span>`;
    if (pillToken._lastHtml !== tokenHtml) {
      pillToken.innerHTML = tokenHtml;
      pillToken._lastHtml = tokenHtml;
    }
    pillToken._getPopoverHtml = () => renderGlobalTokenPopover(stats);
    if (isAnchorPopoverOpen(pillToken)) {
      updateOpenPopoverInPlace('token', stats, pillToken);
    }
  } else {
    if (isAnchorPopoverOpen(pillToken)) hidePopoverImmediate();
    pillToken.style.display = 'none';
  }

  // 4. 上下文已用胶囊：48%
  if (showContext && stats) {
    pillContext.style.display = 'inline-flex';
    const frac = stats.maxContextTokens > 0 ? stats.usedContextTokens / stats.maxContextTokens : 0;
    const ctxHtml = `${ICONS.ring(frac)}<span>${stats.contextUsedPercent}%</span>`;
    if (pillContext._lastHtml !== ctxHtml) {
      pillContext.innerHTML = ctxHtml;
      pillContext._lastHtml = ctxHtml;
    }
    pillContext.classList.toggle('agy-hs-pill-warn', stats.contextUsedPercent >= 80 && stats.contextUsedPercent < 95);
    pillContext.classList.toggle('agy-hs-pill-danger', stats.contextUsedPercent >= 95);
    pillContext._getPopoverHtml = () => renderContextWindowPopover(stats);
    if (isAnchorPopoverOpen(pillContext)) {
      updateOpenPopoverInPlace('context', stats, pillContext);
    }
  } else {
    if (isAnchorPopoverOpen(pillContext)) hidePopoverImmediate();
    pillContext.style.display = 'none';
  }
}

module.exports = {
  cleanupBottomBarHostMarks,
  mountOrUpdateBottomBar
};
