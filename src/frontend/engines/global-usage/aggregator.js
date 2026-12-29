'use strict';

const { QUARTER_HOUR_MS } = require('../../core/constants');
const { appState } = require('../../core/state');
const { fastParseIsoMs, formatDateYmd, calcPercentile } = require('../../core/formatters');
const { loadGlobalIndexCache } = require('./cache-store');
const {
  buildQuarterBucketsFromData,
  resolveNearestStepTimestamp
} = require('./indexer');

const UNATTRIBUTED_ACCOUNT_ID = '__unattributed__';
const bucketRangeCache = new WeakMap();
const bucketDayKeyCache = new Map();
const MAX_BUCKET_DAY_KEY_CACHE = 8000;

function getCachedBucketDayKey(bucketEpoch) {
  let key = bucketDayKeyCache.get(bucketEpoch);
  if (key !== undefined) return key;
  key = formatDateYmd(bucketEpoch * QUARTER_HOUR_MS + QUARTER_HOUR_MS / 2);
  if (bucketDayKeyCache.size >= MAX_BUCKET_DAY_KEY_CACHE) {
    bucketDayKeyCache.clear();
  }
  bucketDayKeyCache.set(bucketEpoch, key);
  return key;
}

function getConvBucketEpochRange(buckets) {
  const cached = bucketRangeCache.get(buckets);
  if (cached && cached.len === buckets.length) {
    return cached;
  }
  let minEpoch = Infinity;
  let maxEpoch = -Infinity;
  for (let i = 0; i < buckets.length; i++) {
    const ep = buckets[i][0];
    if (ep < minEpoch) minEpoch = ep;
    if (ep > maxEpoch) maxEpoch = ep;
  }
  const range = { len: buckets.length, minEpoch, maxEpoch };
  bucketRangeCache.set(buckets, range);
  return range;
}

