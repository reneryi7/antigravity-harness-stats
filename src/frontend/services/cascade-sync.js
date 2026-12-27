'use strict';

const {
  appState,
  runtimeHooks,
  getSessionCache,
  setSessionCache,
  pruneSessionCachesLru
} = require('../core/state');
const { fastParseIsoMs } = require('../core/formatters');
const { callLsRpc } = require('./rpc-client');
const { computeTrajectoryStats } = require('../engines/trajectory-stats');

function isCompactSlashStep(step) {
  if (!step?.userInput?.items) return false;
  for (const it of step.userInput.items) {
    const cmdName = it?.item?.slashCommand?.info?.name || it?.slashCommand?.info?.name || '';
    if (cmdName === 'compact') return true;
  }
  return false;
}

/** 判断当前缓存尾部是否包含未完成步骤或正在进行的 /compact 压缩 */
function hasPendingOrCompactingSteps(steps = []) {
  if (steps.length === 0) return false;
  const start = Math.max(0, steps.length - 6);
  let sawRecentCompactCmd = false;
  let sawCheckpointDoneAfterCompact = false;

  for (let i = start; i < steps.length; i++) {
    const s = steps[i];
    const st = s?.status || '';
    if (
      st &&
      st !== 'CORTEX_STEP_STATUS_DONE' &&
      st !== 'CORTEX_STEP_STATUS_ERROR' &&
      st !== 'CORTEX_STEP_STATUS_CANCELED' &&
      st !== 'CORTEX_STEP_STATUS_CANCELLED'
    ) {
      return true;
    }
    if (isCompactSlashStep(s)) {
      sawRecentCompactCmd = true;
      sawCheckpointDoneAfterCompact = false;
    }
    if (
      sawRecentCompactCmd &&
      (s?.type === 'CORTEX_STEP_TYPE_CHECKPOINT' || s?.checkpoint) &&
      st === 'CORTEX_STEP_STATUS_DONE'
    ) {
      sawCheckpointDoneAfterCompact = true;
    }
  }
  return sawRecentCompactCmd && !sawCheckpointDoneAfterCompact;
}

/** 构建会话数据轻量快照签名，用于快速判断增量拉取后是否发生实质数据变化 */
function buildCascadeDataSignature(steps = [], gmList = []) {
  const sLen = steps.length;
  const gLen = gmList.length;
  let tailStepPart = '';
  const sStart = Math.max(0, sLen - 8);
  for (let i = sStart; i < sLen; i++) {
    const s = steps[i];
    if (!s) continue;
    const m = s.metadata;
    const mu = m?.modelUsage;
    tailStepPart += `|${i}:${s.type || ''}:${s.status || ''}:${m?.startedAt || ''}:${m?.completedAt || m?.finishedGeneratingAt || ''}:${mu?.inputTokens || ''}:${mu?.cacheReadTokens || ''}:${mu?.outputTokens || ''}:${s.checkpoint?.sessionSummary?.length || 0}`;
  }
  let tailGmPart = '';
  const gStart = Math.max(0, gLen - 3);
  for (let i = gStart; i < gLen; i++) {
    const cm = gmList[i]?.chatModel;
    if (!cm) continue;
    const u = cm.usage || {};
    const ctx = cm.chatStartMetadata?.contextWindowMetadata;
    const bdLen = Array.isArray(ctx?.tokenBreakdown?.children) ? ctx.tokenBreakdown.children.length : 0;
    tailGmPart += `|${i}:${u.inputTokens || 0}:${u.cacheReadTokens || 0}:${u.cacheCreationInputTokens || 0}:${u.outputTokens || u.responseOutputTokens || 0}:${u.thinkingOutputTokens || 0}:${cm.timeToFirstToken || ''}:${cm.streamingDuration || ''}:${ctx?.estimatedTokensUsed || 0}:${ctx?.maxContextTokens || 0}:${bdLen}`;
  }
  const limitsCount = appState.modelContextLimits?.size || 0;
  return `${sLen}#${gLen}@${limitsCount}${tailStepPart}${tailGmPart}`;
}

const MAX_EXTRA_PAGES = 40;

/**
 * 增量同步指定会话的 Steps 与 GeneratorMetadata
 * 性能优化：合并增量分页与尾部刷新游标，通过 Promise.all 并行发起，单次同步 RPC 请求数减半
 */
