'use strict';

const { appState } = require('../../core/state');
const {
  fastParseIsoMs,
  parseProtoDurationSec,
  formatProviderName
} = require('../../core/formatters');
const {
  isRealModelId,
  parseModelDisplayAndEffort,
  resolveExactModelInfo
} = require('../../core/model-resolver');
const { callLsRpc } = require('../../services/rpc-client');
const {
  loadGlobalIndexCache,
  scheduleSaveGlobalIndexCache,
  loadDbStatCache,
  scheduleSaveDbStatCache
} = require('./cache-store');

function cleanWorkspaceDisplayName(rawName, uriFallback = '') {
  let val = rawName || '';
  if (val) {
    try {
      val = decodeURIComponent(val);
    } catch {}
  }
  if (!val && uriFallback) {
    try {
      const decoded = decodeURIComponent(uriFallback);
      const parts = decoded.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean);
      val = parts[parts.length - 1] || '';
    } catch {}
  }
  return val || '未绑定工作区';
}

/**
 * 极速会话发现引擎：
 * - 默认 24h / 7d 场景启用快速通道（fastMode）：直接复用 GetAllCascadeTrajectories 与轻量 SearchConversations
 *   返回的自带时间戳元数据，彻底省去每次打开弹窗发送 500+ 次 StatUri 请求的 I/O 瓶颈！
 * - 深度模式（30d / 长区间自选 / 手动强制刷新）：仅对尚未缓存过时间戳的新增无索引子代理 .db 执行增量 StatUri。
 */
