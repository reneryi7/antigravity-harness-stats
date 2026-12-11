'use strict';

const {
  BOTTOM_BAR_ID,
  BOTTOM_BAR_CLASS,
  BOTTOM_BAR_HOST_CLASS,
  POPOVER_ID,
  TOP_BTN_ID,
  SUMMARY_BACKDROP_ID
} = require('./core/constants');
const {
  EXT_VERSION,
  INSTANCE_ID,
  appState,
  runtimeHooks,
  recordObservedCascadeId
} = require('./core/state');
const {
  getSettings,
  onSettingsChange,
  clearSettingsListeners
} = require('./core/settings-store');
const { installCrossWindowSyncListener } = require('./core/cross-window-sync');
const { detectCascadeIdFromUrl } = require('./services/rpc-client');
const { hasPendingOrCompactingSteps, syncCascadeData } = require('./services/cascade-sync');
const {
  isDocumentHidden,
  triggerSync,
  flushDeferredSyncOnVisible,
  disposeSyncScheduler
} = require('./services/sync-scheduler');
const {
  discoverActivePanes,
  installSpaNavigationMonitor
} = require('./services/pane-resolver');
const {
  fetchOfficialQuotaSummary,
  markOfficialQuotaStale,
  initQuotaSyncService,
  refreshQuotaOnVisibleIfNeeded,
  disposeQuotaSyncService
} = require('./services/quota-sync');
const {
  syncGlobalUsageData,
  aggregateGlobalStatsForRange,
  disposeGlobalCacheTimers
} = require('./engines/global-usage');
const {
  recordLiveAccountTokenDelta,
  reloadAccountUsageStoreFromStorage,
  disposeAccountUsageTimers
} = require('./engines/account-usage');
const { STYLE_ID, injectStyles } = require('./ui/styles-injector');
const {
  getPopoverElement,
  hidePopoverImmediate,
  repositionPopoverIfOpen,
  onWinPointerUp,
  onDocPointerDown,
  onDocMouseLeave,
  disposePopoverState
} = require('./ui/popover');
const {
  removeAllBottomBars,
  mountOrUpdateBottomBars
} = require('./ui/bottom-bar');
const {
  removeAllTurnBadges,
  mountOrUpdateTurnBadgesForPanes
} = require('./ui/turn-badges');
const {
  clearStaleWcoClearedMarks,
  mountOrUpdateTopSummaryButton,
  resetTopButtonCache
} = require('./ui/top-header');
const { disposeSummaryModalTimers } = require('./ui/summary-modal/state-and-sync');
const {
  openSummaryModal,
  closeSummaryModal,
  onSummaryKeyDown,
  renderSummaryModalContent
} = require('./ui/summary-modal/modal');

const CASCADE_ID_BODY_RE =
  /"(?:cascadeId|conversationId)"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i;
const IGNORED_MUTATION_SELECTOR = [
  `#${BOTTOM_BAR_ID}`,
  `.${BOTTOM_BAR_HOST_CLASS}`,
  `.${BOTTOM_BAR_CLASS}`,
  `#${POPOVER_ID}`,
  `#${TOP_BTN_ID}`,
  `#${SUMMARY_BACKDROP_ID}`,
  '.agy-hs-turn-group',
  '.agy-hs-fallback-toolbar',
  '.monaco-editor',
  '.xterm',
  'pre',
  'code',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[data-testid="settings-sidebar"]',
  '[data-radix-popper-content-wrapper]',
  '[data-floating-ui-portal]',
  '[data-base-ui-portal]'
].join(', ');

/** 判断挂在 body/html 上的节点变动是否仅属于原生弹窗/浮层 Portal 或本扩展自身节点，避免开关原生设置/图片预览时触发重排 */
function isIgnoredOverlayPortalNode(node) {
  if (!node || node.nodeType !== 1) return true;
  if (
    node.id === BOTTOM_BAR_ID ||
    node.id === POPOVER_ID ||
    node.id === TOP_BTN_ID ||
    node.id === SUMMARY_BACKDROP_ID ||
    node.classList?.contains(BOTTOM_BAR_HOST_CLASS) ||
    node.classList?.contains(BOTTOM_BAR_CLASS)
  ) {
    return true;
  }
  if (node.matches?.(IGNORED_MUTATION_SELECTOR)) return true;
  if (
    node.querySelector?.(
      '[role="dialog"], [role="alertdialog"], [data-testid="settings-sidebar"], [data-floating-ui-portal], [data-radix-popper-content-wrapper]'
    )
  ) {
    return true;
  }
  return false;
}

