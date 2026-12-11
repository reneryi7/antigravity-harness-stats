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
  normalizeOfficialQuotaGroups
} = require('../engines/official-quota');
const {
  extractAccountInfoFromResponses,
  observeCurrentAccount
} = require('../engines/account-usage');

let quotaRefreshThrottleTimer = null;
let quotaPeriodicTimer = null;
let quotaBootTimer = null;
let lastAccountFetchAt = 0;

/** 轻量拉取当前登录账号信息（用于多账号隔离归因，低频节流每 5 分钟或强制刷新时拉取） */
async function fetchCurrentAccountInfoIfNeeded(force = false) {
  const now = Date.now();
  if (!force && appState.activeAccountInfo?.id && now - lastAccountFetchAt < 5 * 60000) {
    return appState.activeAccountInfo;
  }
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
  if (info?.id) {
    lastAccountFetchAt = Date.now();
    appState.activeAccountId = info.id;
    appState.activeAccountInfo = info;
    observeCurrentAccount(info, lastAccountFetchAt);
    return info;
  }
  return appState.activeAccountInfo || null;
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
    now - globalQuotaCache.fetchedAt < 12000
  ) {
    return globalQuotaCache.data;
  }
  if (globalQuotaCache.fetchingPromise) {
    return globalQuotaCache.fetchingPromise;
  }

  globalQuotaCache.fetchingPromise = (async () => {
    try {
      const [resp, modelCfgResp, accountInfo] = await Promise.all([
        callLsRpc('RetrieveUserQuotaSummary', { forceRefresh: !!force }).catch(() => null),
        callLsRpc('GetCascadeModelConfigData', {}).catch(() => null),
        fetchCurrentAccountInfoIfNeeded(force)
      ]);
      if (!resp && !modelCfgResp) {
        return globalQuotaCache.data;
      }
      const groups = normalizeOfficialQuotaGroups(resp, modelCfgResp);
      if (modelCfgResp) {
        const limits = extractModelContextLimits(modelCfgResp);
        for (const [k, v] of Object.entries(limits)) {
          appState.modelContextLimits.set(k, v);
        }
      }
      const fetchedAt = Date.now();
      const nextData = {
        groups,
        description: resp?.response?.description || resp?.description || '',
        account: accountInfo || appState.activeAccountInfo || null,
        fetchedAt
      };
      globalQuotaCache.data = nextData;
      globalQuotaCache.fetchedAt = fetchedAt;
      globalQuotaCache.stale = false;
      globalQuotaCache.error = '';

      saveSharedQuotaToStorage(nextData);
      if (!appState.isDisposed && typeof runtimeHooks.onQuotaUpdated === 'function') {
        runtimeHooks.onQuotaUpdated(nextData);
      }
      return nextData;
    } catch (err) {
      globalQuotaCache.error = err?.message || '请求失败';
      return globalQuotaCache.data;
    } finally {
      globalQuotaCache.fetchingPromise = null;
    }
  })();

  return globalQuotaCache.fetchingPromise;
}

/**
 * 当当前会话产生新的模型请求或 Token 消耗时，标记配额过期并节流触发静默更新
 */
function markOfficialQuotaStale() {
  appState.globalQuotaCache.stale = true;
  if (appState.isDisposed || !getSettings().showQuotaPill) return;
  if (quotaRefreshThrottleTimer) return;

  quotaRefreshThrottleTimer = setTimeout(() => {
    quotaRefreshThrottleTimer = null;
    if (appState.isDisposed || isDocumentHidden()) return;
    fetchOfficialQuotaSummary(true);
  }, 1500);
}

/**
 * 初始化低功耗实时账号配额同步服务
 */
function initQuotaSyncService() {
  // 1. 优先复用跨窗口本地新鲜快照，实现新窗口 0ms 即刻显示额度胶囊
  const shared = loadSharedQuotaFromStorage();
  if (shared && Array.isArray(shared.groups)) {
    appState.globalQuotaCache.data = shared;
    appState.globalQuotaCache.fetchedAt = shared.fetchedAt || 0;
    appState.globalQuotaCache.stale = Date.now() - (shared.fetchedAt || 0) > 25000;
    if (shared.account?.id) {
      appState.activeAccountId = shared.account.id;
      appState.activeAccountInfo = shared.account;
      observeCurrentAccount(shared.account, shared.fetchedAt || Date.now());
    }
  }

  // 2. 若尚无新鲜缓存，启动后 280ms 静默拉取首次配额
  if (!appState.globalQuotaCache.data || appState.globalQuotaCache.stale) {
    quotaBootTimer = setTimeout(() => {
      quotaBootTimer = null;
      if (!appState.isDisposed && getSettings().showQuotaPill) {
        fetchOfficialQuotaSummary(false);
      }
    }, 280);
  }

  // 3. 前台可见窗口每 90 秒低频巡检一次（先校验跨窗口共享快照新鲜度避免多开重复强刷，后台隐藏态 0 功耗跳过）
  if (quotaPeriodicTimer) clearInterval(quotaPeriodicTimer);
  quotaPeriodicTimer = setInterval(() => {
    if (appState.isDisposed || isDocumentHidden() || !getSettings().showQuotaPill) return;
    const shared = loadSharedQuotaFromStorage();
    if (shared && Array.isArray(shared.groups) && Date.now() - (shared.fetchedAt || 0) < 75000) {
      if ((shared.fetchedAt || 0) > (appState.globalQuotaCache.fetchedAt || 0)) {
        appState.globalQuotaCache.data = shared;
        appState.globalQuotaCache.fetchedAt = shared.fetchedAt;
        appState.globalQuotaCache.stale = false;
        appState.globalQuotaCache.error = '';
        if (!appState.isDisposed && typeof runtimeHooks.onQuotaUpdated === 'function') {
          runtimeHooks.onQuotaUpdated(shared);
        }
      }
      return;
    }
    fetchOfficialQuotaSummary(true);
  }, 90000);
}

/** 窗口切回前台时若配额已陈旧（> 60s 或已标记 stale），触发一次静默同步 */
function refreshQuotaOnVisibleIfNeeded() {
  if (appState.isDisposed || isDocumentHidden() || !getSettings().showQuotaPill) return;
  const qc = appState.globalQuotaCache;
  if (!qc.data || qc.stale || Date.now() - qc.fetchedAt > 60000) {
    fetchOfficialQuotaSummary(true);
  }
}

function disposeQuotaSyncService() {
  if (quotaRefreshThrottleTimer) {
    clearTimeout(quotaRefreshThrottleTimer);
    quotaRefreshThrottleTimer = null;
  }
  if (quotaBootTimer) {
    clearTimeout(quotaBootTimer);
    quotaBootTimer = null;
  }
  if (quotaPeriodicTimer) {
    clearInterval(quotaPeriodicTimer);
    quotaPeriodicTimer = null;
  }
}

module.exports = {
  fetchOfficialQuotaSummary,
  markOfficialQuotaStale,
  initQuotaSyncService,
  refreshQuotaOnVisibleIfNeeded,
  disposeQuotaSyncService
};
