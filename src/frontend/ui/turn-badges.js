'use strict';

const { INSTANCE_ID, appState } = require('../core/state');
const { getSettings } = require('../core/settings-store');
const { formatCompactTokens, formatTimestampZh } = require('../core/formatters');
const { ICONS } = require('../core/icons');
const { extractTurnMatchHintFromFiber } = require('../services/pane-resolver');
const { applyColorSchemeToRoot } = require('./theme-sync');
const {
  createPillButton,
  isAnchorPopoverOpen,
  hidePopoverImmediate,
  renderTurnUsagePopover
} = require('./popover');

function removeBadgesInsideContainer(container) {
  if (!container) return;
  const groups = container.querySelectorAll?.('.agy-hs-turn-group, .agy-hs-fallback-toolbar');
  if (groups) {
    groups.forEach((el) => {
      const p = el._hsPill || el.querySelector?.('.agy-hs-turn-pill');
      if (p && isAnchorPopoverOpen(p)) hidePopoverImmediate();
      el.remove();
    });
  }
  delete container._hsPill;
  delete container._hsTurnSig;
}

function removeAllTurnBadges() {
  if (typeof document === 'undefined') return;
  document.querySelectorAll('.agy-hs-turn-group, .agy-hs-fallback-toolbar').forEach((el) => {
    const p = el._hsPill || el.querySelector?.('.agy-hs-turn-pill');
    if (p && isAnchorPopoverOpen(p)) hidePopoverImmediate();
    el.remove();
  });
  document.querySelectorAll('.scroll-mt-4').forEach((el) => {
    delete el._hsPill;
    delete el._hsTurnSig;
  });
}

function attachTurnBadgeToToolbar(toolbar, turnData, stats, cascadeId = '', isFallback = false) {
  let targetContainer = toolbar;
  if (!isFallback) {
    const innerRow = toolbar.firstElementChild;
    if (!innerRow) return null;
    targetContainer = innerRow.querySelector('.ml-auto') || innerRow;
  }

  let group = toolbar._hsGroup;
  if (!group || !group.isConnected || group._hsInstanceId !== INSTANCE_ID) {
    group = toolbar.querySelector('.agy-hs-turn-group');
    if (group && group._hsInstanceId !== INSTANCE_ID) {
      group.remove();
      group = null;
    }
  }
  let pill = group?._hsPill || group?.querySelector('.agy-hs-turn-pill');
  let timeSpan = group?._hsTimeSpan || group?.querySelector('.agy-hs-turn-time');

  if (!group) {
    group = document.createElement('div');
    group._hsInstanceId = INSTANCE_ID;
    group.className = 'agy-hs-turn-group notranslate';
    group.setAttribute('translate', 'no');
    group.setAttribute('data-i18n-translated', 'skip');
    applyColorSchemeToRoot(group);

    pill = createPillButton(`turn-${turnData.turnIndex}`);
    pill.classList.add('agy-hs-turn-pill');

    timeSpan = document.createElement('span');
    timeSpan.className = 'agy-hs-turn-time';

    group._hsPill = pill;
    group._hsTimeSpan = timeSpan;
    group.appendChild(pill);
    group.appendChild(timeSpan);

    const btnContainer = !isFallback ? targetContainer.querySelector('.flex.shrink-0.items-center') : null;
    if (btnContainer) {
      targetContainer.insertBefore(group, btnContainer);
    } else {
      targetContainer.appendChild(group);
    }
    toolbar._hsGroup = group;
  }

  group.dataset.hsCascadeId = cascadeId || '';
  pill._hsCascadeId = cascadeId || '';
  pill.dataset.hsCascadeId = cascadeId || '';

  const badgeHtml = `${ICONS.database}<span>用量 ${formatCompactTokens(turnData.totalTokens, 1)} tok</span>`;
  if (pill._lastHtml !== badgeHtml) {
    pill.innerHTML = badgeHtml;
    pill._lastHtml = badgeHtml;
  }

  const formattedTime = formatTimestampZh(turnData.completedAt || turnData.createdAt);
  if (timeSpan && timeSpan.textContent !== formattedTime) {
    timeSpan.textContent = formattedTime;
  }

  pill._getPopoverHtml = () => renderTurnUsagePopover(turnData, stats);
  return { group, pill };
}

