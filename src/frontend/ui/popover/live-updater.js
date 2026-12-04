'use strict';

const { appState } = require('../../core/state');
const { getSettings } = require('../../core/settings-store');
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
  renderGlobalTokenRowsHtml,
  renderAccountQuotaPopover
} = require('./cards');

/**
 * 在不销毁已展开抽屉与滚动状态的前提下，原位静默更新已打开浮层的内容（支持分屏 cascadeId 隔离与上下文进度条/压缩标签同步）
 */
function updateOpenPopoverInPlace(panelKey, payload, anchorEl = null, cascadeId = '') {
  const popoverEl = getPopoverElement();
  if (!popoverEl || popoverEl.style.display !== 'block') return;
  if (popoverEl.dataset.hsActiveKey && popoverEl.dataset.hsActiveKey !== panelKey) return;

  if (panelKey === 'quota') {
    const quotaVm = payload;
    const isRefreshing = !!appState.globalQuotaCache.fetchingPromise;
    const maskFlag = getSettings().maskAccountIdentity ? 1 : 0;
    const sig = `quota:${quotaVm?.fetchedAt || 0}:${quotaVm?.pillText || ''}:${isRefreshing ? 1 : 0}:${appState.advancedExpanded.quota ? 1 : 0}:${appState.activeAccountId || ''}:${maskFlag}`;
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
  const resolvedCid = cascadeId || anchorEl?._hsCascadeId || '';
  const sig = `${resolvedCid}:${stats.turnsCount}:${stats.stepsCount}:${stats.totalTokens}:${stats.cacheCreationTokens || 0}:${stats.totalThinkingTokens || 0}:${stats.usedContextTokens}:${stats.compactionCount}:${modelsCount}`;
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
    if (strongTitle) strongTitle.textContent = `${stats.contextUsedPercent}%`;

    // 同步刷新绿色「已压缩」标签（处理悬停期间刚完成 /compact 的场景）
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
    }

    const headerVal = popoverEl.querySelector('.agy-hs-pop-value');
    if (headerVal) {
      headerVal.textContent = `~${formatCompactTokens(stats.usedContextTokens, 0)} / ${formatCompactTokens(stats.maxContextTokens, 0)}`;
    }

    // 原地同步三色上下文分段条宽度
    const barDenom = Math.max(1, stats.maxContextTokens, stats.usedContextTokens);
    const sysSeg = popoverEl.querySelector('.agy-hs-ctx-bar .agy-hs-color-sys');
    const toolSeg = popoverEl.querySelector('.agy-hs-ctx-bar .agy-hs-color-tool');
    const msgSeg = popoverEl.querySelector('.agy-hs-ctx-bar .agy-hs-color-msg');
    if (sysSeg) {
      sysSeg.style.width = `${Math.max(0.5, Math.min(100, (stats.systemPromptTokens / barDenom) * 100)).toFixed(2)}%`;
    }
    if (toolSeg) {
      toolSeg.style.width = `${Math.max(0.8, Math.min(100, (stats.toolDefTokens / barDenom) * 100)).toFixed(2)}%`;
    }
    if (msgSeg) {
      msgSeg.style.width = `${Math.max(0.8, Math.min(100, (stats.conversationTokens / barDenom) * 100)).toFixed(2)}%`;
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