function clampPercent(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

/**
 * 若当前已打开的活跃/分屏/子代理会话在内存中有比持久化索引更新的实时步骤数据，
 * 直接在内存中零延迟构造 15 分钟桶快照（同步补采独立 modelUsage，且缺时间戳步骤就近插值）
 */
function buildLiveOverrideEntry(cid, liveCache, persisted) {
  const steps = liveCache.steps || [];
  const gmList = liveCache.generatorMetadata || [];
  const overrideSig = [
    liveCache.lastDataSig || '',
    liveCache.lastFetchAt || 0,
    steps.length,
    gmList.length,
    appState.activeAccountId || '',
    persisted?.syncedAt || 0,
    persisted?.t || '',
    persisted?.w || '',
    persisted?.acct || ''
  ].join('|');
  const cachedOverride = liveCache._hsLiveOverrideCache;
  if (cachedOverride && cachedOverride.sig === overrideSig && cachedOverride.entry) {
    return cachedOverride.entry;
  }

  const stepTsMap = new Map();
  const sortedStepIndices = [];
  let minTs = Infinity;
  let maxTs = 0;
  for (let i = 0; i < steps.length; i++) {
    const m = steps[i]?.metadata;
    const iso = m?.completedAt || m?.finishedGeneratingAt || m?.createdAt;
    if (iso) {
      const ts = fastParseIsoMs(iso);
      if (Number.isFinite(ts) && ts > 0) {
        stepTsMap.set(i, ts);
        sortedStepIndices.push(i);
        if (ts < minTs) minTs = ts;
        if (ts > maxTs) maxTs = ts;
      }
    }
  }
  if (maxTs <= 0) maxTs = persisted?.m || Date.now();
  if (!Number.isFinite(minTs)) minTs = persisted?.c || maxTs;

  const buckets = buildQuarterBucketsFromData(
    gmList,
    (stepIdx) => resolveNearestStepTimestamp(stepTsMap, sortedStepIndices, stepIdx, maxTs),
    { steps }
  );

  const cachedMeta = appState.conversationMetaCache.get(cid);
  const activePane = (appState.activePanes || []).find((p) => p.cascadeId === cid);
  const docTitle =
    cid === appState.activeCascadeId && typeof document !== 'undefined'
      ? document.title?.split(' - ')?.[0] || ''
      : '';
  const isRecentlyModified = Date.now() - maxTs < 10 * 60 * 1000;

  const entry = {
    m: maxTs,
    s: persisted?.s || 0,
    c: persisted?.c || minTs,
    t: persisted?.t || cachedMeta?.title || activePane?.title || docTitle || `当前会话 (${cid.slice(0, 8)})`,
    w: persisted?.w || cachedMeta?.workspaceName || '当前工作区',
    sub: cachedMeta ? (cachedMeta.isSubagent ? 1 : 0) : persisted?.sub || (activePane?.isSubagent ? 1 : 0),
    acct: isRecentlyModified && appState.activeAccountId ? appState.activeAccountId : persisted?.acct || '',
    syncedAt: liveCache.lastFetchAt || Date.now(),
    b: buckets
  };
  liveCache._hsLiveOverrideCache = { sig: overrideSig, entry };
  return entry;
}

function getLiveVisibleConvOverrides(existingIndexCache = null) {
  const overrides = new Map();
  const indexCache = existingIndexCache || loadGlobalIndexCache();

  const candidateIds = new Set(appState.visibleCascadeIds);
  if (appState.activeCascadeId) candidateIds.add(appState.activeCascadeId);
  for (const [cid, cacheEntry] of appState.sessionCaches.entries()) {
    if (!cacheEntry?.evictedRaw && cacheEntry?.generatorMetadata?.length > 0) {
      candidateIds.add(cid);
    }
  }

  for (const cid of candidateIds) {
    if (!cid) continue;
    const liveCache = appState.sessionCaches.get(cid);
    if (
      !liveCache ||
      liveCache.evictedRaw ||
      !Array.isArray(liveCache.generatorMetadata) ||
      liveCache.generatorMetadata.length === 0
    ) {
      continue;
    }
    const persisted = indexCache.convs?.[cid];
    if (persisted && persisted.syncedAt >= (liveCache.lastFetchAt || 0)) {
      continue;
    }
    overrides.set(cid, buildLiveOverrideEntry(cid, liveCache, persisted));
  }

  return overrides;
}

function getLiveActiveConvOverride() {
  const overrides = getLiveVisibleConvOverrides();
  const cid = appState.activeCascadeId;
  if (cid && overrides.has(cid)) {
    return { id: cid, entry: overrides.get(cid) };
  }
  const first = overrides.entries().next();
  return first.done ? null : { id: first.value[0], entry: first.value[1] };
}

/**
 * 聚合指定起止毫秒时间戳区间内的全量统计指标（15 分钟半开区间边界、支持账号与工作区过滤及上期环比）
 */
function aggregateGlobalStatsForRange(rangeStartMs, rangeEndMs, filterOpts = {}) {
  const cache = filterOpts?._indexCache || loadGlobalIndexCache();
  const liveOverrides =
    filterOpts?._liveOverrides instanceof Map
      ? filterOpts._liveOverrides
      : getLiveVisibleConvOverrides(cache);
  const accountFilterId = filterOpts?.accountFilterId || '';
  const accountActiveSinceMs = Number(filterOpts?.accountActiveSinceMs || 0);
  const strictAccountAttribution = Boolean(filterOpts?.strictAccountAttribution);
  const workspaceFilter = filterOpts?.workspaceFilter || '';
  const convAccountMap = filterOpts?.convAccountMap || null;

  let totalUncachedInput = 0;
  let totalCacheRead = 0;
  let totalCacheCreation = 0;
  let totalOutput = 0;
  let totalThinkingOutput = 0;
  let totalCalls = 0;
  let totalFailedCalls = 0;
  let totalTtftSumMs = 0;
  let totalTtftCount = 0;
  let totalStreamDurMs = 0;
  let totalStreamOutTok = 0;
  let totalModelDurMs = 0;
  const allTtftSamples = [];

  const modelMap = new Map();
  const dayMap = new Map();
  const hourMap = new Map();
  const workspaceMap = new Map();
  const accountInRangeMap = new Map();
  let unattributedConvCount = 0;
  let unattributedTokens = 0;
  const convStatsList = [];
  const activeConvSet = new Set();

  let mainConvCount = 0;
  let subConvCount = 0;
  let mainTokens = 0;
  let subTokens = 0;
  let mainCalls = 0;
  let subCalls = 0;

  const convEntries = Object.entries(cache.convs || {});
  for (const [liveCid, liveEntry] of liveOverrides.entries()) {
    if (!cache.convs?.[liveCid]) {
      convEntries.push([liveCid, liveEntry]);
    }
  }

  // 预计算半开区间 [rangeStartMs, rangeEndMs) 对应的整数 15m 桶范围，O(1) 剪枝区间外历史会话
  const minReqEpoch = Math.floor(rangeStartMs / QUARTER_HOUR_MS);
  const maxReqEpoch = Math.floor((rangeEndMs - 1) / QUARTER_HOUR_MS);
  const hasValidEpochRange = rangeEndMs > rangeStartMs;

  for (const [cid, rawConv] of convEntries) {
    const conv = liveOverrides.has(cid) ? liveOverrides.get(cid) : rawConv;
    if (!hasValidEpochRange || !conv || !Array.isArray(conv.b) || conv.b.length === 0) continue;

    const convRange = getConvBucketEpochRange(conv.b);
    if (convRange.maxEpoch < minReqEpoch || convRange.minEpoch > maxReqEpoch) continue;

    const convAcct = conv.acct || (convAccountMap ? convAccountMap[cid] || '' : '');
    const wsName = conv.w || '未绑定工作区';

    let convIn = 0;
    let convCacheRead = 0;
    let convCacheCreate = 0;
    let convOut = 0;
    let convThinkingOut = 0;
    let convCalls = 0;
    let convFailed = 0;
    const matchedBuckets = [];

    for (let bi = 0; bi < conv.b.length; bi++) {
      const b = conv.b[bi];
      const bucketEpoch = b[0];
      if (bucketEpoch < minReqEpoch || bucketEpoch > maxReqEpoch) continue;
      matchedBuckets.push(b);
      convIn += b[5] || 0;
      convCacheRead += b[6] || 0;
      convCacheCreate += b[7] || 0;
      convOut += b[8] || 0;
      convThinkingOut += b[9] || 0;
      convCalls += b[4] || 0;
      convFailed += b[16] || 0;
    }

    if (matchedBuckets.length === 0) continue;
    const convTotalTok = convIn + convCacheRead + convCacheCreate + convOut;
    if (convTotalTok <= 0 && convCalls <= 0 && convFailed <= 0) continue;

    // 统计时段内出现过的账号及未归因会话（在应用账号过滤前）
    if (convAcct && convTotalTok > 0) {
      accountInRangeMap.set(convAcct, (accountInRangeMap.get(convAcct) || 0) + convTotalTok);
    } else if (!convAcct && convTotalTok > 0) {
      unattributedConvCount += 1;
      unattributedTokens += convTotalTok;
    }

    if (accountFilterId) {
      if (accountFilterId === UNATTRIBUTED_ACCOUNT_ID) {
        // 显式查看「未归因历史/后台会话」分组：仅保留无账号归属的会话
        if (convAcct) continue;
      } else {
        if (convAcct && convAcct !== accountFilterId) continue;
        if (!convAcct) {
          // 严格归因模式或未提供账号生效时间窗时，严禁让未归因历史/后台会话污染指定账号视图
          if (strictAccountAttribution || accountActiveSinceMs <= 0) continue;
          if ((conv.m || 0) < accountActiveSinceMs) continue;
        }
      }
    }

    // 工作区排行在应用账号过滤后、工作区下钻过滤前汇总，方便在看板中直接切换工作区
    let wsEntry = workspaceMap.get(wsName);
    if (!wsEntry) {
      wsEntry = {
        workspaceName: wsName,
        totalTokens: 0,
        calls: 0,
        convCount: 0,
        cacheReadTokens: 0,
        totalInputTokens: 0
      };
      workspaceMap.set(wsName, wsEntry);
    }
    wsEntry.totalTokens += convTotalTok;
    wsEntry.calls += convCalls;
    wsEntry.convCount += 1;
    wsEntry.cacheReadTokens += convCacheRead;
    wsEntry.totalInputTokens += convIn + convCacheRead + convCacheCreate;

    if (workspaceFilter && wsName !== workspaceFilter) continue;

    for (let bi = 0; bi < matchedBuckets.length; bi++) {
      const b = matchedBuckets[bi];
      const bucketEpoch = b[0];
      const bStartMs = bucketEpoch * QUARTER_HOUR_MS;
      const hourEpoch = Math.floor(bStartMs / 3600000);
      const exactModel = b[1] || 'gemini';
      const thinkingLevel = b[2] || '';
      const provider = b[3] || 'google-gemini';
      const calls = b[4] || 0;
      const inTok = b[5] || 0;
      const cacheReadTok = b[6] || 0;
      const cacheCreateTok = b[7] || 0;
      const outTok = b[8] || 0;
      const thinkTok = b[9] || 0;
      const ttftSumMs = b[10] || 0;
      const ttftCount = b[11] || 0;
      const streamDurMs = b[12] || 0;
      const streamOutTok = b[13] || 0;
      const modelDurMs = b[14] || 0;
      const samples = Array.isArray(b[15]) ? b[15] : [];
      const failedCalls = b[16] || 0;

      const bucketIn = inTok + cacheReadTok + cacheCreateTok;
      const bucketTokens = bucketIn + outTok;

      totalUncachedInput += inTok;
      totalCacheRead += cacheReadTok;
      totalCacheCreation += cacheCreateTok;
      totalOutput += outTok;
      totalThinkingOutput += thinkTok;
      totalCalls += calls;
      totalFailedCalls += failedCalls;
      totalTtftSumMs += ttftSumMs;
      totalTtftCount += ttftCount;
      totalStreamDurMs += streamDurMs;
      totalStreamOutTok += streamOutTok;
      totalModelDurMs += modelDurMs;
      for (let si = 0; si < samples.length; si++) {
        allTtftSamples.push(samples[si]);
      }

      const thinkingKey = (thinkingLevel || 'default').toLowerCase();
      const mKey = `${provider}::${exactModel}::${thinkingKey}`;
      let mEntry = modelMap.get(mKey);
      if (!mEntry) {
        mEntry = {
          key: mKey,
          exactModel,
          thinkingLevel,
          provider,
          calls: 0,
          failedCalls: 0,
          uncachedInputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          totalTokens: 0,
          ttftSumMs: 0,
          ttftCount: 0,
          streamDurMs: 0,
          streamOutTok: 0,
          modelDurMs: 0,
          sharePercent: 0,
          cacheHitRate: 0,
          avgTtftSec: 0,
          avgTps: 0,
          tpsIsEndToEnd: false,
          avgReqDurSec: 0
        };
        modelMap.set(mKey, mEntry);
      }
      mEntry.calls += calls;
      mEntry.failedCalls += failedCalls;
      mEntry.uncachedInputTokens += inTok;
      mEntry.cacheReadTokens += cacheReadTok;
      mEntry.cacheCreationTokens += cacheCreateTok;
      mEntry.outputTokens += outTok;
      mEntry.thinkingTokens += thinkTok;
      mEntry.totalTokens += bucketTokens;
      mEntry.ttftSumMs += ttftSumMs;
      mEntry.ttftCount += ttftCount;
      mEntry.streamDurMs += streamDurMs;
      mEntry.streamOutTok += streamOutTok;
      mEntry.modelDurMs += modelDurMs;

      const dayKey = getCachedBucketDayKey(bucketEpoch);
      let dEntry = dayMap.get(dayKey);
      if (!dEntry) {
        dEntry = {
          dayKey,
          totalTokens: 0,
          uncachedInputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          thinkingOutputTokens: 0,
          calls: 0,
          convIds: new Set(),
          modelTokens: new Map()
        };
        dayMap.set(dayKey, dEntry);
      }
      dEntry.totalTokens += bucketTokens;
      dEntry.uncachedInputTokens += inTok;
      dEntry.cacheReadTokens += cacheReadTok;
      dEntry.cacheCreationTokens += cacheCreateTok;
      dEntry.outputTokens += outTok;
      dEntry.thinkingOutputTokens += thinkTok;
      dEntry.calls += calls;
      dEntry.convIds.add(cid);
      if (bucketTokens > 0) {
        dEntry.modelTokens.set(exactModel, (dEntry.modelTokens.get(exactModel) || 0) + bucketTokens);
      }

      let hEntry = hourMap.get(hourEpoch);
      if (!hEntry) {
        hEntry = {
          hourEpoch,
          totalTokens: 0,
          totalInputTokens: 0,
          uncachedInputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          thinkingOutputTokens: 0,
          activeTokens: 0,
          calls: 0,
          convIds: new Set()
        };
        hourMap.set(hourEpoch, hEntry);
      }
      hEntry.totalTokens += bucketTokens;
      hEntry.totalInputTokens += bucketIn;
      hEntry.uncachedInputTokens += inTok;
      hEntry.cacheReadTokens += cacheReadTok;
      hEntry.cacheCreationTokens += cacheCreateTok;
      hEntry.outputTokens += outTok;
      hEntry.thinkingOutputTokens += thinkTok;
      hEntry.activeTokens += inTok + cacheCreateTok + outTok;
      hEntry.calls += calls;
      hEntry.convIds.add(cid);
    }

    if (convTotalTok <= 0 && convCalls <= 0) continue;

    activeConvSet.add(cid);
    if (conv.sub) {
      subConvCount += 1;
      subTokens += convTotalTok;
      subCalls += convCalls;
    } else {
      mainConvCount += 1;
      mainTokens += convTotalTok;
      mainCalls += convCalls;
    }

    const convTotalIn = convIn + convCacheRead + convCacheCreate;
    convStatsList.push({
      id: cid,
      title: conv.t || `会话 ${cid.slice(0, 8)}`,
      workspaceName: wsName,
      accountId: convAcct || '',
      isSubagent: !!conv.sub,
      calls: convCalls,
      failedCalls: convFailed,
      totalTokens: convTotalTok,
      uncachedInputTokens: convIn,
      cacheReadTokens: convCacheRead,
      cacheCreationTokens: convCacheCreate,
      outputTokens: convOut,
      thinkingOutputTokens: convThinkingOut,
      cacheHitRate: convTotalIn > 0 ? clampPercent((convCacheRead / convTotalIn) * 100) : 0,
      modTimeMs: conv.m || 0
    });
  }

  const totalInput = totalUncachedInput + totalCacheRead + totalCacheCreation;
  const totalTokens = totalInput + totalOutput;
  const cacheHitRate = totalInput > 0 ? clampPercent((totalCacheRead / totalInput) * 100) : 0;
  const avgTtftSec = totalTtftCount > 0 ? totalTtftSumMs / 1000 / totalTtftCount : 0;
  allTtftSamples.sort((a, b) => a - b);
  const p50TtftSec = calcPercentile(allTtftSamples, 0.5) / 1000;
  const p90TtftSec = calcPercentile(allTtftSamples, 0.9) / 1000;
  const p95TtftSec = calcPercentile(allTtftSamples, 0.95) / 1000;

  let avgTps = 0;
  let tpsIsEndToEnd = false;
  if (totalStreamDurMs > 0 && totalStreamOutTok > 0) {
    avgTps = totalStreamOutTok / (totalStreamDurMs / 1000);
  } else if (totalModelDurMs > 0 && totalOutput > 0) {
    avgTps = totalOutput / (totalModelDurMs / 1000);
    tpsIsEndToEnd = true;
  }
  const avgReqDurSec = totalCalls > 0 ? totalModelDurMs / 1000 / totalCalls : 0;
  const totalModelDurationSec = totalModelDurMs / 1000;
  const thinkingSharePercent = totalOutput > 0 ? clampPercent((totalThinkingOutput / totalOutput) * 100) : 0;

  const modelBreakdown = [...modelMap.values()].filter((m) => m.totalTokens > 0 || m.calls > 0);
  for (const m of modelBreakdown) {
    const mIn = m.uncachedInputTokens + m.cacheReadTokens + m.cacheCreationTokens;
    m.sharePercent = totalTokens > 0 ? clampPercent((m.totalTokens / totalTokens) * 100) : 0;
    m.cacheHitRate = mIn > 0 ? clampPercent((m.cacheReadTokens / mIn) * 100) : 0;
    m.avgTtftSec = m.ttftCount > 0 ? m.ttftSumMs / 1000 / m.ttftCount : 0;
    if (m.streamDurMs > 0 && m.streamOutTok > 0) {
      m.avgTps = m.streamOutTok / (m.streamDurMs / 1000);
      m.tpsIsEndToEnd = false;
    } else if (m.modelDurMs > 0 && m.outputTokens > 0) {
      m.avgTps = m.outputTokens / (m.modelDurMs / 1000);
      m.tpsIsEndToEnd = true;
    }
    m.avgReqDurSec = m.calls > 0 ? m.modelDurMs / 1000 / m.calls : 0;
  }

  const startDate = new Date(rangeStartMs);
  startDate.setHours(0, 0, 0, 0);
  const endDate = new Date(Math.max(rangeStartMs, rangeEndMs - 1));
  endDate.setHours(0, 0, 0, 0);
  const dailySeries = [];
  const cursor = new Date(startDate);
  let safetyDays = 0;
  while (cursor <= endDate && safetyDays < 400) {
    const dayKey = formatDateYmd(cursor.getTime());
    const found = dayMap.get(dayKey);
    let topModel = '-';
    let topModelTok = 0;
    if (found) {
      for (const [mName, tok] of found.modelTokens.entries()) {
        if (tok > topModelTok) {
          topModelTok = tok;
          topModel = mName;
        }
      }
    }
    const dIn = found
      ? found.uncachedInputTokens + found.cacheReadTokens + found.cacheCreationTokens
      : 0;
    const dayStartMs = cursor.getTime();
    const nextDay = new Date(cursor);
    nextDay.setDate(nextDay.getDate() + 1);
    const dayEndMs = nextDay.getTime();
    const clippedStartMs = Math.max(rangeStartMs, dayStartMs);
    const clippedEndMs = Math.max(clippedStartMs, Math.min(rangeEndMs, dayEndMs));
    dailySeries.push({
      dayKey,
      dateObj: new Date(cursor),
      startMs: clippedStartMs,
      endMs: clippedEndMs,
      totalTokens: found ? found.totalTokens : 0,
      uncachedInputTokens: found ? found.uncachedInputTokens : 0,
      cacheReadTokens: found ? found.cacheReadTokens : 0,
      cacheCreationTokens: found ? found.cacheCreationTokens : 0,
      outputTokens: found ? found.outputTokens : 0,
      thinkingOutputTokens: found ? found.thinkingOutputTokens : 0,
      activeTokens: found
        ? found.uncachedInputTokens + found.cacheCreationTokens + found.outputTokens
        : 0,
      calls: found ? found.calls : 0,
      sessionsCount: found ? found.convIds.size : 0,
      cacheHitRate: dIn > 0 && found ? clampPercent((found.cacheReadTokens / dIn) * 100) : 0,
      topModel
    });
    cursor.setDate(cursor.getDate() + 1);
    safetyDays++;
  }

  const endHourEpoch = Math.floor(Math.max(rangeStartMs, rangeEndMs - 1) / 3600000);
  const startHourEpoch = Math.max(Math.floor(rangeStartMs / 3600000), endHourEpoch - 71);
  const hourlySeries = [];
  for (let he = startHourEpoch; he <= endHourEpoch; he++) {
    const h = hourMap.get(he);
    const d = new Date(he * 3600000);
    const hIn = h ? h.totalInputTokens : 0;
    const hourStartMs = he * 3600000;
    const hourEndMs = (he + 1) * 3600000;
    const clippedStartMs = Math.max(rangeStartMs, hourStartMs);
    const clippedEndMs = Math.max(clippedStartMs, Math.min(rangeEndMs, hourEndMs));
    hourlySeries.push({
      hourEpoch: he,
      startMs: clippedStartMs,
      endMs: clippedEndMs,
      label: `${String(d.getHours()).padStart(2, '0')}:00`,
      fullLabel: `${formatDateYmd(d.getTime())} ${String(d.getHours()).padStart(2, '0')}:00`,
      totalTokens: h ? h.totalTokens : 0,
      uncachedInputTokens: h ? h.uncachedInputTokens : 0,
      cacheReadTokens: h ? h.cacheReadTokens : 0,
      cacheCreationTokens: h ? h.cacheCreationTokens : 0,
      outputTokens: h ? h.outputTokens : 0,
      thinkingOutputTokens: h ? h.thinkingOutputTokens : 0,
      activeTokens: h ? h.activeTokens : 0,
      calls: h ? h.calls : 0,
      sessionsCount: h ? h.convIds.size : 0,
      cacheHitRate: hIn > 0 && h ? clampPercent((h.cacheReadTokens / hIn) * 100) : 0
    });
  }

  const allWsTotalTok = [...workspaceMap.values()].reduce((s, w) => s + (w.totalTokens || 0), 0);
  const topWorkspaces = [...workspaceMap.values()]
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 6)
    .map((w) => ({
      ...w,
      sharePercent: allWsTotalTok > 0 ? clampPercent((w.totalTokens / allWsTotalTok) * 100) : 0,
      cacheHitRate: w.totalInputTokens > 0 ? clampPercent((w.cacheReadTokens / w.totalInputTokens) * 100) : 0
    }));
  const conversations = convStatsList.sort((a, b) => b.totalTokens - a.totalTokens);
  const topConversations = conversations.slice(0, 8);
  const availableAccountIds = [...accountInRangeMap.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id);

  let previousPeriod = null;
  const spanMs = Math.max(0, rangeEndMs - rangeStartMs);
  if (filterOpts?.includePreviousPeriod && spanMs > 0) {
    const prev = aggregateGlobalStatsForRange(rangeStartMs - spanMs, rangeStartMs, {
      ...filterOpts,
      includePreviousPeriod: false,
      _liveOverrides: liveOverrides,
      _indexCache: cache
    });
    previousPeriod = {
      totalTokens: prev.totalTokens,
      uncachedInputTokens: prev.uncachedInputTokens,
      cacheReadTokens: prev.cacheReadTokens,
      cacheCreationTokens: prev.cacheCreationTokens,
      outputTokens: prev.outputTokens,
      totalCalls: prev.totalCalls,
      cacheHitRate: prev.cacheHitRate,
      avgTtftSec: prev.avgTtftSec,
      avgTps: prev.avgTps
    };
  }

  return {
    rangeStartMs,
    rangeEndMs,
    activeSessionsCount: activeConvSet.size,
    totalCalls,
    totalFailedCalls,
    totalTokens,
    totalInputTokens: totalInput,
    uncachedInputTokens: totalUncachedInput,
    cacheReadTokens: totalCacheRead,
    cacheCreationTokens: totalCacheCreation,
    outputTokens: totalOutput,
    thinkingOutputTokens: totalThinkingOutput,
    thinkingSharePercent,
    cacheHitRate,
    avgTtftSec,
    p50TtftSec,
    p90TtftSec,
    p95TtftSec,
    ttftCount: totalTtftCount,
    avgTps,
    tpsIsEndToEnd,
    avgReqDurSec,
    totalModelDurationSec,
    modelBreakdown,
    dailySeries,
    hourlySeries,
    roleBreakdown: {
      mainConvCount,
      subConvCount,
      mainTokens,
      subTokens,
      mainCalls,
      subCalls
    },
    topWorkspaces,
    conversations,
    topConversations,
    availableAccountIds,
    unattributedConvCount,
    unattributedTokens,
    previousPeriod
  };
}

module.exports = {
  UNATTRIBUTED_ACCOUNT_ID,
  getLiveActiveConvOverride,
  getLiveVisibleConvOverrides,
  aggregateGlobalStatsForRange
};