async function syncCascadeData(cascadeId, forceFull = false) {
  if (!cascadeId) return null;

  let cache = getSessionCache(cascadeId);
  const wasFreshCache = !cache;
  if (!cache || forceFull || cache.evictedRaw) {
    const preservedComputed = !forceFull && cache?.computed ? cache.computed : null;
    const preservedHydrated = !forceFull && cache ? !!cache.isHydrated : false;
    cache = {
      cascadeId,
      steps: [],
      generatorMetadata: [],
      computed: preservedComputed,
      evictedRaw: false,
      isHydrated: preservedHydrated,
      lastDataSig: '',
      dataChanged: false,
      lastChangedAt: 0,
      fetching: false,
      lastFetchAt: 0
    };
    setSessionCache(cascadeId, cache);
  }

  if (cache.fetching) return cache.computed;
  cache.fetching = true;

  try {
    const prevHydrated = !!cache.isHydrated;
    const prevGmCount = cache.generatorMetadata.length;
    const prevTotalTokens = cache.computed?.totalTokens || 0;
    const prevStatsSnap = cache.computed
      ? {
          calls: cache.computed.validCallCount ?? cache.computed.requestSteps?.length ?? 0,
          uncachedInputTokens: cache.computed.uncachedInputTokens || 0,
          cacheReadTokens: cache.computed.cacheReadTokens || 0,
          cacheCreationTokens: cache.computed.cacheCreationTokens || 0,
          outputTokens: cache.computed.outputTokens || 0,
          thinkingTokens: cache.computed.totalThinkingTokens || 0
        }
      : {
          calls: 0,
          uncachedInputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0
        };

    // 重叠回看尾部 6 步与最后 2 条 GeneratorMetadata，单趟同时完成“刷新尾部状态 + 拉取新增项”
    const stepStart = cache.steps.length > 0 ? Math.max(0, cache.steps.length - 6) : 0;
    const gmStart = cache.generatorMetadata.length > 0 ? Math.max(0, cache.generatorMetadata.length - 2) : 0;

    const [firstStepResp, firstGmResp] = await Promise.all([
      callLsRpc('GetCascadeTrajectorySteps', {
        cascadeId,
        stepOffset: stepStart
      }),
      callLsRpc('GetCascadeTrajectoryGeneratorMetadata', {
        cascadeId,
        generatorMetadataOffset: gmStart
      })
    ]);

    let firstSteps = firstStepResp?.steps || [];
    if (firstStepResp && (firstSteps.length > 0 || stepStart === 0)) {
      cache.steps.splice(stepStart, cache.steps.length - stepStart, ...firstSteps);
    } else if (firstStepResp && stepStart > 0) {
      // 会话分支或回退导致总步数短于 stepStart：从 0 全量重拉并截断旧尾部步骤
      const fullStepResp = await callLsRpc('GetCascadeTrajectorySteps', {
        cascadeId,
        stepOffset: 0
      });
      if (fullStepResp) {
        firstSteps = fullStepResp.steps || [];
        cache.steps.splice(0, cache.steps.length, ...firstSteps);
      }
    }

    // 若首次加载长会话单页返回 >= 50 条，继续向后拉齐剩余分页（提升上限支持超长 Agentic 会话）
    if (firstSteps.length >= 50) {
      const pageSize = firstSteps.length;
      let stepOffset = cache.steps.length;
      for (let page = 0; page < MAX_EXTRA_PAGES; page++) {
        const stepResp = await callLsRpc('GetCascadeTrajectorySteps', {
          cascadeId,
          stepOffset
        });
        const nextSteps = stepResp?.steps || [];
        if (nextSteps.length === 0) break;
        cache.steps.push(...nextSteps);
        stepOffset += nextSteps.length;
        if (nextSteps.length < Math.min(50, pageSize)) break;
      }
    }

    let firstGm = firstGmResp?.generatorMetadata || [];
    if (firstGmResp && (firstGm.length > 0 || gmStart === 0)) {
      cache.generatorMetadata.splice(gmStart, cache.generatorMetadata.length - gmStart, ...firstGm);
    } else if (firstGmResp && gmStart > 0) {
      // 会话分支或回退导致 GM 数量短于 gmStart：从 0 全量重拉并截断旧尾部记录
      const fullGmResp = await callLsRpc('GetCascadeTrajectoryGeneratorMetadata', {
        cascadeId,
        generatorMetadataOffset: 0
      });
      if (fullGmResp) {
        firstGm = fullGmResp.generatorMetadata || [];
        cache.generatorMetadata.splice(0, cache.generatorMetadata.length, ...firstGm);
      }
    }

    if (firstGm.length >= 50) {
      const gmPageSize = firstGm.length;
      let gmOffset = cache.generatorMetadata.length;
      for (let page = 0; page < MAX_EXTRA_PAGES; page++) {
        const gmResp = await callLsRpc('GetCascadeTrajectoryGeneratorMetadata', {
          cascadeId,
          generatorMetadataOffset: gmOffset
        });
        const nextGm = gmResp?.generatorMetadata || [];
        if (nextGm.length === 0) break;
        cache.generatorMetadata.push(...nextGm);
        gmOffset += nextGm.length;
        if (nextGm.length < Math.min(50, gmPageSize)) break;
      }
    }

    cache.lastFetchAt = Date.now();
    cache.isHydrated = true;
    const nextSig = buildCascadeDataSignature(cache.steps, cache.generatorMetadata);
    if (!forceFull && cache.computed && cache.lastDataSig === nextSig) {
      cache.dataChanged = false;
      return cache.computed;
    }

    cache.lastDataSig = nextSig;
    cache.dataChanged = true;
    cache.lastChangedAt = cache.lastFetchAt;
    cache.computed = computeTrajectoryStats(cache.steps, cache.generatorMetadata);
    pruneSessionCachesLru();

    // 若当前会话新增了模型调用或产生了新的 Token 消耗，精确记入当前登录账号的小时统计并通知配额刷新
    // 同时识别“刚刚创建的新会话首轮调用”（已预热或首步创建时间在 90s 内），避免漏记首轮或误记历史会话
    const firstStepIso = cache.steps[0]?.metadata?.createdAt || cache.steps[0]?.metadata?.startedAt || '';
    const firstStepMs = firstStepIso ? fastParseIsoMs(firstStepIso) : NaN;
    const isBrandNewFirstCall =
      wasFreshCache &&
      cache.generatorMetadata.length > 0 &&
      cache.generatorMetadata.length <= 2 &&
      Number.isFinite(firstStepMs) &&
      Date.now() - firstStepMs <= 90 * 1000;

    const hasGrowth =
      cache.generatorMetadata.length > prevGmCount || (cache.computed?.totalTokens || 0) > prevTotalTokens;
    const shouldRecordDelta = hasGrowth && (prevHydrated || isBrandNewFirstCall);

    if (cache.computed && typeof runtimeHooks.onLiveAccountTokenDelta === 'function') {
      const nextThink =
        cache.computed.totalThinkingTokens ??
        (cache.computed.modelBreakdown || []).reduce((s, m) => s + (m.thinkingTokens || 0), 0);
      const snapshotPayload = {
        isSnapshot: true,
        baselineOnly: !shouldRecordDelta,
        prevBaseline: prevHydrated ? prevStatsSnap : null,
        calls: cache.computed.validCallCount ?? cache.computed.requestSteps?.length ?? 0,
        uncachedInputTokens: cache.computed.uncachedInputTokens || 0,
        cacheReadTokens: cache.computed.cacheReadTokens || 0,
        cacheCreationTokens: cache.computed.cacheCreationTokens || 0,
        outputTokens: cache.computed.outputTokens || 0,
        thinkingTokens: nextThink
      };
      if (shouldRecordDelta || snapshotPayload.calls > 0 || (cache.computed.totalTokens || 0) > 0) {
        runtimeHooks.onLiveAccountTokenDelta(cascadeId, snapshotPayload);
      }
    }
    if (shouldRecordDelta && typeof runtimeHooks.onQuotaStale === 'function') {
      runtimeHooks.onQuotaStale();
    }

    return cache.computed;
  } catch (err) {
    console.debug('[HarnessStats] syncCascadeData error:', err.message);
    return cache.computed;
  } finally {
    cache.fetching = false;
  }
}

module.exports = {
  isCompactSlashStep,
  hasPendingOrCompactingSteps,
  buildCascadeDataSignature,
  syncCascadeData
};
