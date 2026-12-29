'use strict';

const { appState, runtimeHooks } = require('../core/state');
const { getSettings } = require('../core/settings-store');
const {
  loadSharedQuotaFromStorage,
  saveSharedQuotaToStorage
} = require('../core/cross-window-sync');
const { callLsRpc } = require('./rpc-client');
const { isDocumentHidden } = require('./sync-scheduler');
const {
  extractModelContextLimits,
  normalizeOfficialQuotaGroups,
  resolveQuotaViewModel
} = require('../engines/official-quota');
const {
  extractAccountInfoFromResponses,
  observeCurrentAccount,
  observeQuotaSnapshot
} = require('../engines/account-usage');

let quotaRefreshThrottleTimer = null;
let quotaPeriodicTimer = null;
let quotaPeriodicDelayMs = 0;
let quotaBootTimer = null;
let metadataBootTimer = null;
let metadataPeriodicTimer = null;
let quotaRefetchQueued = false;
let lastConsumptionActivityAt = 0;
let lastAccountFetchAt = 0;
let lastModelConfigFetchAt = 0;
let accountFetchPromise = null;
let modelConfigFetchPromise = null;

const QUOTA_FRESH_CACHE_MS = 6000;
const QUOTA_STALE_THROTTLE_MS = 500;
const QUOTA_INFLIGHT_FOLLOWUP_MS = 350;
const QUOTA_ACTIVE_INTERVAL_MS = 30000;
const QUOTA_IDLE_INTERVAL_MS = 5 * 60000;
const QUOTA_ACTIVE_WINDOW_MS = 2 * 60000;
const QUOTA_SHARED_REUSE_MS = 22000;
const QUOTA_IDLE_SHARED_REUSE_MS = 4 * 60000;
const QUOTA_VISIBLE_REFRESH_MS = 15000;
const ACCOUNT_REFRESH_INTERVAL_MS = 5 * 60000;
const MODEL_CONFIG_REFRESH_INTERVAL_MS = 10 * 60000;
const METADATA_PERIODIC_INTERVAL_MS = 5 * 60000;

function isQuotaActiveWindow(nowMs = Date.now()) {
  if (appState.globalQuotaCache.stale && getSettings().showQuotaPill) return true;
  if (lastConsumptionActivityAt > 0 && nowMs - lastConsumptionActivityAt < QUOTA_ACTIVE_WINDOW_MS) {
    return true;
  }
  const panes = appState.activePanes || [];
  for (let i = 0; i < panes.length; i++) {
    if (panes[i]?.isGenerating) return true;
  }
  return false;
}

function getNextQuotaPeriodicDelayMs(nowMs = Date.now()) {
  return isQuotaActiveWindow(nowMs) ? QUOTA_ACTIVE_INTERVAL_MS : QUOTA_IDLE_INTERVAL_MS;
}

function scheduleNextQuotaPeriodicTick() {
  if (quotaPeriodicTimer) {
    clearTimeout(quotaPeriodicTimer);
    quotaPeriodicTimer = null;
  }
  if (appState.isDisposed) {
    quotaPeriodicDelayMs = 0;
    return 0;
  }
  const delayMs = getNextQuotaPeriodicDelayMs();
  quotaPeriodicDelayMs = delayMs;
  quotaPeriodicTimer = setTimeout(() => {
    quotaPeriodicTimer = null;
    quotaPeriodicDelayMs = 0;
    runQuotaPeriodicTick();
  }, delayMs);
  return delayMs;
}