async function discoverAllConversations(options = {}) {
  const { forceRefresh = false, rangeStartMs = Date.now() - 24 * 3600000 } = options;
  const discoverConvsCache = appState.discoverConvsCache;
  const activeIdSet = new Set(appState.visibleCascadeIds);
  if (appState.activeCascadeId) activeIdSet.add(appState.activeCascadeId);
  const spanMs = Math.max(0, Date.now() - rangeStartMs);
  const needDeepFsScan = forceRefresh || spanMs > 8 * 86400000;

  if (
    !forceRefresh &&
    discoverConvsCache.list &&
    Date.now() - discoverConvsCache.fetchedAt < 45000 &&
    (!needDeepFsScan || !discoverConvsCache.fastMode)
  ) {
    if (activeIdSet.size > 0) {
      const nowTouch = Date.now();
      for (const item of discoverConvsCache.list) {
        if (activeIdSet.has(item.id)) item.modTimeMs = nowTouch;
      }
    }
    return discoverConvsCache.list;
  }

  const searchLimit = needDeepFsScan ? 2500 : 300;
  const [sdRes, searchActiveRes, searchArchRes, allTrajRes] = await Promise.all([
    needDeepFsScan ? callLsRpc('GetStandaloneDir', {}).catch(() => null) : Promise.resolve(null),
    callLsRpc('SearchConversations', {
      query: '',
      limit: searchLimit,
      filters: { includeSideQuestions: true }
    }).catch(() => null),
    callLsRpc('SearchConversations', {
      query: '',
      limit: needDeepFsScan ? 2000 : 120,
      filters: { archivedOnly: true, includeSideQuestions: true }
    }).catch(() => null),
    callLsRpc('GetAllCascadeTrajectories', {}).catch(() => null)
  ]);

  const metaMap = new Map();
  const applySearchRows = (rows) => {
    for (const r of rows || []) {
      if (!r?.cascadeId) continue;
      const modMs = r.lastModifiedTime ? fastParseIsoMs(r.lastModifiedTime) : 0;
      const prev = metaMap.get(r.cascadeId) || {};
      metaMap.set(r.cascadeId, {
        title: r.title || prev.title || '',
        workspaceName: cleanWorkspaceDisplayName(r.workspaceName, ''),
        modTimeMs: Math.max(prev.modTimeMs || 0, Number.isFinite(modMs) ? modMs : 0),
        createdAtMs: prev.createdAtMs || 0
      });
    }
  };
  applySearchRows(searchActiveRes?.results);
  applySearchRows(searchArchRes?.results);

  const summaries = allTrajRes?.trajectorySummaries || {};
  for (const [cid, s] of Object.entries(summaries)) {
    const prev = metaMap.get(cid) || {};
    const modMs = s?.lastModifiedTime ? fastParseIsoMs(s.lastModifiedTime) : 0;
    const crtMs = s?.createdTime ? fastParseIsoMs(s.createdTime) : 0;
    const wsObj = s?.workspaces?.[0];
    const wsName = cleanWorkspaceDisplayName(
      prev.workspaceName && prev.workspaceName !== '未绑定工作区' ? prev.workspaceName : '',
      wsObj?.workspaceFolderAbsoluteUri || wsObj?.repository?.computedName || ''
    );
    metaMap.set(cid, {
      title: s?.annotations?.title || s?.summary || prev.title || '',
      workspaceName: wsName,
      modTimeMs: Math.max(prev.modTimeMs || 0, Number.isFinite(modMs) ? modMs : 0),
      createdAtMs: Number.isFinite(crtMs) && crtMs > 0 ? crtMs : prev.createdAtMs || 0
    });
  }

  const dbStatCache = loadDbStatCache();
  const indexCacheConvs = loadGlobalIndexCache().convs || {};
  const statMap = new Map();

  // 深度模式下仅对不在 metaMap 中（无摘要的纯子代理会话）且未缓存过静止状态的文件执行增量 StatUri
  if (needDeepFsScan && sdRes?.standaloneDir) {
    const baseDir = sdRes.standaloneDir.replace(/\\/g, '/').replace(/\/scratch\/?$/, '');
    const rdRes = await callLsRpc('ReadDir', {
      uri: `file:///${baseDir}/conversations`,
      userInitiated: false
    }).catch(() => null);

    const toStatEntries = [];
    const nowMs = Date.now();
    for (const ent of rdRes?.entries || []) {
      const uri = ent?.uri || '';
      const m = uri.match(/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/i);
      if (!m) continue;
      const cid = m[1];

      // 若官方摘要已提供准确修改时间，直接使用，无需再发 StatUri！
      if (metaMap.has(cid) && (metaMap.get(cid).modTimeMs || 0) > 0 && !forceRefresh) {
        continue;
      }

      const cachedSt = dbStatCache[cid];
      // 若历史老会话超过 7 天未活跃且已有缓存，非强制刷新时直接复用本地缓存的 mtime
      if (!forceRefresh && cachedSt && cachedSt.m > 0 && nowMs - cachedSt.m > 7 * 86400000) {
        statMap.set(cid, { modTimeMs: cachedSt.m, sizeBytes: cachedSt.s || 0 });
        continue;
      }

      toStatEntries.push([cid, uri]);
    }

    if (toStatEntries.length > 0) {
      const STAT_BATCH = 32;
      let statDirty = false;
      for (let i = 0; i < toStatEntries.length; i += STAT_BATCH) {
        const batch = toStatEntries.slice(i, i + STAT_BATCH);
        const resArr = await Promise.all(
          batch.map(([, uri]) => callLsRpc('StatUri', { uri, userInitiated: false }).catch(() => null))
        );
        for (let j = 0; j < batch.length; j++) {
          const st = resArr[j];
          if (!st) continue;
          const cid = batch[j][0];
          const modMs = st.modTime ? fastParseIsoMs(st.modTime) : 0;
          const sizeBytes = Number(st.size || 0) || 0;
          const validMod = Number.isFinite(modMs) ? modMs : 0;
          statMap.set(cid, { modTimeMs: validMod, sizeBytes });
          dbStatCache[cid] = { m: validMod, s: sizeBytes };
          statDirty = true;
        }
      }
      if (statDirty) {
        scheduleSaveDbStatCache();
      }
    }
  }

  const allIds = new Set([
    ...metaMap.keys(),
    ...statMap.keys(),
    ...Object.keys(indexCacheConvs),
    ...appState.sessionCaches.keys(),
    ...activeIdSet
  ]);

  const list = [];
  for (const id of allIds) {
    appState.knownConversationIds.add(id);
    const meta = metaMap.get(id);
    const st = statMap.get(id) || (dbStatCache[id] ? { modTimeMs: dbStatCache[id].m, sizeBytes: dbStatCache[id].s } : null);
    const prevIdx = indexCacheConvs[id];
    let modTimeMs = Math.max(st?.modTimeMs || 0, meta?.modTimeMs || 0, prevIdx?.m || 0);
    if (activeIdSet.has(id)) {
      const liveCache = appState.sessionCaches.get(id);
      modTimeMs = Math.max(modTimeMs, liveCache?.lastFetchAt || Date.now());
    }
    list.push({
      id,
      modTimeMs,
      sizeBytes: st?.sizeBytes || prevIdx?.s || 0,
      createdAtMs: meta?.createdAtMs || prevIdx?.c || 0,
      title: meta?.title || prevIdx?.t || '',
      workspaceName: meta?.workspaceName || prevIdx?.w || '未绑定工作区'
    });
  }

  list.sort((a, b) => b.modTimeMs - a.modTimeMs);
  appState.discoverConvsCache = {
    list,
    fastMode: !needDeepFsScan,
    fetchedAt: Date.now()
  };
  return list;
}

