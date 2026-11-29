'use strict';

const { appState } = require('../../core/state');
const { fastParseIsoMs, formatDateYmd, calcPercentile } = require('../../core/formatters');
const { loadGlobalIndexCache } = require('./cache-store');
const { buildHourlyBucketsFromGmList } = require('./indexer');

/**
 * 若当前已打开的活跃/分屏/子代理会话在内存中有比持久化索引更新的实时步骤数据，
 * 直接在内存中零延迟构造全部可见会话的最新桶快照，确保点击「用量汇总」首帧 0ms 即包含所有分屏刚刚发生的消耗！
 */
function buildLiveOverrideEntry(cid, liveCache, persisted) {
  const steps = liveCache.steps || [];
  const stepTsMap = new Map();
  let minTs = Date.now();
  let maxTs = 0;
  for (let i = 0; i < steps.length; i++) {
    const m = steps[i]?.metadata;
    const iso = m?.completedAt || m?.finishedGeneratingAt || m?.createdAt;
    if (iso) {
      const ts = fastParseIsoMs(iso);
      if (Number.isFinite(ts) && ts > 0) {
        stepTsMap.set(i, ts);
        if (ts < minTs) minTs = ts;
        if (ts > maxTs) maxTs = ts;
      }
    }
  }
  if (maxTs <= 0) maxTs = Date.now();

  const buckets = buildHourlyBucketsFromGmList(liveCache.generatorMetadata, (stepIdx) => {
    if (stepTsMap.has(stepIdx)) return stepTsMap.get(stepIdx);
    return maxTs;
  });

  const cachedMeta = appState.conversationMetaCache.get(cid);
  const activePane = (appState.activePanes || []).find((p) => p.cascadeId === cid);
  const docTitle =
    cid === appState.activeCascadeId && typeof document !== 'undefined'
      ? document.title?.split(' - ')?.[0] || ''
      : '';

  return {
    m: maxTs,
    s: persisted?.s || 0,
    c: persisted?.c || minTs,
    t: persisted?.t || cachedMeta?.title || activePane?.title || docTitle || `当前会话 (${cid.slice(0, 8)})`,
    w: persisted?.w || cachedMeta?.workspaceName || '当前工作区',
    sub: cachedMeta ? (cachedMeta.isSubagent ? 1 : 0) : persisted?.sub || (activePane?.isSubagent ? 1 : 0),
    acct: appState.activeAccountId || persisted?.acct || '',
    syncedAt: liveCache.lastFetchAt || Date.now(),
    b: buckets
  };
}

