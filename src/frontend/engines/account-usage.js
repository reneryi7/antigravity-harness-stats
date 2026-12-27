'use strict';

const {
  ACCOUNT_USAGE_STORAGE_KEY,
  QUARTER_HOUR_MS
} = require('../core/constants');
const { fastParseIsoMs } = require('../core/formatters');
const { aggregateGlobalStatsForRange } = require('./global-usage/aggregator');

const STORE_VERSION = 2;
const FIVE_HOURS_MS = 5 * 3600000;
const SEVEN_DAYS_MS = 7 * 86400000;
const RETENTION_BUCKETS = 8 * 24 * 4; // 保留 8 天（15 分钟粒度）
const MAX_CONV_ACCOUNT_MAP = 600;
const MAX_CONV_WATERMARKS = 400;

let storeCache = null;
let saveTimer = null;
let accountStoreDirty = false;
let pendingDeltaQueue = []; // 未落盘的跨窗口增量/快照队列，防多窗口写 localStorage 互相覆盖或重复记账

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
    v: STORE_VERSION,
    activeAccountId: '',
    accounts: {},
    convAccountMap: {},
    convWatermarks: {}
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
    // 紧凑 15 分钟桶：{ [quarterEpoch]: [calls, uncachedIn, cacheRead, cacheCreate, output, thinking] }
    quarterBuckets: {}
  };
}

function toVec6(obj) {
  if (!obj || typeof obj !== 'object') return [0, 0, 0, 0, 0, 0];
  return [
    Math.max(0, Number(obj.calls || 0) || 0),
    Math.max(0, Number(obj.uncachedInputTokens || 0) || 0),
    Math.max(0, Number(obj.cacheReadTokens || 0) || 0),
    Math.max(0, Number(obj.cacheCreationTokens || 0) || 0),
    Math.max(0, Number(obj.outputTokens || 0) || 0),
    Math.max(0, Number(obj.thinkingTokens || 0) || 0)
  ];
}

function readStoreFromStorageRaw() {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(ACCOUNT_USAGE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.v === STORE_VERSION && parsed.accounts && typeof parsed.accounts === 'object') {
          if (!parsed.convAccountMap || typeof parsed.convAccountMap !== 'object') {
            parsed.convAccountMap = {};
          }
          if (!parsed.convWatermarks || typeof parsed.convWatermarks !== 'object') {
            parsed.convWatermarks = {};
          }
          return parsed;
        }
      }
    }
  } catch {}
  return null;
}

function ensureAccountInStore(targetStore, acctId, accountMeta, nowMs) {
  let acct = targetStore.accounts[acctId];
  if (!acct) {
    acct = createEmptyAccountRecord(accountMeta || { id: acctId, displayName: '当前账号' }, nowMs);
    targetStore.accounts[acctId] = acct;
    if (!targetStore.activeAccountId) targetStore.activeAccountId = acctId;
  }
  if (!acct.quarterBuckets || typeof acct.quarterBuckets !== 'object') {
    acct.quarterBuckets = {};
  }
  return acct;
}

function applyItemToStore(targetStore, item) {
  if (!targetStore || !item) return;
  if (!targetStore.convWatermarks || typeof targetStore.convWatermarks !== 'object') {
    targetStore.convWatermarks = {};
  }
  if (item.cascadeId && item.acctId && item.acctId !== '__local_default__') {
    targetStore.convAccountMap[item.cascadeId] = item.acctId;
  }

  let effectiveDelta = null;

  if (item.kind === 'snapshot' && item.cascadeId && Array.isArray(item.snapshot)) {
    const prevWm = targetStore.convWatermarks[item.cascadeId];
    const sameAcctWm = prevWm && Array.isArray(prevWm.v) && prevWm.acctId === item.acctId ? prevWm.v : null;
    const base = [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < 6; i++) {
      const fromWm = sameAcctWm ? Number(sameAcctWm[i] || 0) : 0;
      const fromPayloadBase = Array.isArray(item.prevBaseline) ? Number(item.prevBaseline[i] || 0) : 0;
      base[i] = item.baselineOnly
        ? Math.max(fromWm, Number(item.snapshot[i] || 0))
        : Math.max(fromWm, sameAcctWm ? 0 : fromPayloadBase);
    }

    const nextWm = [0, 0, 0, 0, 0, 0];
    const diff = [0, 0, 0, 0, 0, 0];
    let hasPositive = false;
    for (let i = 0; i < 6; i++) {
      const snapVal = Math.max(0, Number(item.snapshot[i] || 0));
      nextWm[i] = Math.max(base[i], snapVal);
      if (!item.baselineOnly) {
        const d = Math.max(0, snapVal - base[i]);
        diff[i] = d;
        if (d > 0) hasPositive = true;
      }
    }

    targetStore.convWatermarks[item.cascadeId] = {
      acctId: item.acctId,
      v: nextWm,
      updatedAt: item.nowMs
    };

    if (!item.baselineOnly && hasPositive) {
      effectiveDelta = diff;
    }
  } else if (Array.isArray(item.delta)) {
    effectiveDelta = item.delta;
  }

  if (!effectiveDelta) return;

  const acct = ensureAccountInStore(targetStore, item.acctId, item.accountMeta, item.nowMs);
  const key = item.quarterKey || String(Math.floor(item.nowMs / QUARTER_HOUR_MS));
  const cur = acct.quarterBuckets[key] || [0, 0, 0, 0, 0, 0];
  for (let i = 0; i < 6; i++) {
    cur[i] = Number(cur[i] || 0) + Number(effectiveDelta[i] || 0);
  }
  acct.quarterBuckets[key] = cur;
  acct.lastSeenAt = Math.max(acct.lastSeenAt || 0, item.nowMs);
}

