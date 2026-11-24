'use strict';

const { ACCOUNT_USAGE_STORAGE_KEY } = require('../core/constants');
const { fastParseIsoMs } = require('../core/formatters');
const { aggregateGlobalStatsForRange } = require('./global-usage/aggregator');

const FIVE_HOURS_MS = 5 * 3600000;
const SEVEN_DAYS_MS = 7 * 86400000;
const RETENTION_HOURS = 8 * 24;
const MAX_CONV_ACCOUNT_MAP = 600;

let storeCache = null;
let saveTimer = null;

/** 将邮箱格式化为紧凑且保护隐私的展示标签 */
function formatCompactAccountLabel(email = '', name = '') {
  const cleanEmail = String(email || '').trim();
  if (cleanEmail.includes('@')) {
    const [local, domain] = cleanEmail.split('@');
    const shortLocal =
      local.length <= 4 ? local : `${local.slice(0, 3)}…${local.slice(-1)}`;
    const shortDomain = domain.length > 12 ? `${domain.slice(0, 9)}…` : domain;
    return `${shortLocal}@${shortDomain}`;
  }
  const cleanName = String(name || '').trim();
  if (cleanName) {
    return cleanName.length > 14 ? `${cleanName.slice(0, 12)}…` : cleanName;
  }
  return '';
}

function createEmptyStore() {
  return {
    v: 1,
    activeAccountId: '',
    accounts: {},
    convAccountMap: {}
  };
}

function createEmptyAccountRecord(info = {}, nowMs = Date.now()) {
  return {
    id: info.id || '',
    email: info.email || '',
    name: info.name || '',
    displayName: info.displayName || formatCompactAccountLabel(info.email, info.name) || '当前账号',
    planName: info.planName || '',
    firstSeenAt: nowMs,
    lastSeenAt: nowMs,
    activeSinceAt: nowMs,
    // 紧凑小时桶：{ [hourEpoch]: [calls, uncachedIn, cacheRead, cacheCreate, output, thinking] }
    hourlyBuckets: {}
  };
}

function loadAccountUsageStore() {
  if (storeCache) return storeCache;
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(ACCOUNT_USAGE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.v === 1 && parsed.accounts && typeof parsed.accounts === 'object') {
          if (!parsed.convAccountMap || typeof parsed.convAccountMap !== 'object') {
            parsed.convAccountMap = {};
          }
          storeCache = parsed;
          return storeCache;
        }
      }
    }
  } catch {}
  storeCache = createEmptyStore();
  return storeCache;
}

function reloadAccountUsageStoreFromStorage() {
  storeCache = null;
  return loadAccountUsageStore();
}

function pruneAccountBuckets(acct, nowMs = Date.now()) {
  if (!acct || !acct.hourlyBuckets || typeof acct.hourlyBuckets !== 'object') return;
  const minHour = Math.floor(nowMs / 3600000) - RETENTION_HOURS;
  for (const key of Object.keys(acct.hourlyBuckets)) {
    if (Number(key) < minHour) {
      delete acct.hourlyBuckets[key];
    }
  }
}

function flushAccountUsageStoreNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!storeCache || typeof localStorage === 'undefined') return;
  try {
    const nowMs = Date.now();
    for (const acct of Object.values(storeCache.accounts || {})) {
      pruneAccountBuckets(acct, nowMs);
    }
    const convKeys = Object.keys(storeCache.convAccountMap || {});
    if (convKeys.length > MAX_CONV_ACCOUNT_MAP) {
      const trimmed = {};
      for (const k of convKeys.slice(convKeys.length - 450)) {
        trimmed[k] = storeCache.convAccountMap[k];
      }
      storeCache.convAccountMap = trimmed;
    }
    localStorage.setItem(ACCOUNT_USAGE_STORAGE_KEY, JSON.stringify(storeCache));
  } catch {}
}

function scheduleSaveAccountUsageStore() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushAccountUsageStoreNow();
  }, 500);
}

function clearAccountUsageStore() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  storeCache = createEmptyStore();
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(ACCOUNT_USAGE_STORAGE_KEY);
    }
  } catch {}
}

function disposeAccountUsageTimers() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
}

/** 从 GetUserStatus / FetchUserInfo 响应中提取当前登录账号信息 */
function extractAccountInfoFromResponses(userStatusResp, userInfoResp) {
  const us = userStatusResp?.userStatus || userStatusResp || {};
  const ui = userInfoResp?.userInfo || userInfoResp || {};
  const email = String(us.email || us.userEmail || ui.email || ui.userEmail || '').trim();
  const name = String(us.name || us.displayName || ui.name || ui.displayName || '').trim();
  const planName = String(
    us.userTier?.name ||
      us.planStatus?.planInfo?.planName ||
      us.planStatus?.planInfo?.teamsTier ||
      userStatusResp?.planInfo?.planName ||
      ''
  ).trim();
  const rawId = email || String(us.userId || ui.userId || name || '').trim();
  if (!rawId) return null;
  const id = rawId.toLowerCase();
  return {
    id,
    email,
    name,
    displayName: formatCompactAccountLabel(email, name) || rawId.slice(0, 14),
    planName
  };
}