function runQuotaPeriodicTick() {
  if (appState.isDisposed) return;
  if (!isDocumentHidden() && getSettings().showQuotaPill) {
    const now = Date.now();
    const reuseWindowMs = isQuotaActiveWindow(now)
      ? QUOTA_SHARED_REUSE_MS
      : QUOTA_IDLE_SHARED_REUSE_MS;
    const latestShared = loadSharedQuotaFromStorage();
    if (
      latestShared &&
      Array.isArray(latestShared.groups) &&
      now - (latestShared.fetchedAt || 0) < reuseWindowMs
    ) {
      if ((latestShared.fetchedAt || 0) > (appState.globalQuotaCache.fetchedAt || 0)) {
        appState.globalQuotaCache.data = latestShared;
        appState.globalQuotaCache.fetchedAt = latestShared.fetchedAt;
        appState.globalQuotaCache.stale = false;
        appState.globalQuotaCache.error = '';
        if (latestShared.account?.id) {
          observeCurrentAccount(latestShared.account, latestShared.fetchedAt || now);
        }
        observeQuotaSnapshot(
          resolveQuotaViewModel(latestShared, { nowMs: latestShared.fetchedAt || now }),
          latestShared.fetchedAt || now
        );
        if (!appState.isDisposed && typeof runtimeHooks.onQuotaUpdated === 'function') {
          runtimeHooks.onQuotaUpdated(latestShared);
        }
      }
    } else {
      // 定期轮询始终走轻量非强制模式 (forceRefresh: false)，仅发消息消耗或用户点击刷新才穿透云端缓存
      fetchOfficialQuotaSummary(false);
    }
  }
  scheduleNextQuotaPeriodicTick();
}

function applyModelContextLimits(modelCfgResp) {
  if (!modelCfgResp) return;
  const limits = extractModelContextLimits(modelCfgResp);
  let changed = false;
  for (const [k, v] of Object.entries(limits)) {
    if (appState.modelContextLimits.get(k) !== v) {
      appState.modelContextLimits.set(k, v);
      changed = true;
    }
  }
  lastModelConfigFetchAt = Date.now();
  if (changed && !appState.isDisposed && typeof runtimeHooks.onModelContextLimitsUpdated === 'function') {
    runtimeHooks.onModelContextLimitsUpdated();
  }
}

/**
 * 独立低频拉取模型上下文窗口配置（与 showQuotaPill 门禁完全解耦）
 */
async function fetchModelContextLimitsIfNeeded(force = false) {
  if (appState.isDisposed) return null;
  const now = Date.now();
  if (
    !force &&
    appState.modelContextLimits.size > 0 &&
    now - lastModelConfigFetchAt < MODEL_CONFIG_REFRESH_INTERVAL_MS
  ) {
    return null;
  }
  if (modelConfigFetchPromise) {
    return modelConfigFetchPromise;
  }
  modelConfigFetchPromise = callLsRpc('GetCascadeModelConfigData', {})
    .then((modelCfgResp) => {
      if (modelCfgResp && !appState.isDisposed) {
        applyModelContextLimits(modelCfgResp);
      }
      return modelCfgResp || null;
    })
    .catch(() => null)
    .finally(() => {
      modelConfigFetchPromise = null;
    });
  return modelConfigFetchPromise;
}

/** 轻量拉取当前登录账号信息（用于多账号隔离归因，低频节流每 5 分钟或强制刷新时拉取，与 showQuotaPill 门禁解耦） */
async function fetchCurrentAccountInfoIfNeeded(force = false) {
  if (appState.isDisposed) return appState.activeAccountInfo || null;
  const now = Date.now();
  if (!force && appState.activeAccountInfo?.id && now - lastAccountFetchAt < ACCOUNT_REFRESH_INTERVAL_MS) {
    return appState.activeAccountInfo;
  }
  if (accountFetchPromise) {
    return accountFetchPromise;
  }
  accountFetchPromise = (async () => {
    const userStatusResp = await callLsRpc('GetUserStatus', {
      metadata: {
        ideName: 'antigravity',
        extensionName: 'antigravity',
        locale: 'en'
      }
    }).catch(() => null);

    let info = extractAccountInfoFromResponses(userStatusResp, null);
    if (!info) {
      const userInfoResp = await callLsRpc('FetchUserInfo', {}).catch(() => null);
      info = extractAccountInfoFromResponses(userStatusResp, userInfoResp);
    }
    if (info?.id && !appState.isDisposed) {
      lastAccountFetchAt = Date.now();
      appState.activeAccountId = info.id;
      appState.activeAccountInfo = info;
      observeCurrentAccount(info, lastAccountFetchAt);
      return info;
    }
    return appState.activeAccountInfo || null;
  })().finally(() => {
    accountFetchPromise = null;
  });

  return accountFetchPromise;
}

