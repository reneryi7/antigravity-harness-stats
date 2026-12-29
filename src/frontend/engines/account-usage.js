'use strict';

const {
  ACCOUNT_USAGE_STORAGE_KEY,
  QUARTER_HOUR_MS
} = require('../core/constants');
const { fastParseIsoMs } = require('../core/formatters');
const { loadGlobalIndexCache } = require('./global-usage/cache-store');
const { getLiveVisibleConvOverrides } = require('./global-usage/aggregator');

const STORE_VERSION = 2;
const MINUTE_MS = 60 * 1000;
const FIVE_HOURS_MS = 5 * 3600000;
const SEVEN_DAYS_MS = 7 * 86400000;
const RETENTION_QUARTERS = 8 * 24 * 4; // 兼容旧 15 分钟桶：保留 8 天
const RETENTION_MINUTES = 8 * 24 * 60; // 高精度 1 分钟桶：保留 8 天（仅存非空分钟）
const RETENTION_TIMELINE_MS = 8 * 86400000;
const RECENT_DELTA_RETENTION_MS = 10 * 60000; // 保留最近 10 分钟毫秒级增量日志，用于精确切分跨重置秒边界
const MAX_RECENT_DELTAS = 80;
const TIMELINE_MERGE_GAP_MS = 2 * 3600000; // 同账号 2 小时内无换号持续活跃自动合并为同一时段（兼容长时间后台运行子代理）
const TIMELINE_BOUNDARY_TOLERANCE_MS = 2 * 60000;
const CYCLE_RESET_TOLERANCE_MS = 5 * 60000; // 同周期 resetTime 允许 ±5 分钟服务端时钟抖动
const MAX_TIMELINE_SEGMENTS = 400;
const MAX_CONV_ACCOUNT_MAP = 600;
const MAX_MIXED_CONV_IDS = 300;
const MAX_CONV_WATERMARKS = 400;

let storeCache = null;
let saveTimer = null;
let accountStoreDirty = false;
let accountUsageRevision = 0;
let pendingDeltaQueue = []; // 未落盘的跨窗口增量/快照队列，防多窗口写 localStorage 互相覆盖或重复记账

function bumpRevision() {
  accountUsageRevision += 1;
}

function getAccountUsageRevision() {
  return accountUsageRevision;
}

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

function zeroVec6() {
  return [0, 0, 0, 0, 0, 0];
}

function addVec6InPlace(dst, src) {
  if (!Array.isArray(dst) || !Array.isArray(src)) return dst;
  for (let i = 0; i < 6; i++) {
    dst[i] = Math.max(0, Number(dst[i] || 0)) + Math.max(0, Number(src[i] || 0));
  }
  return dst;
}

function maxVec6(a, b) {
  const out = zeroVec6();
  for (let i = 0; i < 6; i++) {
    out[i] = Math.max(
      Math.max(0, Number(a?.[i] || 0)),
      Math.max(0, Number(b?.[i] || 0))
    );
  }
  return out;
}

function normalizeVec6(arr) {
  if (!Array.isArray(arr)) return zeroVec6();
  return [
    Math.max(0, Number(arr[0] || 0) || 0),
    Math.max(0, Number(arr[1] || 0) || 0),
    Math.max(0, Number(arr[2] || 0) || 0),
    Math.max(0, Number(arr[3] || 0) || 0),
    Math.max(0, Number(arr[4] || 0) || 0),
    Math.max(0, Number(arr[5] || 0) || 0)
  ];
}

function toVec6(obj) {
  if (!obj || typeof obj !== 'object') return zeroVec6();
  return [
    Math.max(0, Number(obj.calls || 0) || 0),
    Math.max(0, Number(obj.uncachedInputTokens || 0) || 0),
    Math.max(0, Number(obj.cacheReadTokens || 0) || 0),
    Math.max(0, Number(obj.cacheCreationTokens || 0) || 0),
    Math.max(0, Number(obj.outputTokens || 0) || 0),
    Math.max(0, Number(obj.thinkingTokens || 0) || 0)
  ];
}

function vec6ToStats(vec) {
  const calls = Math.max(0, Number(vec?.[0] || 0));
  const uncachedInputTokens = Math.max(0, Number(vec?.[1] || 0));
  const cacheReadTokens = Math.max(0, Number(vec?.[2] || 0));
  const cacheCreationTokens = Math.max(0, Number(vec?.[3] || 0));
  const outputTokens = Math.max(0, Number(vec?.[4] || 0));
  const thinkingOutputTokens = Math.max(0, Number(vec?.[5] || 0));
  const totalInputTokens = uncachedInputTokens + cacheReadTokens + cacheCreationTokens;
  const totalTokens = totalInputTokens + outputTokens;
  const activeTokens = uncachedInputTokens + cacheCreationTokens + outputTokens;
  const cacheHitRate =
    totalInputTokens > 0
      ? Math.max(0, Math.min(100, (cacheReadTokens / totalInputTokens) * 100))
      : 0;
  return {
    calls,
    uncachedInputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    outputTokens,
    thinkingOutputTokens,
    totalInputTokens,
    activeTokens,
    totalTokens,
    cacheHitRate
  };
}

function createEmptyStore() {
  return {
    v: STORE_VERSION,
    activeAccountId: '',
    accounts: {},
    convAccountMap: {},
    mixedConvIds: {},
    convWatermarks: {},
    accountTimeline: []
  };
}

function normalizeCycleRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const resetMs = Number(raw.resetMs || 0);
  const cycleStartMs = Number(raw.cycleStartMs || 0);
  if (!Number.isFinite(resetMs) || resetMs <= 0 || !Number.isFinite(cycleStartMs) || cycleStartMs <= 0) {
    return null;
  }
  const lastRem = Number(raw.lastRemainingPct);
  const minRem = Number(raw.minRemainingPct);
  const preRefillMin = Number(raw.preRefillMinRemainingPct);
  return {
    cycleStartMs,
    resetMs,
    firstObservedAt: Math.max(0, Number(raw.firstObservedAt || 0) || 0),
    lastObservedAt: Math.max(0, Number(raw.lastObservedAt || 0) || 0),
    lastRemainingPct: Number.isFinite(lastRem) ? Math.max(0, Math.min(100, lastRem)) : null,
    minRemainingPct: Number.isFinite(minRem) ? Math.max(0, Math.min(100, minRem)) : null,
    refilledAt: Math.max(0, Number(raw.refilledAt || 0) || 0),
    refillCount: Math.max(0, Math.floor(Number(raw.refillCount || 0) || 0)),
    preRefillMinRemainingPct: Number.isFinite(preRefillMin)
      ? Math.max(0, Math.min(100, preRefillMin))
      : null,
    exactLiveTotals: normalizeVec6(raw.exactLiveTotals),
    postRefillLiveTotals: normalizeVec6(raw.postRefillLiveTotals)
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
    // 兼容旧版 15 分钟桶：{ [quarterEpoch]: [calls, uncachedIn, cacheRead, cacheCreate, output, thinking] }
    quarterBuckets: {},
    // 高精度 1 分钟桶：{ [minuteEpoch]: [calls, uncachedIn, cacheRead, cacheCreate, output, thinking] }
    minuteBuckets: {},
    // 最近 10 分钟毫秒级增量日志：[[tsMs, calls, uncachedIn, cacheRead, cacheCreate, output, thinking], ...]
    recentDeltas: [],
    // 官方配额重置周期追踪器（精准锚定 5h / 周周期边界，并捕捉「重置额度但倒计时不变」事件）
    cycles: {
      w5h: null,
      week: null
    }
  };
}

function normalizeLoadedAccountRecord(acct, acctId) {
  if (!acct || typeof acct !== 'object') {
    return createEmptyAccountRecord({ id: acctId }, Date.now());
  }
  if (!acct.quarterBuckets || typeof acct.quarterBuckets !== 'object') {
    acct.quarterBuckets = {};
  }
  if (!acct.minuteBuckets || typeof acct.minuteBuckets !== 'object') {
    acct.minuteBuckets = {};
  }
  if (!Array.isArray(acct.recentDeltas)) {
    acct.recentDeltas = [];
  }
  if (!acct.cycles || typeof acct.cycles !== 'object') {
    acct.cycles = { w5h: null, week: null };
  } else {
    acct.cycles = {
      w5h: normalizeCycleRecord(acct.cycles.w5h),
      week: normalizeCycleRecord(acct.cycles.week)
    };
  }
  return acct;
}

function normalizeTimelineArray(raw) {
  if (!Array.isArray(raw)) return [];
  const cleaned = [];
  for (let i = 0; i < raw.length; i++) {
    const seg = raw[i];
    if (!Array.isArray(seg) || seg.length < 3) continue;
    const acctId = String(seg[0] || '').trim();
    const s = Number(seg[1] || 0);
    const e = Number(seg[2] || 0);
    if (!acctId || acctId === '__local_default__' || !Number.isFinite(s) || !Number.isFinite(e) || s <= 0) {
      continue;
    }
    cleaned.push([acctId, s, Math.max(s, e)]);
  }
  cleaned.sort((a, b) => a[1] - b[1] || a[2] - b[2]);
  return compactTimelineSegments(cleaned);
}

function compactTimelineSegments(segments) {
  if (!Array.isArray(segments) || segments.length <= 1) return segments || [];
  const merged = [segments[0].slice()];
  for (let i = 1; i < segments.length; i++) {
    const cur = segments[i];
    const prev = merged[merged.length - 1];
    if (prev[0] === cur[0] && cur[1] <= prev[2] + TIMELINE_MERGE_GAP_MS) {
      if (cur[2] > prev[2]) prev[2] = cur[2];
    } else {
      if (prev[0] !== cur[0] && prev[2] > cur[1]) {
        prev[2] = Math.max(prev[1], cur[1]);
      }
      merged.push(cur.slice());
    }
  }
  return merged;
}

function recordAccountTimelineActivity(targetStore, acctId, nowMs) {
  if (!targetStore || !acctId || acctId === '__local_default__') return;
  if (!Number.isFinite(nowMs) || nowMs <= 0) return;
  if (!Array.isArray(targetStore.accountTimeline)) {
    targetStore.accountTimeline = [];
  }
  const tl = targetStore.accountTimeline;
  const last = tl.length > 0 ? tl[tl.length - 1] : null;
  if (last && last[0] === acctId && nowMs >= last[1] - 60000 && nowMs <= last[2] + TIMELINE_MERGE_GAP_MS) {
    if (nowMs > last[2]) last[2] = nowMs;
    if (nowMs < last[1]) last[1] = nowMs;
    return;
  }
  if (last && last[0] !== acctId && last[2] > nowMs) {
    last[2] = Math.max(last[1], nowMs);
  }
  tl.push([acctId, nowMs, nowMs]);
  if (tl.length > MAX_TIMELINE_SEGMENTS + 40) {
    targetStore.accountTimeline = tl.slice(tl.length - MAX_TIMELINE_SEGMENTS);
  }
}

function mergeAccountTimelines(diskTl, memTl) {
  const combined = [...(Array.isArray(diskTl) ? diskTl : []), ...(Array.isArray(memTl) ? memTl : [])];
  return normalizeTimelineArray(combined);
}

function pruneTimeline(targetStore, nowMs = Date.now()) {
  if (!Array.isArray(targetStore.accountTimeline)) {
    targetStore.accountTimeline = [];
    return;
  }
  const cutoff = nowMs - RETENTION_TIMELINE_MS;
  const filtered = targetStore.accountTimeline.filter((seg) => Array.isArray(seg) && seg[2] >= cutoff);
  targetStore.accountTimeline =
    filtered.length > MAX_TIMELINE_SEGMENTS
      ? filtered.slice(filtered.length - MAX_TIMELINE_SEGMENTS)
      : filtered;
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
          if (!parsed.mixedConvIds || typeof parsed.mixedConvIds !== 'object') {
            parsed.mixedConvIds = {};
          }
          if (!parsed.convWatermarks || typeof parsed.convWatermarks !== 'object') {
            parsed.convWatermarks = {};
          }
          parsed.accountTimeline = normalizeTimelineArray(parsed.accountTimeline);
          for (const [id, acct] of Object.entries(parsed.accounts)) {
            parsed.accounts[id] = normalizeLoadedAccountRecord(acct, id);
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
  } else {
    normalizeLoadedAccountRecord(acct, acctId);
  }
  return acct;
}