/** 将给定会话的 GeneratorMetadata 数组聚合为紧凑小时桶结构（供磁盘索引与内存实时直通共用） */
function buildHourlyBucketsFromGmList(gmList, estimateTimestampMs) {
  const enumFallbackMap = new Map();
  for (let i = 0; i < gmList.length; i++) {
    const cm = gmList[i]?.chatModel;
    if (!cm) continue;
    const rawEnum = cm.model || cm.usage?.model || cm.customMetadata?.model_enum || '';
    if (!rawEnum) continue;
    const parsed = parseModelDisplayAndEffort(
      cm.modelDisplayName,
      rawEnum,
      cm.thinkingLevel || cm.thinkingEffort || cm.reasoningEffort
    );
    if (isRealModelId(cm.responseModel)) {
      enumFallbackMap.set(rawEnum, {
        exactModel: cm.responseModel.trim(),
        thinkingLevel: parsed.thinkingLevel
      });
    } else if (parsed.thinkingLevel && !enumFallbackMap.has(rawEnum)) {
      enumFallbackMap.set(rawEnum, {
        exactModel: '',
        thinkingLevel: parsed.thinkingLevel
      });
    }
  }

  let latestResponseModel = '';
  const bucketMap = new Map();

  for (let i = 0; i < gmList.length; i++) {
    const gm = gmList[i];
    const cm = gm?.chatModel;
    if (!cm) continue;

    const usage = cm.usage || {};
    const inTok = parseInt(usage.inputTokens || '0', 10) || 0;
    const cacheReadTok = parseInt(usage.cacheReadTokens || '0', 10) || 0;
    const cacheCreateTok = parseInt(usage.cacheCreationInputTokens || '0', 10) || 0;
    const outTok = parseInt(usage.outputTokens || usage.responseOutputTokens || '0', 10) || 0;
    const thinkTok = parseInt(usage.thinkingOutputTokens || '0', 10) || 0;
    const stepTotalTok = inTok + cacheReadTok + cacheCreateTok + outTok;

    const ttftSec = parseProtoDurationSec(cm.timeToFirstToken);
    const streamSec = parseProtoDurationSec(cm.streamingDuration);
    const modelDurSec = ttftSec + streamSec;

    const rawEnum = cm.model || usage.model || cm.customMetadata?.model_enum || '';
    const provider = formatProviderName(usage.apiProvider);
    const { exactModel, thinkingLevel } = resolveExactModelInfo({
      responseModel: cm.responseModel,
      modelDisplayName: cm.modelDisplayName,
      rawModel: rawEnum,
      explicitEffort: cm.thinkingLevel || cm.thinkingEffort || cm.reasoningEffort,
      enumFallback: rawEnum ? enumFallbackMap.get(rawEnum) : null,
      latestFallbackModel: latestResponseModel
    });

    if (rawEnum && isRealModelId(exactModel)) {
      enumFallbackMap.set(rawEnum, { exactModel, thinkingLevel });
    }
    if (exactModel) latestResponseModel = exactModel;

    if (stepTotalTok <= 0 && modelDurSec <= 0) continue;

    const stepIndices = Array.isArray(gm.stepIndices) ? gm.stepIndices : [];
    const firstStepIdx = stepIndices.length > 0 ? stepIndices[0] : i;
    const reqTsMs = estimateTimestampMs(firstStepIdx, i, gmList.length);
    const hourEpoch = Math.floor(reqTsMs / 3600000);
    const thinkingKey = (thinkingLevel || 'default').toLowerCase();
    const bKey = `${hourEpoch}::${provider}::${exactModel}::${thinkingKey}`;

    let b = bucketMap.get(bKey);
    if (!b) {
      b = [
        hourEpoch,
        exactModel,
        thinkingLevel || '',
        provider,
        0, // 4: calls
        0, // 5: inTok
        0, // 6: cacheReadTok
        0, // 7: cacheCreateTok
        0, // 8: outTok
        0, // 9: thinkTok
        0, // 10: ttftSumMs
        0, // 11: ttftCount
        0, // 12: streamDurMs
        0, // 13: streamOutTok
        0, // 14: modelDurMs
        [] // 15: ttftSamplesMs
      ];
      bucketMap.set(bKey, b);
    }

    if (stepTotalTok > 0) b[4] += 1;
    b[5] += inTok;
    b[6] += cacheReadTok;
    b[7] += cacheCreateTok;
    b[8] += outTok;
    b[9] += thinkTok;
    if (ttftSec > 0) {
      const ttftMs = Math.round(ttftSec * 1000);
      b[10] += ttftMs;
      b[11] += 1;
      b[15].push(ttftMs);
    }
    if (streamSec > 0 && outTok > 0) {
      b[12] += Math.round(streamSec * 1000);
      b[13] += outTok;
    }
    if (modelDurSec > 0) {
      b[14] += Math.round(modelDurSec * 1000);
    }
  }

  return [...bucketMap.values()];
}

