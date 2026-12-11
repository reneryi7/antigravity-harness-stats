'use strict';

const { POPOVER_ID } = require('../../core/constants');
const { INSTANCE_ID, appState } = require('../../core/state');
const { formatResetFullZh } = require('../../core/formatters');
const { detectCascadeIdFromUrl } = require('../../services/rpc-client');
const { triggerSync } = require('../../services/sync-scheduler');
const { fetchOfficialQuotaSummary } = require('../../services/quota-sync');
const { resolveQuotaViewModel } = require('../../engines/official-quota');
const { syncGlobalUsageData } = require('../../engines/global-usage');
const {
  updateVirtualStepListSlice,
  mountOrUpdateSessionStepList
} = require('./virtual-steps');
const {
  renderModelBreakdownItemsHtml,
  renderToolBreakdownItemsHtml,
  renderQuotaAdvancedBodyHtml,
  renderContextAdvancedBodyHtml
} = require('./cards');

let popoverEl = null;
let activeAnchorEl = null;
let hideTimer = null;
let hoverIntentTimer = null;
let hoverIntentAnchor = null;
let cachedPopRect = null;
let cachedAnchorRect = null;
let lastPointerX = -1;
let lastPointerY = -1;
let isPointerDownInPopover = false;
let pointerMoveRaf = null;
let pointerMoveBound = false;
let scrollTrackRaf = null;
let scrollTrackBound = false;
let quotaCountdownTimer = null;

function resolveAnchorCascadeId(anchorEl) {
  return (
    anchorEl?._hsCascadeId ||
    anchorEl?.dataset?.hsCascadeId ||
    detectCascadeIdFromUrl() ||
    appState.activeCascadeId ||
    null
  );
}

function getPopoverElement() {
  return popoverEl;
}

function clearHoverIntentTimer() {
  if (hoverIntentTimer) {
    clearTimeout(hoverIntentTimer);
    hoverIntentTimer = null;
  }
  hoverIntentAnchor = null;
}

function stopQuotaCountdownTicker() {
  if (quotaCountdownTimer) {
    clearInterval(quotaCountdownTimer);
    quotaCountdownTimer = null;
  }
}

function startQuotaCountdownTicker() {
  stopQuotaCountdownTicker();
  quotaCountdownTimer = setInterval(() => {
    if (!popoverEl || popoverEl.style.display !== 'block' || popoverEl.dataset.hsActiveKey !== 'quota') {
      stopQuotaCountdownTicker();
      return;
    }
    const nowMs = Date.now();
    popoverEl.querySelectorAll('[data-hs-reset-iso]').forEach((el) => {
      const iso = el.getAttribute('data-hs-reset-iso');
      if (!iso) return;
      const nextText = formatResetFullZh(iso, nowMs);
      if (nextText && el.textContent !== nextText) {
        el.textContent = nextText;
      }
    });
  }, 1000);
}

/** 仅在浮层打开期间动态挂载 pointermove 与 scroll 捕获监听，平时 0 开销 */
function bindPointerMoveIfNeeded() {
  if (typeof window === 'undefined') return;
  if (!pointerMoveBound) {
    pointerMoveBound = true;
    window.addEventListener('pointermove', onWinPointerMove, { passive: true });
  }
  if (!scrollTrackBound) {
    scrollTrackBound = true;
    window.addEventListener('scroll', onWinScrollCapture, { capture: true, passive: true });
  }
}

function unbindPointerMoveIfNeeded() {
  if (typeof window === 'undefined') return;
  if (pointerMoveBound) {
    pointerMoveBound = false;
    window.removeEventListener('pointermove', onWinPointerMove);
    if (pointerMoveRaf) {
      cancelAnimationFrame(pointerMoveRaf);
      pointerMoveRaf = null;
    }
  }
  if (scrollTrackBound) {
    scrollTrackBound = false;
    window.removeEventListener('scroll', onWinScrollCapture, true);
    if (scrollTrackRaf) {
      cancelAnimationFrame(scrollTrackRaf);
      scrollTrackRaf = null;
    }
  }
}