function applyDeltaToAccountCycles(acct, effectiveDelta, nowMs) {
  if (!acct?.cycles || !Array.isArray(effectiveDelta)) return;
  for (const slot of ['w5h', 'week']) {
    const c = acct.cycles[slot];
    if (!c) continue;
    // 严格校验落在当前周期 [cycleStartMs, resetMs] 内，避免重置后刚发生的新周期首笔消费误计入刚过期的旧周期
    if (nowMs >= c.cycleStartMs && nowMs <= c.resetMs) {
      if (!Array.isArray(c.exactLiveTotals)) c.exactLiveTotals = zeroVec6();
      addVec6InPlace(c.exactLiveTotals, effectiveDelta);
      if (c.refilledAt > 0 && nowMs >= c.refilledAt) {
        if (!Array.isArray(c.postRefillLiveTotals)) c.postRefillLiveTotals = zeroVec6();
        addVec6InPlace(c.postRefillLiveTotals, effectiveDelta);
      }
    }
  }
}

function applyItemToStore(targetStore, item) {
  if (!targetStore || !item) return;
  if (!targetStore.convWatermarks || typeof targetStore.convWatermarks !== 'object') {
    targetStore.convWatermarks = {};
  }
  if (!targetStore.convAccountMap || typeof targetStore.convAccountMap !== 'object') {
    targetStore.convAccountMap = {};
  }
  if (!targetStore.mixedConvIds || typeof targetStore.mixedConvIds !== 'object') {
    targetStore.mixedConvIds = {};
  }

  let effectiveDelta = null;

  if (item.kind === 'snapshot' && item.cascadeId && Array.isArray(item.snapshot)) {
    const prevWm = targetStore.convWatermarks[item.cascadeId];
    // 关键防串账：会话累计水位是会话本身的全局单调总值，换号后绝不归零，避免把旧账号的历史消费算成新账号增量
    const prevWmVec = prevWm && Array.isArray(prevWm.v) ? prevWm.v : null;
    const base = zeroVec6();
    for (let i = 0; i < 6; i++) {
      const fromWm = prevWmVec ? Number(prevWmVec[i] || 0) : 0;
      const fromPayloadBase = Array.isArray(item.prevBaseline) ? Number(item.prevBaseline[i] || 0) : 0;
      base[i] = item.baselineOnly
        ? Math.max(fromWm, Number(item.snapshot[i] || 0))
        : Math.max(fromWm, fromPayloadBase);
    }

    const nextWm = zeroVec6();
    const diff = zeroVec6();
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

    const prevAcctIds =
      prevWm?.acctIds && typeof prevWm.acctIds === 'object' ? { ...prevWm.acctIds } : {};
    if (prevWm?.acctId && prevWm.acctId !== '__local_default__' && !prevWm.baselineOnly) {
      prevAcctIds[prevWm.acctId] = prevAcctIds[prevWm.acctId] || prevWm.firstRecordedAt || prevWm.updatedAt || item.nowMs;
    }
    let nextFirstRecordedAt = Number(prevWm?.firstRecordedAt || 0);
    if (!item.baselineOnly && hasPositive) {
      if (item.acctId && item.acctId !== '__local_default__') {
        if (!prevAcctIds[item.acctId]) prevAcctIds[item.acctId] = item.nowMs;
      }
      if (!nextFirstRecordedAt || item.nowMs < nextFirstRecordedAt) {
        nextFirstRecordedAt = item.nowMs;
      }
    }

    targetStore.convWatermarks[item.cascadeId] = {
      acctId: !item.baselineOnly && hasPositive ? item.acctId : prevWm?.acctId || item.acctId,
      v: nextWm,
      updatedAt: item.nowMs,
      baselineOnly: item.baselineOnly && !prevWm?.firstRecordedAt,
      firstRecordedAt: nextFirstRecordedAt,
      acctIds: prevAcctIds
    };

    if (!item.baselineOnly && hasPositive) {
      effectiveDelta = diff;
    }
  } else if (Array.isArray(item.delta)) {
    effectiveDelta = item.delta;
  }

  if (!effectiveDelta) return;

  // 仅当会话真正产生正消耗时才写入归因；若跨账号产生真实消耗则标记为混合会话，严禁磁盘整会话误归因
  if (item.cascadeId && item.acctId && item.acctId !== '__local_default__') {
    const existingMapped = targetStore.convAccountMap[item.cascadeId];
    if (targetStore.mixedConvIds[item.cascadeId]) {
      delete targetStore.convAccountMap[item.cascadeId];
    } else if (existingMapped && existingMapped !== item.acctId) {
      targetStore.mixedConvIds[item.cascadeId] = 1;
      delete targetStore.convAccountMap[item.cascadeId];
    } else {
      targetStore.convAccountMap[item.cascadeId] = item.acctId;
    }
  }

  const acct = ensureAccountInStore(targetStore, item.acctId, item.accountMeta, item.nowMs);
  const qKey = item.quarterKey || String(Math.floor(item.nowMs / QUARTER_HOUR_MS));
  const curQ = acct.quarterBuckets[qKey] || zeroVec6();
  addVec6InPlace(curQ, effectiveDelta);
  acct.quarterBuckets[qKey] = curQ;

  const mKey = item.minuteKey || String(Math.floor(item.nowMs / MINUTE_MS));
  const curM = acct.minuteBuckets[mKey] || zeroVec6();
  addVec6InPlace(curM, effectiveDelta);
  acct.minuteBuckets[mKey] = curM;

  if (!Array.isArray(acct.recentDeltas)) acct.recentDeltas = [];
  acct.recentDeltas.push([
    item.nowMs,
    effectiveDelta[0],
    effectiveDelta[1],
    effectiveDelta[2],
    effectiveDelta[3],
    effectiveDelta[4],
    effectiveDelta[5]
  ]);
  if (acct.recentDeltas.length > MAX_RECENT_DELTAS + 20) {
    acct.recentDeltas = acct.recentDeltas.slice(acct.recentDeltas.length - MAX_RECENT_DELTAS);
  }

  applyDeltaToAccountCycles(acct, effectiveDelta, item.nowMs);
  recordAccountTimelineActivity(targetStore, item.acctId, item.nowMs);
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
  bumpRevision();
  return storeCache;
}