async function indexSingleConversation(convInfo) {
  const { id } = convInfo;
  const activeCascadeId = appState.activeCascadeId;
  const [metaRes, firstGmRes] = await Promise.all([
    callLsRpc('GetConversationMetadata', { conversationId: id }).catch(() => null),
    callLsRpc('GetCascadeTrajectoryGeneratorMetadata', {
      cascadeId: id,
      generatorMetadataOffset: 0
    }).catch(() => null)
  ]);

  let gmList = firstGmRes?.generatorMetadata || [];
  if (gmList.length >= 500) {
    let offset = gmList.length;
    for (let page = 0; page < 8; page++) {
      const nextResp = await callLsRpc('GetCascadeTrajectoryGeneratorMetadata', {
        cascadeId: id,
        generatorMetadataOffset: offset
      }).catch(() => null);
      const nextGm = nextResp?.generatorMetadata || [];
      if (nextGm.length === 0) break;
      gmList = gmList.concat(nextGm);
      offset += nextGm.length;
      if (nextGm.length < 500) break;
    }
  }

  const md = metaRes?.metadata || {};
  const isSubagent = md.parentConversationId || md.subagentSpec ? 1 : 0;
  const subRole = md.subagentSpec?.role || md.subagentSpec?.typeName || '';
  const mdWs = md.workspaces?.[0];
  const workspaceName = cleanWorkspaceDisplayName(
    convInfo.workspaceName && convInfo.workspaceName !== '未绑定工作区' ? convInfo.workspaceName : '',
    mdWs?.workspaceFolderAbsoluteUri || md.workspaceUris?.[0] || mdWs?.repository?.computedName || ''
  );
  let title = convInfo.title || '';
  if (!title) {
    if (subRole) {
      title = subRole;
    } else if (id === activeCascadeId) {
      title =
        (typeof document !== 'undefined' ? document.title?.split(' - ')?.[0] : '') ||
        `当前会话 (${id.slice(0, 8)})`;
    } else {
      title = `会话 ${id.slice(0, 8)}`;
    }
  }

  let createdAtMs = md.createdAt ? fastParseIsoMs(md.createdAt) : convInfo.createdAtMs || 0;
  if (!Number.isFinite(createdAtMs) || createdAtMs <= 0) {
    createdAtMs = convInfo.modTimeMs || Date.now();
  }
  let modTimeMs = convInfo.modTimeMs || createdAtMs;
  if (modTimeMs < createdAtMs) modTimeMs = createdAtMs;

  let maxStepIdx = Number(metaRes?.numSteps || 0) - 1;
  for (const gm of gmList) {
    if (Array.isArray(gm?.stepIndices) && gm.stepIndices.length > 0) {
      const tail = gm.stepIndices[gm.stepIndices.length - 1];
      if (tail > maxStepIdx) maxStepIdx = tail;
    }
  }
  maxStepIdx = Math.max(1, maxStepIdx);

  const liveSteps = appState.sessionCaches.get(id)?.steps;
  const exactStepTsMap = new Map();
  if (Array.isArray(liveSteps) && liveSteps.length > 0) {
    for (let idx = 0; idx < liveSteps.length; idx++) {
      const m = liveSteps[idx]?.metadata;
      const iso = m?.completedAt || m?.finishedGeneratingAt || m?.createdAt;
      if (iso) {
        const ts = fastParseIsoMs(iso);
        if (Number.isFinite(ts) && ts > 0) exactStepTsMap.set(idx, ts);
      }
    }
  }

  const anchors = [{ step: 0, ts: createdAtMs }];
  if (exactStepTsMap.size === 0 && modTimeMs - createdAtMs > 4 * 3600 * 1000 && maxStepIdx > 4) {
    const sampleSteps = [];
    const sampleCount = 8;
    for (let k = 1; k <= sampleCount; k++) {
      sampleSteps.push(Math.min(maxStepIdx, Math.round((maxStepIdx * k) / (sampleCount + 1))));
    }
    const turnsResp = await callLsRpc('GetTrajectoryTurns', {
      cascadeId: id,
      stepIndices: [...new Set(sampleSteps)]
    }).catch(() => null);
    for (const t of turnsResp?.turns || []) {
      const fsMeta = t?.firstStep?.metadata;
      const sIdx = fsMeta?.sourceTrajectoryStepInfo?.stepIndex;
      const tsIso = fsMeta?.createdAt || fsMeta?.completedAt;
      if (typeof sIdx === 'number' && tsIso) {
        const ts = fastParseIsoMs(tsIso);
        if (Number.isFinite(ts) && ts > 0) {
          anchors.push({ step: sIdx, ts });
        }
      }
    }
  }
  anchors.push({ step: maxStepIdx, ts: modTimeMs });
  anchors.sort((a, b) => a.step - b.step);
  for (let i = 1; i < anchors.length; i++) {
    if (anchors[i].ts < anchors[i - 1].ts) anchors[i].ts = anchors[i - 1].ts;
  }

  function estimateTimestampMs(stepIdx, gmIdx, totalGmLen) {
    const resolvedStep =
      typeof stepIdx === 'number'
        ? stepIdx
        : Math.round((gmIdx / Math.max(1, totalGmLen - 1)) * maxStepIdx);
    if (exactStepTsMap.has(resolvedStep)) return exactStepTsMap.get(resolvedStep);
    if (anchors.length <= 1 || maxStepIdx <= 0) return modTimeMs;
    if (resolvedStep <= anchors[0].step) return anchors[0].ts;
    const lastAnchor = anchors[anchors.length - 1];
    if (resolvedStep >= lastAnchor.step) return lastAnchor.ts;
    for (let i = 1; i < anchors.length; i++) {
      if (resolvedStep <= anchors[i].step) {
        const prev = anchors[i - 1];
        const curr = anchors[i];
        const span = curr.step - prev.step;
        const ratio = span > 0 ? (resolvedStep - prev.step) / span : 0;
        return Math.round(prev.ts + (curr.ts - prev.ts) * ratio);
      }
    }
    return modTimeMs;
  }

  const buckets = buildHourlyBucketsFromGmList(gmList, estimateTimestampMs);
  const existingEntry = loadGlobalIndexCache().convs?.[id];
  const isCurrentlyActive = id === activeCascadeId || appState.visibleCascadeIds.has(id);
  const resolvedAcct =
    isCurrentlyActive && appState.activeAccountId
      ? appState.activeAccountId
      : existingEntry?.acct || '';

  // 顺带同步到面板元数据缓存，帮助分屏/子代理零额外请求识别身份
  appState.conversationMetaCache.set(id, {
    title,
    workspaceName,
    isSubagent: Boolean(isSubagent),
    subagentRole: subRole,
    parentConversationId: md.parentConversationId || '',
    fetchedAt: Date.now()
  });

  return {
    m: convInfo.modTimeMs,
    s: convInfo.sizeBytes,
    c: createdAtMs,
    t: title,
    w: workspaceName,
    sub: isSubagent,
    acct: resolvedAcct,
    syncedAt: Date.now(),
    b: buckets
  };
}

