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
 * 集中托管跨模块共享的运行时状态，支持多分屏/子代理可见会话集合与 LRU 防误淘汰保护
 */
const appState = {
  isDisposed: false,
  activeCascadeId: null,
  visibleCascadeIds: new Set(),      // 当前所有可见分屏/子代理面板绑定的 cascadeId 集合
  activePanes: [],                   // 最近一帧发现的面板列表 snapshot
  knownConversationIds: new Set(),   // 观测到或索引到的合法会话 UUID 集合
  recentRpcActivity: new Map(),      // cascadeId -> lastObservedTimestampMs
  conversationMetaCache: new Map(),  // cascadeId -> { title, workspaceName, isSubagent, subagentRole, parentConversationId, fetchedAt }
  conversationMetaInFlight: new Map(),
  conversationTitleIndex: {
    entries: [],
    fetchedAt: 0,
    inFlight: null
  },
  originalFetch: hasWindow && typeof window.fetch === 'function' ? window.fetch : null,
  sessionCaches: new Map(), // cascadeId -> { cascadeId, steps, generatorMetadata, computed, evictedRaw, ... }
  advancedExpanded: {
    quota: false,
    session: false,
    sessionTab: 'steps', // 'steps' | 'tools'
    token: false,
    context: false
  },
  modelContextLimits: new Map(), // normalizedModelId -> maxContextTokens
  activeAccountId: '',
  activeAccountInfo: null, // { id, email, name, displayName, planName }
  isUpdatingDom: false,
  globalIndexCache: null, // { v: 3, convs: { [id]: { m, s, c, t, w, sub, acct, syncedAt, b: [...] } } }
  dbStatCache: null,      // { [id]: { m: modTimeMs, s: sizeBytes } } 避免重复 StatUri
  globalQuotaCache: {
    data: null,           // { groups: [], description: '', fetchedAt: 0 }
    fetchedAt: 0,
    stale: false,         // 仅在产生新消耗 (markOfficialQuotaStale) 或显式强制刷新排队时置 true
    fetchingPromise: null,
    error: ''
  },
  discoverConvsCache: {
    list: null,
    fastMode: true,
    fetchedAt: 0,
    coveredLookbackStartMs: Infinity
  },
  globalSyncInFlight: null,
  summaryState: {
    open: false,
    activeTab: 'dashboard', // 'dashboard' | 'settings'
    preset: initSettings.defaultSummaryPreset || '24h', // '24h' | '7d' | '30d' | 'custom'
    customStartMs: summaryInitNow - 7 * 86400000,
    customEndMs: summaryInitNow,
    selectedDayKey: null,
    drilldown: null, // null | { kind: 'hour' | 'day', key: string, label: string, startMs: number, endMs: number, source: 'trend' | 'heatmap' }
    trendMetric: 'tokens', // 'tokens' | 'calls' | 'cache'
    trendBucketsCache: [],
    trendUseHourly: true,
    lastDailySeries: null,
    trendTooltipTimer: null,
    trendTooltipOpen: false,
    trendTooltipAnchorEl: null,
    accountFilterId: '',
    workspaceFilter: '',
    syncing: false,
    syncProgress: null,
    syncError: '',
    lastSyncedAt: 0,
    totalDiscovered: 0,
    copyTimer: null,
    copySuccess: false,
    rowCopyTimer: null,
    rowCopyConvId: '',
    healthCopyTimer: null,
    healthCopySuccess: false,
    exportFeedbackTimers: { csv: null, json: null },
    closeTimer: null,
    clearCacheTimer: null,
    openRaf: null,
    progressiveRenderRaf: null,
    lastTriggerEl: null
  }
};

/** 记录经由 RPC/URL/索引观测到的真实会话 ID（用于多面板弱字段验证与近期活动排序） */
function recordObservedCascadeId(cascadeId, nowMs = Date.now()) {
  if (!cascadeId || typeof cascadeId !== 'string') return;
  const id = cascadeId.trim();
  if (!id) return;

  if (appState.knownConversationIds.size >= 2000 && !appState.knownConversationIds.has(id)) {
    const first = appState.knownConversationIds.values().next().value;
    if (first && !appState.visibleCascadeIds.has(first)) {
      appState.knownConversationIds.delete(first);
    }
  }
  appState.knownConversationIds.add(id);

  if (appState.recentRpcActivity.has(id)) {
    appState.recentRpcActivity.delete(id);
  }
  appState.recentRpcActivity.set(id, nowMs);
  if (appState.recentRpcActivity.size > 120) {
    const oldest = appState.recentRpcActivity.keys().next().value;
    if (oldest) appState.recentRpcActivity.delete(oldest);
  }
}

function isCascadeProtectedFromEviction(cascadeId) {
  if (!cascadeId) return false;
  return cascadeId === appState.activeCascadeId || appState.visibleCascadeIds.has(cascadeId);
}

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
 * 裁剪超出 LRU 容量上限的历史会话原始大数组（保留轻量 computed 摘要供切回瞬间 0ms 渲染，严格保护所有可见分屏）
 */
function pruneSessionCachesLru() {
  const map = appState.sessionCaches;
  const effectiveRawLimit = Math.max(MAX_FULL_SESSION_CACHES, appState.visibleCascadeIds.size + 4);
  if (map.size <= effectiveRawLimit) return;

  let fullRawCount = 0;
  for (const entry of map.values()) {
    if (!entry.evictedRaw && (entry.steps?.length > 0 || entry.generatorMetadata?.length > 0)) {
      fullRawCount++;
    }
  }
  if (fullRawCount <= effectiveRawLimit) return;

  for (const [cid, entry] of map.entries()) {
    if (fullRawCount <= effectiveRawLimit) break;
    if (isCascadeProtectedFromEviction(cid) || entry.fetching || entry.evictedRaw) continue;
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
      if (!isCascadeProtectedFromEviction(cid) && !entry.fetching) {
        map.delete(cid);
      }
    }
  }
}

function setSessionCache(cascadeId, entry) {
  if (!cascadeId || !entry) return;
  recordObservedCascadeId(cascadeId);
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
  onModelContextLimitsUpdated: null,
  onLiveAccountTokenDelta: null,
  onAccountUsageStorageChanged: null,
  onGlobalCacheStorageChanged: null,
  onDbStatCacheStorageChanged: null,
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
  recordObservedCascadeId,
  isCascadeProtectedFromEviction,
  getSessionCache,
  setSessionCache,
  pruneSessionCachesLru
};