function onWinScrollCapture(e) {
  if (!popoverEl || popoverEl.style.display !== 'block' || !activeAnchorEl) return;
  if (e?.target && popoverEl.contains(e.target)) return;
  if (scrollTrackRaf) return;
  scrollTrackRaf = requestAnimationFrame(() => {
    scrollTrackRaf = null;
    if (!popoverEl || popoverEl.style.display !== 'block') return;
    if (!activeAnchorEl || !activeAnchorEl.isConnected) {
      hidePopoverImmediate();
      return;
    }
    const r = activeAnchorEl.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || r.bottom < 0 || r.top > window.innerHeight) {
      hidePopoverImmediate();
      return;
    }
    positionPopoverRelativeToAnchor(popoverEl, activeAnchorEl);
    refreshPopoverGeometryCache();
  });
}

/** 刷新并缓存当前激活弹窗与锚点按钮的几何边界 */
function refreshPopoverGeometryCache() {
  if (popoverEl && popoverEl.style.display === 'block') {
    const pr = popoverEl.getBoundingClientRect();
    cachedPopRect = {
      left: pr.left,
      right: pr.right,
      top: pr.top,
      bottom: pr.bottom,
      width: pr.width,
      height: pr.height
    };
  } else {
    cachedPopRect = null;
  }

  if (activeAnchorEl && activeAnchorEl.isConnected) {
    const br = activeAnchorEl.getBoundingClientRect();
    cachedAnchorRect = {
      left: br.left,
      right: br.right,
      top: br.top,
      bottom: br.bottom,
      width: br.width,
      height: br.height
    };
  } else {
    cachedAnchorRect = null;
  }
}

/** O(1) 纯算术安全区判定，零 Layout Thrashing */
function isPointerInSafeZone(x, y) {
  if (isPointerDownInPopover) return true;
  if (!popoverEl || popoverEl.style.display !== 'block') return false;
  if (x < 0 || y < 0) return true;

  const popRect = cachedPopRect || popoverEl.getBoundingClientRect();
  const popPad = 14;
  if (
    x >= popRect.left - popPad &&
    x <= popRect.right + popPad &&
    y >= popRect.top - popPad &&
    y <= popRect.bottom + popPad
  ) {
    return true;
  }

  const btnRect =
    cachedAnchorRect || (activeAnchorEl && activeAnchorEl.isConnected ? activeAnchorEl.getBoundingClientRect() : null);
  if (btnRect) {
    const btnPad = 10;
    if (
      x >= btnRect.left - btnPad &&
      x <= btnRect.right + btnPad &&
      y >= btnRect.top - btnPad &&
      y <= btnRect.bottom + btnPad
    ) {
      return true;
    }

    const corridorLeft = Math.min(popRect.left, btnRect.left) - 12;
    const corridorRight = Math.max(popRect.right, btnRect.right) + 12;
    const corridorTop = Math.min(popRect.bottom, btnRect.bottom) - 6;
    const corridorBottom = Math.max(popRect.top, btnRect.top) + 6;
    if (x >= corridorLeft && x <= corridorRight && y >= corridorTop && y <= corridorBottom) {
      return true;
    }
  }

  return false;
}

