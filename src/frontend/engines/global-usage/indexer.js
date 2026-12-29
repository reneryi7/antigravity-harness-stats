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
  getDbStatClearEpoch,
  scheduleSaveDbStatCache
} = require('./cache-store');

let activeSyncMeta = null;
let pendingSyncRequest = null;
let cachedStandaloneDir = '';
let cachedStandaloneDirAt = 0;
const STANDALONE_DIR_CACHE_TTL_MS = 30 * 60 * 1000;
const SUBAGENT_STATIC_AGE_MS = 72 * 3600 * 1000; // 纯子代理静止超过 72h 后免重复 StatUri（forceRefresh 除外）
const STAT_CONCURRENCY = 32;
const DEFAULT_INDEX_CONCURRENCY = 16;

function resetIndexerRuntimeCaches() {
  cachedStandaloneDir = '';
  cachedStandaloneDirAt = 0;
}

function encodeFileUriSegment(seg) {
  return encodeURIComponent(seg).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

/**
 * 按 RFC 8089 规范构造 file:// URI：
 * - POSIX 路径 (/Users/...) 产出 file:///Users/...（绝不拼出 file:////Users/...）
 * - Windows 盘符路径 (C:\Users\...) 产出 file:///C:/Users/...（保留盘符冒号，逐段 percent-encode 空格/中文/#/%/?）
 * - Windows UNC 路径 (\\host\share\...) 产出 file://host/share/...
 */
function pathToFileUri(fsPath) {
  const raw = String(fsPath || '').trim();
  if (!raw) return '';
  if (/^file:\/\//i.test(raw)) return raw;

  const normalized = raw.replace(/\\/g, '/');

  // 1. Windows UNC 路径（仅原生 \\host\share 视为 UNC，避免 POSIX //Users/... 被误判为主机名）
  if (raw.startsWith('\\\\')) {
    const withoutLeading = normalized.replace(/^\/+/, '');
    const parts = withoutLeading.split('/').filter((s) => s.length > 0);
    if (parts.length === 0) return 'file:///';
    const host = encodeFileUriSegment(parts[0]);
    const rest = parts.slice(1).map(encodeFileUriSegment).join('/');
    return rest ? `file://${host}/${rest}` : `file://${host}/`;
  }

  // 2. Windows 盘符路径 (C:/... 或 /C:/...)
  const driveMatch = normalized.match(/^\/?([A-Za-z]:)(?:\/(.*))?$/);
  if (driveMatch) {
    const drive = driveMatch[1];
    const restRaw = driveMatch[2] || '';
    const encodedRest = restRaw
      .split('/')
      .filter((s) => s.length > 0)
      .map(encodeFileUriSegment)
      .join('/');
    return encodedRest ? `file:///${drive}/${encodedRest}` : `file:///${drive}/`;
  }

  // 3. POSIX 绝对路径 (/Users/...)
  const stripped = normalized.replace(/^\/+/, '');
  const encodedParts = stripped
    .split('/')
    .filter((s) => s.length > 0)
    .map(encodeFileUriSegment)
    .join('/');
  return `file:///${encodedParts}`;
}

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

const DISCOVER_CACHE_TTL_MS = 45000;
// 7d / 30d 等以今日零点为起点的环比窗口，其上一周期起点 (2*startMs - nowMs) 会随 Date.now() 逐毫秒前移；
// 在 45s 发现缓存有效期内最大漂移不超过 45s，而 lookbackFloorMs(12h) 与 staleSkipAgeMs(24h) 均具备小时级冗余，
// 引入等长漂移容差可彻底避免 7d / 30d 重复同步时的缓存击穿与幽灵续跑。
const LOOKBACK_DRIFT_TOLERANCE_MS = DISCOVER_CACHE_TTL_MS;

/**
 * 计算会话发现与增量索引所需的有效回溯窗口起点：
 * 启用环比（includePreviousPeriod）时自动向前扩展一个等长周期 [startMs - spanMs, startMs]，
 * 确保 24h / 7d / 30d 及自选区间的上期 KPI 对比口径完全对称。
 */
function resolveSyncLookbackBounds({
  rangeStartMs,
  rangeEndMs,
  includePreviousPeriod = false,
  lookbackStartMs = null,
  nowMs = Date.now()
} = {}) {
  const parsedStart =
    rangeStartMs !== null && rangeStartMs !== undefined && rangeStartMs !== ''
      ? Number(rangeStartMs)
      : NaN;
  const parsedEnd =
    rangeEndMs !== null && rangeEndMs !== undefined && rangeEndMs !== ''
      ? Number(rangeEndMs)
      : NaN;
  const rawStart = Number.isFinite(parsedStart) && parsedStart > 0 ? parsedStart : nowMs - 24 * 3600000;
  const rawEnd = Number.isFinite(parsedEnd) && parsedEnd > 0 ? parsedEnd : nowMs;
  const effectiveStart = Math.min(rawStart, rawEnd);
  const effectiveEnd = Math.max(rawStart, rawEnd);
  const periodSpanMs = Math.max(0, effectiveEnd - effectiveStart);
  let effectiveLookbackStartMs =
    includePreviousPeriod && periodSpanMs > 0
      ? Math.max(0, effectiveStart - periodSpanMs)
      : effectiveStart;
  const parsedLookback =
    lookbackStartMs !== null && lookbackStartMs !== undefined && lookbackStartMs !== ''
      ? Number(lookbackStartMs)
      : NaN;
  if (Number.isFinite(parsedLookback) && parsedLookback > 0) {
    effectiveLookbackStartMs = Math.min(effectiveLookbackStartMs, parsedLookback);
  }
  return {
    effectiveStart,
    effectiveEnd,
    periodSpanMs,
    effectiveLookbackStartMs
  };
}

/**
 * 全量增量会话发现引擎：
 * - 常规 24h / 7d 与深度 30d 均执行轻量 ReadDir 差集扫描，确保无摘要的纯 Subagent / Swarm `.db` 不会被漏算；
 * - 已有官方摘要时间戳或静止超过窗口期的老 `.db` 直接复用缓存，避免重复 StatUri I/O；
 * - 严禁使用 Date.now() 覆盖查看中的历史老会话 modTimeMs，防止历史 Token 被误计入近 24h。
 */
async function discoverAllConversations(options = {}) {
  const {
    forceRefresh = false,
    rangeStartMs,
    rangeEndMs,
    includePreviousPeriod = false,
    lookbackStartMs = null
  } = options;
  const discoverConvsCache = appState.discoverConvsCache;
  const activeIdSet = new Set(appState.visibleCascadeIds);
  if (appState.activeCascadeId) activeIdSet.add(appState.activeCascadeId);
  const nowMs = Date.now();
  const { effectiveLookbackStartMs } = resolveSyncLookbackBounds({
    rangeStartMs,
    rangeEndMs,
    includePreviousPeriod,
    lookbackStartMs,
    nowMs
  });
  const spanMs = Math.max(0, nowMs - effectiveLookbackStartMs);
  const needDeepFsScan = forceRefresh || spanMs > 8 * 86400000;
  const cachedLookback = Number.isFinite(discoverConvsCache.coveredLookbackStartMs)
    ? discoverConvsCache.coveredLookbackStartMs
    : Infinity;
  const cacheCoversWindow = cachedLookback <= effectiveLookbackStartMs + LOOKBACK_DRIFT_TOLERANCE_MS;

  if (
    !forceRefresh &&
    discoverConvsCache.list &&
    nowMs - discoverConvsCache.fetchedAt < DISCOVER_CACHE_TTL_MS &&
    (!needDeepFsScan || !discoverConvsCache.fastMode) &&
    cacheCoversWindow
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
  const needStandaloneRpc =
    forceRefresh || !cachedStandaloneDir || nowMs - cachedStandaloneDirAt > STANDALONE_DIR_CACHE_TTL_MS;
  const [sdRes, searchActiveRes, searchArchRes, allTrajRes] = await Promise.all([
    needStandaloneRpc
      ? callLsRpc('GetStandaloneDir', {}).catch(() => null)
      : Promise.resolve({ standaloneDir: cachedStandaloneDir }),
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
  if (sdRes?.standaloneDir) {
    cachedStandaloneDir = String(sdRes.standaloneDir);
    cachedStandaloneDirAt = Date.now();
  }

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
        createdAtMs: prev.createdAtMs || 0,
        stepCount: prev.stepCount || 0,
        hasTrajectorySummary: prev.hasTrajectorySummary || false,
        isSubagentHint: prev.isSubagentHint || false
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
    const stepCount = Number(s?.stepCount || s?.numSteps || 0) || prev.stepCount || 0;
    const isSubagentHint = Boolean(
      prev.isSubagentHint || s?.parentConversationId || s?.subagentSpec || s?.metadata?.parentConversationId
    );
    metaMap.set(cid, {
      title: s?.annotations?.title || s?.summary || prev.title || '',
      workspaceName: wsName,
      modTimeMs: Math.max(prev.modTimeMs || 0, Number.isFinite(modMs) ? modMs : 0),
      createdAtMs: Number.isFinite(crtMs) && crtMs > 0 ? crtMs : prev.createdAtMs || 0,
      stepCount,
      hasTrajectorySummary: true,
      isSubagentHint
    });
  }

  const dbStatCache = loadDbStatCache();
  const startDbEpoch = getDbStatClearEpoch();
  const statMap = new Map();

  // 始终执行轻量 ReadDir 差集扫描：
  // 1) 优先直提 ReadDir 条目自带的时间戳/大小（0 StatUri RPC）；
  // 2) 已在 metaMap 取得权威最新时间戳的主会话直接跳过 StatUri；
  // 3) 静止超过 72h 的历史无摘要子代理直接复用 dbStatCache（forceRefresh 时全量复检）；
  // 4) 剩余需 StatUri 条目通过 32 并发滑动 worker 池拉取，消除分批尾延迟气泡。
  if (sdRes?.standaloneDir) {
    const baseDir = String(sdRes.standaloneDir)
      .replace(/\\/g, '/')
      .replace(/\/scratch\/?$/i, '')
      .replace(/\/+$/, '');
    const conversationsUri = /^file:\/\//i.test(baseDir)
      ? `${baseDir}/conversations`
      : pathToFileUri(`${baseDir}/conversations`);
    const rdRes = await callLsRpc('ReadDir', {
      uri: conversationsUri,
      userInitiated: false
    }).catch(() => null);

    const toStatEntries = [];
    const scanNowMs = Date.now();
    let inlineStatDirty = false;
    for (const ent of rdRes?.entries || []) {
      const uri = ent?.uri || '';
      const m = uri.match(/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/i);
      if (!m) continue;
      const cid = m[1];

      // 优先利用 ReadDir 条目自带的 modTime / size，直接省去 StatUri 往返
      const entModIso = ent?.modTime || ent?.modifiedTime || ent?.lastModifiedTime || '';
      const entModMs = entModIso ? fastParseIsoMs(entModIso) : NaN;
      const entSize = Number(ent?.size ?? ent?.sizeBytes ?? 0) || 0;
      if (Number.isFinite(entModMs) && entModMs > 0) {
        statMap.set(cid, { modTimeMs: entModMs, sizeBytes: entSize });
        if (getDbStatClearEpoch() === startDbEpoch) {
          dbStatCache[cid] = { m: entModMs, s: entSize };
          inlineStatDirty = true;
        }
        continue;
      }

      if (metaMap.has(cid) && (metaMap.get(cid).modTimeMs || 0) > 0) {
        continue;
      }

      const cachedSt = dbStatCache[cid];
      if (!forceRefresh && cachedSt && cachedSt.m > 0 && scanNowMs - cachedSt.m > SUBAGENT_STATIC_AGE_MS) {
        statMap.set(cid, { modTimeMs: cachedSt.m, sizeBytes: cachedSt.s || 0 });
        continue;
      }

      toStatEntries.push([cid, uri]);
    }

    if (toStatEntries.length > 0) {
      let statDirty = inlineStatDirty;
      let nextStatIdx = 0;
      const statWorkers = [];
      const workerCount = Math.min(STAT_CONCURRENCY, toStatEntries.length);

      const runStatWorker = async () => {
        while (nextStatIdx < toStatEntries.length) {
          const idx = nextStatIdx++;
          const [cid, uri] = toStatEntries[idx];
          const st = await callLsRpc('StatUri', { uri, userInitiated: false }).catch(() => null);
          if (!st) continue;
          const modMs = st.modTime ? fastParseIsoMs(st.modTime) : 0;
          const sizeBytes = Number(st.size || 0) || 0;
          const validMod = Number.isFinite(modMs) ? modMs : 0;
          statMap.set(cid, { modTimeMs: validMod, sizeBytes });
          if (getDbStatClearEpoch() === startDbEpoch) {
            const liveDbStatCache = loadDbStatCache();
            liveDbStatCache[cid] = { m: validMod, s: sizeBytes };
            statDirty = true;
          }
        }
      };

      for (let w = 0; w < workerCount; w++) {
        statWorkers.push(runStatWorker());
      }
      await Promise.all(statWorkers);
      if (statDirty && getDbStatClearEpoch() === startDbEpoch) {
        scheduleSaveDbStatCache();
      }
    } else if (inlineStatDirty && getDbStatClearEpoch() === startDbEpoch) {
      scheduleSaveDbStatCache();
    }
  }

  const latestDbStatCache = loadDbStatCache();
  const latestIndexCacheConvs = loadGlobalIndexCache().convs || {};
  const allIds = new Set([
    ...metaMap.keys(),
    ...statMap.keys(),
    ...Object.keys(latestIndexCacheConvs),
    ...appState.sessionCaches.keys(),
    ...activeIdSet
  ]);

  const list = [];
  for (const id of allIds) {
    appState.knownConversationIds.add(id);
    const meta = metaMap.get(id);
    const st =
      statMap.get(id) ||
      (latestDbStatCache[id] ? { modTimeMs: latestDbStatCache[id].m, sizeBytes: latestDbStatCache[id].s } : null);
    const prevIdx = latestIndexCacheConvs[id];
    const liveStepTs = getLatestLiveStepTimestampMs(id);
    const modTimeMs = Math.max(st?.modTimeMs || 0, meta?.modTimeMs || 0, prevIdx?.m || 0, liveStepTs);
    list.push({
      id,
      modTimeMs,
      sizeBytes: st?.sizeBytes || prevIdx?.s || 0,
      createdAtMs: meta?.createdAtMs || prevIdx?.c || 0,
      title: meta?.title || prevIdx?.t || '',
      workspaceName: meta?.workspaceName || prevIdx?.w || '未绑定工作区',
      stepCount: meta?.stepCount || 0,
      hasTrajectorySummary: Boolean(meta?.hasTrajectorySummary),
      isSubagentHint: Boolean(meta?.isSubagentHint)
    });
  }

  list.sort((a, b) => b.modTimeMs - a.modTimeMs);
  appState.discoverConvsCache = {
    list,
    fastMode: !needDeepFsScan,
    fetchedAt: Date.now(),
    coveredLookbackStartMs: effectiveLookbackStartMs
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

  // 若提供原始 steps 数组或按需补采的 stepEntries ({ stepIndex, step })，
  // 补采未进入 generatorMetadata 的独立 modelUsage（如 /compact 压缩调用），双重去重并保留真实绝对步号
  const stepEntries = Array.isArray(options.stepEntries)
    ? options.stepEntries
    : Array.isArray(options.steps)
      ? options.steps.map((step, stepIndex) => ({ stepIndex, step }))
      : null;

  if (stepEntries && stepEntries.length > 0) {
    for (let ei = 0; ei < stepEntries.length; ei++) {
      const entry = stepEntries[ei];
      const idx = Number(entry?.stepIndex);
      const s = entry?.step;
      if (!Number.isInteger(idx) || idx < 0 || !s) continue;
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

function mergeStepRanges(rawRanges, maxStepIdx) {
  const cleaned = [];
  for (const r of rawRanges || []) {
    if (!Array.isArray(r) || r.length < 2) continue;
    const s = Math.max(0, Math.floor(Number(r[0])));
    const e = Math.min(Math.max(0, maxStepIdx), Math.floor(Number(r[1])));
    if (Number.isFinite(s) && Number.isFinite(e) && s <= e) {
      cleaned.push([s, e]);
    }
  }
  if (cleaned.length <= 1) return cleaned;
  cleaned.sort((a, b) => a[0] - b[0]);
  const merged = [cleaned[0]];
  for (let i = 1; i < cleaned.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = cleaned[i];
    if (cur[0] <= prev[1] + 30) {
      if (cur[1] > prev[1]) prev[1] = cur[1];
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/**
 * 识别脱离前端 LRU 内存的历史会话是否包含未入 generatorMetadata 的 /compact 检查点步，
 * 返回需按需补采的最小步骤区间列表（普通未压缩会话返回空数组，0 额外 RPC 开销）。
 */
function detectCompactFetchRanges(gmList = [], metaRes = null, existingEntry = null, liveCache = null, maxStepIdx = 0) {
  const ranges = [];
  const md = metaRes?.metadata || {};

  // 1. 历史缓存记录的已知 checkpoint 步号
  if (Array.isArray(existingEntry?.cpIdx) && existingEntry.cpIdx.length > 0) {
    for (const idx of existingEntry.cpIdx) {
      if (Number.isInteger(idx) && idx >= 0) ranges.push([idx, idx]);
    }
  }
  // 2. 元数据显式返回的 checkpoint 步号
  if (Array.isArray(md.checkpointStepIndices) && md.checkpointStepIndices.length > 0) {
    for (const idx of md.checkpointStepIndices) {
      if (Number.isInteger(idx) && idx >= 0) ranges.push([idx, idx]);
    }
  }

  // 3. 扫描 generatorMetadata 的 Prompt Token 断崖式下降（/compact 特征：较上一次有效调用下降 >= 35% 且步号存在间隙）
  let prevPrompt = 0;
  let prevLastStepIdx = -1;
  let maxGmStepIdx = -1;
  for (let i = 0; i < gmList.length; i++) {
    const gm = gmList[i];
    const cm = gm?.chatModel;
    if (!cm) continue;
    const stepIndices = Array.isArray(gm.stepIndices) ? gm.stepIndices : [];
    const firstIdx = stepIndices.length > 0 ? Number(stepIndices[0]) : -1;
    const lastIdx = stepIndices.length > 0 ? Number(stepIndices[stepIndices.length - 1]) : firstIdx;
    if (lastIdx > maxGmStepIdx) maxGmStepIdx = lastIdx;

    const u = cm.usage || {};
    const promptTok =
      (parseInt(u.inputTokens || '0', 10) || 0) +
      (parseInt(u.cacheReadTokens || '0', 10) || 0) +
      (parseInt(u.cacheCreationInputTokens || '0', 10) || 0);
    const estCtx = Number(cm.chatStartMetadata?.contextWindowMetadata?.estimatedTokensUsed || 0) || 0;
    const effectiveCtx = promptTok > 0 ? promptTok : estCtx;
    if (effectiveCtx <= 0) continue;

    if (
      prevPrompt >= 12000 &&
      effectiveCtx <= prevPrompt * 0.65 &&
      prevLastStepIdx >= 0 &&
      firstIdx > prevLastStepIdx + 1
    ) {
      ranges.push([prevLastStepIdx + 1, firstIdx - 1]);
    }
    prevPrompt = effectiveCtx;
    if (lastIdx >= 0) prevLastStepIdx = lastIdx;
  }

  // 4. 尾部存在未进入 generatorMetadata 的新步骤（例如会话末尾刚执行过 /compact）
  const metaNumSteps = Number(metaRes?.numSteps || 0);
  if (metaNumSteps > 0 && maxGmStepIdx >= 0 && metaNumSteps - 1 > maxGmStepIdx) {
    ranges.push([maxGmStepIdx + 1, metaNumSteps - 1]);
  }

  // 5. 已知发生过压缩（LRU 淘汰后仍保留的 computed.compactionCount / 历史 cp 标记 / 元数据标记）但未能定位精确区间时全量补采
  const knownCompacted = Boolean(
    existingEntry?.cp ||
      (liveCache?.computed?.compactionCount || 0) > 0 ||
      md.hasCheckpoint ||
      (Number(md.compactionCount || 0) || 0) > 0
  );
  if (knownCompacted && ranges.length === 0 && maxStepIdx >= 0) {
    ranges.push([0, maxStepIdx]);
  }

  return mergeStepRanges(ranges, Math.max(maxStepIdx, metaNumSteps - 1, 0));
}

async function fetchCompactStepEntries(cascadeId, ranges) {
  if (!Array.isArray(ranges) || ranges.length === 0) return [];
  const fetchedMap = new Map();
  let coveredUntil = -1;
  let pagesFetched = 0;
  const MAX_PAGES = 20;

  for (const [rStart, rEnd] of ranges) {
    let cursor = Math.max(rStart, coveredUntil + 1);
    let pageSizeHint = 0;
    while (cursor <= rEnd && pagesFetched < MAX_PAGES) {
      pagesFetched++;
      const resp = await callLsRpc('GetCascadeTrajectorySteps', {
        cascadeId,
        stepOffset: cursor
      }).catch(() => null);
      const pageSteps = resp?.steps || [];
      if (pageSteps.length === 0) break;
      if (pageSizeHint === 0) pageSizeHint = pageSteps.length;
      for (let j = 0; j < pageSteps.length; j++) {
        fetchedMap.set(cursor + j, pageSteps[j]);
      }
      coveredUntil = Math.max(coveredUntil, cursor + pageSteps.length - 1);
      cursor += pageSteps.length;
      if (pageSteps.length < Math.min(50, pageSizeHint)) break;
    }
  }

  const out = [];
  for (const [stepIndex, step] of fetchedMap.entries()) {
    out.push({ stepIndex, step });
  }
  out.sort((a, b) => a.stepIndex - b.stepIndex);
  return out;
}

function collectCheckpointStepIndices(stepEntries, gmList = []) {
  const coveredMsgIds = new Set();
  const coveredGmSteps = new Set();
  for (let i = 0; i < gmList.length; i++) {
    const gm = gmList[i];
    const msgId = gm?.chatModel?.usage?.messageId;
    if (msgId) coveredMsgIds.add(msgId);
    if (Array.isArray(gm?.stepIndices)) {
      for (let si = 0; si < gm.stepIndices.length; si++) {
        if (typeof gm.stepIndices[si] === 'number') coveredGmSteps.add(gm.stepIndices[si]);
      }
    }
  }

  const indices = [];
  for (const { stepIndex, step } of stepEntries || []) {
    if (!step) continue;
    const isCp = step.type === 'CORTEX_STEP_TYPE_CHECKPOINT' || Boolean(step.checkpoint);
    if (isCp) {
      indices.push(stepIndex);
      continue;
    }
    const mu = step.metadata?.modelUsage;
    if (!mu) continue;
    if (mu.messageId && coveredMsgIds.has(mu.messageId)) continue;
    if (!mu.messageId && coveredGmSteps.has(stepIndex)) continue;
    const tok =
      (parseInt(mu.inputTokens || '0', 10) || 0) +
      (parseInt(mu.cacheReadTokens || '0', 10) || 0) +
      (parseInt(mu.cacheCreationInputTokens || '0', 10) || 0) +
      (parseInt(mu.outputTokens || mu.responseOutputTokens || '0', 10) || 0);
    if (tok > 0) {
      indices.push(stepIndex);
    }
  }
  return [...new Set(indices)].sort((a, b) => a - b).slice(0, 16);
}

function buildTurnSampleStepIndices(maxStepIdx, sampleCount = 12) {
  const sampleSteps = [];
  for (let k = 1; k <= sampleCount; k++) {
    sampleSteps.push(Math.min(maxStepIdx, Math.round((maxStepIdx * k) / (sampleCount + 1))));
  }
  return [...new Set(sampleSteps)];
}

async function indexSingleConversation(convInfo, options = {}) {
  const { id } = convInfo;
  const forceRefresh = !!options.forceRefresh;
  const activeCascadeId = appState.activeCascadeId;
  const existingEntry = loadGlobalIndexCache().convs?.[id];
  const liveCache = appState.sessionCaches.get(id);
  const liveSteps = !liveCache?.evictedRaw && Array.isArray(liveCache?.steps) ? liveCache.steps : null;

  // 1. 内存直通优化：当前/最近已完整同步的活跃会话直接零 RPC 复用内存 generatorMetadata 与 steps
  const canReuseLiveGm = Boolean(
    !forceRefresh &&
      liveCache &&
      !liveCache.evictedRaw &&
      liveCache.isHydrated &&
      Array.isArray(liveCache.generatorMetadata) &&
      liveCache.generatorMetadata.length > 0 &&
      (liveCache.lastFetchAt || 0) >= (convInfo.modTimeMs || 0)
  );

  // 2. 元数据完备剪枝：已由 trajectorySummaries 提供完整基础元数据的主会话跳过冗余 GetConversationMetadata RPC
  const hasCompleteSummaryMeta = Boolean(
    !forceRefresh &&
      convInfo.hasTrajectorySummary &&
      (convInfo.createdAtMs || 0) > 0 &&
      Boolean(convInfo.title) &&
      Boolean(convInfo.workspaceName) &&
      convInfo.workspaceName !== '未绑定工作区' &&
      (convInfo.stepCount || 0) > 0 &&
      !convInfo.isSubagentHint
  );

  // 3. 长跨度会话前瞻并发：无 liveSteps 且已知跨度 > 2h、步数 > 4 时，在首轮并发中一并拉取 GetTrajectoryTurns 省掉一趟串行 RTT
  const preEstimatedMaxStep = Math.max(0, (convInfo.stepCount || 0) - 1);
  const canPrefetchTurns = Boolean(
    !liveSteps?.length &&
      (convInfo.createdAtMs || 0) > 0 &&
      (convInfo.modTimeMs || 0) - convInfo.createdAtMs > 2 * 3600 * 1000 &&
      preEstimatedMaxStep > 4
  );

  const [metaRes, firstGmRes, prefetchedTurnsRes] = await Promise.all([
    hasCompleteSummaryMeta
      ? Promise.resolve(null)
      : callLsRpc('GetConversationMetadata', { conversationId: id }).catch(() => null),
    canReuseLiveGm
      ? Promise.resolve(null)
      : callLsRpc('GetCascadeTrajectoryGeneratorMetadata', {
          cascadeId: id,
          generatorMetadataOffset: 0
        }).catch(() => null),
    canPrefetchTurns
      ? callLsRpc('GetTrajectoryTurns', {
          cascadeId: id,
          stepIndices: buildTurnSampleStepIndices(preEstimatedMaxStep, 12)
        }).catch(() => null)
      : Promise.resolve(null)
  ]);

  let gmList = canReuseLiveGm ? liveCache.generatorMetadata : firstGmRes?.generatorMetadata || [];
  // 与 cascade-sync 保持一致：单页 >= 50 条即按实际首页 pageSize 动态翻页，杜绝超长会话被静默截断
  if (!canReuseLiveGm && gmList.length >= 50) {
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
  const isSubagent =
    md.parentConversationId || md.subagentSpec || (!metaRes && convInfo.isSubagentHint) ? 1 : 0;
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

  const effectiveNumSteps = Number(metaRes?.numSteps || convInfo.stepCount || 0);
  let maxStepIdx = effectiveNumSteps - 1;
  for (const gm of gmList) {
    if (Array.isArray(gm?.stepIndices) && gm.stepIndices.length > 0) {
      const tail = gm.stepIndices[gm.stepIndices.length - 1];
      if (tail > maxStepIdx) maxStepIdx = tail;
    }
  }
  maxStepIdx = Math.max(1, maxStepIdx);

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

  // 空会话快速短路：无模型调用且无压缩记录时直接跳过 compact 补采与 turns 锚点 RPC
  const hasAnyGmOrKnownCompact = Boolean(
    gmList.length > 0 ||
      existingEntry?.cp ||
      (liveCache?.computed?.compactionCount || 0) > 0 ||
      md.hasCheckpoint ||
      (Number(md.compactionCount || 0) || 0) > 0
  );

  let effectiveStepEntries = null;
  let turnsResp = prefetchedTurnsRes;

  if (liveSteps && liveSteps.length > 0) {
    effectiveStepEntries = liveSteps.map((step, stepIndex) => ({ stepIndex, step }));
  } else if (hasAnyGmOrKnownCompact) {
    const metaForCompact = metaRes || (effectiveNumSteps > 0 ? { numSteps: effectiveNumSteps, metadata: md } : null);
    const compactRanges = detectCompactFetchRanges(
      gmList,
      metaForCompact,
      existingEntry,
      liveCache,
      maxStepIdx
    );
    const needTurnsRpc = Boolean(
      !canPrefetchTurns &&
        exactStepTsMap.size === 0 &&
        modTimeMs - createdAtMs > 2 * 3600 * 1000 &&
        maxStepIdx > 4
    );

    // 将 compact 步补采与长跨度 turns 采样合并并行，消除串行等待
    const [fetchedEntries, fetchedTurns] = await Promise.all([
      compactRanges.length > 0 ? fetchCompactStepEntries(id, compactRanges) : Promise.resolve(null),
      needTurnsRpc
        ? callLsRpc('GetTrajectoryTurns', {
            cascadeId: id,
            stepIndices: buildTurnSampleStepIndices(maxStepIdx, 12)
          }).catch(() => null)
        : Promise.resolve(null)
    ]);

    if (fetchedEntries && fetchedEntries.length > 0) {
      effectiveStepEntries = fetchedEntries;
    }
    if (fetchedTurns) {
      turnsResp = fetchedTurns;
    }
  }

  const anchors = [{ step: 0, ts: createdAtMs }];
  if (exactStepTsMap.size === 0 && turnsResp?.turns?.length > 0) {
    for (const t of turnsResp.turns) {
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
  if (exactStepTsMap.size === 0 && effectiveStepEntries && effectiveStepEntries.length > 0) {
    for (const { stepIndex, step } of effectiveStepEntries) {
      const m = step?.metadata;
      const iso = m?.completedAt || m?.finishedGeneratingAt || m?.createdAt;
      if (!iso) continue;
      const ts = fastParseIsoMs(iso);
      if (Number.isFinite(ts) && ts > 0) {
        anchors.push({ step: stepIndex, ts });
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

  const buckets = buildQuarterBucketsFromData(gmList, estimateTimestampMs, {
    stepEntries: effectiveStepEntries
  });
  const cpIndices = collectCheckpointStepIndices(effectiveStepEntries, gmList);
  const hasCompactFlag =
    cpIndices.length > 0 ||
    Boolean(existingEntry?.cp) ||
    Boolean((liveCache?.computed?.compactionCount || 0) > 0)
      ? 1
      : 0;
  const persistedCpIdx =
    cpIndices.length > 0
      ? cpIndices
      : Array.isArray(existingEntry?.cpIdx) && existingEntry.cpIdx.length > 0
        ? existingEntry.cpIdx
        : undefined;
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

  const indexedRecord = {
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
  if (hasCompactFlag) indexedRecord.cp = 1;
  if (persistedCpIdx) indexedRecord.cpIdx = persistedCpIdx;
  return indexedRecord;
}

/**
 * 增量同步目标时间段内的跨会话使用索引：
 * - 优先同步当前展示区间内的高频/最新会话，其次再同步上期环比历史会话；
 * - 支持 onBatchReady 渐进式流式回调（首批及当前期完成即刻渲染，体感秒出数据）；
 * - 支持并发更宽区间 / 环比扩展窗口 / 强制刷新自动排队续跑，且飞行中动态挂载新回调监听。
 */
async function syncGlobalUsageData({
  rangeStartMs,
  rangeEndMs,
  includePreviousPeriod = false,
  lookbackStartMs = null,
  forceRefresh = false,
  concurrency = DEFAULT_INDEX_CONCURRENCY,
  onProgress = null,
  onBatchReady = null
} = {}) {
  const { effectiveStart, effectiveEnd, effectiveLookbackStartMs } = resolveSyncLookbackBounds({
    rangeStartMs,
    rangeEndMs,
    includePreviousPeriod,
    lookbackStartMs
  });
  const effectiveConcurrency = Math.max(2, Math.min(24, Math.floor(Number(concurrency) || DEFAULT_INDEX_CONCURRENCY)));

  if (appState.globalSyncInFlight) {
    // 飞行中接入新调用方的进度与渐进刷新回调（例如后台预热期间用户突然点开汇总面板）
    if (activeSyncMeta) {
      if (typeof onProgress === 'function') activeSyncMeta.progressListeners.add(onProgress);
      if (typeof onBatchReady === 'function') activeSyncMeta.batchListeners.add(onBatchReady);
    }

    const needsFollowup =
      !activeSyncMeta ||
      effectiveLookbackStartMs < activeSyncMeta.syncStartMs - LOOKBACK_DRIFT_TOLERANCE_MS ||
      (forceRefresh && !activeSyncMeta.forceRefresh);
    if (needsFollowup) {
      pendingSyncRequest = {
        rangeStartMs: pendingSyncRequest
          ? Math.min(pendingSyncRequest.rangeStartMs, effectiveStart)
          : effectiveStart,
        rangeEndMs: Math.max(pendingSyncRequest?.rangeEndMs || 0, effectiveEnd),
        includePreviousPeriod: Boolean(
          pendingSyncRequest?.includePreviousPeriod || includePreviousPeriod
        ),
        lookbackStartMs: pendingSyncRequest
          ? Math.min(pendingSyncRequest.lookbackStartMs, effectiveLookbackStartMs)
          : effectiveLookbackStartMs,
        forceRefresh: Boolean(pendingSyncRequest?.forceRefresh || forceRefresh),
        concurrency: Math.max(pendingSyncRequest?.concurrency || 0, effectiveConcurrency),
        onProgress: onProgress || pendingSyncRequest?.onProgress || null,
        onBatchReady: onBatchReady || pendingSyncRequest?.onBatchReady || null
      };
    }
    const firstRes = await appState.globalSyncInFlight;
    if (!needsFollowup || appState.isDisposed) {
      return firstRes;
    }
    let combinedRes = {
      totalDiscovered: firstRes?.totalDiscovered || 0,
      syncedCount: firstRes?.syncedCount || 0
    };
    while (!appState.isDisposed) {
      if (appState.globalSyncInFlight) {
        const followRes = await appState.globalSyncInFlight;
        combinedRes = {
          totalDiscovered: followRes?.totalDiscovered || combinedRes.totalDiscovered,
          syncedCount: combinedRes.syncedCount + (followRes?.syncedCount || 0)
        };
        if (!pendingSyncRequest) break;
        continue;
      }
      if (pendingSyncRequest) {
        const nextReq = pendingSyncRequest;
        pendingSyncRequest = null;
        const nextRes = await syncGlobalUsageData(nextReq);
        combinedRes = {
          totalDiscovered: nextRes?.totalDiscovered || combinedRes.totalDiscovered,
          syncedCount: combinedRes.syncedCount + (nextRes?.syncedCount || 0)
        };
        if (!pendingSyncRequest) break;
        continue;
      }
      break;
    }
    return combinedRes;
  }

  const progressListeners = new Set();
  const batchListeners = new Set();
  if (typeof onProgress === 'function') progressListeners.add(onProgress);
  if (typeof onBatchReady === 'function') batchListeners.add(onBatchReady);

  const emitProgress = (payload) => {
    for (const fn of progressListeners) {
      try {
        fn(payload);
      } catch {}
    }
  };
  const emitBatchReady = (payload) => {
    for (const fn of batchListeners) {
      try {
        fn(payload);
      } catch {}
    }
  };

  activeSyncMeta = {
    rangeStartMs: effectiveStart,
    syncStartMs: effectiveLookbackStartMs,
    includePreviousPeriod: !!includePreviousPeriod,
    forceRefresh: !!forceRefresh,
    progressListeners,
    batchListeners
  };
  appState.globalSyncInFlight = (async () => {
    const activeIdSet = new Set(appState.visibleCascadeIds);
    if (appState.activeCascadeId) activeIdSet.add(appState.activeCascadeId);
    const startClearEpoch = Number(loadGlobalIndexCache().clearEpoch || 0);
    const convList = await discoverAllConversations({
      forceRefresh,
      rangeStartMs: effectiveStart,
      rangeEndMs: effectiveEnd,
      includePreviousPeriod,
      lookbackStartMs: effectiveLookbackStartMs
    });

    // 每次 await 后必须重读最新 appState.globalIndexCache 引用，防跨窗口重载导致写进旧对象丢数据，或清空后复活旧代次
    const cacheAfterDiscover = loadGlobalIndexCache();
    if (Number(cacheAfterDiscover.clearEpoch || 0) !== startClearEpoch) {
      return { totalDiscovered: convList.length, syncedCount: 0 };
    }

    const lookbackFloorMs = effectiveLookbackStartMs - 12 * 3600 * 1000;
    const currentPeriodTargets = [];
    const previousPeriodTargets = [];
    let metaPatchedOnly = false;

    for (const conv of convList) {
      const existing = cacheAfterDiscover.convs[conv.id];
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
        if (conv.modTimeMs >= effectiveStart || isVisibleActive) {
          currentPeriodTargets.push(conv);
        } else {
          previousPeriodTargets.push(conv);
        }
      } else if (existing) {
        let patchedThis = false;
        if (conv.title && (!existing.t || existing.t.startsWith('会话 '))) {
          existing.t = conv.title;
          patchedThis = true;
        }
        if (conv.workspaceName && conv.workspaceName !== '未绑定工作区' && existing.w === '未绑定工作区') {
          existing.w = conv.workspaceName;
          patchedThis = true;
        }
        if (patchedThis) {
          existing.syncedAt = Math.max(Date.now(), (existing.syncedAt || 0) + 1);
          metaPatchedOnly = true;
        }
      }
    }

    // 当前展示区间会话（最新优先）排在第一梯队，上期环比会话排在第二梯队
    currentPeriodTargets.sort((a, b) => b.modTimeMs - a.modTimeMs);
    previousPeriodTargets.sort((a, b) => b.modTimeMs - a.modTimeMs);
    const currentPeriodTotal = currentPeriodTargets.length;
    const targets =
      previousPeriodTargets.length > 0
        ? currentPeriodTargets.concat(previousPeriodTargets)
        : currentPeriodTargets;

    let writtenCount = 0;
    if (targets.length > 0) {
      let nextIdx = 0;
      let doneCount = 0;
      let currentPeriodDone = 0;
      let lastNotifyAt = 0;
      let lastBatchNotifyAt = 0;
      let lastBatchWritten = 0;
      let currentPeriodMilestoneEmitted = false;
      let abortedByClear = false;

      async function worker() {
        while (nextIdx < targets.length && !abortedByClear) {
          const myIdx = nextIdx++;
          const conv = targets[myIdx];
          const isCurrentPeriodItem = myIdx < currentPeriodTotal;
          try {
            const indexed = await indexSingleConversation(conv, { forceRefresh });
            const liveCache = loadGlobalIndexCache();
            if (Number(liveCache.clearEpoch || 0) !== startClearEpoch) {
              abortedByClear = true;
              break;
            }
            liveCache.convs[conv.id] = indexed;
            writtenCount++;
          } catch {}
          doneCount++;
          if (isCurrentPeriodItem) currentPeriodDone++;
          const now = Date.now();
          if (now - lastNotifyAt > 120 || doneCount === targets.length) {
            lastNotifyAt = now;
            emitProgress({ done: doneCount, total: targets.length });
          }
          // 渐进流式刷新触发：首批就绪、当前期全部就绪、或每隔 280ms 有新数据写入时立即通知 UI 局部更新
          const hitCurrentMilestone =
            !currentPeriodMilestoneEmitted &&
            currentPeriodTotal > 0 &&
            currentPeriodDone === currentPeriodTotal &&
            doneCount < targets.length;
          const hitEarlyBatch = writtenCount >= 4 && lastBatchWritten === 0;
          const hitPeriodicBatch =
            writtenCount > lastBatchWritten && now - lastBatchNotifyAt >= 280;
          if (
            !abortedByClear &&
            writtenCount > lastBatchWritten &&
            doneCount < targets.length &&
            (hitCurrentMilestone || hitEarlyBatch || hitPeriodicBatch)
          ) {
            if (hitCurrentMilestone) currentPeriodMilestoneEmitted = true;
            lastBatchNotifyAt = now;
            lastBatchWritten = writtenCount;
            emitBatchReady({
              done: doneCount,
              total: targets.length,
              writtenCount,
              currentPeriodDone,
              currentPeriodTotal
            });
          }
        }
      }

      const workers = [];
      for (let w = 0; w < Math.min(effectiveConcurrency, targets.length); w++) {
        workers.push(worker());
      }
      await Promise.all(workers);
      if (!abortedByClear && Number(loadGlobalIndexCache().clearEpoch || 0) === startClearEpoch) {
        scheduleSaveGlobalIndexCache(false);
      }
    } else {
      if (metaPatchedOnly && Number(loadGlobalIndexCache().clearEpoch || 0) === startClearEpoch) {
        scheduleSaveGlobalIndexCache(false);
      }
      emitProgress({ done: 0, total: 0 });
    }

    return {
      totalDiscovered: convList.length,
      syncedCount: writtenCount
    };
  })().finally(() => {
    appState.globalSyncInFlight = null;
    activeSyncMeta = null;
  });

  let res;
  try {
    res = await appState.globalSyncInFlight;
  } catch (err) {
    pendingSyncRequest = null;
    throw err;
  }
  if (pendingSyncRequest && !appState.isDisposed) {
    const nextReq = pendingSyncRequest;
    pendingSyncRequest = null;
    const nextRes = await syncGlobalUsageData(nextReq);
    return {
      totalDiscovered: nextRes?.totalDiscovered || res?.totalDiscovered || 0,
      syncedCount: (res?.syncedCount || 0) + (nextRes?.syncedCount || 0)
    };
  }
  return res;
}

module.exports = {
  pathToFileUri,
  cleanWorkspaceDisplayName,
  getLatestLiveStepTimestampMs,
  resolveNearestStepTimestamp,
  resolveSyncLookbackBounds,
  resetIndexerRuntimeCaches,
  discoverAllConversations,
  detectCompactFetchRanges,
  buildQuarterBucketsFromData,
  buildHourlyBucketsFromGmList: buildQuarterBucketsFromData,
  indexSingleConversation,
  syncGlobalUsageData
};
