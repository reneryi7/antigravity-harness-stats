'use strict';

const { QUARTER_HOUR_MS } = require('../../core/constants');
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

let activeSyncMeta = null;
let pendingSyncRequest = null;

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

/** 读取内存中某个会话的真实最新步骤时间戳（绝不使用 lastFetchAt / Date.now 伪造历史会话活跃时间） */
function getLatestLiveStepTimestampMs(cid) {
  const steps = appState.sessionCaches.get(cid)?.steps;
  if (!Array.isArray(steps) || steps.length === 0) return 0;
  let maxTs = 0;
  for (let i = steps.length - 1; i >= 0; i--) {
    const m = steps[i]?.metadata;
    const iso = m?.completedAt || m?.finishedGeneratingAt || m?.createdAt;
    if (!iso) continue;
    const ts = fastParseIsoMs(iso);
    if (Number.isFinite(ts) && ts > maxTs) {
      maxTs = ts;
      break;
    }
  }
  return maxTs;
}

/** 根据已排序的步骤时间戳表，为缺失时间戳的 stepIdx 寻找最近邻或线性插值时间 */
function resolveNearestStepTimestamp(stepTsMap, sortedStepIndices, targetStepIdx, fallbackTs) {
  if (stepTsMap.has(targetStepIdx)) return stepTsMap.get(targetStepIdx);
  if (!Array.isArray(sortedStepIndices) || sortedStepIndices.length === 0) return fallbackTs;
  const firstIdx = sortedStepIndices[0];
  if (targetStepIdx <= firstIdx) return stepTsMap.get(firstIdx);
  const lastIdx = sortedStepIndices[sortedStepIndices.length - 1];
  if (targetStepIdx >= lastIdx) return stepTsMap.get(lastIdx);

  let lo = 0;
  let hi = sortedStepIndices.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedStepIndices[mid] < targetStepIdx) lo = mid + 1;
    else hi = mid - 1;
  }
  const prevIdx = sortedStepIndices[Math.max(0, lo - 1)];
  const nextIdx = sortedStepIndices[Math.min(sortedStepIndices.length - 1, lo)];
  const prevTs = stepTsMap.get(prevIdx);
  const nextTs = stepTsMap.get(nextIdx);
  const span = nextIdx - prevIdx;
  if (span <= 0) return prevTs;
  const ratio = (targetStepIdx - prevIdx) / span;
  return Math.round(prevTs + (nextTs - prevTs) * ratio);
}

/**
 * 全量增量会话发现引擎：
 * - 常规 24h / 7d 与深度 30d 均执行轻量 ReadDir 差集扫描，确保无摘要的纯 Subagent / Swarm `.db` 不会被漏算；
 * - 已有官方摘要时间戳或静止超过窗口期的老 `.db` 直接复用缓存，避免重复 StatUri I/O；
 * - 严禁使用 Date.now() 覆盖查看中的历史老会话 modTimeMs，防止历史 Token 被误计入近 24h。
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
      for (const item of discoverConvsCache.list) {
        if (!activeIdSet.has(item.id)) continue;
        const liveTs = getLatestLiveStepTimestampMs(item.id);
        if (liveTs > (item.modTimeMs || 0)) {
          item.modTimeMs = liveTs;
        }
      }
    }
    return discoverConvsCache.list;
  }

  const searchLimit = needDeepFsScan ? 2500 : 300;
  const [sdRes, searchActiveRes, searchArchRes, allTrajRes] = await Promise.all([
    callLsRpc('GetStandaloneDir', {}).catch(() => null),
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

  // 始终执行轻量 ReadDir 差集扫描：仅对不在 metaMap 中的纯子代理/无摘要新增或近期活跃 `.db` 发 StatUri
  if (sdRes?.standaloneDir) {
    const baseDir = sdRes.standaloneDir.replace(/\\/g, '/').replace(/\/scratch\/?$/, '');
    const rdRes = await callLsRpc('ReadDir', {
      uri: `file:///${baseDir}/conversations`,
      userInitiated: false
    }).catch(() => null);

    const toStatEntries = [];
    const nowMs = Date.now();
    const staleSkipAgeMs = needDeepFsScan ? Math.max(7 * 86400000, spanMs + 86400000) : 7 * 86400000;
    for (const ent of rdRes?.entries || []) {
      const uri = ent?.uri || '';
      const m = uri.match(/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/i);
      if (!m) continue;
      const cid = m[1];

      if (metaMap.has(cid) && (metaMap.get(cid).modTimeMs || 0) > 0 && !forceRefresh) {
        continue;
      }

      const cachedSt = dbStatCache[cid];
      if (!forceRefresh && cachedSt && cachedSt.m > 0 && nowMs - cachedSt.m > staleSkipAgeMs) {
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
    const st =
      statMap.get(id) ||
      (dbStatCache[id] ? { modTimeMs: dbStatCache[id].m, sizeBytes: dbStatCache[id].s } : null);
    const prevIdx = indexCacheConvs[id];
    const liveStepTs = getLatestLiveStepTimestampMs(id);
    const modTimeMs = Math.max(st?.modTimeMs || 0, meta?.modTimeMs || 0, prevIdx?.m || 0, liveStepTs);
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

function getOrCreateQuarterBucket(bucketMap, bucketEpoch, exactModel, thinkingLevel, provider) {
  const thinkingKey = (thinkingLevel || 'default').toLowerCase();
  const bKey = `${bucketEpoch}::${provider}::${exactModel}::${thinkingKey}`;
  let b = bucketMap.get(bKey);
  if (!b) {
    b = [
      bucketEpoch,       // 0: 15 分钟桶序号 (Math.floor(tsMs / QUARTER_HOUR_MS))
      exactModel,        // 1: 官方具体型号
      thinkingLevel || '', // 2: 思考等级
      provider,          // 3: API Provider
      0,                 // 4: valid calls
      0,                 // 5: inTok
      0,                 // 6: cacheReadTok
      0,                 // 7: cacheCreateTok
      0,                 // 8: outTok
      0,                 // 9: thinkTok
      0,                 // 10: ttftSumMs
      0,                 // 11: ttftCount
      0,                 // 12: streamDurMs
      0,                 // 13: streamOutTok
      0,                 // 14: modelDurMs (仅有效调用)
      [],                // 15: ttftSamplesMs (仅有效调用)
      0                  // 16: failedCalls (0-token 且耗时 > 0 的失败重试)
    ];
    bucketMap.set(bKey, b);
  }
  return b;
}

/**
 * 将给定会话的 GeneratorMetadata（及可选 steps 以补采独立 modelUsage 如 /compact）
 * 聚合为紧凑 15 分钟桶结构（供磁盘索引与内存实时直通共用）
 */