function getLiveVisibleConvOverrides() {
  const overrides = new Map();
  const indexCache = loadGlobalIndexCache();

  const candidateIds = new Set(appState.visibleCascadeIds);
  if (appState.activeCascadeId) candidateIds.add(appState.activeCascadeId);
  // 同时兼顾内存中近期活跃且未淘汰原始数据的会话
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
 * 聚合指定起止毫秒时间戳区间内的全量统计指标（支持按账号隔离过滤并输出多账户分布）
 */
function aggregateGlobalStatsForRange(rangeStartMs, rangeEndMs, filterOpts = {}) {
  const cache = loadGlobalIndexCache();
  const liveOverrides = getLiveVisibleConvOverrides();
  const accountFilterId = filterOpts?.accountFilterId || '';
  const accountActiveSinceMs = Number(filterOpts?.accountActiveSinceMs || 0);
  const convAccountMap = filterOpts?.convAccountMap || null;

  let totalUncachedInput = 0;
  let totalCacheRead = 0;
  let totalCacheCreation = 0;
  let totalOutput = 0;
  let totalThinkingOutput = 0;
  let totalCalls = 0;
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

  for (const [cid, rawConv] of convEntries) {
    const conv = liveOverrides.has(cid) ? liveOverrides.get(cid) : rawConv;
    if (!conv || !Array.isArray(conv.b) || conv.b.length === 0) continue;

    const convAcct = conv.acct || (convAccountMap ? convAccountMap[cid] || '' : '');
    if (accountFilterId) {
      if (convAcct && convAcct !== accountFilterId) continue;
      if (!convAcct && accountActiveSinceMs > 0 && (conv.m || 0) < accountActiveSinceMs) continue;
    }

    let convIn = 0;
    let convCacheRead = 0;
    let convCacheCreate = 0;
    let convOut = 0;
    let convCalls = 0;
    let convHit = false;

    for (const b of conv.b) {
      const hourEpoch = b[0];
      const bStartMs = hourEpoch * 3600000;
      const bEndMs = bStartMs + 3600000;
      if (bEndMs <= rangeStartMs || bStartMs > rangeEndMs) continue;

      convHit = true;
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

      const bucketTokens = inTok + cacheReadTok + cacheCreateTok + outTok;

      totalUncachedInput += inTok;
      totalCacheRead += cacheReadTok;
      totalCacheCreation += cacheCreateTok;
      totalOutput += outTok;
      totalThinkingOutput += thinkTok;
      totalCalls += calls;
      totalTtftSumMs += ttftSumMs;
      totalTtftCount += ttftCount;
      totalStreamDurMs += streamDurMs;
      totalStreamOutTok += streamOutTok;
      totalModelDurMs += modelDurMs;
      for (let si = 0; si < samples.length; si++) {
        allTtftSamples.push(samples[si]);
      }

      convIn += inTok;
      convCacheRead += cacheReadTok;
      convCacheCreate += cacheCreateTok;
      convOut += outTok;
      convCalls += calls;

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
          avgReqDurSec: 0
        };
        modelMap.set(mKey, mEntry);
      }
      mEntry.calls += calls;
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

      const dayKey = formatDateYmd(bStartMs + 1800000);
      let dEntry = dayMap.get(dayKey);
      if (!dEntry) {
        dEntry = {
          dayKey,
          totalTokens: 0,
          uncachedInputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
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
      dEntry.calls += calls;
      dEntry.convIds.add(cid);
      dEntry.modelTokens.set(exactModel, (dEntry.modelTokens.get(exactModel) || 0) + bucketTokens);

      let hEntry = hourMap.get(hourEpoch);
      if (!hEntry) {
        hEntry = {
          hourEpoch,
          totalTokens: 0,
          cacheReadTokens: 0,
          activeTokens: 0,
          calls: 0
        };
        hourMap.set(hourEpoch, hEntry);
      }
      hEntry.totalTokens += bucketTokens;
      hEntry.cacheReadTokens += cacheReadTok;
      hEntry.activeTokens += inTok + cacheCreateTok + outTok;
      hEntry.calls += calls;
    }

    if (!convHit) continue;
    const convTotalTok = convIn + convCacheRead + convCacheCreate + convOut;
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

    const wsName = conv.w || '未绑定工作区';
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

    const convTotalIn = convIn + convCacheRead + convCacheCreate;
    convStatsList.push({
      id: cid,
      title: conv.t || `会话 ${cid.slice(0, 8)}`,
      workspaceName: wsName,
      isSubagent: !!conv.sub,
      calls: convCalls,
      totalTokens: convTotalTok,
      outputTokens: convOut,
      cacheHitRate: convTotalIn > 0 ? (convCacheRead / convTotalIn) * 100 : 0,
      modTimeMs: conv.m || 0
    });
  }

  const totalInput = totalUncachedInput + totalCacheRead + totalCacheCreation;
  const totalTokens = totalInput + totalOutput;
  const cacheHitRate = totalInput > 0 ? (totalCacheRead / totalInput) * 100 : 0;
  const avgTtftSec = totalTtftCount > 0 ? totalTtftSumMs / 1000 / totalTtftCount : 0;
  allTtftSamples.sort((a, b) => a - b);
  const p50TtftSec = calcPercentile(allTtftSamples, 0.5) / 1000;
  const p90TtftSec = calcPercentile(allTtftSamples, 0.9) / 1000;
  const p95TtftSec = calcPercentile(allTtftSamples, 0.95) / 1000;
  const avgTps =
    totalStreamDurMs > 0 && totalStreamOutTok > 0
      ? Math.round(totalStreamOutTok / (totalStreamDurMs / 1000))
      : totalModelDurMs > 0
        ? Math.round(totalOutput / (totalModelDurMs / 1000))
        : 0;
  const avgReqDurSec = totalCalls > 0 ? totalModelDurMs / 1000 / totalCalls : 0;
  const totalModelDurationSec = totalModelDurMs / 1000;
  const thinkingSharePercent = totalOutput > 0 ? (totalThinkingOutput / totalOutput) * 100 : 0;

  const modelBreakdown = [...modelMap.values()].filter((m) => m.totalTokens > 0 || m.calls > 0);
  for (const m of modelBreakdown) {
    const mIn = m.uncachedInputTokens + m.cacheReadTokens + m.cacheCreationTokens;
    m.sharePercent = totalTokens > 0 ? (m.totalTokens / totalTokens) * 100 : 0;
    m.cacheHitRate = mIn > 0 ? (m.cacheReadTokens / mIn) * 100 : 0;
    m.avgTtftSec = m.ttftCount > 0 ? m.ttftSumMs / 1000 / m.ttftCount : 0;
    m.avgTps =
      m.streamDurMs > 0 && m.streamOutTok > 0
        ? Math.round(m.streamOutTok / (m.streamDurMs / 1000))
        : m.modelDurMs > 0
          ? Math.round(m.outputTokens / (m.modelDurMs / 1000))
          : 0;
    m.avgReqDurSec = m.calls > 0 ? m.modelDurMs / 1000 / m.calls : 0;
  }

  const startDate = new Date(rangeStartMs);
  startDate.setHours(0, 0, 0, 0);
  const endDate = new Date(rangeEndMs);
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
    dailySeries.push({
      dayKey,
      dateObj: new Date(cursor),
      totalTokens: found ? found.totalTokens : 0,
      cacheReadTokens: found ? found.cacheReadTokens : 0,
      activeTokens: found
        ? found.uncachedInputTokens + found.cacheCreationTokens + found.outputTokens
        : 0,
      calls: found ? found.calls : 0,
      sessionsCount: found ? found.convIds.size : 0,
      cacheHitRate: dIn > 0 && found ? (found.cacheReadTokens / dIn) * 100 : 0,
      topModel
    });
    cursor.setDate(cursor.getDate() + 1);
    safetyDays++;
  }

  const endHourEpoch = Math.floor(rangeEndMs / 3600000);
  const startHourEpoch = Math.max(Math.floor(rangeStartMs / 3600000), endHourEpoch - 47);
  const hourlySeries = [];
  for (let he = startHourEpoch; he <= endHourEpoch; he++) {
    const h = hourMap.get(he);
    const d = new Date(he * 3600000);
    hourlySeries.push({
      hourEpoch: he,
      label: `${String(d.getHours()).padStart(2, '0')}:00`,
      fullLabel: `${formatDateYmd(d.getTime())} ${String(d.getHours()).padStart(2, '0')}:00`,
      totalTokens: h ? h.totalTokens : 0,
      cacheReadTokens: h ? h.cacheReadTokens : 0,
      activeTokens: h ? h.activeTokens : 0,
      calls: h ? h.calls : 0
    });
  }

  const topWorkspaces = [...workspaceMap.values()]
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 6)
    .map((w) => ({
      ...w,
      sharePercent: totalTokens > 0 ? (w.totalTokens / totalTokens) * 100 : 0,
      cacheHitRate: w.totalInputTokens > 0 ? (w.cacheReadTokens / w.totalInputTokens) * 100 : 0
    }));
  const topConversations = convStatsList.sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 8);

  return {
    rangeStartMs,
    rangeEndMs,
    activeSessionsCount: activeConvSet.size,
    totalCalls,
    totalTokens,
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
    topConversations
  };
}

module.exports = {
  getLiveActiveConvOverride,
  getLiveVisibleConvOverrides,
  aggregateGlobalStatsForRange
};