/** 零临时数组分配检查 body/html 子树增删是否全为可忽略的 Portal 节点 */
function isAllIgnoredPortalMutation(mutation) {
  let count = 0;
  const added = mutation.addedNodes;
  if (added) {
    for (let i = 0; i < added.length; i++) {
      count++;
      if (!isIgnoredOverlayPortalNode(added[i])) return false;
    }
  }
  const removed = mutation.removedNodes;
  if (removed) {
    for (let i = 0; i < removed.length; i++) {
      count++;
      if (!isIgnoredOverlayPortalNode(removed[i])) return false;
    }
  }
  return count > 0;
}

let activeDomObserver = null;

function flushSelfDomMutations() {
  if (activeDomObserver) {
    try {
      activeDomObserver.takeRecords();
    } catch {}
  }
}

/**
 * 统一多面板渲染主入口：
 * - 实时发现当前窗口内全部独立分屏、新建会话首页与子代理面板；
 * - 严格按面板隔离绑定各自的 cascadeId，退出到新建页时立即清空残留 activeCascadeId；
 * - 独立挂载/刷新每个面板的底栏胶囊与每轮用量徽标，并按需触发未缓存分屏的并发增量同步。
 */
function renderAllToDom(options = {}) {
  if (appState.isDisposed) return [];

  const panes = discoverActivePanes();
  appState.activePanes = panes;

  const nextVisibleIds = new Set();
  let primaryNormalCid = null;
  let firstAnyCid = null;
  for (let i = 0; i < panes.length; i++) {
    const p = panes[i];
    if (!p.cascadeId) continue;
    nextVisibleIds.add(p.cascadeId);
    if (!firstAnyCid) firstAnyCid = p.cascadeId;
    if (!primaryNormalCid && p.paneKind === 'conversation') {
      primaryNormalCid = p.cascadeId;
    }
  }
  appState.visibleCascadeIds = nextVisibleIds;

  const urlCid = detectCascadeIdFromUrl();
  if (urlCid && (nextVisibleIds.has(urlCid) || panes.length === 0)) {
    appState.activeCascadeId = urlCid;
  } else if (primaryNormalCid || firstAnyCid) {
    appState.activeCascadeId = primaryNormalCid || firstAnyCid;
  } else {
    // 没有任何可见对话分屏（例如已退回新建会话界面）时，严格清空 activeCascadeId 并关闭残留的会话级浮层
    appState.activeCascadeId = null;
    const pop = getPopoverElement();
    if (pop && pop.style.display === 'block' && pop.dataset.hsActiveKey !== 'quota') {
      hidePopoverImmediate();
    }
  }

  // 对尚未拉取或原始数组已被淘汰的可见分屏，自动触发按 ID 并发增量同步
  for (const cid of nextVisibleIds) {
    const cache = appState.sessionCaches.get(cid);
    if (!cache || cache.evictedRaw) {
      triggerSync(cid, 45);
    }
  }

  appState.isUpdatingDom = true;
  try {
    injectStyles();
    if (!options.quotaOnly) {
      mountOrUpdateTopSummaryButton(!!options.forceTopGeometry);
    }
    mountOrUpdateBottomBars(panes);
    if (!options.quotaOnly) {
      mountOrUpdateTurnBadgesForPanes(panes);
    }
  } finally {
    // 同步清空本次自身修改产生的 MutationRecord 队列，避免异步微任务回调仍触发二次渲染
    flushSelfDomMutations();
    appState.isUpdatingDom = false;
  }

  return panes;
}