/**
 * 独立元数据同步（不依赖 showQuotaPill）：
 * 确保即使关闭「显示账号额度胶囊」，动态模型上下文上限 (modelContextLimits) 与多账号归因 (activeAccountId) 仍正常初始化与低频保活。
 */
async function syncRuntimeMetadataIfNeeded(force = false) {
  if (appState.isDisposed) return null;
  const [modelCfgResp, accountInfo] = await Promise.all([
    fetchModelContextLimitsIfNeeded(force),
    fetchCurrentAccountInfoIfNeeded(force)
  ]);
  return { modelCfgResp, accountInfo };
}

/**
 * 实时拉取官方配额汇总：
 * - force = true 时传入 { forceRefresh: true } 穿透 language_server 内部缓存获取云端最新余量与重置时间；
 * - 同步拉取当前登录账号并更新配额校准账本（实现当前账号 5h 实测归因与 5h↔周额度自校准）；
 * - 同步写入跨窗口共享缓存，避免多开窗口重复发起配额 RPC。
 */
async function fetchOfficialQuotaSummary(force = false) {
  if (appState.isDisposed) return null;
  const globalQuotaCache = appState.globalQuotaCache;
  const now = Date.now();

  if (
    !force &&
    !globalQuotaCache.stale &&
    globalQuotaCache.data &&
    now - globalQuotaCache.fetchedAt < QUOTA_FRESH_CACHE_MS
  ) {
    return globalQuotaCache.data;
  }
  if (globalQuotaCache.fetchingPromise) {
    if (force) {
      quotaRefetchQueued = true;
      globalQuotaCache.stale = true;
    }
    return globalQuotaCache.fetchingPromise;
  }

  quotaRefetchQueued = false;
  globalQuotaCache.stale = false;
  globalQuotaCache.fetchingPromise = (async () => {
    try {
      const [resp, modelCfgResp, accountInfo] = await Promise.all([
        callLsRpc('RetrieveUserQuotaSummary', { forceRefresh: !!force }).catch(() => null),
        fetchModelContextLimitsIfNeeded(!!force),
        fetchCurrentAccountInfoIfNeeded(!!force)
      ]);
      if (!resp && !modelCfgResp) {
        return globalQuotaCache.data;
      }
      const groups = normalizeOfficialQuotaGroups(resp, modelCfgResp);
      const fetchedAt = Date.now();
      const nextData = {
        groups,
        description: resp?.response?.description || resp?.description || '',
        account: accountInfo || appState.activeAccountInfo || null,
        fetchedAt
      };
      globalQuotaCache.data = nextData;
      globalQuotaCache.fetchedAt = fetchedAt;
      if (!quotaRefetchQueued) {
        globalQuotaCache.stale = false;
      }
      globalQuotaCache.error = '';

      saveSharedQuotaToStorage(nextData);
      observeQuotaSnapshot(
        resolveQuotaViewModel(nextData, { nowMs: fetchedAt }),
        fetchedAt
      );
      if (!appState.isDisposed && typeof runtimeHooks.onQuotaUpdated === 'function') {
        runtimeHooks.onQuotaUpdated(nextData);
      }
      return nextData;
    } catch (err) {
      globalQuotaCache.error = err?.message || '请求失败';
      return globalQuotaCache.data;
    } finally {
      globalQuotaCache.fetchingPromise = null;
      if (quotaRefetchQueued && !appState.isDisposed && getSettings().showQuotaPill) {
        quotaRefetchQueued = false;
        if (!isDocumentHidden() && !quotaRefreshThrottleTimer) {
          quotaRefreshThrottleTimer = setTimeout(() => {
            quotaRefreshThrottleTimer = null;
            if (!appState.isDisposed && !isDocumentHidden()) {
              fetchOfficialQuotaSummary(true);
            }
          }, QUOTA_INFLIGHT_FOLLOWUP_MS);
        }
      }
    }
  })();

  return globalQuotaCache.fetchingPromise;
}