function ensurePopover() {
  if (popoverEl && document.body.contains(popoverEl) && popoverEl._hsInstanceId === INSTANCE_ID) {
    return popoverEl;
  }
  document.querySelectorAll(`#${POPOVER_ID}`).forEach((el) => el.remove());
  popoverEl = document.createElement('div');
  popoverEl.id = POPOVER_ID;
  popoverEl._hsInstanceId = INSTANCE_ID;
  popoverEl.className = 'notranslate';
  popoverEl.setAttribute('translate', 'no');
  popoverEl.setAttribute('data-i18n-translated', 'skip');
  popoverEl.style.display = 'none';

  popoverEl.addEventListener('pointerenter', () => {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  });

  popoverEl.addEventListener('pointerdown', (e) => {
    isPointerDownInPopover = true;
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    e.stopPropagation();
  });

  popoverEl.addEventListener(
    'wheel',
    (e) => {
      const scrollList = e.target.closest?.('.agy-hs-scroll-list');
      if (!scrollList) {
        e.stopPropagation();
        e.preventDefault();
        return;
      }
      e.stopPropagation();
      e.preventDefault();
      scrollList._userScrolled = true;
      const factor = e.deltaMode === 1 ? 24 : e.deltaMode === 2 ? scrollList.clientHeight : 1;
      scrollList.scrollTop += e.deltaY * factor;
      if (scrollList._vSteps) {
        updateVirtualStepListSlice(scrollList, false);
      }
    },
    { passive: false }
  );

  popoverEl.addEventListener('click', (e) => {
    e.stopPropagation();
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }

    // 实时账号额度卡片内的手动刷新按钮
    const quotaRefreshBtn = e.target.closest?.('[data-hs-quota-refresh]');
    if (quotaRefreshBtn) {
      const spinWrap = quotaRefreshBtn.firstElementChild;
      if (spinWrap) spinWrap.classList.add('agy-hs-spin');
      const timeSpan = popoverEl.querySelector('[data-hs-qpop-time]');
      const prevTimeText = timeSpan ? timeSpan.textContent : '';
      if (timeSpan) timeSpan.textContent = '正在刷新...';
      fetchOfficialQuotaSummary(true).finally(() => {
        if (spinWrap && spinWrap.isConnected) spinWrap.classList.remove('agy-hs-spin');
        if (timeSpan && timeSpan.isConnected && timeSpan.textContent === '正在刷新...') {
          timeSpan.textContent = appState.globalQuotaCache.error ? '刷新失败' : prevTimeText || '等待同步';
        }
      });
      return;
    }

    // 会话统计高级面板内切换「请求步骤 / 工具耗时 Top」
    const sessionTabBtn = e.target.closest?.('[data-hs-session-tab]');
    if (sessionTabBtn) {
      const nextTab = sessionTabBtn.getAttribute('data-hs-session-tab') === 'tools' ? 'tools' : 'steps';
      if (appState.advancedExpanded.sessionTab !== nextTab) {
        appState.advancedExpanded.sessionTab = nextTab;
        popoverEl.querySelectorAll('[data-hs-session-tab]').forEach((b) => {
          b.classList.toggle('active', b.getAttribute('data-hs-session-tab') === nextTab);
        });
        const colLabel = popoverEl.querySelector('[data-hs-session-adv-col]');
        if (colLabel) {
          colLabel.textContent = nextTab === 'tools' ? '次数 / 累计耗时' : 'TTFT / 完成用时';
        }
        const listEl = popoverEl.querySelector('[data-hs-adv-drawer="session"] .agy-hs-scroll-list');
        const cid = resolveAnchorCascadeId(activeAnchorEl);
        const curStats = cid ? appState.sessionCaches.get(cid)?.computed : null;
        if (listEl && curStats) {
          listEl._lastPlainSig = '';
          listEl._vSteps = null;
          listEl.scrollTop = 0;
          if (nextTab === 'tools') {
            listEl.innerHTML = renderToolBreakdownItemsHtml(curStats.toolBreakdown || []);
          } else {
            listEl._userScrolled = false;
            mountOrUpdateSessionStepList(listEl, curStats.requestSteps || [], true);
          }
          refreshPopoverGeometryCache();
        }
      }
      return;
    }

    const advBtn = e.target.closest?.('[data-hs-adv-toggle]');
    if (!advBtn) return;
    const panelType = advBtn.getAttribute('data-hs-adv-toggle');
    if (panelType !== 'session' && panelType !== 'token' && panelType !== 'quota' && panelType !== 'context') return;

    appState.advancedExpanded[panelType] = !appState.advancedExpanded[panelType];
    const isOpen = appState.advancedExpanded[panelType];
    advBtn.classList.toggle('agy-hs-adv-btn-active', isOpen);
    advBtn.title = isOpen ? '收起高级明细' : '展开高级明细';

    const drawer = popoverEl.querySelector(`[data-hs-adv-drawer="${panelType}"]`);
    if (drawer) {
      if (panelType === 'quota') {
        const advBody = drawer.querySelector('[data-hs-quota-adv-body]');
        if (isOpen && advBody) {
          const vm = resolveQuotaViewModel(appState.globalQuotaCache.data);
          advBody.innerHTML = renderQuotaAdvancedBodyHtml(vm);
          // 后台静默补齐近 7 天轻量索引，确保高级显示中的 5h 与本周 Token / 缓存率统计完整准确
          const nowMs = Date.now();
          if (nowMs - (appState.summaryState.lastSyncedAt || 0) > 45000) {
            syncGlobalUsageData({
              rangeStartMs: nowMs - 7 * 86400000,
              rangeEndMs: nowMs,
              forceRefresh: false
            })
              .then((res) => {
                appState.summaryState.lastSyncedAt = Date.now();
                if (
                  res?.syncedCount > 0 &&
                  popoverEl &&
                  popoverEl.style.display === 'block' &&
                  popoverEl.dataset.hsActiveKey === 'quota' &&
                  appState.advancedExpanded.quota
                ) {
                  const bodyNow = popoverEl.querySelector('[data-hs-quota-adv-body]');
                  if (bodyNow) {
                    bodyNow.innerHTML = renderQuotaAdvancedBodyHtml(
                      resolveQuotaViewModel(appState.globalQuotaCache.data)
                    );
                    refreshPopoverGeometryCache();
                  }
                }
              })
              .catch(() => {});
          }
          setTimeout(refreshPopoverGeometryCache, 270);
        } else {
          setTimeout(refreshPopoverGeometryCache, 270);
        }
        drawer.classList.toggle('agy-hs-adv-open', isOpen);
        refreshPopoverGeometryCache();
        return;
      }

      const listEl = drawer.querySelector('.agy-hs-scroll-list');
      const cid = resolveAnchorCascadeId(activeAnchorEl);
      const curStats = cid ? appState.sessionCaches.get(cid)?.computed : null;

      if (panelType === 'context') {
        const ctxAdvBody = drawer.querySelector('[data-hs-ctx-adv-body]');
        if (isOpen && ctxAdvBody && curStats) {
          ctxAdvBody.innerHTML = renderContextAdvancedBodyHtml(curStats);
        }
        drawer.classList.toggle('agy-hs-adv-open', isOpen);
        refreshPopoverGeometryCache();
        setTimeout(refreshPopoverGeometryCache, 270);
        return;
      }

      if (isOpen && listEl && curStats) {
        if (panelType === 'session') {
          if (appState.advancedExpanded.sessionTab === 'tools') {
            listEl._vSteps = null;
            listEl._lastPlainSig = '';
            listEl.innerHTML = renderToolBreakdownItemsHtml(curStats.toolBreakdown || []);
            setTimeout(refreshPopoverGeometryCache, 270);
          } else {
            listEl._userScrolled = false;
            mountOrUpdateSessionStepList(listEl, curStats.requestSteps || [], true);
            const syncBottom = () => {
              if (!listEl._userScrolled) {
                listEl.scrollTop = listEl.scrollHeight;
                if (listEl._vSteps) updateVirtualStepListSlice(listEl, false);
              }
              refreshPopoverGeometryCache();
            };
            requestAnimationFrame(syncBottom);
            setTimeout(syncBottom, 90);
            setTimeout(syncBottom, 270);
          }
        } else if (panelType === 'token') {
          listEl.innerHTML = renderModelBreakdownItemsHtml(curStats.modelBreakdown || []);
          setTimeout(refreshPopoverGeometryCache, 270);
        }
      } else {
        setTimeout(refreshPopoverGeometryCache, 270);
      }

      drawer.classList.toggle('agy-hs-adv-open', isOpen);
      refreshPopoverGeometryCache();
    }
  });

  document.body.appendChild(popoverEl);
  return popoverEl;
}

