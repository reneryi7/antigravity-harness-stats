'use strict';

const {
  EXT_VERSION,
  GLOBAL_CACHE_STORAGE_KEY,
  MAX_FULL_SESSION_CACHES
} = require('./constants');
const { getSettings } = require('./settings-store');

const INSTANCE_ID = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const hasWindow = typeof window !== 'undefined';
const summaryInitNow = Date.now();
const initSettings = getSettings();

/**
 * 前端全局可变状态容器
 * 集中托管跨模块共享的运行时状态，内置会话原始数组 LRU 淘汰机制防止长挂内存膨胀
 */
const appState = {
  isDisposed: false,
  activeCascadeId: null,
  originalFetch: hasWindow && typeof window.fetch === 'function' ? window.fetch : null,
  sessionCaches: new Map(), // cascadeId -> { cascadeId, steps, generatorMetadata, computed, evictedRaw, ... }
  advancedExpanded: {
    quota: false,
    session: false,
    token: false
  },
  activeAccountId: '',
  activeAccountInfo: null, // { id, email, name, displayName, planName }
  isUpdatingDom: false,
  globalIndexCache: null, // { v: 2, convs: { [id]: { m, s, c, t, w, sub, syncedAt, b: [...] } } }
  dbStatCache: null,      // { [id]: { m: modTimeMs, s: sizeBytes } } 避免重复 StatUri
  globalQuotaCache: {
    data: null,           // { groups: [], description: '', fetchedAt: 0 }
    fetchedAt: 0,
    stale: true,
    fetchingPromise: null,
    error: ''
  },
  discoverConvsCache: {
    list: null,
    fastMode: true,
    fetchedAt: 0
  },
  globalSyncInFlight: null,
  summaryState: {
    open: false,
    activeTab: 'dashboard', // 'dashboard' | 'settings'
    preset: initSettings.defaultSummaryPreset || '24h', // '24h' | '7d' | '30d' | 'custom'
    customStartMs: summaryInitNow - 7 * 86400000,
    customEndMs: summaryInitNow,
    selectedDayKey: null,
    syncing: false,
    syncProgress: null,
    syncError: '',
    lastSyncedAt: 0,
    totalDiscovered: 0,
    copyTimer: null,
    copySuccess: false,
    closeTimer: null
  }
};

/**
 * 访问会话缓存并刷新 LRU 顺序
 */
function getSessionCache(cascadeId) {
  if (!cascadeId) return null;
  const entry = appState.sessionCaches.get(cascadeId);
  if (!entry) return null;
  // 刷新 Map 插入顺序至末尾（最近使用）
  appState.sessionCaches.delete(cascadeId);
  appState.sessionCaches.set(cascadeId, entry);
  return entry;
}

/**
 * 裁剪超出 LRU 容量上限的历史会话原始大数组（保留轻量 computed 摘要供切回瞬间 0ms 渲染）
 */
function pruneSessionCachesLru() {
  const map = appState.sessionCaches;
  if (map.size <= MAX_FULL_SESSION_CACHES) return;

  let fullRawCount = 0;
  for (const entry of map.values()) {
    if (!entry.evictedRaw && (entry.steps?.length > 0 || entry.generatorMetadata?.length > 0)) {
      fullRawCount++;
    }
  }
  if (fullRawCount <= MAX_FULL_SESSION_CACHES) return;

  for (const [cid, entry] of map.entries()) {
    if (fullRawCount <= MAX_FULL_SESSION_CACHES) break;
    if (cid === appState.activeCascadeId || entry.fetching || entry.evictedRaw) continue;
    if (entry.steps?.length > 0 || entry.generatorMetadata?.length > 0) {
      entry.steps = [];
      entry.generatorMetadata = [];
      entry.evictedRaw = true;
      fullRawCount--;
    }
  }

  // 若轻量摘要条目累计超过 60 个，移除最久未访问的纯摘要壳
  if (map.size > 60) {
    for (const [cid, entry] of map.entries()) {
      if (map.size <= 60) break;
      if (cid !== appState.activeCascadeId && !entry.fetching) {
        map.delete(cid);
      }
    }
  }
}

function setSessionCache(cascadeId, entry) {
  if (!cascadeId || !entry) return;
  if (appState.sessionCaches.has(cascadeId)) {
    appState.sessionCaches.delete(cascadeId);
  }
  appState.sessionCaches.set(cascadeId, entry);
  pruneSessionCachesLru();
}

/**
 * 跨层解耦回调注册表（保持 core -> services -> engines -> ui -> bootstrap 单向无环依赖）
 */
const runtimeHooks = {
  onQuotaStale: null,
  onQuotaUpdated: null,
  onLiveAccountTokenDelta: null,
  onAccountUsageStorageChanged: null,
  onCascadeSyncedRender: null,
  onSettingsUpdatedRender: null,
  openSummaryModal: null,
  closeSummaryModal: null,
  renderSummaryModalContent: null
};

module.exports = {
  EXT_VERSION,
  GLOBAL_CACHE_STORAGE_KEY,
  INSTANCE_ID,
  appState,
  runtimeHooks,
  getSessionCache,
  setSessionCache,
  pruneSessionCachesLru
};