/** 注册跨模块运行时解耦回调 */
function wireRuntimeHooks() {
  runtimeHooks.onQuotaStale = markOfficialQuotaStale;
  runtimeHooks.onQuotaUpdated = () => renderAllToDom({ quotaOnly: true });
  runtimeHooks.onLiveAccountTokenDelta = recordLiveAccountTokenDelta;
  runtimeHooks.onAccountUsageStorageChanged = reloadAccountUsageStoreFromStorage;
  runtimeHooks.onCascadeSyncedRender = () => renderAllToDom();
  runtimeHooks.onSettingsUpdatedRender = () => {
    resetTopButtonCache();
    renderAllToDom({ forceTopGeometry: true });
    if (appState.summaryState.open) {
      renderSummaryModalContent();
    }
  };
  runtimeHooks.openSummaryModal = openSummaryModal;
  runtimeHooks.closeSummaryModal = closeSummaryModal;
  runtimeHooks.renderSummaryModalContent = renderSummaryModalContent;
}

/** 拦截 window.fetch 感知 LanguageServerService 活动，实现多分屏精准事件驱动更新 */
function installFetchInterceptor() {
  const orig = appState.originalFetch;
  if (typeof orig !== 'function') return;

  const patchedFetch = function (input, init) {
    const urlStr = typeof input === 'string' ? input : input?.url || '';
    const isLsRpc = urlStr.includes('/exa.language_server_pb.LanguageServerService/');
    const isIgnoredRpc =
      !isLsRpc ||
      urlStr.endsWith('/GetCascadeTrajectorySteps') ||
      urlStr.endsWith('/GetCascadeTrajectoryGeneratorMetadata') ||
      urlStr.endsWith('/RetrieveUserQuotaSummary') ||
      urlStr.endsWith('/GetCascadeModelConfigData') ||
      urlStr.endsWith('/GetUserStatus') ||
      urlStr.endsWith('/FetchUserInfo') ||
      urlStr.endsWith('/SearchConversations') ||
      urlStr.endsWith('/GetAllCascadeTrajectories') ||
      urlStr.endsWith('/GetConversationMetadata') ||
      urlStr.endsWith('/GetTrajectoryTurns') ||
      urlStr.endsWith('/GetStandaloneDir') ||
      urlStr.endsWith('/StatUri') ||
      urlStr.endsWith('/ReadDir');

    let observedCid = null;
    if (!isIgnoredRpc) {
      const bodyStr = init?.body;
      if (
        typeof bodyStr === 'string' &&
        bodyStr.length < 32000 &&
        (bodyStr.includes('cascadeId') || bodyStr.includes('conversationId'))
      ) {
        const m = bodyStr.match(CASCADE_ID_BODY_RE);
        if (m && m[1]) {
          observedCid = m[1];
          recordObservedCascadeId(observedCid);
        }
      }

      const isSendOrStartRpc =
        urlStr.endsWith('/SendUserCascadeMessage') ||
        urlStr.endsWith('/StartCascade') ||
        urlStr.endsWith('/HandleCascadeUserInteraction');

      // 仅对当前实际可见的会话触发同步，绝不用后台其他会话污染新建会话界面！
      if (observedCid && (appState.visibleCascadeIds.has(observedCid) || isSendOrStartRpc)) {
        triggerSync(observedCid, 550);
      } else if (!observedCid && appState.visibleCascadeIds.size > 0) {
        for (const cid of appState.visibleCascadeIds) {
          triggerSync(cid, 650);
        }
      }
    }

    const p = orig.apply(this, arguments);
    if (!isIgnoredRpc) {
      p.then(() => {
        if (appState.isDisposed) return;
        if (observedCid && appState.visibleCascadeIds.has(observedCid)) {
          triggerSync(observedCid, 420);
        } else if (
          urlStr.endsWith('/SendUserCascadeMessage') ||
          urlStr.endsWith('/StartCascade')
        ) {
          // 新发送首条消息后短暂延迟重新发现面板，及时绑定刚生成的会话 ID
          setTimeout(() => {
            if (appState.isDisposed) return;
            renderAllToDom();
            if (observedCid) triggerSync(observedCid, 200);
          }, 220);
        }
      }).catch(() => {});
    }
    return p;
  };

  window.fetch = patchedFetch;
}