function positionPopoverRelativeToAnchor(pop, anchorEl) {
  const rect = anchorEl.getBoundingClientRect();
  const popRect = pop.getBoundingClientRect();
  const margin = 8;

  let left = rect.left + rect.width / 2 - popRect.width / 2;
  const maxLeft = window.innerWidth - popRect.width - 12;
  if (left < 12) left = 12;
  if (left > maxLeft) left = Math.max(12, maxLeft);
  pop.style.left = `${Math.round(left)}px`;

  const spaceAbove = rect.top - margin;
  if (spaceAbove >= Math.min(popRect.height, 220)) {
    const bottomPx = Math.round(window.innerHeight - rect.top + margin);
    pop.style.top = 'auto';
    pop.style.bottom = `${bottomPx}px`;
  } else {
    pop.style.bottom = 'auto';
    pop.style.top = `${Math.round(rect.bottom + margin)}px`;
  }
}

function showPopover(anchorEl, htmlContent, panelKey = '') {
  if (appState.isDisposed) return;
  clearHoverIntentTimer();
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
  const pop = ensurePopover();
  const isAlreadyShowingThisAnchor = activeAnchorEl === anchorEl && pop.style.display === 'block';
  if (isAlreadyShowingThisAnchor) {
    return;
  }

  if (activeAnchorEl && activeAnchorEl !== anchorEl) {
    activeAnchorEl.classList.remove('agy-hs-pill-active');
    activeAnchorEl.setAttribute('aria-expanded', 'false');
  }

  appState.advancedExpanded.quota = false;
  appState.advancedExpanded.session = false;
  appState.advancedExpanded.token = false;
  appState.advancedExpanded.context = false;

  activeAnchorEl = anchorEl;
  anchorEl.classList.add('agy-hs-pill-active');
  anchorEl.setAttribute('aria-expanded', 'true');

  const resolvedKey = panelKey || anchorEl.dataset.hsKey || '';
  pop._lastStatsSig = '';
  pop.dataset.hsActiveKey = resolvedKey;
  pop.innerHTML = typeof htmlContent === 'function' ? htmlContent() : htmlContent;
  pop.style.display = 'block';

  bindPointerMoveIfNeeded();
  if (resolvedKey === 'quota') {
    startQuotaCountdownTicker();
  } else {
    stopQuotaCountdownTicker();
  }

  positionPopoverRelativeToAnchor(pop, anchorEl);
  refreshPopoverGeometryCache();

  requestAnimationFrame(() => {
    if (pop.style.display === 'block') {
      pop.classList.add('agy-hs-popover-visible');
    }
  });
}