function pruneAccountBuckets(acct, nowMs = Date.now()) {
  if (!acct || typeof acct !== 'object') return;
  if (acct.quarterBuckets && typeof acct.quarterBuckets === 'object') {
    const minQ = Math.floor(nowMs / QUARTER_HOUR_MS) - RETENTION_QUARTERS;
    for (const key of Object.keys(acct.quarterBuckets)) {
      if (Number(key) < minQ) {
        delete acct.quarterBuckets[key];
      }
    }
  }
  if (acct.minuteBuckets && typeof acct.minuteBuckets === 'object') {
    const minM = Math.floor(nowMs / MINUTE_MS) - RETENTION_MINUTES;
    for (const key of Object.keys(acct.minuteBuckets)) {
      if (Number(key) < minM) {
        delete acct.minuteBuckets[key];
      }
    }
  }
  if (Array.isArray(acct.recentDeltas)) {
    const minRecentMs = nowMs - RECENT_DELTA_RETENTION_MS;
    const filtered = acct.recentDeltas.filter((r) => Array.isArray(r) && Number(r[0]) >= minRecentMs);
    acct.recentDeltas =
      filtered.length > MAX_RECENT_DELTAS
        ? filtered.slice(filtered.length - MAX_RECENT_DELTAS)
        : filtered;
  }
}

function pruneWatermarks(target) {
  const entries = Object.entries(target.convWatermarks || {});
  if (entries.length <= MAX_CONV_WATERMARKS) return;
  entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
  target.convWatermarks = Object.fromEntries(entries.slice(0, 300));
}

