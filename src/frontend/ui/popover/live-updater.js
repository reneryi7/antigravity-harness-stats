'use strict';

const { appState } = require('../../core/state');
const { getSettings } = require('../../core/settings-store');
const {
  formatCompactTokens,
  formatExactNumber,
  formatPercent1
} = require('../../core/formatters');
const {
  getPopoverElement,
  positionPopoverRelativeToAnchor,
  refreshPopoverGeometryCache
} = require('./controller');
const { mountOrUpdateSessionStepList } = require('./virtual-steps');
const {
  computeContextBarWidths,
  renderModelBreakdownItemsHtml,
  renderToolBreakdownItemsHtml,
  renderSessionStatsRowsHtml,
  renderGlobalTokenRowsHtml,
  renderContextRowsHtml,
  renderContextAdvancedBodyHtml,
  renderAccountQuotaPopover
} = require('./cards');

/**
 * 在不销毁已展开抽屉与滚动状态的前提下，原位静默更新已打开浮层的内容（含分屏 cascadeId 隔离）
 */
function updateOpenPopoverInPlace(panelKey, payload, anchorEl = null, cascadeId = '') {
  const popoverEl = getPopoverElement();
  if (!popoverEl || popoverEl.style.display !== 'block') return;
  if (popoverEl.dataset.hsActiveKey && popoverEl.dataset.hsActiveKey !== panelKey) return;

  if (panelKey === 'quota') {
    const quotaVm = payload;
    const isRefreshing = !!appState.globalQuotaCache.fetchingPromise;
    const maskFlag = getSettings().maskAccountIdentity ? 1 : 0;
    const sig = `quota:${quotaVm?.fetchedAt || 0}:${quotaVm?.pillText || ''}:${quotaVm?.groups?.length || 0}:${isRefreshing ? 1 : 0}:${appState.advancedExpanded.quota ? 1 : 0}:${appState.activeAccountId || ''}:${maskFlag}`;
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
  const toolsCount = stats.toolBreakdown ? stats.toolBreakdown.length : 0;
  const resolvedCid = cascadeId || anchorEl?._hsCascadeId || '';
  const sig = [
    resolvedCid,
    stats.turnsCount,
    stats.stepsCount,
    stats.totalTokens,
    stats.cacheCreationTokens || 0,
    stats.totalThinkingTokens || 0,
    Math.round((stats.cacheHitRate || 0) * 10),
    Math.round((stats.modelDurationSec || 0) * 10),
    Math.round((stats.toolDurationSec || 0) * 10),
    Math.round((stats.avgTtftSec || 0) * 10),
    Math.round((stats.avgTps || 0) * 10),
    stats.failedCalls || 0,
    stats.usedContextTokens || 0,
    stats.maxContextTokens || 0,
    stats.estimatedContextTokens || 0,
    stats.contextSource || '',
    stats.compactionCount || 0,
    modelsCount,
    toolsCount,
    appState.advancedExpanded.sessionTab || 'steps',
    appState.advancedExpanded.context ? 1 : 0
  ].join(':');
  if (popoverEl._lastStatsSig === sig) return;
  popoverEl._lastStatsSig = sig;

  if (panelKey === 'session') {
    const headerVal = popoverEl.querySelector('.agy-hs-pop-value');
    if (headerVal) headerVal.textContent = `${stats.turnsCount} 轮 ${stats.stepsCount} 步`;
    const rowsWrap = popoverEl.querySelector('.agy-hs-pop-rows');
    if (rowsWrap) {
      rowsWrap.innerHTML = renderSessionStatsRowsHtml(stats);
    }
    const reqSteps = stats.requestSteps || [];
    const tools = stats.toolBreakdown || [];
    const stepTab = popoverEl.querySelector('[data-hs-session-tab="steps"]');
    const toolTab = popoverEl.querySelector('[data-hs-session-tab="tools"]');
    if (stepTab) stepTab.textContent = `请求 (${reqSteps.length})`;
    if (toolTab) toolTab.textContent = `工具 (${tools.length})`;
    if (appState.advancedExpanded.session) {
      const listEl = popoverEl.querySelector('.agy-hs-scroll-list');
      if (listEl) {
        if (appState.advancedExpanded.sessionTab === 'tools') {
          const prevTop = listEl.scrollTop;
          listEl.innerHTML = renderToolBreakdownItemsHtml(tools);
          listEl.scrollTop = prevTop;
        } else {
          mountOrUpdateSessionStepList(listEl, reqSteps, !listEl._userScrolled);
        }
      }
    }
  } else if (panelKey === 'token') {
    const headerVal = popoverEl.querySelector('.agy-hs-pop-value');
    if (headerVal) headerVal.textContent = `${formatExactNumber(stats.totalTokens)} tok`;
    const rowsWrap = popoverEl.querySelector('.agy-hs-pop-rows');
    if (rowsWrap) {
      rowsWrap.innerHTML = renderGlobalTokenRowsHtml(stats);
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
    if (strongTitle) strongTitle.textContent = formatPercent1(stats.contextUsedPercent);

    const isEst =
      stats.contextSource === 'estimated' || stats.contextSource === 'post-compact-estimated';
    const titleWrap = popoverEl.querySelector('.agy-hs-pop-title');
    if (titleWrap) {
      let compactTag = titleWrap.querySelector('.agy-hs-compact-tag');
      if (stats.compactionCount > 0) {
        if (!compactTag) {
          compactTag = document.createElement('span');
          compactTag.className = 'agy-hs-compact-tag';
          titleWrap.appendChild(compactTag);
        }
        compactTag.title = `当前会话已执行 ${stats.compactionCount} 次 /compact 上下文压缩`;
        compactTag.textContent = `已压缩${stats.compactionCount > 1 ? ' ' + stats.compactionCount + ' 次' : ''}`;
      } else if (compactTag) {
        compactTag.remove();
      }

      let estTag = titleWrap.querySelector('.agy-hs-est-tag');
      if (isEst) {
        if (!estTag) {
          estTag = document.createElement('span');
          estTag.className = 'agy-hs-est-tag';
          estTag.textContent = '预估';
          titleWrap.appendChild(estTag);
        }
      } else if (estTag) {
        estTag.remove();
      }
    }

    const headerVal = popoverEl.querySelector('.agy-hs-pop-value');
    if (headerVal) {
      headerVal.textContent = `${isEst ? '~' : ''}${formatCompactTokens(stats.usedContextTokens, 1)} / ${formatCompactTokens(stats.maxContextTokens, 1)}`;
    }

    const w = computeContextBarWidths(stats);
    const applySeg = (cls, val) => {
      const seg = popoverEl.querySelector(`.agy-hs-ctx-bar .${cls}`);
      if (!seg) return;
      seg.style.width = `${val.toFixed(1)}%`;
      seg.style.display = val > 0 ? 'block' : 'none';
    };
    applySeg('agy-hs-color-sys', w.sys);
    applySeg('agy-hs-color-tool', w.tool);
    applySeg('agy-hs-color-msg', w.msg);
    applySeg('agy-hs-color-other', w.other);

    const rowsWrap = popoverEl.querySelector('[data-hs-ctx-rows]');
    if (rowsWrap) {
      rowsWrap.innerHTML = renderContextRowsHtml(stats);
    }
    if (appState.advancedExpanded.context) {
      const advBody = popoverEl.querySelector('[data-hs-ctx-adv-body]');
      if (advBody) {
        advBody.innerHTML = renderContextAdvancedBodyHtml(stats);
      }
    }
  }
}

module.exports = {
  updateOpenPopoverInPlace
};