/** 精确解析当前面板中某一条 .scroll-mt-4 对应的 Turn 索引（优先 Fiber executionId/turnIndex，回退局部偏移） */
function resolveTurnIndexForDomNode(turnContainer, domIdx, turnCountInPane, stats, execIdMap) {
  const totalTurns = stats.turns.length;
  const fiberHint = extractTurnMatchHintFromFiber(turnContainer);
  if (fiberHint) {
    if (fiberHint.executionId && execIdMap.has(fiberHint.executionId)) {
      return execIdMap.get(fiberHint.executionId);
    }
    if (
      typeof fiberHint.turnIndex === 'number' &&
      fiberHint.turnIndex >= 0 &&
      fiberHint.turnIndex < totalTurns
    ) {
      return fiberHint.turnIndex;
    }
  }
  if (turnContainer.getAttribute?.('data-turn-content') === 'latest') {
    return totalTurns - 1;
  }
  const offset = Math.max(0, totalTurns - turnCountInPane);
  return Math.min(totalTurns - 1, offset + domIdx);
}

/** 为单个独立分屏挂载或更新每轮输出底部用量徽标（严格作用域隔离，自动清除过期/串台徽标） */
function mountOrUpdateTurnBadgesForSinglePane(pane, stats, activeGroupsSet) {
  const turnContainers = pane.turnEls || [];
  const standaloneToolbars = pane.standaloneToolbars || [];
  const cid = pane.cascadeId || '';

  if (!cid || !stats || !Array.isArray(stats.turns) || stats.turns.length === 0) {
    // 面板已切至空会话或无有效数据时，主动清理该面板内任何残留的旧徽标
    for (let i = 0; i < turnContainers.length; i++) {
      removeBadgesInsideContainer(turnContainers[i]);
    }
    for (let i = 0; i < standaloneToolbars.length; i++) {
      removeBadgesInsideContainer(standaloneToolbars[i]);
    }
    return;
  }

  const execIdMap = new Map();
  for (let i = 0; i < stats.turns.length; i++) {
    const eid = stats.turns[i]?.executionId;
    if (eid) execIdMap.set(eid, i);
  }

  if (turnContainers.length > 0) {
    for (let domIdx = 0; domIdx < turnContainers.length; domIdx++) {
      const turnContainer = turnContainers[domIdx];
      const turnIdx = resolveTurnIndexForDomNode(
        turnContainer,
        domIdx,
        turnContainers.length,
        stats,
        execIdMap
      );
      const turnData = stats.turns[turnIdx];
      if (!turnData || turnData.totalTokens <= 0) {
        removeBadgesInsideContainer(turnContainer);
        continue;
      }

      const existingPill = turnContainer._hsPill;
      const nativeToolbar = turnContainer.querySelector?.('[data-testid="cascade-system-message-toolbar"]') || null;
      const hasNativeNow = !!nativeToolbar;
      const sig = `${INSTANCE_ID}:${cid}:${turnIdx}:${turnData.totalTokens}:${turnData.completedAt || turnData.createdAt}:${hasNativeNow ? 1 : 0}`;

      if (existingPill && existingPill.isConnected && turnContainer._hsTurnSig === sig) {
        existingPill._hsCascadeId = cid;
        existingPill.dataset.hsCascadeId = cid;
        existingPill._getPopoverHtml = () => renderTurnUsagePopover(turnData, stats);
        const existingGroup = existingPill.closest?.('.agy-hs-turn-group');
        if (existingGroup) activeGroupsSet.add(existingGroup);
        const existingFallback = turnContainer.querySelector?.('.agy-hs-fallback-toolbar');
        if (existingFallback) activeGroupsSet.add(existingFallback);
        continue;
      }

      let attached = null;
      if (nativeToolbar) {
        turnContainer.querySelector?.('.agy-hs-fallback-toolbar')?.remove();
        attached = attachTurnBadgeToToolbar(nativeToolbar, turnData, stats, cid, false);
      } else {
        let fallbackToolbar = turnContainer.querySelector?.('.agy-hs-fallback-toolbar') || null;
        if (!fallbackToolbar) {
          fallbackToolbar = document.createElement('div');
          fallbackToolbar.className = 'agy-hs-fallback-toolbar notranslate';
          fallbackToolbar.setAttribute('translate', 'no');
          fallbackToolbar.setAttribute('data-i18n-translated', 'skip');
          applyColorSchemeToRoot(fallbackToolbar);
          turnContainer.appendChild(fallbackToolbar);
        } else if (turnContainer.lastElementChild !== fallbackToolbar) {
          turnContainer.appendChild(fallbackToolbar);
        }
        activeGroupsSet.add(fallbackToolbar);
        attached = attachTurnBadgeToToolbar(fallbackToolbar, turnData, stats, cid, true);
      }

      if (attached) {
        activeGroupsSet.add(attached.group);
        turnContainer._hsPill = attached.pill;
        turnContainer._hsTurnSig = sig;
      }
    }
  } else if (standaloneToolbars.length > 0) {
    const totalTurns = stats.turns.length;
    const offset = Math.max(0, totalTurns - standaloneToolbars.length);
    for (let domIdx = 0; domIdx < standaloneToolbars.length; domIdx++) {
      const toolbar = standaloneToolbars[domIdx];
      const turnData = stats.turns[Math.min(totalTurns - 1, offset + domIdx)];
      if (!turnData || turnData.totalTokens <= 0) {
        removeBadgesInsideContainer(toolbar);
        continue;
      }
      const attached = attachTurnBadgeToToolbar(toolbar, turnData, stats, cid, false);
      if (attached) activeGroupsSet.add(attached.group);
    }
  }
}

