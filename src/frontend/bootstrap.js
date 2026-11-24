'use strict';

const {
  BOTTOM_BAR_ID,
  POPOVER_ID,
  TOP_BTN_ID,
  SUMMARY_BACKDROP_ID
} = require('./core/constants');
const { EXT_VERSION, INSTANCE_ID, appState, runtimeHooks } = require('./core/state');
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
  repositionPopoverIfOpen,
  onWinPointerUp,
  onDocPointerDown,
  onDocMouseLeave,
  disposePopoverState
} = require('./ui/popover');
const {
  cleanupBottomBarHostMarks,
  mountOrUpdateBottomBar
} = require('./ui/bottom-bar');
const {
  removeAllTurnBadges,
  mountOrUpdateTurnBadges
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

const CASCADE_ID_BODY_RE = /"cascadeId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i;
const IGNORED_MUTATION_SELECTOR = [
  `#${BOTTOM_BAR_ID}`,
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
    node.id === SUMMARY_BACKDROP_ID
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

let activeDomObserver = null;

function flushSelfDomMutations() {
  if (activeDomObserver) {
    try {
      activeDomObserver.takeRecords();
    } catch {}
  }
}

function renderAllToDom(options = {}) {
  if (appState.isDisposed) return;

  const cid = detectCascadeIdFromUrl() || appState.activeCascadeId;
  if (cid && cid !== appState.activeCascadeId) {
    appState.activeCascadeId = cid;
    triggerSync(cid);
  }

  const cache = cid ? appState.sessionCaches.get(cid) : null;
  const stats = cache?.computed || null;

  appState.isUpdatingDom = true;
  try {
    injectStyles();
    if (!options.quotaOnly) {
      mountOrUpdateTopSummaryButton(!!options.forceTopGeometry);
    }
    // 支持在空白首页或新开未发消息的对话中独立挂载最左侧的实时账号额度胶囊！
    mountOrUpdateBottomBar(stats);
    if (!options.quotaOnly) {
      mountOrUpdateTurnBadges(stats);
    }
  } finally {
    // 同步清空本次自身修改产生的 MutationRecord 队列，避免异步微任务回调仍触发二次渲染
    flushSelfDomMutations();
    appState.isUpdatingDom = false;
  }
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

/** 拦截 window.fetch 感知 LanguageServerService 活动，实现事件驱动更新 */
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

    if (!isIgnoredRpc) {
      const bodyStr = init?.body;
      if (typeof bodyStr === 'string' && bodyStr.length < 32000 && bodyStr.includes('cascadeId')) {
        const m = bodyStr.match(CASCADE_ID_BODY_RE);
        if (m && m[1]) {
          appState.activeCascadeId = m[1];
        }
      }
      triggerSync(appState.activeCascadeId, 650);
    }

    const p = orig.apply(this, arguments);
    if (!isIgnoredRpc) {
      p.then(() => {
        triggerSync(appState.activeCascadeId, 450);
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

  // 低开销 DOM 观察器：源头忽略 Monaco 编辑器、Xterm 终端、代码块及扩展自身节点，防抖提升至 180ms
  let domRenderTimer = null;
  let pendingChatContentChanged = false;
  const domObserver = new MutationObserver((mutations) => {
    if (appState.isUpdatingDom || isDocumentHidden()) return;
    let relevant = false;
    const scanLimit = Math.min(mutations.length, 64);
    for (let i = 0; i < scanLimit; i++) {
      const t = mutations[i].target;
      if (!t || t.nodeType !== 1) continue;
      if (
        t.id === BOTTOM_BAR_ID ||
        t.id === POPOVER_ID ||
        t.id === TOP_BTN_ID ||
        t.id === SUMMARY_BACKDROP_ID
      ) {
        continue;
      }
      if (t.closest?.(IGNORED_MUTATION_SELECTOR)) {
        continue;
      }
      // 当原生设置弹窗、图片附件预览灯箱或 Tooltip Portal 挂入/移出 document.body 时直接跳过，0 重排不卡顿
      if (t === document.body || t === document.documentElement) {
        const m = mutations[i];
        const touched = [...(m.addedNodes || []), ...(m.removedNodes || [])];
        if (touched.length > 0 && touched.every(isIgnoredOverlayPortalNode)) {
          continue;
        }
      }
      relevant = true;
      if (
        t.classList?.contains('scroll-mt-4') ||
        t.hasAttribute?.('data-turn-content') ||
        t.closest?.('.scroll-mt-4, [data-turn-content]')
      ) {
        pendingChatContentChanged = true;
        break;
      }
    }
    if (!relevant) return;

    if (!domRenderTimer) {
      domRenderTimer = setTimeout(() => {
        domRenderTimer = null;
        const chatChanged = pendingChatContentChanged;
        pendingChatContentChanged = false;
        if (appState.isDisposed || isDocumentHidden()) return;

        const urlCid = detectCascadeIdFromUrl();
        if (urlCid && urlCid !== appState.activeCascadeId) {
          appState.activeCascadeId = urlCid;
          triggerSync(urlCid, 50);
        } else {
          const cid = urlCid || appState.activeCascadeId;
          const cache = cid ? appState.sessionCaches.get(cid) : null;
          if (chatChanged && cid && (!cache || Date.now() - cache.lastFetchAt > 1100)) {
            triggerSync(cid, 240);
          } else {
            renderAllToDom();
          }
        }
      }, 180);
    }
  });

  // 低功耗自适应心跳：窗口隐藏或处于非生成静默空闲态时零 DOM 查询、零无效网络轮询！
  const heartbeatInterval = setInterval(() => {
    if (appState.isDisposed || isDocumentHidden()) return;

    const urlCid = detectCascadeIdFromUrl();
    if (urlCid && urlCid !== appState.activeCascadeId) {
      appState.activeCascadeId = urlCid;
      triggerSync(urlCid, 50);
      return;
    }

    const cid = urlCid || appState.activeCascadeId;
    if (!cid) {
      // 首页仅当底栏尚未挂载时执行一次轻量挂载检查
      if (!document.getElementById(BOTTOM_BAR_ID) && getSettings().showQuotaPill) {
        renderAllToDom();
      }
      return;
    }

    const isGeneratingDom = !!document.querySelector(
      '[data-testid="input-cancel-button"], [data-testid="send-button-loading"]'
    );
    const cache = appState.sessionCaches.get(cid);
    const hasPendingStep = cache ? hasPendingOrCompactingSteps(cache.steps) : false;

    if (isGeneratingDom || hasPendingStep || !cache || cache.evictedRaw) {
      triggerSync(cid, 90);
    }
    // 空闲非生成态完全依靠 fetch 拦截器与按需 MutationObserver 驱动，0% 待机 CPU！
  }, 1800);

  const onVisibilityChange = () => {
    if (appState.isDisposed || isDocumentHidden()) return;
    flushDeferredSyncOnVisible();
    refreshQuotaOnVisibleIfNeeded();
    renderAllToDom();
  };

  const onRouteChange = () => {
    renderAllToDom();
    const cid = detectCascadeIdFromUrl();
    if (cid && cid !== appState.activeCascadeId) {
      appState.activeCascadeId = cid;
      triggerSync(cid, 30);
    }
  };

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

  // 注意：pointermove 改为仅在 Popover 显示期间由 controller 动态注册，此处不再全局常驻挂载！
  window.addEventListener('pointerup', onWinPointerUp, { passive: true });
  window.addEventListener('popstate', onRouteChange, { passive: true });
  window.addEventListener('hashchange', onRouteChange, { passive: true });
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
    const initialCid = detectCascadeIdFromUrl();
    if (initialCid) {
      appState.activeCascadeId = initialCid;
      triggerSync(initialCid, 50);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }

  // 注册全局控制与调试接口
  window.__AGY_HARNESS_STATS__ = {
    version: EXT_VERSION,
    instanceId: INSTANCE_ID,
    getStats: () => appState.sessionCaches.get(detectCascadeIdFromUrl() || appState.activeCascadeId)?.computed || null,
    getSettings,
    openSettings: () => openSummaryModal('settings'),
    openSummary: () => openSummaryModal('dashboard'),
    closeSummary: closeSummaryModal,
    refresh: (force = false) => {
      const cid = detectCascadeIdFromUrl() || appState.activeCascadeId;
      if (force && cid) {
        syncCascadeData(cid, true).then(() => renderAllToDom());
      } else {
        triggerSync(cid, 10);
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
    window.removeEventListener('popstate', onRouteChange);
    window.removeEventListener('hashchange', onRouteChange);
    window.removeEventListener('resize', onWinResize);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    navigator.windowControlsOverlay?.removeEventListener?.('geometrychange', onWinResize);
    document.removeEventListener('pointerdown', onDocPointerDown, true);
    document.removeEventListener('keydown', onSummaryKeyDown, true);
    document.documentElement.removeEventListener('mouseleave', onDocMouseLeave);
    clearStaleWcoClearedMarks(null);
    cleanupBottomBarHostMarks();
    resetTopButtonCache();
    document.getElementById(BOTTOM_BAR_ID)?.remove();
    document.getElementById(POPOVER_ID)?.remove();
    document.getElementById(TOP_BTN_ID)?.remove();
    document.getElementById(SUMMARY_BACKDROP_ID)?.remove();
    document.getElementById(STYLE_ID)?.remove();
    removeAllTurnBadges();
    delete window.__AGY_HARNESS_STATS__;
    delete window.__AGY_HARNESS_STATS_CLEANUP__;
  };

  console.log(`[Antigravity Harness Stats v${EXT_VERSION}] 扩展已加载 (Alt+Shift+S 可随时打开汇总与设置)`);
}

module.exports = {
  bootstrap,
  renderAllToDom,
  wireRuntimeHooks
};
