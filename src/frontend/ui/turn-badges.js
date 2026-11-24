'use strict';

const { INSTANCE_ID } = require('../core/state');
const { getSettings } = require('../core/settings-store');
const { formatCompactTokens, formatTimestampZh } = require('../core/formatters');
const { ICONS } = require('../core/icons');
const { createPillButton, renderTurnUsagePopover } = require('./popover');

function removeAllTurnBadges() {
  if (typeof document === 'undefined') return;
  document
    .querySelectorAll('.agy-hs-turn-group, .agy-hs-fallback-toolbar')
    .forEach((el) => el.remove());
  document.querySelectorAll('.scroll-mt-4').forEach((el) => {
    delete el._hsPill;
    delete el._hsTurnSig;
  });
}

function attachTurnBadgeToToolbar(toolbar, turnData, stats, isFallback = false) {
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
  return pill;
}

/** 挂载或更新每轮输出对底部的 [用量 XX tok] 胶囊（受用户设置开关控制，带签名短路） */
function mountOrUpdateTurnBadges(stats) {
  if (!getSettings().showTurnBadges) {
    if (document.querySelector('.agy-hs-turn-group, .agy-hs-fallback-toolbar')) {
      removeAllTurnBadges();
    }
    return;
  }

  if (!stats || !Array.isArray(stats.turns) || stats.turns.length === 0) return;
  const totalTurns = stats.turns.length;

  const turnContainers = document.querySelectorAll('.scroll-mt-4');
  if (turnContainers.length > 0) {
    const offset = Math.max(0, totalTurns - turnContainers.length);
    for (let domIdx = 0; domIdx < turnContainers.length; domIdx++) {
      const turnContainer = turnContainers[domIdx];
      const turnIdx =
        turnContainer.getAttribute('data-turn-content') === 'latest'
          ? totalTurns - 1
          : Math.min(totalTurns - 1, offset + domIdx);
      const turnData = stats.turns[turnIdx];
      if (!turnData || turnData.totalTokens <= 0) continue;

      const existingPill = turnContainer._hsPill;
      const hasNativeNow = !!turnContainer.querySelector('[data-testid="cascade-system-message-toolbar"]');
      const sig = `${INSTANCE_ID}:${turnIdx}:${turnData.totalTokens}:${turnData.completedAt || turnData.createdAt}:${hasNativeNow ? 1 : 0}`;
      if (existingPill && existingPill.isConnected && turnContainer._hsTurnSig === sig) {
        existingPill._getPopoverHtml = () => renderTurnUsagePopover(turnData, stats);
        continue;
      }

      const nativeToolbar = hasNativeNow
        ? turnContainer.querySelector('[data-testid="cascade-system-message-toolbar"]')
        : null;
      let mountedPill = null;
      if (nativeToolbar) {
        turnContainer.querySelector('.agy-hs-fallback-toolbar')?.remove();
        mountedPill = attachTurnBadgeToToolbar(nativeToolbar, turnData, stats, false);
      } else {
        let fallbackToolbar = turnContainer.querySelector('.agy-hs-fallback-toolbar');
        if (!fallbackToolbar) {
          fallbackToolbar = document.createElement('div');
          fallbackToolbar.className = 'agy-hs-fallback-toolbar notranslate';
          fallbackToolbar.setAttribute('translate', 'no');
          fallbackToolbar.setAttribute('data-i18n-translated', 'skip');
          turnContainer.appendChild(fallbackToolbar);
        } else if (turnContainer.lastElementChild !== fallbackToolbar) {
          turnContainer.appendChild(fallbackToolbar);
        }
        mountedPill = attachTurnBadgeToToolbar(fallbackToolbar, turnData, stats, true);
      }
      if (mountedPill) {
        turnContainer._hsPill = mountedPill;
        turnContainer._hsTurnSig = sig;
      }
    }
  } else {
    const toolbars = document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]');
    const offset = Math.max(0, totalTurns - toolbars.length);
    for (let domIdx = 0; domIdx < toolbars.length; domIdx++) {
      const toolbar = toolbars[domIdx];
      const turnData = stats.turns[Math.min(totalTurns - 1, offset + domIdx)];
      if (!turnData || turnData.totalTokens <= 0) continue;
      attachTurnBadgeToToolbar(toolbar, turnData, stats, false);
    }
  }
}

module.exports = {
  removeAllTurnBadges,
  attachTurnBadgeToToolbar,
  mountOrUpdateTurnBadges
};