function bootstrap() {
  wireRuntimeHooks();
  installFetchInterceptor();
  const unsubscribeSettings = onSettingsChange((next, prev) => {
    if (!appState.summaryState.open && next?.defaultSummaryPreset) {
      appState.summaryState.preset = next.defaultSummaryPreset;
    }
    if (next?.showQuotaPill && (!prev?.showQuotaPill || !appState.globalQuotaCache.data)) {
      refreshQuotaOnVisibleIfNeeded();
    }
    runtimeHooks.onSettingsUpdatedRender?.();
  });
  const disposeCrossWindow = installCrossWindowSyncListener();

  // 低开销 DOM 观察器：源头忽略 Monaco 编辑器、Xterm 终端、代码块及扩展自身多实例节点
  let domRenderTimer = null;
  let routeFollowupTimer = null;
  const pendingChatChangedNodes = new Set();
  const domObserver = new MutationObserver((mutations) => {
    if (appState.isUpdatingDom || isDocumentHidden()) return;
    let relevant = false;
    const scanLimit = Math.min(mutations.length, 64);
    for (let i = 0; i < scanLimit; i++) {
      const m = mutations[i];
      const t = m.target;
      if (!t || t.nodeType !== 1) continue;
      if (
        t.id === BOTTOM_BAR_ID ||
        t.id === POPOVER_ID ||
        t.id === TOP_BTN_ID ||
        t.id === SUMMARY_BACKDROP_ID ||
        t.classList?.contains(BOTTOM_BAR_HOST_CLASS) ||
        t.classList?.contains(BOTTOM_BAR_CLASS)
      ) {
        continue;
      }
      if (t.closest?.(IGNORED_MUTATION_SELECTOR)) {
        continue;
      }
      // 当原生设置弹窗、图片附件预览灯箱或 Tooltip Portal 挂入/移出 document.body 时直接跳过，0 重排不卡顿
      if (t === document.body || t === document.documentElement) {
        if (isAllIgnoredPortalMutation(m)) {
          continue;
        }
      }
      relevant = true;
      if (
        pendingChatChangedNodes.size < 16 &&
        (t.classList?.contains('scroll-mt-4') ||
          t.hasAttribute?.('data-turn-content') ||
          t.closest?.('.scroll-mt-4, [data-turn-content]'))
      ) {
        pendingChatChangedNodes.add(t);
      }
    }
    if (!relevant) return;

    if (!domRenderTimer) {
      domRenderTimer = setTimeout(() => {
        domRenderTimer = null;
        const changedNodes = Array.from(pendingChatChangedNodes);
        pendingChatChangedNodes.clear();
        if (appState.isDisposed || isDocumentHidden()) return;

        const panes = renderAllToDom();
        if (changedNodes.length > 0 && panes.length > 0) {
          const now = Date.now();
          const syncedIds = new Set();
          for (let i = 0; i < panes.length; i++) {
            const pane = panes[i];
            if (!pane.cascadeId || syncedIds.has(pane.cascadeId)) continue;
            const touchedThisPane = changedNodes.some(
              (n) => n.isConnected && pane.rootEl && (pane.rootEl === n || pane.rootEl.contains(n))
            );
            if (!touchedThisPane) continue;
            const cache = appState.sessionCaches.get(pane.cascadeId);
            if (!cache || now - cache.lastFetchAt > 1100) {
              syncedIds.add(pane.cascadeId);
              triggerSync(pane.cascadeId, 220);
            }
          }
        }
      }, 180);
    }
  });

  // 低功耗自适应心跳：按各可见分屏分别判定生成态，窗口隐藏与全空闲态 0% 待机 CPU！
  let lastHeartbeatUrlCid = detectCascadeIdFromUrl();
  const heartbeatInterval = setInterval(() => {
    if (appState.isDisposed || isDocumentHidden()) return;

    const urlCid = detectCascadeIdFromUrl();
    if (urlCid !== lastHeartbeatUrlCid) {
      lastHeartbeatUrlCid = urlCid;
      if (!urlCid) {
        const pop = getPopoverElement();
        if (pop && pop.style.display === 'block' && pop.dataset.hsActiveKey !== 'quota') {
          hidePopoverImmediate();
        }
      }
      renderAllToDom({ forceTopGeometry: true });
      return;
    }

    const panes = appState.activePanes;
    if (!panes || panes.length === 0) {
      if (
        !document.querySelector(`.${BOTTOM_BAR_HOST_CLASS}`) &&
        document.querySelector('[data-testid="agent-input-box"]') &&
        getSettings().showQuotaPill &&
        getSettings().showQuotaOnNewChat
      ) {
        renderAllToDom();
      }
      return;
    }

    // 若任意已记录分屏 DOM 已脱离（例如关闭了右侧分屏或切换路由），立即重扫
    if (panes.some((p) => p.rootEl && !p.rootEl.isConnected)) {
      renderAllToDom({ forceTopGeometry: true });
      return;
    }

    const triggered = new Set();
    for (let i = 0; i < panes.length; i++) {
      const pane = panes[i];
      const cid = pane.cascadeId;
      if (!cid || triggered.has(cid)) continue;

      const isGeneratingDom = Boolean(
        pane.rootEl?.querySelector?.(
          '[data-testid="input-cancel-button"], [data-testid="send-button-loading"]'
        )
      );
      const cache = appState.sessionCaches.get(cid);
      const hasPendingStep = cache ? hasPendingOrCompactingSteps(cache.steps) : false;

      if (isGeneratingDom || hasPendingStep || !cache || cache.evictedRaw) {
        triggered.add(cid);
        triggerSync(cid, 90);
      }
    }
  }, 1800);

  const onVisibilityChange = () => {
    if (appState.isDisposed || isDocumentHidden()) return;
    flushDeferredSyncOnVisible();
    refreshQuotaOnVisibleIfNeeded();
    renderAllToDom();
  };

  const onRouteChange = () => {
    if (appState.isDisposed) return;
    const urlCid = detectCascadeIdFromUrl();
    lastHeartbeatUrlCid = urlCid;
    if (!urlCid) {
      appState.activeCascadeId = null;
      const pop = getPopoverElement();
      if (pop && pop.style.display === 'block' && pop.dataset.hsActiveKey !== 'quota') {
        hidePopoverImmediate();
      }
    }
    renderAllToDom({ forceTopGeometry: true });
    if (routeFollowupTimer) clearTimeout(routeFollowupTimer);
    routeFollowupTimer = setTimeout(() => {
      routeFollowupTimer = null;
      if (!appState.isDisposed) {
        renderAllToDom({ forceTopGeometry: true });
      }
    }, 160);
  };

  const disposeSpaNav = installSpaNavigationMonitor(onRouteChange);

  let resizeRaf = null;
  const onWinResize = () => {
    if (appState.isDisposed || resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = null;
      if (appState.isDisposed) return;
      appState.isUpdatingDom = true;
      try {
        mountOrUpdateTopSummaryButton(true);
        repositionPopoverIfOpen();
      } finally {
        flushSelfDomMutations();
        appState.isUpdatingDom = false;
      }
    });
  };

  // pointermove 与 scroll 均仅在 Popover 打开期间动态注册，此处不常驻挂载
  window.addEventListener('pointerup', onWinPointerUp, { passive: true });
  window.addEventListener('resize', onWinResize, { passive: true });
  document.addEventListener('visibilitychange', onVisibilityChange, { passive: true });
  navigator.windowControlsOverlay?.addEventListener?.('geometrychange', onWinResize);
  document.addEventListener('pointerdown', onDocPointerDown, true);
  document.addEventListener('keydown', onSummaryKeyDown, true);
  document.documentElement.addEventListener('mouseleave', onDocMouseLeave, { passive: true });

  activeDomObserver = domObserver;

  function start() {
    initQuotaSyncService();
    renderAllToDom({ forceTopGeometry: true });
    if (document.body) {
      domObserver.observe(document.body, { childList: true, subtree: true });
    } else if (document.documentElement) {
      domObserver.observe(document.documentElement, { childList: true, subtree: true });
    }
    for (const cid of appState.visibleCascadeIds) {
      triggerSync(cid, 50);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }

  // 注册全局控制与多面板诊断接口
  window.__AGY_HARNESS_STATS__ = {
    version: EXT_VERSION,
    instanceId: INSTANCE_ID,
    getStats: (cascadeId = null) => {
      const targetId = cascadeId || detectCascadeIdFromUrl() || appState.activeCascadeId;
      return targetId ? appState.sessionCaches.get(targetId)?.computed || null : null;
    },
    getPanes: () =>
      (appState.activePanes || []).map((p) => ({
        paneKey: p.paneKey,
        paneKind: p.paneKind,
        cascadeId: p.cascadeId,
        isSubagent: p.isSubagent,
        resolutionSource: p.resolutionSource,
        title: p.title,
        hasInputBox: !!p.inputBoxEl,
        turnCount: p.turnEls?.length || 0,
        isGenerating: p.isGenerating,
        stats: p.cascadeId ? appState.sessionCaches.get(p.cascadeId)?.computed || null : null
      })),
    getSettings,
    openSettings: () => openSummaryModal('settings'),
    openSummary: () => openSummaryModal('dashboard'),
    closeSummary: closeSummaryModal,
    refresh: (force = false, cascadeId = null) => {
      const targetIds = cascadeId
        ? [cascadeId]
        : appState.visibleCascadeIds.size > 0
          ? [...appState.visibleCascadeIds]
          : appState.activeCascadeId
            ? [appState.activeCascadeId]
            : [];
      if (targetIds.length === 0) {
        renderAllToDom({ forceTopGeometry: true });
        return;
      }
      if (force) {
        Promise.all(targetIds.map((id) => syncCascadeData(id, true))).then(() => renderAllToDom());
      } else {
        targetIds.forEach((id) => triggerSync(id, 10));
      }
    },
    refreshQuota: () => fetchOfficialQuotaSummary(true),
    syncGlobalUsage: syncGlobalUsageData,
    getGlobalStats: aggregateGlobalStatsForRange,
    caches: appState.sessionCaches,
    advancedExpanded: appState.advancedExpanded
  };

  window.__AGY_HARNESS_STATS_CLEANUP__ = () => {
    appState.isDisposed = true;
    unsubscribeSettings();
    clearSettingsListeners();
    disposeCrossWindow();
    disposeSpaNav();
    disposePopoverState();
    disposeSyncScheduler();
    disposeQuotaSyncService();
    disposeSummaryModalTimers();
    disposeGlobalCacheTimers();
    disposeAccountUsageTimers();
    if (domRenderTimer) {
      clearTimeout(domRenderTimer);
      domRenderTimer = null;
    }
    if (routeFollowupTimer) {
      clearTimeout(routeFollowupTimer);
      routeFollowupTimer = null;
    }
    if (resizeRaf) {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = null;
    }
    if (typeof appState.originalFetch === 'function') {
      window.fetch = appState.originalFetch;
    }
    domObserver.disconnect();
    activeDomObserver = null;
    clearInterval(heartbeatInterval);
    window.removeEventListener('pointerup', onWinPointerUp);
    window.removeEventListener('resize', onWinResize);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    navigator.windowControlsOverlay?.removeEventListener?.('geometrychange', onWinResize);
    document.removeEventListener('pointerdown', onDocPointerDown, true);
    document.removeEventListener('keydown', onSummaryKeyDown, true);
    document.documentElement.removeEventListener('mouseleave', onDocMouseLeave);
    clearStaleWcoClearedMarks(null);
    removeAllBottomBars();
    resetTopButtonCache();
    document.getElementById(POPOVER_ID)?.remove();
    document.getElementById(TOP_BTN_ID)?.remove();
    document.getElementById(SUMMARY_BACKDROP_ID)?.remove();
    document.getElementById(STYLE_ID)?.remove();
    removeAllTurnBadges();
    appState.activePanes = [];
    appState.visibleCascadeIds.clear();
    delete window.__AGY_HARNESS_STATS__;
    delete window.__AGY_HARNESS_STATS_CLEANUP__;
  };

  console.log(
    `[Antigravity Harness Stats v${EXT_VERSION}] 扩展已加载 (多面板隔离版 · Alt+Shift+S 可随时打开汇总与设置)`
  );
}

module.exports = {
  bootstrap,
  renderAllToDom,
  wireRuntimeHooks
};