/**
 * 增量同步目标时间段内的跨会话使用索引（已彻底解耦移除配额请求，专注极速统计）
 */
async function syncGlobalUsageData({
  rangeStartMs,
  rangeEndMs,
  forceRefresh = false,
  onProgress = null
} = {}) {
  if (appState.globalSyncInFlight) return appState.globalSyncInFlight;

  appState.globalSyncInFlight = (async () => {
    const activeIdSet = new Set(appState.visibleCascadeIds);
    if (appState.activeCascadeId) activeIdSet.add(appState.activeCascadeId);
    const cache = loadGlobalIndexCache();
    const convList = await discoverAllConversations({
      forceRefresh,
      rangeStartMs: rangeStartMs || Date.now() - 24 * 3600000
    });

    const lookbackFloorMs = (rangeStartMs || Date.now() - 24 * 3600000) - 12 * 3600 * 1000;
    const targets = [];
    let metaPatchedOnly = false;

    for (const conv of convList) {
      const existing = cache.convs[conv.id];
      const isVisibleActive = activeIdSet.has(conv.id);
      const inTargetWindow = conv.modTimeMs >= lookbackFloorMs || isVisibleActive;
      if (!inTargetWindow) continue;

      const isActiveStale =
        isVisibleActive && (!existing || Date.now() - (existing.syncedAt || 0) > 5000);
      const isMetaChanged =
        !existing ||
        existing.m !== conv.modTimeMs ||
        (conv.sizeBytes > 0 && existing.s > 0 && existing.s !== conv.sizeBytes) ||
        (forceRefresh && conv.modTimeMs >= lookbackFloorMs);

      if (isMetaChanged || isActiveStale) {
        targets.push(conv);
      } else if (existing) {
        if (conv.title && (!existing.t || existing.t.startsWith('会话 '))) {
          existing.t = conv.title;
          metaPatchedOnly = true;
        }
        if (conv.workspaceName && conv.workspaceName !== '未绑定工作区' && existing.w === '未绑定工作区') {
          existing.w = conv.workspaceName;
          metaPatchedOnly = true;
        }
      }
    }

    if (targets.length > 0) {
      const CONCURRENCY = 10;
      let nextIdx = 0;
      let doneCount = 0;
      let lastNotifyAt = 0;

      async function worker() {
        while (nextIdx < targets.length) {
          const myIdx = nextIdx++;
          const conv = targets[myIdx];
          try {
            const indexed = await indexSingleConversation(conv);
            cache.convs[conv.id] = indexed;
          } catch {}
          doneCount++;
          const now = Date.now();
          if (onProgress && (now - lastNotifyAt > 140 || doneCount === targets.length)) {
            lastNotifyAt = now;
            onProgress({ done: doneCount, total: targets.length });
          }
        }
      }

      const workers = [];
      for (let w = 0; w < Math.min(CONCURRENCY, targets.length); w++) {
        workers.push(worker());
      }
      await Promise.all(workers);
      scheduleSaveGlobalIndexCache(false);
    } else {
      if (metaPatchedOnly) {
        scheduleSaveGlobalIndexCache(false);
      }
      if (onProgress) {
        onProgress({ done: 0, total: 0 });
      }
    }

    return {
      totalDiscovered: convList.length,
      syncedCount: targets.length
    };
  })().finally(() => {
    appState.globalSyncInFlight = null;
  });

  return appState.globalSyncInFlight;
}

module.exports = {
  cleanWorkspaceDisplayName,
  discoverAllConversations,
  buildHourlyBucketsFromGmList,
  indexSingleConversation,
  syncGlobalUsageData
};