/**
 * 当当前会话产生新的模型请求或 Token 消耗时，标记配额过期并节流触发静默更新
 */
function markOfficialQuotaStale() {
  lastConsumptionActivityAt = Date.now();
  appState.globalQuotaCache.stale = true;
  if (appState.isDisposed || !getSettings().showQuotaPill) return;
  if (quotaPeriodicTimer && quotaPeriodicDelayMs > QUOTA_ACTIVE_INTERVAL_MS) {
    scheduleNextQuotaPeriodicTick();
  }
  if (appState.globalQuotaCache.fetchingPromise) {
    quotaRefetchQueued = true;
    return;
  }
  if (quotaRefreshThrottleTimer) return;

  quotaRefreshThrottleTimer = setTimeout(() => {
    quotaRefreshThrottleTimer = null;
    if (appState.isDisposed || isDocumentHidden()) return;
    fetchOfficialQuotaSummary(true);
  }, QUOTA_STALE_THROTTLE_MS);
}

/**
 * 初始化独立低频元数据服务（模型上下文上限 + 当前账号身份，不受 showQuotaPill 开关限制）
 */
function initMetadataSyncService() {
  if (metadataBootTimer) {
    clearTimeout(metadataBootTimer);
    metadataBootTimer = null;
  }
  if (metadataPeriodicTimer) {
    clearInterval(metadataPeriodicTimer);
    metadataPeriodicTimer = null;
  }

  metadataBootTimer = setTimeout(() => {
    metadataBootTimer = null;
    if (!appState.isDisposed) {
      syncRuntimeMetadataIfNeeded(false);
    }
  }, 80);

  metadataPeriodicTimer = setInterval(() => {
    if (appState.isDisposed || isDocumentHidden()) return;
    syncRuntimeMetadataIfNeeded(false);
  }, METADATA_PERIODIC_INTERVAL_MS);
}

/** 前台恢复时检查元数据是否缺失或过期（与 showQuotaPill 解耦） */
function refreshMetadataOnVisibleIfNeeded() {
  if (appState.isDisposed || isDocumentHidden()) return;
  const now = Date.now();
  const needAccount =
    !appState.activeAccountId || now - lastAccountFetchAt >= ACCOUNT_REFRESH_INTERVAL_MS;
  const needModelLimits =
    appState.modelContextLimits.size === 0 ||
    now - lastModelConfigFetchAt >= MODEL_CONFIG_REFRESH_INTERVAL_MS;
  if (needAccount || needModelLimits) {
    syncRuntimeMetadataIfNeeded(false);
  }
}

function disposeMetadataSyncService() {
  if (metadataBootTimer) {
    clearTimeout(metadataBootTimer);
    metadataBootTimer = null;
  }
  if (metadataPeriodicTimer) {
    clearInterval(metadataPeriodicTimer);
    metadataPeriodicTimer = null;
  }
  lastAccountFetchAt = 0;
  lastModelConfigFetchAt = 0;
  accountFetchPromise = null;
  modelConfigFetchPromise = null;
}

/**
 * 初始化低功耗实时账号配额同步服务（同时确保独立元数据初始化服务就绪）
 */