function loadAccountUsageStore() {
  if (storeCache) return storeCache;
  storeCache = readStoreFromStorageRaw() || createEmptyStore();
  return storeCache;
}

function reloadAccountUsageStoreFromStorage() {
  const disk = readStoreFromStorageRaw() || createEmptyStore();
  for (let i = 0; i < pendingDeltaQueue.length; i++) {
    applyItemToStore(disk, pendingDeltaQueue[i]);
  }
  storeCache = disk;
  return storeCache;
}

function pruneAccountBuckets(acct, nowMs = Date.now()) {
  if (!acct || !acct.quarterBuckets || typeof acct.quarterBuckets !== 'object') return;
  const minBucket = Math.floor(nowMs / QUARTER_HOUR_MS) - RETENTION_BUCKETS;
  for (const key of Object.keys(acct.quarterBuckets)) {
    if (Number(key) < minBucket) {
      delete acct.quarterBuckets[key];
    }
  }
}

function pruneWatermarks(target) {
  const entries = Object.entries(target.convWatermarks || {});
  if (entries.length <= MAX_CONV_WATERMARKS) return;
  entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
  target.convWatermarks = Object.fromEntries(entries.slice(0, 300));
}

function flushAccountUsageStoreNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  accountStoreDirty = false;
  if (!storeCache || typeof localStorage === 'undefined') return;
  try {
    let target = storeCache;
    const disk = readStoreFromStorageRaw();
    if (disk) {
      for (const [acctId, memAcct] of Object.entries(storeCache.accounts || {})) {
        if (!disk.accounts[acctId]) {
          const rec = createEmptyAccountRecord(memAcct, memAcct.lastSeenAt || Date.now());
          if (memAcct.firstSeenAt) rec.firstSeenAt = memAcct.firstSeenAt;
          if (memAcct.activeSinceAt) rec.activeSinceAt = memAcct.activeSinceAt;
          disk.accounts[acctId] = rec;
        } else {
          if (memAcct.email) disk.accounts[acctId].email = memAcct.email;
          if (memAcct.name) disk.accounts[acctId].name = memAcct.name;
          if (memAcct.displayName) disk.accounts[acctId].displayName = memAcct.displayName;
          if (memAcct.planName) disk.accounts[acctId].planName = memAcct.planName;
          if (memAcct.lastSeenAt) {
            disk.accounts[acctId].lastSeenAt = Math.max(
              disk.accounts[acctId].lastSeenAt || 0,
              memAcct.lastSeenAt
            );
          }
          if (memAcct.activeSinceAt) {
            disk.accounts[acctId].activeSinceAt = Math.max(
              disk.accounts[acctId].activeSinceAt || 0,
              memAcct.activeSinceAt
            );
          }
        }
      }
      if (storeCache.activeAccountId) {
        disk.activeAccountId = storeCache.activeAccountId;
      }
      // 在磁盘最新快照与水位之上重放本窗口队列：增量项无损累加，快照项按高水位自动去重防多窗翻倍；
      // 即使 pendingDeltaQueue 为空（如周期性 observeCurrentAccount / 退出落盘），也不覆盖其他窗口已写入的桶与水位！
      for (let i = 0; i < pendingDeltaQueue.length; i++) {
        applyItemToStore(disk, pendingDeltaQueue[i]);
      }
      target = disk;
      storeCache = disk;
    }
    pendingDeltaQueue = [];

    const nowMs = Date.now();
    for (const acct of Object.values(target.accounts || {})) {
      pruneAccountBuckets(acct, nowMs);
    }
    pruneWatermarks(target);
    const convKeys = Object.keys(target.convAccountMap || {});
    if (convKeys.length > MAX_CONV_ACCOUNT_MAP) {
      const trimmed = {};
      for (const k of convKeys.slice(convKeys.length - 450)) {
        trimmed[k] = target.convAccountMap[k];
      }
      target.convAccountMap = trimmed;
    }
    localStorage.setItem(ACCOUNT_USAGE_STORAGE_KEY, JSON.stringify(target));
  } catch {}
}

function scheduleSaveAccountUsageStore() {
  accountStoreDirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flushAccountUsageStoreNow();
  }, 500);
}