/** 记录或切换当前登录账号（换号时自动记录切换时刻，防止串账） */
function observeCurrentAccount(accountInfo, nowMs = Date.now()) {
  if (!accountInfo || !accountInfo.id) return null;
  const store = loadAccountUsageStore();
  const prevId = store.activeAccountId;
  let acct = store.accounts[accountInfo.id];

  if (!acct) {
    acct = createEmptyAccountRecord(accountInfo, nowMs);
    store.accounts[accountInfo.id] = acct;
  } else {
    if (accountInfo.email) acct.email = accountInfo.email;
    if (accountInfo.name) acct.name = accountInfo.name;
    if (accountInfo.displayName) acct.displayName = accountInfo.displayName;
    if (accountInfo.planName) acct.planName = accountInfo.planName;
    if (!acct.hourlyBuckets || typeof acct.hourlyBuckets !== 'object') {
      acct.hourlyBuckets = {};
    }
    acct.lastSeenAt = nowMs;
  }

  if (prevId && prevId !== accountInfo.id) {
    acct.activeSinceAt = nowMs;
  } else if (!prevId) {
    acct.activeSinceAt = acct.activeSinceAt || acct.firstSeenAt || nowMs;
  }

  store.activeAccountId = accountInfo.id;
  scheduleSaveAccountUsageStore();
  return acct;
}

function getActiveAccountRecord() {
  const store = loadAccountUsageStore();
  if (!store.activeAccountId) return null;
  return store.accounts[store.activeAccountId] || null;
}

function getKnownRealAccountIds(store) {
  return Object.keys(store.accounts || {}).filter((id) => id && id !== '__local_default__');
}

/**
 * 实时记录当前登录账号新增的精确 Token 消耗（按小时归档，零估算）
 */
function recordLiveAccountTokenDelta(cascadeId, delta, nowMs = Date.now()) {
  if (!delta || typeof delta !== 'object') return;
  const dCalls = Math.max(0, Number(delta.calls || 0));
  const dIn = Math.max(0, Number(delta.uncachedInputTokens || 0));
  const dCr = Math.max(0, Number(delta.cacheReadTokens || 0));
  const dCc = Math.max(0, Number(delta.cacheCreationTokens || 0));
  const dOut = Math.max(0, Number(delta.outputTokens || 0));
  const dThink = Math.max(0, Number(delta.thinkingTokens || 0));
  if (dCalls <= 0 && dIn + dCr + dCc + dOut <= 0) return;

  const store = loadAccountUsageStore();
  if (cascadeId && store.activeAccountId) {
    store.convAccountMap[cascadeId] = store.activeAccountId;
  }
  const acctId = store.activeAccountId || '__local_default__';
  let acct = store.accounts[acctId];
  if (!acct) {
    acct = createEmptyAccountRecord({ id: acctId, displayName: '当前账号' }, nowMs);
    store.accounts[acctId] = acct;
    if (!store.activeAccountId) store.activeAccountId = acctId;
  }
  if (!acct.hourlyBuckets || typeof acct.hourlyBuckets !== 'object') {
    acct.hourlyBuckets = {};
  }

  const hourKey = String(Math.floor(nowMs / 3600000));
  const cur = acct.hourlyBuckets[hourKey] || [0, 0, 0, 0, 0, 0];
  cur[0] += dCalls;
  cur[1] += dIn;
  cur[2] += dCr;
  cur[3] += dCc;
  cur[4] += dOut;
  cur[5] += dThink;
  acct.hourlyBuckets[hourKey] = cur;
  acct.lastSeenAt = nowMs;
  scheduleSaveAccountUsageStore();
}

function sumAccountLiveBuckets(acct, rangeStartMs, rangeEndMs) {
  let calls = 0;
  let uncachedInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let outputTokens = 0;
  let thinkingOutputTokens = 0;

  if (acct && acct.hourlyBuckets && typeof acct.hourlyBuckets === 'object') {
    for (const [hk, arr] of Object.entries(acct.hourlyBuckets)) {
      if (!Array.isArray(arr)) continue;
      const bStartMs = Number(hk) * 3600000;
      const bEndMs = bStartMs + 3600000;
      if (bEndMs <= rangeStartMs || bStartMs > rangeEndMs) continue;
      calls += Number(arr[0] || 0);
      uncachedInputTokens += Number(arr[1] || 0);
      cacheReadTokens += Number(arr[2] || 0);
      cacheCreationTokens += Number(arr[3] || 0);
      outputTokens += Number(arr[4] || 0);
      thinkingOutputTokens += Number(arr[5] || 0);
    }
  }

  const totalInput = uncachedInputTokens + cacheReadTokens + cacheCreationTokens;
  const totalTokens = totalInput + outputTokens;
  const cacheHitRate = totalInput > 0 ? (cacheReadTokens / totalInput) * 100 : 0;

  return {
    calls,
    uncachedInputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    outputTokens,
    thinkingOutputTokens,
    totalInputTokens: totalInput,
    totalTokens,
    cacheHitRate
  };
}