function buildQuarterBucketsFromData(gmList = [], estimateTimestampMs, options = {}) {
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
  let latestThinkingLevel = '';
  const bucketMap = new Map();
  const coveredMessageIds = new Set();
  const coveredStepIndices = new Set();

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
    if (exactModel && (stepTotalTok > 0 || !latestResponseModel)) latestResponseModel = exactModel;
    if (thinkingLevel && (stepTotalTok > 0 || !latestThinkingLevel)) latestThinkingLevel = thinkingLevel;

    if (stepTotalTok <= 0 && modelDurSec <= 0) continue;

    const stepIndices = Array.isArray(gm.stepIndices) ? gm.stepIndices : [];
    const firstStepIdx = stepIndices.length > 0 ? stepIndices[0] : i;
    const reqTsMs = estimateTimestampMs(firstStepIdx, i, gmList.length);
    const bucketEpoch = Math.floor(reqTsMs / QUARTER_HOUR_MS);
    const b = getOrCreateQuarterBucket(bucketMap, bucketEpoch, exactModel, thinkingLevel, provider);

    if (stepTotalTok <= 0) {
      // 0-token 失败/EOF 重试单独记录失败次数，绝不将耗时混入有效请求均值
      b[16] += 1;
      continue;
    }

    if (usage.messageId) coveredMessageIds.add(usage.messageId);
    for (let si = 0; si < stepIndices.length; si++) {
      if (typeof stepIndices[si] === 'number') coveredStepIndices.add(stepIndices[si]);
    }

    b[4] += 1;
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

  // 若提供原始 steps 数组，补采未进入 generatorMetadata 的独立 modelUsage（如 /compact 压缩调用），双重去重
  const steps = Array.isArray(options.steps) ? options.steps : null;
  if (steps && steps.length > 0) {
    for (let idx = 0; idx < steps.length; idx++) {
      const s = steps[idx];
      const mu = s?.metadata?.modelUsage;
      if (!mu) continue;
      if (mu.messageId && coveredMessageIds.has(mu.messageId)) continue;
      if (!mu.messageId && coveredStepIndices.has(idx)) continue;

      const inTok = parseInt(mu.inputTokens || '0', 10) || 0;
      const cacheReadTok = parseInt(mu.cacheReadTokens || '0', 10) || 0;
      const cacheCreateTok = parseInt(mu.cacheCreationInputTokens || '0', 10) || 0;
      const outTok = parseInt(mu.outputTokens || mu.responseOutputTokens || '0', 10) || 0;
      const thinkTok = parseInt(mu.thinkingOutputTokens || '0', 10) || 0;
      if (inTok + cacheReadTok + cacheCreateTok + outTok <= 0) continue;

      if (mu.messageId) coveredMessageIds.add(mu.messageId);
      coveredStepIndices.add(idx);

      let durSec = 0;
      const startIso = s.metadata?.startedAt || s.metadata?.createdAt;
      const endIso = s.metadata?.completedAt || s.metadata?.finishedGeneratingAt;
      if (startIso && endIso) {
        const d = (fastParseIsoMs(endIso) - fastParseIsoMs(startIso)) / 1000;
        if (Number.isFinite(d) && d > 0 && d < 600) durSec = d;
      }

      const rawEnum = mu.model || s.metadata?.generatorModel || '';
      const provider = formatProviderName(mu.apiProvider);
      const { exactModel, thinkingLevel } = resolveExactModelInfo({
        responseModel: mu.responseModel,
        modelDisplayName: null,
        rawModel: rawEnum,
        explicitEffort: null,
        enumFallback: rawEnum ? enumFallbackMap.get(rawEnum) : null,
        latestFallbackModel: latestResponseModel || 'gemini'
      });

      const stepIso = endIso || startIso;
      const parsedStepTs = stepIso ? fastParseIsoMs(stepIso) : NaN;
      const reqTsMs =
        Number.isFinite(parsedStepTs) && parsedStepTs > 0
          ? parsedStepTs
          : estimateTimestampMs(idx, gmList.length, Math.max(1, gmList.length));
      const bucketEpoch = Math.floor(reqTsMs / QUARTER_HOUR_MS);
      const b = getOrCreateQuarterBucket(
        bucketMap,
        bucketEpoch,
        exactModel,
        thinkingLevel || latestThinkingLevel,
        provider
      );

      b[4] += 1;
      b[5] += inTok;
      b[6] += cacheReadTok;
      b[7] += cacheCreateTok;
      b[8] += outTok;
      b[9] += thinkTok;
      if (durSec > 0) {
        b[14] += Math.round(durSec * 1000);
      }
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
  // 与 cascade-sync 保持一致：单页 >= 50 条即按实际首页 pageSize 动态翻页，杜绝超长会话被静默截断
  if (gmList.length >= 50) {
    const pageSize = gmList.length;
    let offset = gmList.length;
    for (let page = 0; page < 40; page++) {
      const nextResp = await callLsRpc('GetCascadeTrajectoryGeneratorMetadata', {
        cascadeId: id,
        generatorMetadataOffset: offset
      }).catch(() => null);
      const nextGm = nextResp?.generatorMetadata || [];
      if (nextGm.length === 0) break;
      gmList = gmList.concat(nextGm);
      offset += nextGm.length;
      if (nextGm.length < Math.min(50, pageSize)) break;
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
  const liveStepTs = getLatestLiveStepTimestampMs(id);
  const metaModMs = md.lastModifiedTime ? fastParseIsoMs(md.lastModifiedTime) : 0;
  let modTimeMs = Math.max(
    convInfo.modTimeMs || 0,
    Number.isFinite(metaModMs) ? metaModMs : 0,
    liveStepTs
  );
  if (!Number.isFinite(createdAtMs) || createdAtMs <= 0) {
    createdAtMs = modTimeMs || Date.now();
  }
  if (modTimeMs < createdAtMs) modTimeMs = createdAtMs;

  let maxStepIdx = Number(metaRes?.numSteps || 0) - 1;
  for (const gm of gmList) {
    if (Array.isArray(gm?.stepIndices) && gm.stepIndices.length > 0) {
      const tail = gm.stepIndices[gm.stepIndices.length - 1];
      if (tail > maxStepIdx) maxStepIdx = tail;
    }
  }
  maxStepIdx = Math.max(1, maxStepIdx);

  const liveCache = appState.sessionCaches.get(id);
  const liveSteps = !liveCache?.evictedRaw && Array.isArray(liveCache?.steps) ? liveCache.steps : null;
  const exactStepTsMap = new Map();
  const sortedExactIndices = [];
  if (liveSteps && liveSteps.length > 0) {
    for (let idx = 0; idx < liveSteps.length; idx++) {
      const m = liveSteps[idx]?.metadata;
      const iso = m?.completedAt || m?.finishedGeneratingAt || m?.createdAt;
      if (iso) {
        const ts = fastParseIsoMs(iso);
        if (Number.isFinite(ts) && ts > 0) {
          exactStepTsMap.set(idx, ts);
          sortedExactIndices.push(idx);
        }
      }
    }
  }

  const anchors = [{ step: 0, ts: createdAtMs }];
  if (exactStepTsMap.size === 0 && modTimeMs - createdAtMs > 2 * 3600 * 1000 && maxStepIdx > 4) {
    const sampleSteps = [];
    const sampleCount = 12;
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
    if (sortedExactIndices.length > 0) {
      return resolveNearestStepTimestamp(exactStepTsMap, sortedExactIndices, resolvedStep, modTimeMs);
    }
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

  const buckets = buildQuarterBucketsFromData(gmList, estimateTimestampMs, { steps: liveSteps });
  const existingEntry = loadGlobalIndexCache().convs?.[id];
  const isCurrentlyActive = id === activeCascadeId || appState.visibleCascadeIds.has(id);
  const resolvedAcct =
    isCurrentlyActive && appState.activeAccountId && liveStepTs > 0 && Date.now() - liveStepTs < 10 * 60 * 1000
      ? appState.activeAccountId
      : existingEntry?.acct || '';

  appState.conversationMetaCache.set(id, {
    title,
    workspaceName,
    isSubagent: Boolean(isSubagent),
    subagentRole: subRole,
    parentConversationId: md.parentConversationId || '',
    fetchedAt: Date.now()
  });

  return {
    m: modTimeMs,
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
 * 增量同步目标时间段内的跨会话使用索引（支持并发更宽区间 / 强制刷新自动排队续跑）
 */
async function syncGlobalUsageData({
  rangeStartMs,
  rangeEndMs,
  forceRefresh = false,
  onProgress = null
} = {}) {
  const effectiveStart = rangeStartMs || Date.now() - 24 * 3600000;
  if (appState.globalSyncInFlight) {
    const needsFollowup =
      !activeSyncMeta ||
      effectiveStart < activeSyncMeta.rangeStartMs ||
      (forceRefresh && !activeSyncMeta.forceRefresh);
    if (needsFollowup) {
      pendingSyncRequest = {
        rangeStartMs: pendingSyncRequest
          ? Math.min(pendingSyncRequest.rangeStartMs, effectiveStart)
          : effectiveStart,
        rangeEndMs: Math.max(pendingSyncRequest?.rangeEndMs || 0, rangeEndMs || Date.now()),
        forceRefresh: Boolean(pendingSyncRequest?.forceRefresh || forceRefresh),
        onProgress: onProgress || pendingSyncRequest?.onProgress || null
      };
    }
    const firstRes = await appState.globalSyncInFlight;
    if (pendingSyncRequest && !appState.globalSyncInFlight) {
      const nextReq = pendingSyncRequest;
      pendingSyncRequest = null;
      return syncGlobalUsageData(nextReq);
    }
    return firstRes;
  }

  activeSyncMeta = { rangeStartMs: effectiveStart, forceRefresh: !!forceRefresh };
  appState.globalSyncInFlight = (async () => {
    const activeIdSet = new Set(appState.visibleCascadeIds);
    if (appState.activeCascadeId) activeIdSet.add(appState.activeCascadeId);
    const cache = loadGlobalIndexCache();
    const convList = await discoverAllConversations({
      forceRefresh,
      rangeStartMs: effectiveStart
    });

    const lookbackFloorMs = effectiveStart - 12 * 3600 * 1000;
    const targets = [];
    let metaPatchedOnly = false;

    for (const conv of convList) {
      const existing = cache.convs[conv.id];
      const isVisibleActive = activeIdSet.has(conv.id);
      const inTargetWindow = conv.modTimeMs >= lookbackFloorMs;
      if (!inTargetWindow) continue;

      const isActiveStale =
        isVisibleActive &&
        (!existing || existing.m !== conv.modTimeMs || Date.now() - (existing.syncedAt || 0) > 15000);
      const isMetaChanged =
        !existing ||
        existing.m !== conv.modTimeMs ||
        (conv.sizeBytes > 0 && existing.s > 0 && existing.s !== conv.sizeBytes) ||
        forceRefresh;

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
    activeSyncMeta = null;
  });

  const res = await appState.globalSyncInFlight;
  if (pendingSyncRequest && !appState.isDisposed) {
    const nextReq = pendingSyncRequest;
    pendingSyncRequest = null;
    return syncGlobalUsageData(nextReq);
  }
  return res;
}

module.exports = {
  cleanWorkspaceDisplayName,
  getLatestLiveStepTimestampMs,
  resolveNearestStepTimestamp,
  discoverAllConversations,
  buildQuarterBucketsFromData,
  buildHourlyBucketsFromGmList: buildQuarterBucketsFromData,
  indexSingleConversation,
  syncGlobalUsageData
};