function hidePopoverImmediate() {
  clearHoverIntentTimer();
  stopQuotaCountdownTicker();
  unbindPointerMoveIfNeeded();
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
  isPointerDownInPopover = false;
  cachedPopRect = null;
  cachedAnchorRect = null;
  appState.advancedExpanded.quota = false;
  appState.advancedExpanded.session = false;
  appState.advancedExpanded.token = false;
  appState.advancedExpanded.context = false;
  if (activeAnchorEl) {
    activeAnchorEl.classList.remove('agy-hs-pill-active');
    activeAnchorEl.setAttribute('aria-expanded', 'false');
    activeAnchorEl = null;
  }
  if (popoverEl) {
    popoverEl.classList.remove('agy-hs-popover-visible');
    popoverEl.style.display = 'none';
    popoverEl.dataset.hsActiveKey = '';
  }
}

function scheduleHidePopover(delayMs = 200) {
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = setTimeout(() => {
    hideTimer = null;
    if (
      isPointerDownInPopover ||
      isPointerInSafeZone(lastPointerX, lastPointerY) ||
      popoverEl?.matches?.(':hover') ||
      activeAnchorEl?.matches?.(':hover')
    ) {
      return;
    }
    hidePopoverImmediate();
  }, delayMs);
}

function createPillButton(key) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'agy-hs-pill notranslate';
  btn.setAttribute('translate', 'no');
  btn.setAttribute('aria-expanded', 'false');
  btn.dataset.hsKey = key;

  const openForBtn = () => {
    clearHoverIntentTimer();
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (key === 'quota') {
      const qc = appState.globalQuotaCache;
      if (!qc.data || qc.stale || Date.now() - qc.fetchedAt > 8000) {
        fetchOfficialQuotaSummary(true);
      }
    } else if (key === 'session' || key === 'token' || key === 'context') {
      const cid = resolveAnchorCascadeId(btn);
      const cache = cid ? appState.sessionCaches.get(cid) : null;
      if (cid && (!cache || Date.now() - cache.lastFetchAt > 800)) {
        triggerSync(cid, 20);
      }
    }
    if (typeof btn._getPopoverHtml === 'function') {
      showPopover(btn, btn._getPopoverHtml, key);
    }
  };

  btn.addEventListener('pointerenter', (e) => {
    if (typeof e.clientX === 'number') {
      lastPointerX = e.clientX;
      lastPointerY = e.clientY;
    }
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (activeAnchorEl === btn && popoverEl && popoverEl.style.display === 'block') {
      return;
    }
    clearHoverIntentTimer();
    hoverIntentAnchor = btn;
    const isSwitchingPill = !!(popoverEl && popoverEl.style.display === 'block' && activeAnchorEl);
    const intentDelayMs = isSwitchingPill ? 45 : 85;
    hoverIntentTimer = setTimeout(() => {
      hoverIntentTimer = null;
      if (hoverIntentAnchor === btn && !appState.isDisposed) {
        openForBtn();
      }
    }, intentDelayMs);
  });

  btn.addEventListener('pointerleave', () => {
    if (hoverIntentAnchor === btn) {
      clearHoverIntentTimer();
    }
  });

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    clearHoverIntentTimer();
    if (key === 'quota') {
      openForBtn();
      const timeSpan =
        popoverEl && popoverEl.style.display === 'block'
          ? popoverEl.querySelector('[data-hs-qpop-time]')
          : null;
      const spinIcon =
        popoverEl && popoverEl.style.display === 'block'
          ? popoverEl.querySelector('[data-hs-quota-refresh] > span')
          : null;
      const prevTimeText = timeSpan ? timeSpan.textContent : '';
      if (timeSpan) timeSpan.textContent = '正在刷新...';
      if (spinIcon) spinIcon.classList.add('agy-hs-spin');
      fetchOfficialQuotaSummary(true).finally(() => {
        if (spinIcon && spinIcon.isConnected) spinIcon.classList.remove('agy-hs-spin');
        if (timeSpan && timeSpan.isConnected && timeSpan.textContent === '正在刷新...') {
          timeSpan.textContent = appState.globalQuotaCache.error ? '刷新失败' : prevTimeText || '等待同步';
        }
      });
      return;
    }
    const cid = resolveAnchorCascadeId(btn);
    if (cid) triggerSync(cid, 20);
    openForBtn();
  });

  return btn;
}