function initQuotaSyncService() {
  // 1. 优先复用跨窗口本地新鲜快照，实现新窗口 0ms 即刻显示额度胶囊
  //    注意：缓存超过 15s 仅代表需要启动时轻量补拉 (forceRefresh: false)，绝不误标为消费 stale
  const shared = loadSharedQuotaFromStorage();
  let sharedNeedsSoftRefresh = false;
  if (shared && Array.isArray(shared.groups)) {
    appState.globalQuotaCache.data = shared;
    appState.globalQuotaCache.fetchedAt = shared.fetchedAt || 0;
    sharedNeedsSoftRefresh = Date.now() - (shared.fetchedAt || 0) > QUOTA_VISIBLE_REFRESH_MS;
    if (shared.account?.id) {
      appState.activeAccountId = shared.account.id;
      appState.activeAccountInfo = shared.account;
      observeCurrentAccount(shared.account, shared.fetchedAt || Date.now());
      observeQuotaSnapshot(
        resolveQuotaViewModel(shared, { nowMs: shared.fetchedAt || Date.now() }),
        shared.fetchedAt || Date.now()
      );
    }
  }

  // 2. 启动独立低频元数据服务（关闭 showQuotaPill 或命中共享配额缓存时，仍保证上下文上限与账号归因完整）
  initMetadataSyncService();

  // 3. 若尚无新鲜缓存，启动后 120ms 静默拉取首次配额（空闲启动传 forceRefresh: false）
  if (!appState.globalQuotaCache.data || sharedNeedsSoftRefresh || appState.globalQuotaCache.stale) {
    if (quotaBootTimer) clearTimeout(quotaBootTimer);
    quotaBootTimer = setTimeout(() => {
      quotaBootTimer = null;
      if (!appState.isDisposed && getSettings().showQuotaPill) {
        fetchOfficialQuotaSummary(!!appState.globalQuotaCache.stale);
      }
    }, 120);
  }

  // 4. 自适应低功耗定期巡检：发消息/生成活跃期 30s，空闲稳态自动退避至 5 分钟且传 forceRefresh: false
  scheduleNextQuotaPeriodicTick();
}

/** 窗口切回前台或重获焦点时：始终保活元数据，并在开启 showQuotaPill 且配额陈旧时静默刷新 */
function refreshQuotaOnVisibleIfNeeded() {
  refreshMetadataOnVisibleIfNeeded();
  if (appState.isDisposed || isDocumentHidden() || !getSettings().showQuotaPill) return;
  const qc = appState.globalQuotaCache;
  if (!qc.data || qc.stale || Date.now() - qc.fetchedAt > QUOTA_VISIBLE_REFRESH_MS) {
    fetchOfficialQuotaSummary(!!qc.stale);
  }
}

function disposeQuotaSyncService() {
  quotaRefetchQueued = false;
  lastConsumptionActivityAt = 0;
  quotaPeriodicDelayMs = 0;
  if (quotaRefreshThrottleTimer) {
    clearTimeout(quotaRefreshThrottleTimer);
    quotaRefreshThrottleTimer = null;
  }
  if (quotaBootTimer) {
    clearTimeout(quotaBootTimer);
    quotaBootTimer = null;
  }
  if (quotaPeriodicTimer) {
    clearTimeout(quotaPeriodicTimer);
    quotaPeriodicTimer = null;
  }
  disposeMetadataSyncService();
}

module.exports = {
  QUOTA_ACTIVE_INTERVAL_MS,
  QUOTA_IDLE_INTERVAL_MS,
  isQuotaActiveWindow,
  getNextQuotaPeriodicDelayMs,
  fetchModelContextLimitsIfNeeded,
  fetchCurrentAccountInfoIfNeeded,
  syncRuntimeMetadataIfNeeded,
  initMetadataSyncService,
  refreshMetadataOnVisibleIfNeeded,
  disposeMetadataSyncService,
  fetchOfficialQuotaSummary,
  markOfficialQuotaStale,
  initQuotaSyncService,
  refreshQuotaOnVisibleIfNeeded,
  disposeQuotaSyncService
};