/** 若存在尚未落盘的账号切换或 Token 增量，立即同步刷盘（供 pagehide / beforeunload / 热重载调用） */
function flushPendingAccountUsageStore() {
  if (saveTimer !== null || accountStoreDirty || pendingDeltaQueue.length > 0) {
    flushAccountUsageStoreNow();
  }
}

function clearAccountUsageStore() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  accountStoreDirty = false;
  pendingDeltaQueue = [];
  storeCache = createEmptyStore();
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(ACCOUNT_USAGE_STORAGE_KEY);
    }
  } catch {}
}

function disposeAccountUsageTimers() {
  flushPendingAccountUsageStore();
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
    if (!acct.quarterBuckets || typeof acct.quarterBuckets !== 'object') {
      acct.quarterBuckets = {};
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

/** 返回已观测到的真实账号列表（供用量汇总看板多账号筛选使用） */
function listKnownAccounts() {
  const store = loadAccountUsageStore();
  return getKnownRealAccountIds(store)
    .map((id) => {
      const a = store.accounts[id];
      return {
        id,
        email: a?.email || '',
        displayName: a?.displayName || formatCompactAccountLabel(a?.email, a?.name) || id.slice(0, 14),
        planName: a?.planName || '',
        lastSeenAt: a?.lastSeenAt || 0,
        isActive: id === store.activeAccountId
      };
    })
    .sort((a, b) => Number(b.isActive) - Number(a.isActive) || b.lastSeenAt - a.lastSeenAt);
}

/**
 * 实时记录当前登录账号的精确 Token 消耗（15 分钟桶粒度）：
 * - 推荐使用 { isSnapshot: true, ... } 传入会话累计快照，通过跨窗口单调高水位彻底杜绝多开重复累加；
 * - 同时向下兼容直接传入增量对象 { calls, uncachedInputTokens, ... }。
 */
function recordLiveAccountTokenDelta(cascadeId, payload, nowMs = Date.now()) {
  if (!payload || typeof payload !== 'object') return;
  const store = loadAccountUsageStore();
  const acctId = store.activeAccountId || '__local_default__';
  const existingAcct = store.accounts[acctId];
  const accountMeta = existingAcct
    ? {
        id: existingAcct.id,
        email: existingAcct.email,
        name: existingAcct.name,
        displayName: existingAcct.displayName,
        planName: existingAcct.planName
      }
    : { id: acctId, displayName: '当前账号' };
  const quarterKey = String(Math.floor(nowMs / QUARTER_HOUR_MS));

  let item;
  if (payload.isSnapshot && cascadeId) {
    const snap = toVec6(payload);
    if (snap[0] <= 0 && snap[1] + snap[2] + snap[3] + snap[4] <= 0) return;
    item = {
      kind: 'snapshot',
      acctId,
      quarterKey,
      cascadeId,
      nowMs,
      accountMeta,
      baselineOnly: !!payload.baselineOnly,
      prevBaseline: payload.prevBaseline ? toVec6(payload.prevBaseline) : null,
      snapshot: snap
    };
  } else {
    const delta = toVec6(payload);
    if (delta[0] <= 0 && delta[1] + delta[2] + delta[3] + delta[4] <= 0) return;
    item = {
      kind: 'delta',
      acctId,
      quarterKey,
      cascadeId: cascadeId || '',
      nowMs,
      accountMeta,
      delta
    };
  }

  applyItemToStore(store, item);
  pendingDeltaQueue.push(item);
  scheduleSaveAccountUsageStore();
}

function sumAccountLiveBuckets(acct, rangeStartMs, rangeEndMs) {
  let calls = 0;
  let uncachedInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let outputTokens = 0;
  let thinkingOutputTokens = 0;

  if (acct && acct.quarterBuckets && typeof acct.quarterBuckets === 'object') {
    for (const [qk, arr] of Object.entries(acct.quarterBuckets)) {
      if (!Array.isArray(arr)) continue;
      const bStartMs = Number(qk) * QUARTER_HOUR_MS;
      const bEndMs = bStartMs + QUARTER_HOUR_MS;
      if (bEndMs <= rangeStartMs || bStartMs >= rangeEndMs) continue;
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
  const cacheHitRate = totalInput > 0 ? Math.max(0, Math.min(100, (cacheReadTokens / totalInput) * 100)) : 0;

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
      cacheHitRate:
        totalInput > 0 ? Math.max(0, Math.min(100, ((indexed.cacheReadTokens || 0) / totalInput) * 100)) : 0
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
  STORE_VERSION,
  formatCompactAccountLabel,
  loadAccountUsageStore,
  reloadAccountUsageStoreFromStorage,
  flushAccountUsageStoreNow,
  flushPendingAccountUsageStore,
  clearAccountUsageStore,
  disposeAccountUsageTimers,
  extractAccountInfoFromResponses,
  observeCurrentAccount,
  getActiveAccountRecord,
  listKnownAccounts,
  recordLiveAccountTokenDelta,
  resolveCurrentAccountWindowUsage
};