/**
 * 批量为所有可见分屏/子代理挂载或更新每轮用量徽标，彻底杜绝多会话串台与旧会话残留
 */
function mountOrUpdateTurnBadgesForPanes(panes = [], statsResolver = null) {
  if (typeof document === 'undefined') return;
  if (!getSettings().showTurnBadges) {
    if (document.querySelector('.agy-hs-turn-group, .agy-hs-fallback-toolbar')) {
      removeAllTurnBadges();
    }
    return;
  }

  const activeGroupsSet = new Set();
  for (let i = 0; i < panes.length; i++) {
    const pane = panes[i];
    const stats =
      typeof statsResolver === 'function'
        ? statsResolver(pane)
        : pane.cascadeId
          ? appState.sessionCaches.get(pane.cascadeId)?.computed || null
          : null;
    mountOrUpdateTurnBadgesForSinglePane(pane, stats, activeGroupsSet);
  }

  // 清扫不再归属于任何有效面板/轮次的孤立徽标
  document.querySelectorAll('.agy-hs-turn-group, .agy-hs-fallback-toolbar').forEach((el) => {
    if (!activeGroupsSet.has(el)) {
      const p = el._hsPill || el.querySelector?.('.agy-hs-turn-pill');
      if (p && isAnchorPopoverOpen(p)) hidePopoverImmediate();
      el.remove();
    }
  });
}

/** 向后兼容单会话调用入口 */
function mountOrUpdateTurnBadges(stats) {
  if (typeof document === 'undefined') return;
  mountOrUpdateTurnBadgesForPanes(
    [
      {
        paneKey: 'pane-legacy',
        rootEl: document.body,
        cascadeId: appState.activeCascadeId || '',
        turnEls: Array.from(document.querySelectorAll('.scroll-mt-4')),
        standaloneToolbars: Array.from(
          document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]')
        ).filter((tb) => !tb.closest?.('.scroll-mt-4'))
      }
    ],
    () => stats
  );
}

module.exports = {
  removeBadgesInsideContainer,
  removeAllTurnBadges,
  attachTurnBadgeToToolbar,
  mountOrUpdateTurnBadgesForPanes,
  mountOrUpdateTurnBadges
};