function isAnchorPopoverOpen(anchorEl) {
  return !!(
    anchorEl &&
    activeAnchorEl === anchorEl &&
    popoverEl &&
    popoverEl.style.display === 'block'
  );
}

function repositionPopoverIfOpen() {
  if (popoverEl && popoverEl.style.display === 'block' && activeAnchorEl) {
    positionPopoverRelativeToAnchor(popoverEl, activeAnchorEl);
    refreshPopoverGeometryCache();
  }
}

function onWinPointerMove(e) {
  lastPointerX = e.clientX;
  lastPointerY = e.clientY;
  if (!popoverEl || popoverEl.style.display !== 'block') return;
  if (pointerMoveRaf) return;
  pointerMoveRaf = requestAnimationFrame(() => {
    pointerMoveRaf = null;
    if (!popoverEl || popoverEl.style.display !== 'block') return;
    if (isPointerInSafeZone(lastPointerX, lastPointerY)) {
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
    } else if (!hideTimer) {
      scheduleHidePopover(200);
    }
  });
}

const onWinPointerUp = (e) => {
  if (typeof e.clientX === 'number') {
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
  }
  if (isPointerDownInPopover) {
    isPointerDownInPopover = false;
    if (popoverEl && popoverEl.style.display === 'block' && !isPointerInSafeZone(lastPointerX, lastPointerY)) {
      scheduleHidePopover(200);
    }
  }
};

const onDocPointerDown = (e) => {
  lastPointerX = e.clientX;
  lastPointerY = e.clientY;
  if (popoverEl && popoverEl.style.display === 'block') {
    if (
      !popoverEl.contains(e.target) &&
      !e.target.closest?.('.agy-hs-pill') &&
      !isPointerInSafeZone(e.clientX, e.clientY)
    ) {
      hidePopoverImmediate();
    }
  }
};

const onDocMouseLeave = () => {
  if (popoverEl && popoverEl.style.display === 'block' && !isPointerDownInPopover) {
    scheduleHidePopover(240);
  }
};

function disposePopoverState() {
  clearHoverIntentTimer();
  stopQuotaCountdownTicker();
  unbindPointerMoveIfNeeded();
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
  isPointerDownInPopover = false;
  cachedPopRect = null;
  cachedAnchorRect = null;
  activeAnchorEl = null;
  popoverEl = null;
}

module.exports = {
  getPopoverElement,
  clearHoverIntentTimer,
  refreshPopoverGeometryCache,
  isPointerInSafeZone,
  ensurePopover,
  showPopover,
  positionPopoverRelativeToAnchor,
  scheduleHidePopover,
  hidePopoverImmediate,
  createPillButton,
  isAnchorPopoverOpen,
  repositionPopoverIfOpen,
  onWinPointerMove,
  onWinPointerUp,
  onDocPointerDown,
  onDocMouseLeave,
  disposePopoverState
};