function mergeCycleRecord(diskCycle, memCycle) {
  const d = normalizeCycleRecord(diskCycle);
  const m = normalizeCycleRecord(memCycle);
  if (!d && !m) return null;
  if (!d) return m;
  if (!m) return d;

  // 若一侧已进入更新的重置周期（超出 5 分钟容差），以更新周期为准
  if (m.resetMs - d.resetMs > CYCLE_RESET_TOLERANCE_MS) return m;
  if (d.resetMs - m.resetMs > CYCLE_RESET_TOLERANCE_MS) return d;

  // 同一个重置周期：合并观测态、保留最新中途重置点与更高的精确累计
  const newer = m.lastObservedAt >= d.lastObservedAt ? m : d;
  const latestRefilledAt = Math.max(d.refilledAt || 0, m.refilledAt || 0);
  let postRefillLiveTotals = zeroVec6();
  if (latestRefilledAt > 0) {
    if (d.refilledAt === latestRefilledAt && m.refilledAt === latestRefilledAt) {
      postRefillLiveTotals = maxVec6(d.postRefillLiveTotals, m.postRefillLiveTotals);
    } else if (m.refilledAt === latestRefilledAt) {
      postRefillLiveTotals = normalizeVec6(m.postRefillLiveTotals);
    } else {
      postRefillLiveTotals = normalizeVec6(d.postRefillLiveTotals);
    }
  }

  return {
    cycleStartMs: newer.cycleStartMs,
    resetMs: newer.resetMs,
    firstObservedAt:
      d.firstObservedAt > 0 && m.firstObservedAt > 0
        ? Math.min(d.firstObservedAt, m.firstObservedAt)
        : Math.max(d.firstObservedAt, m.firstObservedAt),
    lastObservedAt: Math.max(d.lastObservedAt, m.lastObservedAt),
    lastRemainingPct: newer.lastRemainingPct,
    minRemainingPct:
      latestRefilledAt > 0
        ? newer.minRemainingPct
        : d.minRemainingPct !== null && m.minRemainingPct !== null
          ? Math.min(d.minRemainingPct, m.minRemainingPct)
          : newer.minRemainingPct,
    refilledAt: latestRefilledAt,
    refillCount: Math.max(d.refillCount || 0, m.refillCount || 0),
    preRefillMinRemainingPct:
      newer.preRefillMinRemainingPct ?? d.preRefillMinRemainingPct ?? m.preRefillMinRemainingPct,
    exactLiveTotals: maxVec6(d.exactLiveTotals, m.exactLiveTotals),
    postRefillLiveTotals
  };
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
          if (memAcct.cycles) {
            rec.cycles = {
              w5h: normalizeCycleRecord(memAcct.cycles.w5h),
              week: normalizeCycleRecord(memAcct.cycles.week)
            };
          }
          disk.accounts[acctId] = rec;
        } else {
          const dAcct = normalizeLoadedAccountRecord(disk.accounts[acctId], acctId);
          if (memAcct.email) dAcct.email = memAcct.email;
          if (memAcct.name) dAcct.name = memAcct.name;
          if (memAcct.displayName) dAcct.displayName = memAcct.displayName;
          if (memAcct.planName) dAcct.planName = memAcct.planName;
          if (memAcct.firstSeenAt) {
            dAcct.firstSeenAt = dAcct.firstSeenAt
              ? Math.min(dAcct.firstSeenAt, memAcct.firstSeenAt)
              : memAcct.firstSeenAt;
          }
          if (memAcct.lastSeenAt) {
            dAcct.lastSeenAt = Math.max(dAcct.lastSeenAt || 0, memAcct.lastSeenAt);
          }
          if (memAcct.activeSinceAt) {
            dAcct.activeSinceAt = Math.max(dAcct.activeSinceAt || 0, memAcct.activeSinceAt);
          }
          if (memAcct.cycles) {
            dAcct.cycles = {
              w5h: mergeCycleRecord(dAcct.cycles?.w5h, memAcct.cycles.w5h),
              week: mergeCycleRecord(dAcct.cycles?.week, memAcct.cycles.week)
            };
          }
        }
      }
      if (storeCache.activeAccountId) {
        disk.activeAccountId = storeCache.activeAccountId;
      }
      if (storeCache.mixedConvIds) {
        for (const cid of Object.keys(storeCache.mixedConvIds)) {
          disk.mixedConvIds[cid] = 1;
          delete disk.convAccountMap[cid];
        }
      }
      disk.accountTimeline = mergeAccountTimelines(disk.accountTimeline, storeCache.accountTimeline);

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
    pruneTimeline(target, nowMs);

    const convKeys = Object.keys(target.convAccountMap || {});
    if (convKeys.length > MAX_CONV_ACCOUNT_MAP) {
      const trimmed = {};
      for (const k of convKeys.slice(convKeys.length - 450)) {
        trimmed[k] = target.convAccountMap[k];
      }
      target.convAccountMap = trimmed;
    }
    const mixedKeys = Object.keys(target.mixedConvIds || {});
    if (mixedKeys.length > MAX_MIXED_CONV_IDS) {
      const trimmedMixed = {};
      for (const k of mixedKeys.slice(mixedKeys.length - 200)) {
        trimmedMixed[k] = 1;
      }
      target.mixedConvIds = trimmedMixed;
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
  bumpRevision();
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

/** 记录或切换当前登录账号（换号时自动记录切换时刻与在线时间线，防止串账） */
function observeCurrentAccount(accountInfo, nowMs = Date.now()) {
  if (!accountInfo || !accountInfo.id) return null;
  const store = loadAccountUsageStore();
  const prevId = store.activeAccountId;
  let acct = store.accounts[accountInfo.id];

  if (!acct) {
    acct = createEmptyAccountRecord(accountInfo, nowMs);
    store.accounts[accountInfo.id] = acct;
  } else {
    normalizeLoadedAccountRecord(acct, accountInfo.id);
    if (accountInfo.email) acct.email = accountInfo.email;
    if (accountInfo.name) acct.name = accountInfo.name;
    if (accountInfo.displayName) acct.displayName = accountInfo.displayName;
    if (accountInfo.planName) acct.planName = accountInfo.planName;
    if (!acct.firstSeenAt || nowMs < acct.firstSeenAt) {
      acct.firstSeenAt = acct.firstSeenAt ? Math.min(acct.firstSeenAt, nowMs) : nowMs;
    }
    acct.lastSeenAt = Math.max(acct.lastSeenAt || 0, nowMs);
  }

  if (prevId && prevId !== accountInfo.id) {
    acct.activeSinceAt = nowMs;
  } else if (!prevId) {
    acct.activeSinceAt = acct.activeSinceAt || acct.firstSeenAt || nowMs;
  }

  store.activeAccountId = accountInfo.id;
  recordAccountTimelineActivity(store, accountInfo.id, nowMs);
  bumpRevision();
  scheduleSaveAccountUsageStore();
  return acct;
}

/** 精确汇总账号 1 分钟桶，并对跨越 rangeStartMs 的左边界临界分钟利用 recentDeltas 做毫秒级切分 */
function sumAccountMinuteBucketsVec(acct, rangeStartMs, rangeEndMs, strictStart = false) {
  const acc = zeroVec6();
  const buckets = acct?.minuteBuckets;
  if (!buckets || typeof buckets !== 'object') return acc;

  const boundaryMinEpoch = Math.floor(rangeStartMs / MINUTE_MS);
  const boundaryMinStartMs = boundaryMinEpoch * MINUTE_MS;
  const hasBoundaryMin = Boolean(buckets[String(boundaryMinEpoch)]);
  const recentDeltas = Array.isArray(acct?.recentDeltas) ? acct.recentDeltas : [];

  let boundaryCoveredByRecent = false;
  if (hasBoundaryMin && boundaryMinStartMs < rangeStartMs && recentDeltas.length > 0) {
    const boundaryMinEndMs = boundaryMinStartMs + MINUTE_MS;
    for (let i = 0; i < recentDeltas.length; i++) {
      const r = recentDeltas[i];
      const ts = Number(r?.[0] || 0);
      if (ts >= boundaryMinStartMs && ts < boundaryMinEndMs) {
        boundaryCoveredByRecent = true;
        if (ts >= rangeStartMs && ts <= rangeEndMs) {
          for (let k = 0; k < 6; k++) {
            acc[k] += Math.max(0, Number(r[k + 1] || 0));
          }
        }
      }
    }
  }

  for (const [mk, arr] of Object.entries(buckets)) {
    if (!Array.isArray(arr)) continue;
    const mEpoch = Number(mk);
    const mStartMs = mEpoch * MINUTE_MS;
    const mEndMs = mStartMs + MINUTE_MS;
    if (mStartMs > rangeEndMs) continue;
    if (mEndMs <= rangeStartMs) continue;
    if (mStartMs < rangeStartMs) {
      if (boundaryCoveredByRecent) continue;
      if (strictStart) continue;
    }
    addVec6InPlace(acc, arr);
  }
  return acc;
}

/** 兼容旧版 v2 的 15 分钟桶（仅对无 minuteBuckets 覆盖的旧 15m 桶回退读取，且严格不跨过周期起点） */
function sumLegacyQuarterBucketsVec(acct, rangeStartMs, rangeEndMs) {
  const acc = zeroVec6();
  const qBuckets = acct?.quarterBuckets;
  if (!qBuckets || typeof qBuckets !== 'object') return acc;

  const mBuckets = acct?.minuteBuckets && typeof acct.minuteBuckets === 'object' ? acct.minuteBuckets : null;
  const coveredQuarterEpochs = new Set();
  if (mBuckets) {
    for (const mk of Object.keys(mBuckets)) {
      const mStartMs = Number(mk) * MINUTE_MS;
      if (Number.isFinite(mStartMs)) {
        coveredQuarterEpochs.add(Math.floor(mStartMs / QUARTER_HOUR_MS));
      }
    }
  }

  for (const [qk, arr] of Object.entries(qBuckets)) {
    if (!Array.isArray(arr)) continue;
    const qEpoch = Number(qk);
    if (coveredQuarterEpochs.has(qEpoch)) continue;
    const qStartMs = qEpoch * QUARTER_HOUR_MS;
    if (qStartMs < rangeStartMs || qStartMs > rangeEndMs) continue;
    addVec6InPlace(acc, arr);
  }
  return acc;
}

function isValidOfficialResetMs(resetMs, durationMs, nowMs) {
  const maxAheadMs = durationMs + 2 * 3600000;
  return (
    Number.isFinite(resetMs) &&
    resetMs > nowMs - 15 * 60000 &&
    resetMs <= nowMs + maxAheadMs
  );
}

/**
 * 同步官方单个配额窗口（5h / 周）的重置周期锚点与剩余比例：
 * - 适配谷歌最新固定倒计时周周期（不用也在倒计时，周期区间固定为 [resetMs - durationMs, resetMs]）；
 * - 精准识别「中途重置额度但倒计时未重置」（同一 resetMs 下剩余百分比显著回升），记录 refilledAt 并同步维护重置后增量。
 */
function reconcileAccountCycleSlot(acct, slotKey, bucket, durationMs, nowMs) {
  if (!acct || !bucket) return false;
  const resetMs = bucket.resetTime ? fastParseIsoMs(bucket.resetTime) : NaN;
  if (!isValidOfficialResetMs(resetMs, durationMs, nowMs)) return false;

  const remPctRaw = Number(bucket.remainingPercent);
  const remPct = Number.isFinite(remPctRaw)
    ? Math.max(0, Math.min(100, remPctRaw))
    : Number.isFinite(Number(bucket.remainingFraction))
      ? Math.max(0, Math.min(100, Number(bucket.remainingFraction) * 100))
      : null;

  const cycleStartMs = resetMs - durationMs;
  const prev = normalizeCycleRecord(acct.cycles?.[slotKey]);
  const isSameCycle = Boolean(prev && Math.abs(prev.resetMs - resetMs) <= CYCLE_RESET_TOLERANCE_MS);

  if (isSameCycle) {
    let changed = false;
    const prevRem = prev.lastRemainingPct;
    // 同一倒计时周期内，剩余额度跳升 >= 5% 或由 <= 95% 回到 >= 99.5%：判定为「中途重置额度但不重置倒计时」
    const detectedMidCycleRefill =
      remPct !== null &&
      prevRem !== null &&
      (remPct - prevRem >= 5.0 || (prevRem <= 95.0 && remPct >= 99.5));

    if (detectedMidCycleRefill) {
      prev.preRefillMinRemainingPct =
        prev.minRemainingPct !== null ? prev.minRemainingPct : prevRem;
      prev.refilledAt = nowMs;
      prev.refillCount = (prev.refillCount || 0) + 1;
      prev.minRemainingPct = remPct;
      prev.postRefillLiveTotals = zeroVec6();
      changed = true;
    } else if (remPct !== null) {
      const nextMin = prev.minRemainingPct !== null ? Math.min(prev.minRemainingPct, remPct) : remPct;
      if (nextMin !== prev.minRemainingPct || remPct !== prev.lastRemainingPct) {
        prev.minRemainingPct = nextMin;
        changed = true;
      }
    }

    if (remPct !== null && prev.lastRemainingPct !== remPct) {
      prev.lastRemainingPct = remPct;
      changed = true;
    }
    if (Math.abs(prev.resetMs - resetMs) >= 1000) {
      prev.resetMs = resetMs;
      prev.cycleStartMs = cycleStartMs;
      changed = true;
    }
    prev.lastObservedAt = Math.max(prev.lastObservedAt || 0, nowMs);
    acct.cycles[slotKey] = prev;
    return changed;
  }

  // 进入新的官方重置周期：从高精度分钟桶回填本周期已记录的实时消耗（毫秒/分钟级对齐）
  const seedFromMin = sumAccountMinuteBucketsVec(acct, cycleStartMs, nowMs, false);
  const seedFromLegacy = sumLegacyQuarterBucketsVec(acct, cycleStartMs, nowMs);
  const exactSeed = zeroVec6();
  addVec6InPlace(exactSeed, seedFromMin);
  addVec6InPlace(exactSeed, seedFromLegacy);

  acct.cycles[slotKey] = {
    cycleStartMs,
    resetMs,
    firstObservedAt: nowMs,
    lastObservedAt: nowMs,
    lastRemainingPct: remPct,
    minRemainingPct: remPct,
    refilledAt: 0,
    refillCount: 0,
    preRefillMinRemainingPct: null,
    exactLiveTotals: exactSeed,
    postRefillLiveTotals: zeroVec6()
  };
  return true;
}

/**
 * 观测最新官方配额视图模型，维护当前账号 5h / 周重置周期状态与中途重置检测
 */
function observeQuotaSnapshot(quotaVm, nowMs = Date.now()) {
  if (!quotaVm || !quotaVm.loaded) return false;
  const store = loadAccountUsageStore();
  const acctId = store.activeAccountId;
  if (!acctId || acctId === '__local_default__') return false;
  const acct = store.accounts[acctId];
  if (!acct) return false;
  normalizeLoadedAccountRecord(acct, acctId);

  const changed5h = reconcileAccountCycleSlot(acct, 'w5h', quotaVm.bucket5h, FIVE_HOURS_MS, nowMs);
  const changedWeek = reconcileAccountCycleSlot(
    acct,
    'week',
    quotaVm.bucketWeekly,
    SEVEN_DAYS_MS,
    nowMs
  );
  recordAccountTimelineActivity(store, acctId, nowMs);
  acct.lastSeenAt = Math.max(acct.lastSeenAt || 0, nowMs);

  if (changed5h || changedWeek) {
    bumpRevision();
    scheduleSaveAccountUsageStore();
  }
  return changed5h || changedWeek;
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
 * 实时记录当前登录账号的精确 Token 消耗（1 分钟高精度桶 + 兼容 15 分钟桶）：
 * - 推荐使用 { isSnapshot: true, ... } 传入会话累计快照，通过跨窗口单调高水位彻底杜绝多开重复累加；
 * - 换号续聊同一会话时保留全局单调水位，绝不把旧账号的历史消费重复记给新账号；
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
  const minuteKey = String(Math.floor(nowMs / MINUTE_MS));

  let item;
  if (payload.isSnapshot && cascadeId) {
    const snap = toVec6(payload);
    if (snap[0] <= 0 && snap[1] + snap[2] + snap[3] + snap[4] <= 0) return;
    item = {
      kind: 'snapshot',
      acctId,
      quarterKey,
      minuteKey,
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
      minuteKey,
      cascadeId: cascadeId || '',
      nowMs,
      accountMeta,
      delta
    };
  }

  applyItemToStore(store, item);
  pendingDeltaQueue.push(item);
  bumpRevision();
  scheduleSaveAccountUsageStore();
}

/** 判断一个未归因 15 分钟桶是否严格落在当前账号已记录的在线时间线内且不与其他账号重叠 */
function isBucketInAccountTimeline(timeline, acctId, bStartMs, bEndMs, convCreatedMs = 0) {
  if (!Array.isArray(timeline) || timeline.length === 0 || !acctId || acctId === '__local_default__') {
    return false;
  }
  const effStart = convCreatedMs > bStartMs && convCreatedMs < bEndMs ? convCreatedMs : bStartMs;
  const effEnd = Math.max(effStart, bEndMs);

  let matchedMine = false;
  for (let i = 0; i < timeline.length; i++) {
    const [segAcct, segStart, segEnd] = timeline[i];
    if (segAcct === acctId) {
      if (
        effEnd >= segStart - TIMELINE_BOUNDARY_TOLERANCE_MS &&
        effStart <= segEnd + TIMELINE_BOUNDARY_TOLERANCE_MS &&
        effStart >= segStart - TIMELINE_BOUNDARY_TOLERANCE_MS
      ) {
        matchedMine = true;
      }
    } else {
      // 若与任何其他账号的在线时间段存在重叠，则拒绝归因给当前账号
      if (effEnd > segStart - 60000 && effStart < segEnd + 60000) {
        return false;
      }
    }
  }
  return matchedMine;
}

/** 检查某时间桶是否与除当前账号外的其他账号在线时段重叠 */
function overlapsOtherAccountTimeline(timeline, acctId, bStartMs, bEndMs) {
  if (!Array.isArray(timeline) || timeline.length === 0) return false;
  for (let i = 0; i < timeline.length; i++) {
    const [segAcct, segStart, segEnd] = timeline[i];
    if (segAcct === acctId) continue;
    if (bEndMs > segStart && bStartMs < segEnd) {
      return true;
    }
  }
  return false;
}

/**
 * 精准补采后台子代理或明确归属当前账号且未被实时分钟账本覆盖的本周期消耗：
 * - 绝不因单账号就放行未归因历史 .db（彻底根治换号/首次识别后混入他人 1B+ Token 的串账问题）；
 * - 严禁将跨越重置起点的上周期 15 分钟桶整桶混入新周期；
 * - 已由实时分钟账本持续追踪的前台会话不再重复叠加。
 */
function collectAttributedIndexedSupplement(acct, store, startMs, endMs) {
  const supplement = zeroVec6();
  let excludedUnattributedTokens = 0;
  if (!acct?.id || acct.id === '__local_default__') {
    return { supplement, excludedUnattributedTokens };
  }

  const indexCache = loadGlobalIndexCache();
  const liveOverrides = getLiveVisibleConvOverrides(indexCache);
  const convEntries = Object.entries(indexCache.convs || {});
  for (const [liveCid, liveEntry] of liveOverrides.entries()) {
    if (!indexCache.convs?.[liveCid]) {
      convEntries.push([liveCid, liveEntry]);
    }
  }

  const convAccountMap = store.convAccountMap || {};
  const mixedConvIds = store.mixedConvIds || {};
  const watermarks = store.convWatermarks || {};
  const timeline = store.accountTimeline || [];

  for (let i = 0; i < convEntries.length; i++) {
    const [cid, rawConv] = convEntries[i];
    const conv = liveOverrides.has(cid) ? liveOverrides.get(cid) : rawConv;
    if (!conv || !Array.isArray(conv.b) || conv.b.length === 0) continue;

    // 跨账号续聊过的会话已由各账号独立分钟账本拆分记账，严禁整会话从磁盘补盲
    if (mixedConvIds[cid]) continue;

    const mappedAcct = convAccountMap[cid] || '';
    const convAcct = conv.acct || '';
    if ((convAcct && convAcct !== acct.id) || (mappedAcct && mappedAcct !== acct.id)) {
      continue;
    }

    const isExplicitMine = convAcct === acct.id || mappedAcct === acct.id;
    const wm = watermarks[cid];
    const wmRecordedAt = Number(wm?.acctIds?.[acct.id] || (wm?.acctId === acct.id ? wm?.firstRecordedAt : 0) || 0);
    const convCreatedMs = Number(conv.c || 0) || 0;

    // 该会话自创建/周期起始便已全程纳入当前账号实时高精度账本，跳过磁盘补盲以防重复累加
    if (wmRecordedAt > 0 && wmRecordedAt <= Math.max(startMs, convCreatedMs) + 60000) {
      continue;
    }

    for (let bi = 0; bi < conv.b.length; bi++) {
      const b = conv.b[bi];
      const bStartMs = b[0] * QUARTER_HOUR_MS;
      const bEndMs = bStartMs + QUARTER_HOUR_MS;
      if (bEndMs <= startMs || bStartMs >= endMs) continue;

      // 跨越重置起点的左边界 15 分钟桶：仅当会话明确创建于重置起点之后（如新周期刚跑起的子代理）才计入
      if (bStartMs < startMs && convCreatedMs < startMs) {
        continue;
      }

      // 若该会话后续已被 live 实时接管，仅补盲接管前的历史桶，避免重叠双算
      if (wmRecordedAt > 0 && bEndMs > wmRecordedAt) {
        continue;
      }

      const bVec = [
        b[4] || 0,
        b[5] || 0,
        b[6] || 0,
        b[7] || 0,
        b[8] || 0,
        b[9] || 0
      ];
      const bTokens = bVec[1] + bVec[2] + bVec[3] + bVec[4];
      if (bTokens <= 0 && bVec[0] <= 0) continue;

      if (isExplicitMine) {
        if (!overlapsOtherAccountTimeline(timeline, acct.id, bStartMs, bEndMs)) {
          addVec6InPlace(supplement, bVec);
        }
      } else if (isBucketInAccountTimeline(timeline, acct.id, bStartMs, bEndMs, convCreatedMs)) {
        addVec6InPlace(supplement, bVec);
      } else if (bTokens > 0) {
        excludedUnattributedTokens += bTokens;
      }
    }
  }

  return { supplement, excludedUnattributedTokens };
}

function getAccountEarliestTrackedMs(acct, store) {
  let earliest = Infinity;
  if (acct?.firstSeenAt > 0) earliest = Math.min(earliest, acct.firstSeenAt);
  if (acct?.minuteBuckets && typeof acct.minuteBuckets === 'object') {
    for (const mk of Object.keys(acct.minuteBuckets)) {
      const ms = Number(mk) * MINUTE_MS;
      if (Number.isFinite(ms) && ms > 0 && ms < earliest) earliest = ms;
    }
  }
  if (acct?.quarterBuckets && typeof acct.quarterBuckets === 'object') {
    for (const qk of Object.keys(acct.quarterBuckets)) {
      const ms = Number(qk) * QUARTER_HOUR_MS;
      if (Number.isFinite(ms) && ms > 0 && ms < earliest) earliest = ms;
    }
  }
  const tl = store?.accountTimeline || [];
  if (acct?.id) {
    for (let i = 0; i < tl.length; i++) {
      if (tl[i][0] === acct.id && tl[i][1] > 0 && tl[i][1] < earliest) {
        earliest = tl[i][1];
      }
    }
  }
  return Number.isFinite(earliest) ? earliest : 0;
}

function deriveCycleWindow(bucket, savedCycle, durationMs, nowMs) {
  const officialResetMs = bucket?.resetTime ? fastParseIsoMs(bucket.resetTime) : NaN;
  const normalizedSaved = normalizeCycleRecord(savedCycle);

  if (isValidOfficialResetMs(officialResetMs, durationMs, nowMs)) {
    const matchedSaved =
      normalizedSaved && Math.abs(normalizedSaved.resetMs - officialResetMs) <= CYCLE_RESET_TOLERANCE_MS
        ? normalizedSaved
        : null;
    return {
      startMs: officialResetMs - durationMs,
      endMs: nowMs,
      cycleEndMs: officialResetMs,
      fromOfficialWindow: true,
      savedCycle: matchedSaved
    };
  }

  // 官方当前未返回有效 resetTime，但本账号已持久化了尚未过期的周期锚点时，继续沿用该准确周期边界
  if (normalizedSaved && isValidOfficialResetMs(normalizedSaved.resetMs, durationMs, nowMs)) {
    return {
      startMs: normalizedSaved.cycleStartMs,
      endMs: nowMs,
      cycleEndMs: normalizedSaved.resetMs,
      fromOfficialWindow: true,
      savedCycle: normalizedSaved
    };
  }

  return {
    startMs: nowMs - durationMs,
    endMs: nowMs,
    cycleEndMs: nowMs,
    fromOfficialWindow: false,
    savedCycle: null
  };
}

function resolveSingleCycleStats(acct, store, range, nowMs) {
  const savedCycle = range.savedCycle;
  const minAllVec = sumAccountMinuteBucketsVec(acct, range.startMs, range.endMs, false);
  const minStrictVec = sumAccountMinuteBucketsVec(acct, range.startMs, range.endMs, true);
  const legacyVec = sumLegacyQuarterBucketsVec(acct, range.startMs, range.endMs);

  let liveVec;
  if (savedCycle && Array.isArray(savedCycle.exactLiveTotals)) {
    // 毫秒级周期累计优先（精确隔离重置秒边界），同时兜底兼容直接写入分钟桶的历史数据
    liveVec = maxVec6(savedCycle.exactLiveTotals, minStrictVec);
    addVec6InPlace(liveVec, legacyVec);
  } else {
    liveVec = zeroVec6();
    addVec6InPlace(liveVec, minAllVec);
    addVec6InPlace(liveVec, legacyVec);
  }

  const { supplement, excludedUnattributedTokens } = collectAttributedIndexedSupplement(
    acct,
    store,
    range.startMs,
    range.endMs
  );

  const totalVec = zeroVec6();
  addVec6InPlace(totalVec, liveVec);
  addVec6InPlace(totalVec, supplement);

  const stats = vec6ToStats(totalVec);

  // 若本周期内检测到「中途重置额度但倒计时不变」，额外精准统计重置后的增量段
  let postRefill = null;
  if (savedCycle && savedCycle.refilledAt > range.startMs && savedCycle.refilledAt <= nowMs) {
    const postMinStrict = sumAccountMinuteBucketsVec(acct, savedCycle.refilledAt, nowMs, true);
    const postLiveVec = maxVec6(savedCycle.postRefillLiveTotals, postMinStrict);
    const { supplement: postSupp } = collectAttributedIndexedSupplement(
      acct,
      store,
      savedCycle.refilledAt,
      nowMs
    );
    const postCombined = zeroVec6();
    addVec6InPlace(postCombined, postLiveVec);
    addVec6InPlace(postCombined, postSupp);
    postRefill = {
      ...vec6ToStats(postCombined),
      refilledAt: savedCycle.refilledAt,
      refillCount: savedCycle.refillCount || 1,
      preRefillMinRemainingPct: savedCycle.preRefillMinRemainingPct
    };
  }

  const earliestTrackedMs = getAccountEarliestTrackedMs(acct, store);
  const trackingPartial = Boolean(
    range.fromOfficialWindow &&
      earliestTrackedMs > 0 &&
      earliestTrackedMs > range.startMs + 5 * 60000
  );

  return {
    ...stats,
    cycleStartMs: range.startMs,
    cycleEndMs: range.cycleEndMs,
    fromOfficialWindow: range.fromOfficialWindow,
    trackingPartial,
    trackingSinceMs: trackingPartial ? earliestTrackedMs : range.startMs,
    excludedUnattributedTokens,
    refilledAt: postRefill ? postRefill.refilledAt : 0,
    refillCount: savedCycle?.refillCount || 0,
    postRefill
  };
}

/**
 * 统计【当前登录账号】在真实官方 5h 与本周 (7 天) 重置周期内的精确 Token 消耗与缓存命中率
 * - 严格按账号隔离（即使仅登录过 1 个账号也绝不混入未归因历史会话）；
 * - 精准锚定官方重置周期起止边界，并在同一倒计时内发生中途额度重置时同步追踪重置后消耗。
 */
function resolveCurrentAccountWindowUsage(quotaVm = null, options = {}) {
  const nowMs = options.nowMs || Date.now();
  const store = loadAccountUsageStore();
  const acct = getActiveAccountRecord();
  const knownAccountsCount = getKnownRealAccountIds(store).length;
  const isMultiAccount = knownAccountsCount > 1;

  const range5h = deriveCycleWindow(quotaVm?.bucket5h, acct?.cycles?.w5h, FIVE_HOURS_MS, nowMs);
  const rangeWeek = deriveCycleWindow(
    quotaVm?.bucketWeekly,
    acct?.cycles?.week,
    SEVEN_DAYS_MS,
    nowMs
  );

  const stats5h = resolveSingleCycleStats(acct, store, range5h, nowMs);
  const statsWeek = resolveSingleCycleStats(acct, store, rangeWeek, nowMs);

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
      label: range5h.fromOfficialWindow ? '5h 重置周期' : '近 5 小时'
    },
    windowWeek: {
      ...statsWeek,
      label: rangeWeek.fromOfficialWindow ? '周重置周期' : '近 7 天'
    }
  };
}

module.exports = {
  STORE_VERSION,
  MINUTE_MS,
  FIVE_HOURS_MS,
  SEVEN_DAYS_MS,
  CYCLE_RESET_TOLERANCE_MS,
  getAccountUsageRevision,
  formatCompactAccountLabel,
  loadAccountUsageStore,
  reloadAccountUsageStoreFromStorage,
  flushAccountUsageStoreNow,
  flushPendingAccountUsageStore,
  clearAccountUsageStore,
  disposeAccountUsageTimers,
  extractAccountInfoFromResponses,
  observeCurrentAccount,
  observeQuotaSnapshot,
  getActiveAccountRecord,
  listKnownAccounts,
  recordLiveAccountTokenDelta,
  resolveCurrentAccountWindowUsage
};
