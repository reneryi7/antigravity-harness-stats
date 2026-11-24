'use strict';

const { appState } = require('../../core/state');
const {
  formatCompactTokens,
  formatExactNumber,
  formatDurationZh
} = require('../../core/formatters');
const {
  getPopoverElement,
  positionPopoverRelativeToAnchor,
  refreshPopoverGeometryCache
} = require('./controller');
const { mountOrUpdateSessionStepList } = require('./virtual-steps');
const {
  renderModelBreakdownItemsHtml,
  renderAccountQuotaPopover
} = require('./cards');

/**
 * 在不销毁已展开抽屉与滚动状态的前提下，原位静默更新已打开浮层的内容
 */
function updateOpenPopoverInPlace(panelKey, payload, anchorEl = null) {
  const popoverEl = getPopoverElement();
  if (!popoverEl || popoverEl.style.display !== 'block') return;
  if (popoverEl.dataset.hsActiveKey && popoverEl.dataset.hsActiveKey !== panelKey) return;

  if (panelKey === 'quota') {
    const quotaVm = payload;
    const isRefreshing = !!appState.globalQuotaCache.fetchingPromise;
    const sig = `quota:${quotaVm?.fetchedAt || 0}:${quotaVm?.pillText || ''}:${isRefreshing ? 1 : 0}:${appState.advancedExpanded.quota ? 1 : 0}:${appState.activeAccountId || ''}`;
    if (popoverEl._lastStatsSig === sig) return;
    popoverEl._lastStatsSig = sig;

    const listEl = popoverEl.querySelector('.agy-hs-scroll-list');
    const prevScroll = listEl ? listEl.scrollTop : 0;
    popoverEl.innerHTML = renderAccountQuotaPopover(quotaVm, isRefreshing);
    const nextListEl = popoverEl.querySelector('.agy-hs-scroll-list');
    if (nextListEl && prevScroll > 0) {
      nextListEl.scrollTop = prevScroll;
    }
    if (anchorEl) {
      positionPopoverRelativeToAnchor(popoverEl, anchorEl);
      refreshPopoverGeometryCache();
    }
    return;
  }

  const stats = payload;
  if (!stats) return;
  const modelsCount = stats.modelBreakdown ? stats.modelBreakdown.length : 0;
  const sig = `${stats.turnsCount}:${stats.stepsCount}:${stats.totalTokens}:${stats.usedContextTokens}:${stats.compactionCount}:${modelsCount}`;
  if (popoverEl._lastStatsSig === sig) return;
  popoverEl._lastStatsSig = sig;

  if (panelKey === 'session') {
    const headerVal = popoverEl.querySelector('.agy-hs-pop-value');
    if (headerVal) headerVal.textContent = `${stats.turnsCount} 轮 ${stats.stepsCount} 步`;
    const vals = popoverEl.querySelectorAll('.agy-hs-pop-rows .agy-hs-pop-val');
    if (vals.length >= 4) {
      vals[0].textContent = formatDurationZh(stats.modelDurationSec, false);
      vals[1].textContent = formatDurationZh(stats.toolDurationSec, true);
      vals[2].textContent = formatDurationZh(stats.avgTtftSec, false);
      vals[3].textContent = `${stats.avgTps} tok/s`;
    }
    const headCountSpan = popoverEl.querySelector('.agy-hs-adv-head span:first-child');
    const reqSteps = stats.requestSteps || [];
    if (headCountSpan) headCountSpan.textContent = `请求步骤 (${reqSteps.length} 次调用)`;
    if (appState.advancedExpanded.session) {
      const listEl = popoverEl.querySelector('.agy-hs-scroll-list');
      if (listEl) {
        mountOrUpdateSessionStepList(listEl, reqSteps, !listEl._userScrolled);
      }
    }
  } else if (panelKey === 'token') {
    const headerVal = popoverEl.querySelector('.agy-hs-pop-value');
    if (headerVal) headerVal.textContent = `${formatExactNumber(stats.totalTokens)} tok`;
    const vals = popoverEl.querySelectorAll('.agy-hs-pop-rows .agy-hs-pop-val');
    if (vals.length >= 4) {
      vals[0].textContent = `${Math.round(stats.cacheHitRate)}%`;
      vals[1].textContent = `${formatExactNumber(stats.uncachedInputTokens)} tok`;
      vals[2].textContent = `${formatExactNumber(stats.cacheReadTokens)} tok`;
      if (vals.length >= 5 && stats.cacheCreationTokens > 0) {
        vals[3].textContent = `${formatExactNumber(stats.cacheCreationTokens)} tok`;
      }
      vals[vals.length - 1].textContent = `${formatExactNumber(stats.outputTokens)} tok`;
    }
    const models = stats.modelBreakdown || [];
    const headCountSpan = popoverEl.querySelector('.agy-hs-adv-head span:first-child');
    if (headCountSpan) {
      headCountSpan.textContent = `会话型号明细 (${models.length} 个型号)`;
    }
    if (appState.advancedExpanded.token) {
      const listEl = popoverEl.querySelector('.agy-hs-scroll-list');
      if (listEl) {
        const prevScrollTop = listEl.scrollTop;
        listEl.innerHTML = renderModelBreakdownItemsHtml(models);
        listEl.scrollTop = prevScrollTop;
      }
    }
  } else if (panelKey === 'context') {
    const strongTitle = popoverEl.querySelector('.agy-hs-pop-title-strong');
    if (strongTitle) strongTitle.textContent = `${stats.contextUsedPercent}%`;
    const headerVal = popoverEl.querySelector('.agy-hs-pop-value');
    if (headerVal) {
      headerVal.textContent = `~${formatCompactTokens(stats.usedContextTokens, 0)} / ${formatCompactTokens(stats.maxContextTokens, 0)}`;
    }
    const vals = popoverEl.querySelectorAll('.agy-hs-pop-rows .agy-hs-pop-val');
    if (vals.length >= 3) {
      vals[0].textContent = `~${formatCompactTokens(stats.systemPromptTokens, 1)}`;
      vals[1].textContent = `~${formatCompactTokens(stats.toolDefTokens, 1)}`;
      vals[2].textContent = `~${formatCompactTokens(stats.conversationTokens, 0)}`;
    }
  }
}

module.exports = {
  updateOpenPopoverInPlace
};
