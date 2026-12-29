'use strict';

const {
  BOTTOM_BAR_ID,
  BOTTOM_BAR_CLASS,
  BOTTOM_BAR_HOST_CLASS,
  POPOVER_ID,
  TOP_BTN_ID,
  SUMMARY_BACKDROP_ID,
  TREND_TOOLTIP_ID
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
const { detectCascadeIdFromUrl, resetRpcTelemetry } = require('./services/rpc-client');
const { hasPendingOrCompactingSteps, syncCascadeData } = require('./services/cascade-sync');
const {
  isDocumentHidden,
  triggerSync,
  flushDeferredSyncOnVisible,
  disposeSyncScheduler
} = require('./services/sync-scheduler');
const {
  discoverActivePanes,
  isPaneGeneratingDom,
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
  resetIndexerRuntimeCaches,
  reloadGlobalIndexCacheFromStorage,
  reloadDbStatCacheFromStorage,
  flushPendingGlobalCaches,
  disposeGlobalCacheTimers
} = require('./engines/global-usage');
const {
  recordLiveAccountTokenDelta,
  reloadAccountUsageStoreFromStorage,
  flushPendingAccountUsageStore,
  disposeAccountUsageTimers
} = require('./engines/account-usage');
const { STYLE_ID, injectStyles } = require('./ui/styles-injector');
const {
  syncAllInjectedRootColorSchemes,
  initThemeSyncListener,
  disposeThemeSyncListener
} = require('./ui/theme-sync');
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

const ACTIVE_POLL_MS = 650;
const RECENT_CHANGE_GRACE_MS = 4500;

let activeDomObserver = null;
let scheduleNextPollFn = null;
let installedFetchWrapper = null;
const paneGeneratingState = new Map(); // cascadeId -> lastKnownGeneratingBoolean
const transientTimers = new Set();

/** 安全提取 fetch init.body 文本片段，兼容 Uint8Array / ArrayBuffer / URLSearchParams，绝不因 FormData/Blob/流抛错 */
function extractSafeFetchBodyText(rawBody) {
  if (!rawBody) return '';
  try {
    if (typeof rawBody === 'string') {
      return rawBody.length < 32000 ? rawBody : '';
    }
    if (typeof URLSearchParams === 'function' && rawBody instanceof URLSearchParams) {
      const s = rawBody.toString();
      return s.length < 32000 ? s : '';
    }
    if (rawBody instanceof ArrayBuffer || ArrayBuffer.isView(rawBody)) {
      const byteLen = rawBody.byteLength || 0;
      if (byteLen <= 0 || byteLen >= 32000 || typeof TextDecoder !== 'function') return '';
      return new TextDecoder('utf-8', { fatal: false }).decode(rawBody);
    }
  } catch {}
  return '';
}

function scheduleTransientTimer(fn, delayMs) {
  const id = setTimeout(() => {
    transientTimers.delete(id);
    if (!appState.isDisposed) fn();
  }, delayMs);
  transientTimers.add(id);
  return id;
}

function clearTransientTimers() {
  for (const id of transientTimers) {
    clearTimeout(id);
  }
  transientTimers.clear();
}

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

  const prevVisibleIds = appState.visibleCascadeIds || new Set();
  const panes = discoverActivePanes();
  appState.activePanes = panes;

  const nextVisibleIds = new Set();
  const nextGeneratingByCid = new Map();
  let primaryNormalCid = null;
  let firstAnyCid = null;
  for (let i = 0; i < panes.length; i++) {
    const p = panes[i];
    if (!p.cascadeId) continue;
    nextVisibleIds.add(p.cascadeId);
    if (p.isGenerating) {
      nextGeneratingByCid.set(p.cascadeId, true);
    } else if (!nextGeneratingByCid.has(p.cascadeId)) {
      nextGeneratingByCid.set(p.cascadeId, false);
    }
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

  // 对未缓存、已淘汰、刚刚切换回可见态的会话，以及发生「开始/结束生成」边沿跳变的会话立即触发同步
  const nowMs = Date.now();
  let hasActiveTransition = false;
  for (const cid of nextVisibleIds) {
    const cache = appState.sessionCaches.get(cid);
    const becameVisible = !prevVisibleIds.has(cid);
    const isGenNow = !!nextGeneratingByCid.get(cid);
    const wasGenPrev = paneGeneratingState.get(cid) === true;
    paneGeneratingState.set(cid, isGenNow);

    if (!cache || cache.evictedRaw) {
      triggerSync(cid, 20);
      hasActiveTransition = true;
    } else if (becameVisible && nowMs - (cache.lastFetchAt || 0) > 800) {
      triggerSync(cid, 20);
    } else if (isGenNow && !wasGenPrev) {
      triggerSync(cid, 100);
      hasActiveTransition = true;
    } else if (!isGenNow && wasGenPrev) {
      // 生成刚结束时立即同步一次，并追加 650ms 尾帧校准（捕获服务端稍晚落盘的最终 usage）
      triggerSync(cid, 60);
      scheduleTransientTimer(() => {
        if (appState.visibleCascadeIds.has(cid)) {
          triggerSync(cid, 0);
        }
      }, 650);
      markOfficialQuotaStale();
      hasActiveTransition = true;
    }
  }
  for (const cid of paneGeneratingState.keys()) {
    if (!nextVisibleIds.has(cid)) {
      paneGeneratingState.delete(cid);
    }
  }
  if (hasActiveTransition && typeof scheduleNextPollFn === 'function') {
    scheduleNextPollFn(ACTIVE_POLL_MS);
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
    syncAllInjectedRootColorSchemes();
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
  runtimeHooks.onModelContextLimitsUpdated = () => {
    for (const cid of appState.visibleCascadeIds) {
      triggerSync(cid, 30);
    }
  };
  runtimeHooks.onLiveAccountTokenDelta = recordLiveAccountTokenDelta;
  runtimeHooks.onAccountUsageStorageChanged = reloadAccountUsageStoreFromStorage;
  runtimeHooks.onGlobalCacheStorageChanged = (rawNewValue) => {
    reloadGlobalIndexCacheFromStorage(rawNewValue);
    if (appState.summaryState.open && appState.summaryState.activeTab === 'dashboard') {
      renderSummaryModalContent();
    }
  };
  runtimeHooks.onDbStatCacheStorageChanged = (rawNewValue) => {
    reloadDbStatCacheFromStorage(rawNewValue);
  };
  runtimeHooks.onCascadeSyncedRender = (_cid, meta) => {
    if (meta && meta.dataChanged === false) return;
    renderAllToDom();
    if (typeof scheduleNextPollFn === 'function') {
      scheduleNextPollFn(ACTIVE_POLL_MS);
    }
  };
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
    const urlStr = typeof input === 'string' ? input : input?.url || input?.href || '';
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
      const bodyStr = extractSafeFetchBodyText(init?.body);
      if (
        bodyStr &&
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
        triggerSync(observedCid, 140);
        if (typeof scheduleNextPollFn === 'function') scheduleNextPollFn(ACTIVE_POLL_MS);
      } else if (!observedCid && appState.visibleCascadeIds.size > 0) {
        for (const cid of appState.visibleCascadeIds) {
          triggerSync(cid, 180);
        }
      }
    }

    const p = orig.apply(this, arguments);
    if (!isIgnoredRpc && p && typeof p.then === 'function') {
      p.then(() => {
        if (appState.isDisposed) return;
        if (observedCid && appState.visibleCascadeIds.has(observedCid)) {
          triggerSync(observedCid, 100);
          if (typeof scheduleNextPollFn === 'function') scheduleNextPollFn(ACTIVE_POLL_MS);
        } else if (
          urlStr.endsWith('/SendUserCascadeMessage') ||
          urlStr.endsWith('/StartCascade')
        ) {
          // 新发送首条消息后分两拍重新发现面板，第一时间绑定刚生成的会话 ID
          const bindNewPane = () => {
            renderAllToDom();
            if (observedCid) triggerSync(observedCid, 60);
          };
          scheduleTransientTimer(bindNewPane, 100);
          scheduleTransientTimer(bindNewPane, 450);
        }
      }).catch(() => {});
    }
    return p;
  };

  installedFetchWrapper = patchedFetch;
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
  let idleWarmupTimer = null;
  let idleWarmupRic = null;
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
        pendingChatChangedNodes.size < 24 &&
        (t.classList?.contains('scroll-mt-4') ||
          t.hasAttribute?.('data-turn-content') ||
          t.getAttribute?.('data-testid') === 'cascade-system-message-toolbar' ||
          t.closest?.('.scroll-mt-4, [data-turn-content], [data-testid="cascade-system-message-toolbar"]'))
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
            if (!cache || now - cache.lastFetchAt > 450) {
              syncedIds.add(pane.cascadeId);
              triggerSync(pane.cascadeId, 70);
            }
          }
          if (syncedIds.size > 0 && typeof scheduleNextPollFn === 'function') {
            scheduleNextPollFn(ACTIVE_POLL_MS);
          }
        }
      }, 90);
    }
  });

  // 真正空闲零轮询调度：仅在生成态 / 未完成步 / 变化后 4.5s 尾窗开启 650ms 短周期轮询；
  // 稳态空闲后自动彻底停表（pollTimer = null），后续 100% 由 MutationObserver / fetch / SPA / visibilitychange / focus 事件驱动唤醒
  let lastHeartbeatUrlCid = detectCascadeIdFromUrl();
  let pollTimer = null;
  let pollDueAt = 0;

  const scheduleNextPoll = (delayMs = ACTIVE_POLL_MS) => {
    if (appState.isDisposed || isDocumentHidden()) return;
    const safeDelay = Math.max(120, Number(delayMs) || ACTIVE_POLL_MS);
    const nextDue = Date.now() + safeDelay;
    if (pollTimer && pollDueAt <= nextDue + 40) return;
    if (pollTimer) clearTimeout(pollTimer);
    pollDueAt = nextDue;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      pollDueAt = 0;
      runAdaptivePollTick();
    }, safeDelay);
  };
  scheduleNextPollFn = scheduleNextPoll;

  const runAdaptivePollTick = () => {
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
      if (appState.visibleCascadeIds.size > 0) {
        scheduleNextPoll(ACTIVE_POLL_MS);
      }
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

    if (panes.some((p) => p.rootEl && !p.rootEl.isConnected)) {
      renderAllToDom({ forceTopGeometry: true });
      if (appState.visibleCascadeIds.size > 0) {
        scheduleNextPoll(ACTIVE_POLL_MS);
      }
      return;
    }

    const now = Date.now();
    const triggered = new Set();
    let keepActiveCadence = false;

    for (let i = 0; i < panes.length; i++) {
      const pane = panes[i];
      const cid = pane.cascadeId;
      if (!cid || triggered.has(cid)) continue;

      const isGeneratingDom = isPaneGeneratingDom(pane.rootEl, pane.inputBoxEl);
      const wasGenerating = paneGeneratingState.get(cid) === true;
      paneGeneratingState.set(cid, isGeneratingDom);

      const cache = appState.sessionCaches.get(cid);
      const hasPendingStep = cache ? hasPendingOrCompactingSteps(cache.steps) : false;
      const inGraceTail = Boolean(cache && cache.lastChangedAt > 0 && now - cache.lastChangedAt < RECENT_CHANGE_GRACE_MS);

      if (isGeneratingDom || (wasGenerating && !isGeneratingDom) || hasPendingStep || !cache || cache.evictedRaw || inGraceTail) {
        keepActiveCadence = true;
        if (!cache || cache.evictedRaw || now - (cache.lastFetchAt || 0) >= 480 || (wasGenerating && !isGeneratingDom)) {
          triggered.add(cid);
          triggerSync(cid, 30);
        }
        if (wasGenerating && !isGeneratingDom) {
          markOfficialQuotaStale();
        }
      }
    }

    if (keepActiveCadence) {
      scheduleNextPoll(ACTIVE_POLL_MS);
    }
  };

  let lastFocusRefreshAt = 0;
  const onWindowFocus = () => {
    if (appState.isDisposed || isDocumentHidden()) return;
    const now = Date.now();
    if (now - lastFocusRefreshAt < 1000) return;
    lastFocusRefreshAt = now;
    refreshQuotaOnVisibleIfNeeded();
    for (const cid of appState.visibleCascadeIds) {
      const cache = appState.sessionCaches.get(cid);
      if (!cache || cache.evictedRaw || now - (cache.lastFetchAt || 0) > 1200) {
        triggerSync(cid, 20);
      }
    }
    if (appState.visibleCascadeIds.size > 0) {
      scheduleNextPoll(ACTIVE_POLL_MS);
    }
  };

  const onVisibilityChange = () => {
    if (appState.isDisposed) return;
    if (isDocumentHidden()) {
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
        pollDueAt = 0;
      }
      return;
    }
    flushDeferredSyncOnVisible();
    refreshQuotaOnVisibleIfNeeded();
    renderAllToDom();
    if (appState.visibleCascadeIds.size > 0) {
      scheduleNextPoll(ACTIVE_POLL_MS);
    }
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
    if (appState.visibleCascadeIds.size > 0) {
      scheduleNextPoll(ACTIVE_POLL_MS);
    }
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

  const onPageExitFlush = () => {
    flushPendingGlobalCaches();
    flushPendingAccountUsageStore();
  };

  // pointermove 与 scroll 均仅在 Popover 打开期间动态注册，此处不常驻挂载
  window.addEventListener('pointerup', onWinPointerUp, { passive: true });
  window.addEventListener('resize', onWinResize, { passive: true });
  window.addEventListener('focus', onWindowFocus, { passive: true });
  window.addEventListener('pagehide', onPageExitFlush);
  window.addEventListener('beforeunload', onPageExitFlush);
  document.addEventListener('visibilitychange', onVisibilityChange, { passive: true });
  navigator.windowControlsOverlay?.addEventListener?.('geometrychange', onWinResize);
  document.addEventListener('pointerdown', onDocPointerDown, true);
  document.addEventListener('keydown', onSummaryKeyDown, true);
  document.documentElement.addEventListener('mouseleave', onDocMouseLeave, { passive: true });

  activeDomObserver = domObserver;

  function start() {
    if (appState.isDisposed) return;
    initThemeSyncListener();
    initQuotaSyncService();
    renderAllToDom({ forceTopGeometry: true });
    if (document.body) {
      domObserver.observe(document.body, { childList: true, subtree: true });
    } else if (document.documentElement) {
      domObserver.observe(document.documentElement, { childList: true, subtree: true });
    }
    for (const cid of appState.visibleCascadeIds) {
      triggerSync(cid, 30);
    }
    if (appState.visibleCascadeIds.size > 0) {
      scheduleNextPoll(ACTIVE_POLL_MS);
    }

    // 一次性空闲低功耗预热：启动后 6.5s 若页面可见且无生成任务，温和预索引最近 24h 会话实现用量汇总真正秒开
    if (!idleWarmupTimer && !appState.summaryState.lastSyncedAt) {
      idleWarmupTimer = setTimeout(() => {
        idleWarmupTimer = null;
        if (appState.isDisposed || isDocumentHidden() || appState.summaryState.open) return;
        if (appState.summaryState.lastSyncedAt > 0 || appState.globalSyncInFlight) return;
        const hasGenerating = (appState.activePanes || []).some((p) => p?.isGenerating);
        if (hasGenerating) return;

        const runWarmup = () => {
          idleWarmupRic = null;
          if (appState.isDisposed || isDocumentHidden() || appState.summaryState.open) return;
          if (appState.summaryState.lastSyncedAt > 0 || appState.globalSyncInFlight) return;
          const nowMs = Date.now();
          syncGlobalUsageData({
            rangeStartMs: nowMs - 24 * 3600000,
            rangeEndMs: nowMs,
            includePreviousPeriod: true,
            forceRefresh: false,
            concurrency: 5
          })
            .then((res) => {
              if (!appState.isDisposed && res) {
                appState.summaryState.totalDiscovered = res.totalDiscovered || 0;
                appState.summaryState.lastSyncedAt = Date.now();
              }
            })
            .catch(() => {});
        };

        if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
          idleWarmupRic = window.requestIdleCallback(runWarmup, { timeout: 3000 });
        } else {
          runWarmup();
        }
      }, 6500);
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
    isPollingActive: () => pollTimer !== null,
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
    document.removeEventListener('DOMContentLoaded', start);
    unsubscribeSettings();
    clearSettingsListeners();
    disposeCrossWindow();
    disposeSpaNav();
    disposeThemeSyncListener();
    disposePopoverState();
    disposeSyncScheduler();
    disposeQuotaSyncService();
    disposeSummaryModalTimers();
    disposeGlobalCacheTimers();
    disposeAccountUsageTimers();
    resetIndexerRuntimeCaches();
    resetRpcTelemetry();
    if (idleWarmupTimer) {
      clearTimeout(idleWarmupTimer);
      idleWarmupTimer = null;
    }
    if (idleWarmupRic !== null && typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
      window.cancelIdleCallback(idleWarmupRic);
      idleWarmupRic = null;
    }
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
    if (
      installedFetchWrapper &&
      window.fetch === installedFetchWrapper &&
      typeof appState.originalFetch === 'function'
    ) {
      window.fetch = appState.originalFetch;
    }
    installedFetchWrapper = null;
    clearTransientTimers();
    paneGeneratingState.clear();
    scheduleNextPollFn = null;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
      pollDueAt = 0;
    }
    domObserver.disconnect();
    activeDomObserver = null;
    window.removeEventListener('pointerup', onWinPointerUp);
    window.removeEventListener('resize', onWinResize);
    window.removeEventListener('focus', onWindowFocus);
    window.removeEventListener('pagehide', onPageExitFlush);
    window.removeEventListener('beforeunload', onPageExitFlush);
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
    document.getElementById(TREND_TOOLTIP_ID)?.remove();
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
  wireRuntimeHooks,
  extractSafeFetchBodyText
};