function deriveWindowRange(bucket, durationMs, nowMs) {
  const resetMs = bucket?.resetTime ? fastParseIsoMs(bucket.resetTime) : NaN;
  const maxAheadMs = durationMs + 2 * 3600000;
  if (Number.isFinite(resetMs) && resetMs > nowMs - 15 * 60000 && resetMs <= nowMs + maxAheadMs) {
    return {
      startMs: resetMs - durationMs,
      endMs: nowMs,
      fromOfficialWindow: true
    };
  }
  return {
    startMs: nowMs - durationMs,
    endMs: nowMs,
    fromOfficialWindow: false
  };
}

function resolveSingleWindowStats(acct, store, isMultiAccount, startMs, endMs) {
  const live = sumAccountLiveBuckets(acct, startMs, endMs);

  const effectiveFilterStart =
    isMultiAccount && acct?.activeSinceAt > startMs
      ? Math.max(startMs, acct.activeSinceAt - 60000)
      : startMs;

  const indexed = aggregateGlobalStatsForRange(startMs, endMs, {
    accountFilterId: isMultiAccount && acct?.id ? acct.id : '',
    accountActiveSinceMs: isMultiAccount ? effectiveFilterStart : 0,
    convAccountMap: store.convAccountMap || {}
  });

  // 优先采用数据更完整的精确来源（避免重复叠加同一批调用）
  if (indexed.totalTokens >= live.totalTokens) {
    const totalInput =
      (indexed.uncachedInputTokens || 0) +
      (indexed.cacheReadTokens || 0) +
      (indexed.cacheCreationTokens || 0);
    return {
      calls: indexed.totalCalls || 0,
      uncachedInputTokens: indexed.uncachedInputTokens || 0,
      cacheReadTokens: indexed.cacheReadTokens || 0,
      cacheCreationTokens: indexed.cacheCreationTokens || 0,
      outputTokens: indexed.outputTokens || 0,
      thinkingOutputTokens: indexed.thinkingOutputTokens || 0,
      totalInputTokens: totalInput,
      totalTokens: indexed.totalTokens || 0,
      cacheHitRate: totalInput > 0 ? ((indexed.cacheReadTokens || 0) / totalInput) * 100 : 0
    };
  }

  return live;
}

/**
 * 统计【当前登录账号】在 5h 窗口与本周 (7 天) 窗口内精确消耗的 Token 数量与缓存命中率
 */
function resolveCurrentAccountWindowUsage(quotaVm = null, options = {}) {
  const nowMs = options.nowMs || Date.now();
  const store = loadAccountUsageStore();
  const acct = getActiveAccountRecord();
  const knownAccountsCount = getKnownRealAccountIds(store).length;
  const isMultiAccount = knownAccountsCount > 1;

  const range5h = deriveWindowRange(quotaVm?.bucket5h, FIVE_HOURS_MS, nowMs);
  const rangeWeek = deriveWindowRange(quotaVm?.bucketWeekly, SEVEN_DAYS_MS, nowMs);

  const stats5h = resolveSingleWindowStats(acct, store, isMultiAccount, range5h.startMs, range5h.endMs);
  const statsWeek = resolveSingleWindowStats(acct, store, isMultiAccount, rangeWeek.startMs, rangeWeek.endMs);

  return {
    account: acct
      ? {
          id: acct.id === '__local_default__' ? '' : acct.id,
          email: acct.email || '',
          displayName: acct.displayName || '当前账号',
          planName: acct.planName || ''
        }
      : { id: '', email: '', displayName: '当前账号', planName: '' },
    knownAccountsCount,
    isMultiAccountIsolated: isMultiAccount,
    window5h: {
      ...stats5h,
      label: range5h.fromOfficialWindow ? '本次 5h 周期' : '近 5 小时'
    },
    windowWeek: {
      ...statsWeek,
      label: rangeWeek.fromOfficialWindow ? '本周配额周期' : '近 7 天'
    }
  };
}

module.exports = {
  formatCompactAccountLabel,
  loadAccountUsageStore,
  reloadAccountUsageStoreFromStorage,
  flushAccountUsageStoreNow,
  clearAccountUsageStore,
  disposeAccountUsageTimers,
  extractAccountInfoFromResponses,
  observeCurrentAccount,
  getActiveAccountRecord,
  recordLiveAccountTokenDelta,
  resolveCurrentAccountWindowUsage
};
