'use strict';

const { appState } = require('../core/state');
const {
  fastParseIsoMs,
  parseProtoDurationSec,
  formatProviderName,
  calcPercentile
} = require('../core/formatters');
const {
  isRealModelId,
  parseModelDisplayAndEffort,
  resolveExactModelInfo
} = require('../core/model-resolver');

const TERMINAL_STEP_STATUSES = new Set([
  'CORTEX_STEP_STATUS_DONE',
  'CORTEX_STEP_STATUS_ERROR',
  'CORTEX_STEP_STATUS_CANCELED',
  'CORTEX_STEP_STATUS_CANCELLED'
]);

const stepParsedCache = new WeakMap();

const PREFIX_CACHE_MIN_STEPS = 16;
const STEP_TAIL_RESERVE = 6;
const GM_TAIL_RESERVE = 2;
const REBASE_TAIL_STEP_THRESHOLD = 20;
const REBASE_TAIL_GM_THRESHOLD = 10;

let trajectoryPrefixCache = new WeakMap();
const prefixCacheMetrics = { hits: 0, misses: 0, rebases: 0 };

function getTrajectoryPrefixCacheStats() {
  return { ...prefixCacheMetrics };
}

function clearTrajectoryPrefixCache() {
  trajectoryPrefixCache = new WeakMap();
  prefixCacheMetrics.hits = 0;
  prefixCacheMetrics.misses = 0;
  prefixCacheMetrics.rebases = 0;
}

function clampPercent(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

function getCachedUserInputLen(step) {
  if (!step || typeof step !== 'object') return 0;
  let entry = stepParsedCache.get(step);
  if (entry && entry.userTextLen !== undefined) return entry.userTextLen;
  let userTextLen = 0;
  try {
    userTextLen = JSON.stringify(step.userInput || '').length;
  } catch {}
  if (!entry) {
    entry = {};
    stepParsedCache.set(step, entry);
  }
  entry.userTextLen = userTextLen;
  return userTextLen;
}

function extractToolName(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return 'tool';
  const raw =
    toolCall.name ||
    toolCall.toolName ||
    toolCall.function?.name ||
    toolCall.commandName ||
    '';
  const clean = String(raw || '').trim();
  if (!clean) return 'tool';
  const colonIdx = clean.lastIndexOf(':');
  return colonIdx >= 0 && colonIdx < clean.length - 1 ? clean.slice(colonIdx + 1) : clean;
}

function getCachedToolInterval(step) {
  const meta = step?.metadata;
  if (!meta?.toolCall) return null;
  const status = step?.status || '';
  const isTerminal = TERMINAL_STEP_STATUSES.has(status);
  let entry = stepParsedCache.get(step);
  if (isTerminal && entry && entry.toolInterval !== undefined) {
    return entry.toolInterval;
  }

  let startMs = meta.startedAt ? fastParseIsoMs(meta.startedAt) : NaN;
  let endMs = meta.completedAt ? fastParseIsoMs(meta.completedAt) : NaN;

  if (Array.isArray(meta.internalMetadata?.statusTransitions)) {
    for (const tr of meta.internalMetadata.statusTransitions) {
      if (tr.updatedStatus === 'CORTEX_STEP_STATUS_RUNNING' && tr.timestamp) {
        startMs = fastParseIsoMs(tr.timestamp);
      } else if (TERMINAL_STEP_STATUSES.has(tr.updatedStatus) && tr.timestamp) {
        endMs = fastParseIsoMs(tr.timestamp);
      }
    }
  }

  const toolName = extractToolName(meta.toolCall);
  const isError =
    status === 'CORTEX_STEP_STATUS_ERROR' ||
    Boolean(step?.errorMessage || meta.error || meta.toolCall?.error);

  let result = null;
  if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
    const durSec = (endMs - startMs) / 1000;
    if (durSec >= 0 && durSec < 21600) {
      result = { startMs, endMs, durSec, toolName, isError };
    }
  }

  if (isTerminal) {
    if (!entry) {
      entry = {};
      stepParsedCache.set(step, entry);
    }
    entry.toolInterval = result;
  }
  return result;
}

/** 轻量区分 ASCII (~4 char/tok) 与 CJK/非 ASCII (~1.5 char/tok) 估算文本 Token */
function estimateTextTokens(str) {
  if (!str || typeof str !== 'string') return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) <= 0x7f) ascii++;
    else nonAscii++;
  }
  return Math.round(ascii * 0.25 + nonAscii * 0.65);
}

/** 仅提取会进入模型上下文的可见载荷估算 /compact 后的新增步骤 Token（排除 protobuf 元数据与时间戳） */
function getCachedPostCpStepTokens(step) {
  if (!step || typeof step !== 'object') return 0;
  const isTerminal = TERMINAL_STEP_STATUSES.has(step.status || '');
  let entry = stepParsedCache.get(step);
  if (isTerminal && entry && entry.postCpTok !== undefined) {
    return entry.postCpTok;
  }
  let tok = 0;
  try {
    const parts = [];
    if (step.userInput) parts.push(JSON.stringify(step.userInput));
    if (step.plannerResponse) {
      const pr = step.plannerResponse;
      if (typeof pr.response === 'string') parts.push(pr.response);
      else if (typeof pr.modifiedResponse === 'string') parts.push(pr.modifiedResponse);
      else parts.push(JSON.stringify(pr));
    }
    const tc = step.metadata?.toolCall;
    if (tc) {
      if (tc.name) parts.push(String(tc.name));
      if (tc.argumentsJson) parts.push(String(tc.argumentsJson));
    }
    if (step.toolResponse) parts.push(JSON.stringify(step.toolResponse));
    if (step.commandOutput) parts.push(JSON.stringify(step.commandOutput));
    if (typeof step.output === 'string') parts.push(step.output);
    else if (step.output && typeof step.output === 'object') parts.push(JSON.stringify(step.output));
    if (typeof step.text === 'string') parts.push(step.text);
    if (typeof step.content === 'string') parts.push(step.content);
    if (typeof step.errorMessage === 'string') parts.push(step.errorMessage);
    if (parts.length > 0) {
      tok = estimateTextTokens(parts.join('\n'));
    }
  } catch {}
  if (isTerminal) {
    if (!entry) {
      entry = {};
      stepParsedCache.set(step, entry);
    }
    entry.postCpTok = tok;
  }
  return tok;
}

function classifyTokenBreakdownCategory(typeStr) {
  if (!typeStr) return '';
  if (typeStr.includes('TOOL') || typeStr.includes('FUNCTION') || typeStr.includes('MCP')) {
    return 'tools';
  }
  if (
    typeStr.includes('SYSTEM') ||
    typeStr.includes('INSTRUCTION') ||
    typeStr.includes('RULE') ||
    typeStr.includes('SKILL') ||
    (typeStr.includes('PROMPT') &&
      !typeStr.includes('USER') &&
      !typeStr.includes('CHAT') &&
      !typeStr.includes('BREAKDOWN') &&
      !typeStr.includes('ROOT') &&
      !typeStr.includes('TOTAL'))
  ) {
    return 'system';
  }
  if (
    typeStr.includes('CHAT') ||
    typeStr.includes('MESSAGE') ||
    typeStr.includes('CONVERSATION') ||
    typeStr.includes('HISTORY') ||
    typeStr.includes('USER') ||
    typeStr.includes('ASSISTANT') ||
    typeStr.includes('TURN')
  ) {
    return 'messages';
  }
  return '';
}

/** 递归解析官方 tokenBreakdown 树（每次调用全新计数，杜绝旧值残留与父子重复累加，支持 0-token 容器父节点递归与类别继承） */
function parseTokenBreakdownTree(breakdownNode) {
  const acc = { system: 0, tools: 0, messages: 0, other: 0, total: 0 };
  if (!breakdownNode || typeof breakdownNode !== 'object') return acc;

  const addToCategory = (cat, amount) => {
    if (amount <= 0) return;
    if (cat === 'system' || cat === 'tools' || cat === 'messages') {
      acc[cat] += amount;
    } else {
      acc.other += amount;
    }
  };

  const visitChildren = (children, inheritedCat = '') => {
    let subtreeAdded = 0;
    for (let i = 0; i < children.length; i++) {
      const ch = children[i];
      if (!ch || typeof ch !== 'object') continue;
      const subChildren = Array.isArray(ch.children) && ch.children.length > 0 ? ch.children : null;
      const typeStr = String(ch.type || ch.name || ch.category || '').toUpperCase();
      const n = Math.max(0, Number(ch.numTokens ?? ch.tokens ?? ch.tokenCount ?? 0) || 0);
      const ownCat = classifyTokenBreakdownCategory(typeStr);
      const effectiveCat = ownCat || inheritedCat;

      // 自身 numTokens === 0 但包含子节点的父容器节点必须递归下钻，不可按 0 直接跳过
      if (n === 0 && subChildren) {
        subtreeAdded += visitChildren(subChildren, effectiveCat);
        continue;
      }

      if (ownCat) {
        // 明确分类且自身带非零 Token 的节点直接计入，不再下钻子节点避免父子重复累加
        addToCategory(ownCat, n);
        subtreeAdded += n;
      } else if (subChildren) {
        // 未明确分类的汇总容器节点优先按子节点细分累计；若子节点全为 0 则回退自身数值
        const childAdded = visitChildren(subChildren, inheritedCat);
        if (childAdded > 0) {
          subtreeAdded += childAdded;
        } else if (n > 0) {
          addToCategory(inheritedCat || 'other', n);
          subtreeAdded += n;
        }
      } else if (n > 0) {
        addToCategory(inheritedCat || 'other', n);
        subtreeAdded += n;
      }
    }
    return subtreeAdded;
  };

  if (Array.isArray(breakdownNode.children) && breakdownNode.children.length > 0) {
    visitChildren(breakdownNode.children, '');
  }
  acc.total = acc.system + acc.tools + acc.messages + acc.other;
  return acc;
}

function resolveFallbackMaxContext(latestResponseModel, rawEnum) {
  const limits = appState.modelContextLimits;
  if (limits && typeof limits.get === 'function' && limits.size > 0) {
    const cands = [latestResponseModel, rawEnum];
    for (const raw of cands) {
      if (!raw || typeof raw !== 'string') continue;
      const norm = raw.trim().toLowerCase();
      if (limits.has(norm)) return limits.get(norm);
      const dashed = norm.replace(/^model_/, '').replace(/[_\s]+/g, '-');
      if (limits.has(dashed)) return limits.get(dashed);
    }
  }
  return 256000;
}

/** 按比例将官方 tokenBreakdown 映射到目标总上下文值（保证各段之和严格等于 targetTotal） */
function scaleBreakdownToTotal(bd, targetTotal) {
  const safeTotal = Math.max(0, Math.round(targetTotal));
  if (!bd || bd.total <= 0 || safeTotal <= 0) {
    return { system: 0, tools: 0, messages: safeTotal, other: 0 };
  }
  if (bd.total === safeTotal) {
    return { system: bd.system, tools: bd.tools, messages: bd.messages, other: bd.other };
  }
  const ratio = safeTotal / bd.total;
  const sys = bd.system > 0 ? Math.round(bd.system * ratio) : 0;
  const tools = bd.tools > 0 ? Math.round(bd.tools * ratio) : 0;
  const other = bd.other > 0 ? Math.round(bd.other * ratio) : 0;
  const messages = Math.max(0, safeTotal - sys - tools - other);
  return { system: sys, tools, messages, other };
}

/** 将上下文历史采样压缩至最多 maxPoints 个点（始终保留首点、末点、峰值点与压缩点） */
function downsampleContextHistory(points, maxPoints = 24) {
  if (!Array.isArray(points) || points.length <= maxPoints) return points || [];
  const keepIndices = new Set([0, points.length - 1]);
  let peakIdx = 0;
  for (let i = 1; i < points.length; i++) {
    if (points[i].tokens > points[peakIdx].tokens) peakIdx = i;
    if (points[i].isCompact) keepIndices.add(i);
  }
  keepIndices.add(peakIdx);
  const step = (points.length - 1) / (maxPoints - 1);
  for (let k = 0; k < maxPoints && keepIndices.size < maxPoints; k++) {
    keepIndices.add(Math.round(k * step));
  }
  return [...keepIndices]
    .sort((a, b) => a - b)
    .slice(0, maxPoints)
    .map((idx) => points[idx]);
}

/** O(1) ExecutionId 哈希查找 + O(log N) 步骤索引二分查找对应轮次 */
function findTurnForStep(turns, turnByExecId, stepIdx, executionId) {
  if (turns.length === 0) return null;
  if (executionId && turnByExecId) {
    const byExec = turnByExecId.get(executionId);
    if (byExec) return byExec;
  }
  if (stepIdx >= 0) {
    let lo = 0;
    let hi = turns.length - 1;
    let matched = turns[0];
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (turns[mid].startStepIndex <= stepIdx) {
        matched = turns[mid];
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return matched;
  }
  return turns[turns.length - 1];
}

function mergeIntervals(intervals) {
  if (!intervals || intervals.length === 0) return [];
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  const merged = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i++) {
    const cur = merged[merged.length - 1];
    const next = sorted[i];
    if (next[0] <= cur[1]) {
      if (next[1] > cur[1]) cur[1] = next[1];
    } else {
      merged.push([next[0], next[1]]);
    }
  }
  return merged;
}

function sumMergedIntervalsSec(merged) {
  let totalMs = 0;
  for (let i = 0; i < merged.length; i++) {
    totalMs += merged[i][1] - merged[i][0];
  }
  return totalMs / 1000;
}

function mergeAndSumIntervalsSec(intervals) {
  if (!intervals || intervals.length === 0) return 0;
  return sumMergedIntervalsSec(mergeIntervals(intervals));
}

function createTurnRecord(turnIndex, startStepIndex, execId, step, userTextLen) {
  return {
    turnIndex,
    startStepIndex,
    endStepIndex: startStepIndex,
    executionId: execId,
    createdAt: step?.metadata?.createdAt || '',
    completedAt: userTextLen > 0 ? step?.metadata?.completedAt || step?.metadata?.createdAt || '' : '',
    userTextLen,
    stepCount: 0,
    modelStepCount: 0,
    toolStepCount: 0,
    toolErrorCount: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    totalTokens: 0,
    cacheHitRate: 0,
    modelDurationSec: 0,
    toolDurationSec: 0,
    ttftSumSec: 0,
    ttftCount: 0,
    avgTtftSec: 0,
    streamDurSec: 0,
    streamOutTok: 0,
    avgTps: 0,
    tpsIsEndToEnd: false,
    baseContextTokens: null,
    endContextTokens: 0,
    contextDeltaTokens: null,
    providerName: 'google-gemini',
    modelName: '',
    responseModel: '',
    thinkingLevel: '',
    modelVariants: []
  };
}

function isStepImmutableForPrefix(step) {
  if (!step || typeof step !== 'object') return true;
  const st = step.status || '';
  if (st) return TERMINAL_STEP_STATUSES.has(st);
  return true;
}

function createEmptyEngineState() {
  return {
    turns: [],
    turnByExecId: new Map(), // execId -> turnIndex
    latestCheckpointStep: null,
    latestCheckpointStepIdx: -1,
    checkpointStepIndices: [],
    compactionCount: 0,
    modelUsageStepIndices: [],
    mergedToolIntervals: [],
    turnMergedToolIntervals: new Map(), // turnIndex -> merged intervals
    toolBreakdownMap: new Map(),
    totalToolCalls: 0,
    totalToolErrors: 0,
    totalUncachedInput: 0,
    totalCacheRead: 0,
    totalCacheCreation: 0,
    totalOutput: 0,
    totalThinkingTokens: 0,
    totalModelDurationSec: 0,
    totalStreamingDurationSec: 0,
    totalStreamingOutputTokens: 0,
    ttftSumSec: 0,
    ttftCount: 0,
    ttftSamples: [],
    validCallCount: 0,
    failedCalls: 0,
    failedDurationSec: 0,
    firstContextMeta: null,
    latestContextMeta: null,
    latestContextStepIdx: -1,
    latestContextOrderIdx: -1,
    latestExactBreakdown: null,
    latestExactBreakdownStepIdx: -1,
    firstActualPromptTokens: 0,
    latestActualPromptTokens: 0,
    latestActualStepIdx: -1,
    latestActualOrderIdx: -1,
    latestCallOutputTokens: 0,
    latestCallThinkingTokens: 0,
    latestCallRawEnum: '',
    peakContextTokens: 0,
    rawContextHistory: [],
    latestModelDisplay: '',
    latestResponseModel: '',
    latestThinkingLevel: '',
    latestProvider: 'google-gemini',
    prevPromptTokens: 0,
    modelMap: new Map(),
    enumFallbackMap: new Map(),
    prefixEnumDeps: new Map(),
    prefixSetEnums: new Set(),
    unresolvedPrefixExecIds: new Set(),
    requestSteps: [],
    coveredMessageIds: new Set(),
    coveredStepIndices: new Set()
  };
}

function cloneEngineState(src) {
  const turns = src.turns.map((t) => ({
    ...t,
    modelVariants: t.modelVariants.slice()
  }));
  const turnMergedToolIntervals = new Map();
  for (const [k, list] of src.turnMergedToolIntervals.entries()) {
    turnMergedToolIntervals.set(k, list.slice());
  }
  const toolBreakdownMap = new Map();
  for (const [k, v] of src.toolBreakdownMap.entries()) {
    toolBreakdownMap.set(k, { ...v });
  }
  const modelMap = new Map();
  for (const [k, v] of src.modelMap.entries()) {
    modelMap.set(k, { ...v });
  }
  const enumFallbackMap = new Map();
  for (const [k, v] of src.enumFallbackMap.entries()) {
    enumFallbackMap.set(k, { ...v });
  }
  const prefixEnumDeps = new Map();
  for (const [k, v] of src.prefixEnumDeps.entries()) {
    prefixEnumDeps.set(k, v ? { ...v } : null);
  }
  return {
    turns,
    turnByExecId: new Map(src.turnByExecId),
    latestCheckpointStep: src.latestCheckpointStep,
    latestCheckpointStepIdx: src.latestCheckpointStepIdx,
    checkpointStepIndices: src.checkpointStepIndices.slice(),
    compactionCount: src.compactionCount,
    modelUsageStepIndices: src.modelUsageStepIndices.slice(),
    mergedToolIntervals: src.mergedToolIntervals.slice(),
    turnMergedToolIntervals,
    toolBreakdownMap,
    totalToolCalls: src.totalToolCalls,
    totalToolErrors: src.totalToolErrors,
    totalUncachedInput: src.totalUncachedInput,
    totalCacheRead: src.totalCacheRead,
    totalCacheCreation: src.totalCacheCreation,
    totalOutput: src.totalOutput,
    totalThinkingTokens: src.totalThinkingTokens,
    totalModelDurationSec: src.totalModelDurationSec,
    totalStreamingDurationSec: src.totalStreamingDurationSec,
    totalStreamingOutputTokens: src.totalStreamingOutputTokens,
    ttftSumSec: src.ttftSumSec,
    ttftCount: src.ttftCount,
    ttftSamples: src.ttftSamples.slice(),
    validCallCount: src.validCallCount,
    failedCalls: src.failedCalls,
    failedDurationSec: src.failedDurationSec,
    firstContextMeta: src.firstContextMeta,
    latestContextMeta: src.latestContextMeta,
    latestContextStepIdx: src.latestContextStepIdx,
    latestContextOrderIdx: src.latestContextOrderIdx,
    latestExactBreakdown: src.latestExactBreakdown,
    latestExactBreakdownStepIdx: src.latestExactBreakdownStepIdx,
    firstActualPromptTokens: src.firstActualPromptTokens,
    latestActualPromptTokens: src.latestActualPromptTokens,
    latestActualStepIdx: src.latestActualStepIdx,
    latestActualOrderIdx: src.latestActualOrderIdx,
    latestCallOutputTokens: src.latestCallOutputTokens,
    latestCallThinkingTokens: src.latestCallThinkingTokens,
    latestCallRawEnum: src.latestCallRawEnum,
    peakContextTokens: src.peakContextTokens,
    rawContextHistory: src.rawContextHistory.slice(),
    latestModelDisplay: src.latestModelDisplay,
    latestResponseModel: src.latestResponseModel,
    latestThinkingLevel: src.latestThinkingLevel,
    latestProvider: src.latestProvider,
    prevPromptTokens: src.prevPromptTokens,
    modelMap,
    enumFallbackMap,
    prefixEnumDeps,
    prefixSetEnums: new Set(src.prefixSetEnums),
    unresolvedPrefixExecIds: new Set(src.unresolvedPrefixExecIds),
    requestSteps: src.requestSteps.slice(),
    coveredMessageIds: new Set(src.coveredMessageIds),
    coveredStepIndices: new Set(src.coveredStepIndices)
  };
}

function findTurnInState(state, stepIdx, executionId) {
  if (state.turns.length === 0) return null;
  if (executionId) {
    const idx = state.turnByExecId.get(executionId);
    if (idx !== undefined && idx >= 0 && idx < state.turns.length) {
      return state.turns[idx];
    }
  }
  return findTurnForStep(state.turns, null, stepIdx, null);
}

function recordModelUsageInState(state, params) {
  const {
    exactModel,
    thinkingLevel,
    provider,
    inTok,
    cacheReadTok,
    cacheCreateTok,
    outTok,
    thinkingTok,
    durSec,
    ttftSec = 0,
    streamSec = 0
  } = params;
  const thinkingKey = (thinkingLevel || 'default').toLowerCase();
  const key = `${provider}::${exactModel}::${thinkingKey}`;
  let entry = state.modelMap.get(key);
  if (!entry) {
    entry = {
      key,
      exactModel,
      responseModel: exactModel,
      thinkingLevel: thinkingLevel || '',
      provider,
      callCount: 0,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      totalTokens: 0,
      durationSec: 0,
      ttftSumSec: 0,
      ttftCount: 0,
      streamDurSec: 0,
      streamOutTok: 0,
      cacheHitRate: 0,
      avgTtftSec: 0,
      avgTps: 0,
      tpsIsEndToEnd: false,
      sharePercent: 0
    };
    state.modelMap.set(key, entry);
  }
  entry.callCount++;
  entry.uncachedInputTokens += inTok;
  entry.cacheReadTokens += cacheReadTok;
  entry.cacheCreationTokens += cacheCreateTok;
  entry.outputTokens += outTok;
  entry.thinkingTokens += thinkingTok || 0;
  entry.totalTokens += inTok + cacheReadTok + cacheCreateTok + outTok;
  entry.durationSec += durSec;
  if (ttftSec > 0) {
    entry.ttftSumSec += ttftSec;
    entry.ttftCount++;
  }
  if (streamSec > 0 && outTok > 0) {
    entry.streamDurSec += streamSec;
    entry.streamOutTok += outTok;
  }
  if (!entry.thinkingLevel && thinkingLevel) {
    entry.thinkingLevel = thinkingLevel;
  }
}

/** 处理 steps[startIdx .. endIdx - 1] 的 4.1 轮次/压缩识别与 4.2 工具耗时统计 */
function processStepsRangeIntoState(state, steps, startIdx, endIdx, trackPrefixDeps = false) {
  if (startIdx >= endIdx) return;

  let currentTurn = state.turns.length > 0 ? state.turns[state.turns.length - 1] : null;
  for (let idx = startIdx; idx < endIdx; idx++) {
    const step = steps[idx];
    if (step?.type === 'CORTEX_STEP_TYPE_CHECKPOINT' || step?.checkpoint) {
      state.latestCheckpointStep = step;
      state.latestCheckpointStepIdx = idx;
      state.checkpointStepIndices.push(idx);
      state.compactionCount++;
    }
    if (step?.metadata?.modelUsage) {
      state.modelUsageStepIndices.push(idx);
    }

    const isUserInput =
      step?.userInput !== undefined ||
      step?.type === 'CORTEX_STEP_TYPE_USER_INPUT' ||
      step?.metadata?.source === 'CORTEX_STEP_SOURCE_USER_EXPLICIT';

    if (isUserInput) {
      const userTextLen = getCachedUserInputLen(step);
      const execId = step?.metadata?.executionId || '';
      currentTurn = createTurnRecord(state.turns.length, idx, execId, step, userTextLen);
      state.turns.push(currentTurn);
      if (execId && !state.turnByExecId.has(execId)) {
        state.turnByExecId.set(execId, currentTurn.turnIndex);
      }
    } else if (!currentTurn) {
      const execId = step?.metadata?.executionId || '';
      currentTurn = createTurnRecord(0, 0, execId, step, 0);
      state.turns.push(currentTurn);
      if (execId && !state.turnByExecId.has(execId)) {
        state.turnByExecId.set(execId, currentTurn.turnIndex);
      }
    }

    currentTurn.endStepIndex = idx;
    currentTurn.stepCount++;
    if (!currentTurn.executionId && step?.metadata?.executionId) {
      currentTurn.executionId = step.metadata.executionId;
      if (!state.turnByExecId.has(currentTurn.executionId)) {
        state.turnByExecId.set(currentTurn.executionId, currentTurn.turnIndex);
      }
    }
    const stepTime =
      step?.metadata?.completedAt ||
      step?.metadata?.finishedGeneratingAt ||
      step?.metadata?.createdAt;
    if (stepTime) {
      currentTurn.completedAt = stepTime;
    }
  }

  const newToolIntervals = [];
  const newTurnToolIntervals = new Map();

  for (let idx = startIdx; idx < endIdx; idx++) {
    const step = steps[idx];
    const ti = getCachedToolInterval(step);
    if (!ti) continue;
    state.totalToolCalls++;
    if (ti.isError) state.totalToolErrors++;
    newToolIntervals.push([ti.startMs, ti.endMs]);

    let tb = state.toolBreakdownMap.get(ti.toolName);
    if (!tb) {
      tb = { toolName: ti.toolName, calls: 0, errorCount: 0, durationSec: 0 };
      state.toolBreakdownMap.set(ti.toolName, tb);
    }
    tb.calls++;
    if (ti.isError) tb.errorCount++;
    tb.durationSec += ti.durSec;

    const toolExecId = step.metadata?.executionId;
    if (trackPrefixDeps && toolExecId && !state.turnByExecId.has(toolExecId)) {
      state.unresolvedPrefixExecIds.add(toolExecId);
    }
    const turn = findTurnInState(state, idx, toolExecId);
    if (turn) {
      turn.toolStepCount++;
      if (ti.isError) turn.toolErrorCount++;
      let list = newTurnToolIntervals.get(turn.turnIndex);
      if (!list) {
        list = [];
        newTurnToolIntervals.set(turn.turnIndex, list);
      }
      list.push([ti.startMs, ti.endMs]);
    }
  }

  if (newToolIntervals.length > 0) {
    state.mergedToolIntervals = mergeIntervals(
      state.mergedToolIntervals.length > 0
        ? state.mergedToolIntervals.concat(newToolIntervals)
        : newToolIntervals
    );
  }
  for (const [turnIdx, intervals] of newTurnToolIntervals.entries()) {
    const prevMerged = state.turnMergedToolIntervals.get(turnIdx);
    const merged = mergeIntervals(prevMerged ? prevMerged.concat(intervals) : intervals);
    state.turnMergedToolIntervals.set(turnIdx, merged);
    if (state.turns[turnIdx]) {
      state.turns[turnIdx].toolDurationSec = sumMergedIntervalsSec(merged);
    }
  }
}

/** 轻量预扫描 generatorMetadata[startIdx .. endIdx - 1] 补充内部枚举到官方真实型号的映射 */
function prescanEnumsIntoMap(enumFallbackMap, generatorMetadata, startIdx, endIdx, skipEnums = null) {
  for (let i = startIdx; i < endIdx; i++) {
    const cm = generatorMetadata[i]?.chatModel;
    if (!cm) continue;
    const rawEnum = cm.model || cm.usage?.model || cm.customMetadata?.model_enum || '';
    if (!rawEnum || (skipEnums && skipEnums.has(rawEnum))) continue;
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
}

/** 处理 generatorMetadata[startIdx .. endIdx - 1] 的 4.3 聚合 */
function processGmRangeIntoState(state, generatorMetadata, startIdx, endIdx, trackPrefixDeps = false) {
  if (startIdx >= endIdx) return;

  for (let i = startIdx; i < endIdx; i++) {
    const gm = generatorMetadata[i];
    const cm = gm?.chatModel;
    if (!cm) continue;

    const usage = cm.usage || {};
    const stepIndices = Array.isArray(gm.stepIndices) ? gm.stepIndices : [];
    const firstStepIdx = stepIndices.length > 0 ? stepIndices[0] : -1;
    const lastStepIdx = stepIndices.length > 0 ? stepIndices[stepIndices.length - 1] : firstStepIdx;
    const orderIdx = lastStepIdx >= 0 ? lastStepIdx : i;

    const inTok = parseInt(usage.inputTokens || '0', 10) || 0;
    const cacheReadTok = parseInt(usage.cacheReadTokens || '0', 10) || 0;
    const cacheCreateTok = parseInt(usage.cacheCreationInputTokens || '0', 10) || 0;
    const outTok = parseInt(usage.outputTokens || usage.responseOutputTokens || '0', 10) || 0;
    const thinkingTok = parseInt(usage.thinkingOutputTokens || '0', 10) || 0;
    const stepTotalIn = inTok + cacheReadTok + cacheCreateTok;
    const stepTotalTokens = stepTotalIn + outTok;

    const ttftSec = parseProtoDurationSec(cm.timeToFirstToken);
    const streamSec = parseProtoDurationSec(cm.streamingDuration);
    const stepModelDur = ttftSec + streamSec;

    if (stepTotalTokens <= 0) {
      if (stepModelDur > 0) {
        state.failedCalls++;
        state.failedDurationSec += stepModelDur;
      }
    } else {
      state.validCallCount++;
      if (usage.messageId) state.coveredMessageIds.add(usage.messageId);
      for (let si = 0; si < stepIndices.length; si++) {
        if (typeof stepIndices[si] === 'number') state.coveredStepIndices.add(stepIndices[si]);
      }

      state.totalUncachedInput += inTok;
      state.totalCacheRead += cacheReadTok;
      state.totalCacheCreation += cacheCreateTok;
      state.totalOutput += outTok;
      state.totalThinkingTokens += thinkingTok;
      state.totalModelDurationSec += stepModelDur;

      if (ttftSec > 0) {
        state.ttftSumSec += ttftSec;
        state.ttftCount++;
        state.ttftSamples.push(ttftSec);
      }
      if (streamSec > 0 && outTok > 0) {
        state.totalStreamingDurationSec += streamSec;
        state.totalStreamingOutputTokens += outTok;
      }
    }

    const rawEnum = cm.model || usage.model || cm.customMetadata?.model_enum || '';
    const provider = formatProviderName(usage.apiProvider);
    const enumFb = rawEnum ? state.enumFallbackMap.get(rawEnum) : null;
    if (trackPrefixDeps && rawEnum && !state.prefixSetEnums.has(rawEnum)) {
      const explicitEffort = cm.thinkingLevel || cm.thinkingEffort || cm.reasoningEffort;
      const parsedSelf = parseModelDisplayAndEffort(cm.modelDisplayName, rawEnum, explicitEffort);
      if (!isRealModelId(cm.responseModel) || !parsedSelf.thinkingLevel) {
        if (!state.prefixEnumDeps.has(rawEnum)) {
          state.prefixEnumDeps.set(rawEnum, enumFb ? { ...enumFb } : null);
        }
      }
    }

    const { exactModel, thinkingLevel } = resolveExactModelInfo({
      responseModel: cm.responseModel,
      modelDisplayName: cm.modelDisplayName,
      rawModel: rawEnum,
      explicitEffort: cm.thinkingLevel || cm.thinkingEffort || cm.reasoningEffort,
      enumFallback: enumFb,
      latestFallbackModel: state.latestResponseModel
    });

    if (rawEnum && isRealModelId(exactModel)) {
      state.enumFallbackMap.set(rawEnum, { exactModel, thinkingLevel });
      if (trackPrefixDeps) {
        state.prefixSetEnums.add(rawEnum);
      }
    }
    if (exactModel && (stepTotalTokens > 0 || !state.latestResponseModel)) {
      state.latestResponseModel = exactModel;
      state.latestModelDisplay = exactModel;
    }
    if (thinkingLevel && (stepTotalTokens > 0 || !state.latestThinkingLevel)) {
      state.latestThinkingLevel = thinkingLevel;
    }
    if (provider && (stepTotalTokens > 0 || !state.latestProvider)) {
      state.latestProvider = provider;
    }

    if (trackPrefixDeps && gm.executionId && !state.turnByExecId.has(gm.executionId)) {
      state.unresolvedPrefixExecIds.add(gm.executionId);
    }
    const turn = findTurnInState(state, firstStepIdx, gm.executionId);

    if (stepTotalTokens > 0) {
      recordModelUsageInState(state, {
        exactModel,
        thinkingLevel,
        provider,
        inTok,
        cacheReadTok,
        cacheCreateTok,
        outTok,
        thinkingTok,
        durSec: stepModelDur,
        ttftSec,
        streamSec
      });

      const stepRangeLabel =
        stepIndices.length > 1
          ? `步 ${firstStepIdx + 1}-${lastStepIdx + 1}`
          : firstStepIdx >= 0
            ? `步 ${firstStepIdx + 1}`
            : `请求 ${i + 1}`;
      const stepHitRate = stepTotalIn > 0 ? clampPercent((cacheReadTok / stepTotalIn) * 100) : 0;
      const stepTps =
        streamSec > 0 && outTok > 0
          ? outTok / streamSec
          : stepModelDur > 0 && outTok > 0
            ? outTok / stepModelDur
            : 0;

      state.requestSteps.push({
        sortStepIdx: firstStepIdx >= 0 ? firstStepIdx : i * 2,
        reqIndex: 0,
        turnNumber: turn ? turn.turnIndex + 1 : 1,
        stepRangeLabel,
        modelName: thinkingLevel ? `${exactModel} (思考 ${thinkingLevel})` : exactModel,
        ttftSec,
        streamSec,
        totalDurSec: stepModelDur,
        inputTokens: inTok,
        cacheReadTokens: cacheReadTok,
        cacheCreationTokens: cacheCreateTok,
        outputTokens: outTok,
        thinkingTokens: thinkingTok,
        totalTokens: stepTotalTokens,
        cacheHitRate: stepHitRate,
        tps: stepTps,
        contextTokens: stepTotalIn,
        isCompact: false
      });

      if (stepTotalIn > 0) {
        const stepContextTokens = stepTotalIn + outTok;
        if (state.firstActualPromptTokens <= 0) state.firstActualPromptTokens = stepTotalIn;
        const crossedCompact =
          state.latestActualStepIdx >= 0 &&
          lastStepIdx > state.latestActualStepIdx &&
          state.checkpointStepIndices.some(
            (cpIdx) => cpIdx > state.latestActualStepIdx && cpIdx < lastStepIdx
          );
        state.rawContextHistory.push({
          stepIdx: orderIdx,
          tokens: stepContextTokens,
          isCompact: crossedCompact
        });
        if (stepContextTokens > state.peakContextTokens) state.peakContextTokens = stepContextTokens;
        if (orderIdx >= state.latestActualOrderIdx) {
          state.latestActualOrderIdx = orderIdx;
          if (lastStepIdx >= 0) state.latestActualStepIdx = lastStepIdx;
          state.latestActualPromptTokens = stepTotalIn;
          state.latestCallOutputTokens = outTok;
          state.latestCallThinkingTokens = thinkingTok;
          state.latestCallRawEnum = rawEnum;
        }
      }

      if (turn) {
        turn.modelStepCount++;
        turn.uncachedInputTokens += inTok;
        turn.cacheReadTokens += cacheReadTok;
        turn.cacheCreationTokens += cacheCreateTok;
        turn.outputTokens += outTok;
        turn.thinkingTokens += thinkingTok;
        turn.modelDurationSec += stepModelDur;
        if (ttftSec > 0) {
          turn.ttftSumSec += ttftSec;
          turn.ttftCount++;
        }
        if (streamSec > 0 && outTok > 0) {
          turn.streamDurSec += streamSec;
          turn.streamOutTok += outTok;
        }
        if (stepTotalIn > 0) {
          const stepContextTokens = stepTotalIn + outTok;
          if (turn.baseContextTokens === null) {
            turn.baseContextTokens = state.prevPromptTokens;
          }
          turn.endContextTokens = stepContextTokens;
          state.prevPromptTokens = stepContextTokens;
        }
        turn.providerName = provider;
        turn.modelName = exactModel;
        turn.responseModel = exactModel;
        if (thinkingLevel) turn.thinkingLevel = thinkingLevel;
        if (exactModel && !turn.modelVariants.includes(exactModel)) {
          turn.modelVariants.push(exactModel);
        }
      } else if (stepTotalIn > 0) {
        state.prevPromptTokens = stepTotalIn + outTok;
      }
    }

    const ctxMeta = cm.chatStartMetadata?.contextWindowMetadata;
    const canAcceptCtx = stepTotalTokens > 0 || state.latestActualPromptTokens <= 0;
    if (
      canAcceptCtx &&
      ctxMeta &&
      (ctxMeta.estimatedTokensUsed > 0 || ctxMeta.maxContextTokens > 0)
    ) {
      if (!state.firstContextMeta) state.firstContextMeta = ctxMeta;
      if (orderIdx >= state.latestContextOrderIdx) {
        state.latestContextOrderIdx = orderIdx;
        state.latestContextMeta = ctxMeta;
        if (lastStepIdx >= 0) {
          state.latestContextStepIdx = lastStepIdx;
        }
        const parsedBd = parseTokenBreakdownTree(ctxMeta.tokenBreakdown);
        if (parsedBd.total > 0) {
          state.latestExactBreakdown = parsedBd;
          state.latestExactBreakdownStepIdx = lastStepIdx;
        }
      }
    }
  }
}

/** 计算可安全冻结的前缀边界 (nextStepSplit, nextGmSplit)，保证前缀与尾部零跨界依赖 */
function computeSafePrefixSplit(steps, generatorMetadata, prevStepSplit, prevGmSplit, turnByExecId) {
  const maxStepSplit = Math.max(0, steps.length - STEP_TAIL_RESERVE);
  let nextStepSplit = prevStepSplit;
  while (nextStepSplit < maxStepSplit && isStepImmutableForPrefix(steps[nextStepSplit])) {
    nextStepSplit++;
  }
  if (nextStepSplit < PREFIX_CACHE_MIN_STEPS - STEP_TAIL_RESERVE) {
    return { stepSplit: 0, gmSplit: 0 };
  }

  const maxGmSplit = Math.max(0, generatorMetadata.length - GM_TAIL_RESERVE);
  let nextGmSplit = prevGmSplit;
  while (nextGmSplit < maxGmSplit) {
    const gm = generatorMetadata[nextGmSplit];
    const stepIndices = Array.isArray(gm?.stepIndices) ? gm.stepIndices : [];
    const firstStepIdx = stepIndices.length > 0 ? stepIndices[0] : -1;
    let crossesTail = false;
    for (let si = 0; si < stepIndices.length; si++) {
      if (typeof stepIndices[si] === 'number' && stepIndices[si] >= nextStepSplit) {
        crossesTail = true;
        break;
      }
    }
    // 当首步索引无效/缺失（如 [] 或 [-1]）时，仅当 executionId 已在前缀轮次表内方可冻结，否则归属依赖全量末尾轮次
    if (
      !crossesTail &&
      (typeof firstStepIdx !== 'number' || firstStepIdx < 0) &&
      (!gm?.executionId || !turnByExecId || !turnByExecId.has(gm.executionId))
    ) {
      crossesTail = true;
    }
    if (crossesTail) break;
    nextGmSplit++;
  }

  // 若尾部存在乱序回指前缀步骤的 GM，则保守跳过该次前缀冻结
  for (let i = nextGmSplit; i < generatorMetadata.length; i++) {
    const stepIndices = generatorMetadata[i]?.stepIndices;
    if (!Array.isArray(stepIndices)) continue;
    for (let si = 0; si < stepIndices.length; si++) {
      if (
        typeof stepIndices[si] === 'number' &&
        stepIndices[si] >= 0 &&
        stepIndices[si] < nextStepSplit
      ) {
        return { stepSplit: 0, gmSplit: 0 };
      }
    }
  }

  return { stepSplit: nextStepSplit, gmSplit: nextGmSplit };
}

/** 校验已缓存的前缀快照在当前 (steps, generatorMetadata) 下是否仍然 100% 有效 */
function canReusePrefixSnapshot(snap, steps, generatorMetadata) {
  if (!snap || snap.stepSplit <= 0) return false;
  if (steps.length < snap.stepSplit || generatorMetadata.length < snap.gmSplit) return false;

  for (let k = 0; k < snap.stepSplit; k++) {
    const s = steps[k];
    if (s !== snap.stepRefs[k]) return false;
    if ((s?.status || '') !== snap.stepStatuses[k]) return false;
    if ((s?.metadata?.completedAt || '') !== snap.stepCompletedAts[k]) return false;
    if ((s?.metadata?.finishedGeneratingAt || '') !== snap.stepFinishedAts[k]) return false;
    if ((s?.metadata?.modelUsage || null) !== snap.stepModelUsageRefs[k]) return false;
  }

  for (let i = 0; i < snap.gmSplit; i++) {
    if (generatorMetadata[i] !== snap.gmRefs[i]) return false;
  }

  // 若前缀中存在尚未归属的 executionId，且尾部步骤补全了该 executionId 对应的轮次，须失效重算
  const unresolvedExecIds = snap.state.unresolvedPrefixExecIds;
  if (unresolvedExecIds && unresolvedExecIds.size > 0) {
    for (let k = snap.stepSplit; k < steps.length; k++) {
      const eid = steps[k]?.metadata?.executionId;
      if (eid && unresolvedExecIds.has(eid)) {
        return false;
      }
    }
  }

  const enumDeps = snap.state.prefixEnumDeps;
  let simEnumMap = null;
  for (let i = snap.gmSplit; i < generatorMetadata.length; i++) {
    const gm = generatorMetadata[i];
    const stepIndices = gm?.stepIndices;
    if (Array.isArray(stepIndices)) {
      for (let si = 0; si < stepIndices.length; si++) {
        if (
          typeof stepIndices[si] === 'number' &&
          stepIndices[si] >= 0 &&
          stepIndices[si] < snap.stepSplit
        ) {
          return false;
        }
      }
    }
    if (enumDeps && enumDeps.size > 0) {
      const cm = gm?.chatModel;
      const rawEnum = cm?.model || cm?.usage?.model || cm?.customMetadata?.model_enum || '';
      if (rawEnum && enumDeps.has(rawEnum)) {
        if (!simEnumMap) {
          simEnumMap = new Map();
          for (const [k, v] of enumDeps.entries()) {
            if (v) simEnumMap.set(k, v);
          }
        }
        const parsed = parseModelDisplayAndEffort(
          cm?.modelDisplayName,
          rawEnum,
          cm?.thinkingLevel || cm?.thinkingEffort || cm?.reasoningEffort
        );
        if (isRealModelId(cm?.responseModel)) {
          simEnumMap.set(rawEnum, {
            exactModel: cm.responseModel.trim(),
            thinkingLevel: parsed.thinkingLevel
          });
        } else if (parsed.thinkingLevel && !simEnumMap.has(rawEnum)) {
          simEnumMap.set(rawEnum, {
            exactModel: '',
            thinkingLevel: parsed.thinkingLevel
          });
        }
      }
    }
  }

  if (simEnumMap) {
    for (const [k, origVal] of enumDeps.entries()) {
      const nextVal = simEnumMap.get(k) || null;
      if (
        (origVal?.exactModel || '') !== (nextVal?.exactModel || '') ||
        (origVal?.thinkingLevel || '') !== (nextVal?.thinkingLevel || '')
      ) {
        return false;
      }
    }
  }

  return true;
}

function buildPrefixSnapshot(state, steps, generatorMetadata, stepSplit, gmSplit) {
  const stepRefs = new Array(stepSplit);
  const stepStatuses = new Array(stepSplit);
  const stepCompletedAts = new Array(stepSplit);
  const stepFinishedAts = new Array(stepSplit);
  const stepModelUsageRefs = new Array(stepSplit);
  for (let k = 0; k < stepSplit; k++) {
    const s = steps[k];
    stepRefs[k] = s;
    stepStatuses[k] = s?.status || '';
    stepCompletedAts[k] = s?.metadata?.completedAt || '';
    stepFinishedAts[k] = s?.metadata?.finishedGeneratingAt || '';
    stepModelUsageRefs[k] = s?.metadata?.modelUsage || null;
  }
  const gmRefs = new Array(gmSplit);
  for (let i = 0; i < gmSplit; i++) {
    gmRefs[i] = generatorMetadata[i];
  }
  return {
    stepSplit,
    gmSplit,
    stepRefs,
    stepStatuses,
    stepCompletedAts,
    stepFinishedAts,
    stepModelUsageRefs,
    gmRefs,
    state: cloneEngineState(state)
  };
}

function computeTrajectoryStats(steps = [], generatorMetadata = [], options = {}) {
  const usePrefixCache = !options?.disablePrefixCache && steps.length >= PREFIX_CACHE_MIN_STEPS && steps[0] && typeof steps[0] === 'object';
  let state = null;
  let activeStepSplit = 0;
  let activeGmSplit = 0;

  if (usePrefixCache) {
    const cachedSnap = trajectoryPrefixCache.get(steps[0]);
    if (cachedSnap && canReusePrefixSnapshot(cachedSnap, steps, generatorMetadata)) {
      prefixCacheMetrics.hits++;
      state = cloneEngineState(cachedSnap.state);
      activeStepSplit = cachedSnap.stepSplit;
      activeGmSplit = cachedSnap.gmSplit;

      // 当尾部增长超过阈值时，以 O(Δ) 增量推进前缀快照（避免长会话尾窗不断变长）
      const tailSteps = steps.length - activeStepSplit;
      const tailGms = generatorMetadata.length - activeGmSplit;
      if (tailSteps >= REBASE_TAIL_STEP_THRESHOLD || tailGms >= REBASE_TAIL_GM_THRESHOLD) {
        const probeState = cloneEngineState(state);
        const maxStepCand = Math.max(activeStepSplit, steps.length - STEP_TAIL_RESERVE);
        let candStepSplit = activeStepSplit;
        while (candStepSplit < maxStepCand && isStepImmutableForPrefix(steps[candStepSplit])) {
          candStepSplit++;
        }
        if (candStepSplit > activeStepSplit) {
          processStepsRangeIntoState(probeState, steps, activeStepSplit, candStepSplit, true);
          const split = computeSafePrefixSplit(
            steps,
            generatorMetadata,
            candStepSplit,
            activeGmSplit,
            probeState.turnByExecId
          );
          if (split.stepSplit >= candStepSplit && split.gmSplit >= activeGmSplit) {
            if (split.stepSplit > candStepSplit) {
              processStepsRangeIntoState(probeState, steps, candStepSplit, split.stepSplit, true);
            }
            prescanEnumsIntoMap(
              probeState.enumFallbackMap,
              generatorMetadata,
              activeGmSplit,
              split.gmSplit,
              probeState.prefixSetEnums
            );
            processGmRangeIntoState(
              probeState,
              generatorMetadata,
              activeGmSplit,
              split.gmSplit,
              true
            );
            const nextSnap = buildPrefixSnapshot(
              probeState,
              steps,
              generatorMetadata,
              split.stepSplit,
              split.gmSplit
            );
            if (canReusePrefixSnapshot(nextSnap, steps, generatorMetadata)) {
              trajectoryPrefixCache.set(steps[0], nextSnap);
              prefixCacheMetrics.rebases++;
              state = probeState;
              activeStepSplit = split.stepSplit;
              activeGmSplit = split.gmSplit;
            }
          }
        }
      }
    } else {
      prefixCacheMetrics.misses++;
      const prefixState = createEmptyEngineState();
      const maxStepCand = Math.max(0, steps.length - STEP_TAIL_RESERVE);
      let candStepSplit = 0;
      while (candStepSplit < maxStepCand && isStepImmutableForPrefix(steps[candStepSplit])) {
        candStepSplit++;
      }
      if (candStepSplit >= PREFIX_CACHE_MIN_STEPS - STEP_TAIL_RESERVE) {
        processStepsRangeIntoState(prefixState, steps, 0, candStepSplit, true);
        const split = computeSafePrefixSplit(
          steps,
          generatorMetadata,
          candStepSplit,
          0,
          prefixState.turnByExecId
        );
        if (split.stepSplit > 0) {
          if (split.stepSplit > candStepSplit) {
            processStepsRangeIntoState(prefixState, steps, candStepSplit, split.stepSplit, true);
          }
          prescanEnumsIntoMap(prefixState.enumFallbackMap, generatorMetadata, 0, split.gmSplit);
          processGmRangeIntoState(prefixState, generatorMetadata, 0, split.gmSplit, true);
          const newSnap = buildPrefixSnapshot(
            prefixState,
            steps,
            generatorMetadata,
            split.stepSplit,
            split.gmSplit
          );
          if (canReusePrefixSnapshot(newSnap, steps, generatorMetadata)) {
            trajectoryPrefixCache.set(steps[0], newSnap);
            state = prefixState;
            activeStepSplit = split.stepSplit;
            activeGmSplit = split.gmSplit;
          }
        }
      }
    }
  }

  if (!state) {
    state = createEmptyEngineState();
    activeStepSplit = 0;
    activeGmSplit = 0;
  }

  // 4.1 & 4.2 处理尾部（或全量）steps
  processStepsRangeIntoState(state, steps, activeStepSplit, steps.length, false);

  // 4.3 处理尾部（或全量）generatorMetadata（前缀中已被真实调用确立的枚举禁止被尾部预扫反向覆盖）
  prescanEnumsIntoMap(
    state.enumFallbackMap,
    generatorMetadata,
    activeGmSplit,
    generatorMetadata.length,
    activeGmSplit > 0 ? state.prefixSetEnums : null
  );
  processGmRangeIntoState(state, generatorMetadata, activeGmSplit, generatorMetadata.length, false);

  const turns = state.turns;
  const totalToolDurationSec = sumMergedIntervalsSec(state.mergedToolIntervals);
  const toolBreakdown = [...state.toolBreakdownMap.values()].sort(
    (a, b) => b.durationSec - a.durationSec || b.calls - a.calls
  );

  // 4.3b 补充未进入 generatorMetadata 的特殊模型调用步（如 /compact 压缩步），messageId + stepIndices 双重去重
  // 仅遍历前缀与尾部携带 metadata.modelUsage 的稀疏索引，严格保持 O(Δ) 且与全量结果 100% 一致
  const muIndices = state.modelUsageStepIndices;
  for (let mi = 0; mi < muIndices.length; mi++) {
    const idx = muIndices[mi];
    const s = steps[idx];
    const mu = s?.metadata?.modelUsage;
    if (!mu) continue;
    if (mu.messageId && state.coveredMessageIds.has(mu.messageId)) continue;
    if (!mu.messageId && state.coveredStepIndices.has(idx)) continue;

    const inTok = parseInt(mu.inputTokens || '0', 10) || 0;
    const cacheReadTok = parseInt(mu.cacheReadTokens || '0', 10) || 0;
    const cacheCreateTok = parseInt(mu.cacheCreationInputTokens || '0', 10) || 0;
    const outTok = parseInt(mu.outputTokens || mu.responseOutputTokens || '0', 10) || 0;
    const thinkingTok = parseInt(mu.thinkingOutputTokens || '0', 10) || 0;
    const stepTotalIn = inTok + cacheReadTok + cacheCreateTok;
    const stepTotalTokens = stepTotalIn + outTok;
    if (stepTotalTokens <= 0) continue;

    state.validCallCount++;
    if (mu.messageId) state.coveredMessageIds.add(mu.messageId);
    state.coveredStepIndices.add(idx);

    state.totalUncachedInput += inTok;
    state.totalCacheRead += cacheReadTok;
    state.totalCacheCreation += cacheCreateTok;
    state.totalOutput += outTok;
    state.totalThinkingTokens += thinkingTok;

    let durSec = 0;
    const startIso = s.metadata?.startedAt || s.metadata?.createdAt;
    const endIso = s.metadata?.completedAt || s.metadata?.finishedGeneratingAt;
    if (startIso && endIso) {
      const d = (fastParseIsoMs(endIso) - fastParseIsoMs(startIso)) / 1000;
      if (Number.isFinite(d) && d > 0 && d < 600) {
        durSec = d;
        state.totalModelDurationSec += durSec;
      }
    }

    const rawEnum = mu.model || s.metadata?.generatorModel || '';
    const provider = formatProviderName(mu.apiProvider);
    const { exactModel, thinkingLevel } = resolveExactModelInfo({
      responseModel: mu.responseModel,
      modelDisplayName: null,
      rawModel: rawEnum,
      explicitEffort: null,
      enumFallback: rawEnum ? state.enumFallbackMap.get(rawEnum) : null,
      latestFallbackModel: state.latestResponseModel || 'gemini'
    });

    recordModelUsageInState(state, {
      exactModel,
      thinkingLevel: thinkingLevel || state.latestThinkingLevel,
      provider,
      inTok,
      cacheReadTok,
      cacheCreateTok,
      outTok,
      thinkingTok,
      durSec
    });

    const turn = findTurnInState(state, idx, s.metadata?.executionId);
    if (turn) {
      turn.modelStepCount++;
      turn.uncachedInputTokens += inTok;
      turn.cacheReadTokens += cacheReadTok;
      turn.cacheCreationTokens += cacheCreateTok;
      turn.outputTokens += outTok;
      turn.thinkingTokens += thinkingTok;
      turn.modelDurationSec += durSec;
      if (exactModel && !turn.modelVariants.includes(exactModel)) {
        turn.modelVariants.push(exactModel);
      }
      if (!turn.responseModel && exactModel) {
        turn.responseModel = exactModel;
        turn.modelName = exactModel;
      }
      if (!turn.thinkingLevel && (thinkingLevel || state.latestThinkingLevel)) {
        turn.thinkingLevel = thinkingLevel || state.latestThinkingLevel;
      }
    }

    if (s.type === 'CORTEX_STEP_TYPE_CHECKPOINT' || s.checkpoint) {
      state.requestSteps.push({
        sortStepIdx: idx,
        reqIndex: 0,
        turnNumber: turn ? turn.turnIndex + 1 : turns.length,
        stepRangeLabel: `步 ${idx + 1} (压缩)`,
        modelName: thinkingLevel ? `${exactModel} (思考 ${thinkingLevel})` : exactModel,
        ttftSec: 0,
        streamSec: durSec,
        totalDurSec: durSec,
        inputTokens: inTok,
        cacheReadTokens: cacheReadTok,
        cacheCreationTokens: cacheCreateTok,
        outputTokens: outTok,
        thinkingTokens: thinkingTok,
        totalTokens: stepTotalTokens,
        cacheHitRate: stepTotalIn > 0 ? clampPercent((cacheReadTok / stepTotalIn) * 100) : 0,
        tps: durSec > 0 && outTok > 0 ? outTok / durSec : 0,
        contextTokens: stepTotalIn,
        isCompact: true
      });
    }
  }

  // 按实际步骤顺序排列每步请求并编号 #1..#N（生成浅拷贝避免污染前缀缓存项）
  const requestSteps = state.requestSteps
    .slice()
    .sort((a, b) => a.sortStepIdx - b.sortStepIdx)
    .map((item, idx) => ({ ...item, reqIndex: idx + 1 }));

  // 完善每个 Turn 的汇总派生指标（保留浮点精度）
  for (const t of turns) {
    const totalIn = t.uncachedInputTokens + t.cacheReadTokens + t.cacheCreationTokens;
    t.totalTokens = totalIn + t.outputTokens;
    t.cacheHitRate = totalIn > 0 ? clampPercent((t.cacheReadTokens / totalIn) * 100) : 0;
    t.avgTtftSec = t.ttftCount > 0 ? t.ttftSumSec / t.ttftCount : 0;
    if (t.streamDurSec > 0 && t.streamOutTok > 0) {
      t.avgTps = t.streamOutTok / t.streamDurSec;
      t.tpsIsEndToEnd = false;
    } else if (t.modelDurationSec > 0 && t.outputTokens > 0) {
      t.avgTps = t.outputTokens / t.modelDurationSec;
      t.tpsIsEndToEnd = true;
    }
    if (t.endContextTokens > 0 && t.baseContextTokens !== null && t.baseContextTokens > 0) {
      t.contextDeltaTokens = t.endContextTokens - t.baseContextTokens;
    }
  }

  const grandTotalInput = state.totalUncachedInput + state.totalCacheRead + state.totalCacheCreation;
  const grandTotalTokens = grandTotalInput + state.totalOutput;
  const globalCacheHitRate =
    grandTotalInput > 0 ? clampPercent((state.totalCacheRead / grandTotalInput) * 100) : 0;
  const thinkingSharePercent =
    state.totalOutput > 0 ? clampPercent((state.totalThinkingTokens / state.totalOutput) * 100) : 0;
  const avgTtftSec = state.ttftCount > 0 ? state.ttftSumSec / state.ttftCount : 0;
  const ttftSamples = state.ttftSamples.slice().sort((a, b) => a - b);
  const p50TtftSec = calcPercentile(ttftSamples, 0.5);
  const p90TtftSec = calcPercentile(ttftSamples, 0.9);
  const maxTtftSec = ttftSamples.length > 0 ? ttftSamples[ttftSamples.length - 1] : 0;

  let avgTps = 0;
  let tpsIsEndToEnd = false;
  if (state.totalStreamingDurationSec > 0 && state.totalStreamingOutputTokens > 0) {
    avgTps = state.totalStreamingOutputTokens / state.totalStreamingDurationSec;
  } else if (state.totalModelDurationSec > 0 && state.totalOutput > 0) {
    avgTps = state.totalOutput / state.totalModelDurationSec;
    tpsIsEndToEnd = true;
  }

  const modelBreakdown = [...state.modelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  for (const m of modelBreakdown) {
    const mIn = m.uncachedInputTokens + m.cacheReadTokens + m.cacheCreationTokens;
    m.sharePercent = grandTotalTokens > 0 ? clampPercent((m.totalTokens / grandTotalTokens) * 100) : 0;
    m.cacheHitRate = mIn > 0 ? clampPercent((m.cacheReadTokens / mIn) * 100) : 0;
    m.avgTtftSec = m.ttftCount > 0 ? m.ttftSumSec / m.ttftCount : 0;
    if (m.streamDurSec > 0 && m.streamOutTok > 0) {
      m.avgTps = m.streamOutTok / m.streamDurSec;
      m.tpsIsEndToEnd = false;
    } else if (m.durationSec > 0 && m.outputTokens > 0) {
      m.avgTps = m.outputTokens / m.durationSec;
      m.tpsIsEndToEnd = true;
    }
  }

  // 4.4 计算上下文窗口占用
  const maxContextTokens =
    state.latestContextMeta?.maxContextTokens ||
    resolveFallbackMaxContext(state.latestResponseModel, state.latestCallRawEnum);
  const estimatedContextTokens = state.latestContextMeta?.estimatedTokensUsed || 0;
  const latestActualContextTokens =
    state.latestActualPromptTokens > 0
      ? state.latestActualPromptTokens + state.latestCallOutputTokens
      : 0;
  const latestDataStepIdx = Math.max(state.latestActualStepIdx, state.latestContextStepIdx);

  let usedContextTokens = 0;
  let systemPromptTokens = 0;
  let toolDefTokens = 0;
  let conversationTokens = 0;
  let otherContextTokens = 0;
  let contextSource = 'none';
  let contextBreakdownSource = 'heuristic';
  let isPostCompactEstimated = false;
  let peakContextTokens = state.peakContextTokens;
  const rawContextHistory = state.rawContextHistory.slice();

  const computeHeuristicBase = (refUsed) => {
    const firstUsed =
      state.firstContextMeta?.estimatedTokensUsed || state.firstActualPromptTokens || refUsed;
    const firstUserChars = turns[0]?.userTextLen || 0;
    const estimatedFirstMsgTokens =
      firstUserChars > 0 ? Math.min(Math.round(firstUserChars / 3), Math.round(firstUsed * 0.35)) : 0;
    const baseOverhead = Math.max(
      0,
      Math.min(refUsed, firstUsed - estimatedFirstMsgTokens, 36000)
    );
    const sys = Math.round(baseOverhead * 0.72);
    return { sys, tools: Math.max(0, baseOverhead - sys) };
  };

  if (state.latestCheckpointStep && state.latestCheckpointStepIdx > latestDataStepIdx) {
    isPostCompactEstimated = true;
    contextSource = 'post-compact-estimated';
    contextBreakdownSource = 'heuristic';

    if (
      state.latestExactBreakdown &&
      (state.latestExactBreakdown.system > 0 || state.latestExactBreakdown.tools > 0)
    ) {
      systemPromptTokens = state.latestExactBreakdown.system;
      toolDefTokens = state.latestExactBreakdown.tools;
    } else if (estimatedContextTokens > 0 || state.firstActualPromptTokens > 0) {
      const base = computeHeuristicBase(estimatedContextTokens || state.firstActualPromptTokens);
      systemPromptTokens = base.sys;
      toolDefTokens = base.tools;
    } else {
      systemPromptTokens = 16400;
      toolDefTokens = 6100;
    }

    const cpOutTok =
      parseInt(state.latestCheckpointStep?.metadata?.modelUsage?.outputTokens || '0', 10) || 0;
    const summaryText = state.latestCheckpointStep?.checkpoint?.sessionSummary || '';
    const summaryTok = cpOutTok > 0 ? cpOutTok : Math.max(800, estimateTextTokens(summaryText));
    const artifactsCount = Array.isArray(state.latestCheckpointStep?.checkpoint?.artifactSnapshots)
      ? state.latestCheckpointStep.checkpoint.artifactSnapshots.length
      : 0;
    const requestsCount = Array.isArray(state.latestCheckpointStep?.checkpoint?.capturedUserRequests)
      ? state.latestCheckpointStep.checkpoint.capturedUserRequests.length
      : 0;
    const checkpointMetaOverhead = 1800 + artifactsCount * 120 + requestsCount * 240;

    let postCpTokens = 0;
    for (let idx = state.latestCheckpointStepIdx + 1; idx < steps.length; idx++) {
      postCpTokens += getCachedPostCpStepTokens(steps[idx]);
    }

    conversationTokens = summaryTok + checkpointMetaOverhead + postCpTokens;
    usedContextTokens = systemPromptTokens + toolDefTokens + conversationTokens;
    if (usedContextTokens > 0) {
      rawContextHistory.push({
        stepIdx: state.latestCheckpointStepIdx,
        tokens: usedContextTokens,
        isCompact: true
      });
    }
  } else if (latestActualContextTokens > 0) {
    contextSource = 'actual';
    usedContextTokens = latestActualContextTokens;
    const hasFreshBreakdown =
      state.latestExactBreakdown &&
      state.latestExactBreakdown.total > 0 &&
      (state.latestExactBreakdownStepIdx < 0 ||
        state.latestActualStepIdx < 0 ||
        state.latestExactBreakdownStepIdx === state.latestActualStepIdx);
    if (hasFreshBreakdown) {
      const scaled = scaleBreakdownToTotal(state.latestExactBreakdown, usedContextTokens);
      systemPromptTokens = scaled.system;
      toolDefTokens = scaled.tools;
      conversationTokens = scaled.messages;
      otherContextTokens = scaled.other;
      contextBreakdownSource =
        state.latestExactBreakdown.total === usedContextTokens ? 'official' : 'official-scaled';
    } else if (
      state.latestExactBreakdown &&
      (state.latestExactBreakdown.system > 0 || state.latestExactBreakdown.tools > 0)
    ) {
      const baseSum = state.latestExactBreakdown.system + state.latestExactBreakdown.tools;
      const ratio = baseSum > usedContextTokens ? usedContextTokens / baseSum : 1;
      systemPromptTokens = Math.round(state.latestExactBreakdown.system * ratio);
      toolDefTokens = Math.round(state.latestExactBreakdown.tools * ratio);
      conversationTokens = Math.max(0, usedContextTokens - systemPromptTokens - toolDefTokens);
      contextBreakdownSource = 'official-scaled';
    } else {
      const base = computeHeuristicBase(usedContextTokens);
      systemPromptTokens = base.sys;
      toolDefTokens = base.tools;
      conversationTokens = Math.max(0, usedContextTokens - systemPromptTokens - toolDefTokens);
      contextBreakdownSource = 'heuristic';
    }
  } else if (estimatedContextTokens > 0) {
    contextSource = 'estimated';
    usedContextTokens = estimatedContextTokens;
    if (usedContextTokens > peakContextTokens) peakContextTokens = usedContextTokens;
    if (state.latestExactBreakdown && state.latestExactBreakdown.total > 0) {
      const scaled = scaleBreakdownToTotal(state.latestExactBreakdown, usedContextTokens);
      systemPromptTokens = scaled.system;
      toolDefTokens = scaled.tools;
      conversationTokens = scaled.messages;
      otherContextTokens = scaled.other;
      contextBreakdownSource =
        state.latestExactBreakdown.total === usedContextTokens ? 'official' : 'official-scaled';
    } else {
      const base = computeHeuristicBase(usedContextTokens);
      systemPromptTokens = base.sys;
      toolDefTokens = base.tools;
      conversationTokens = Math.max(0, usedContextTokens - systemPromptTokens - toolDefTokens);
      contextBreakdownSource = 'heuristic';
    }
  }

  const remainingContextTokens = Math.max(0, maxContextTokens - usedContextTokens);
  const contextUsedPercent =
    maxContextTokens > 0 ? clampPercent((usedContextTokens / maxContextTokens) * 100) : 0;
  const contextEstimateDiffTokens =
    latestActualContextTokens > 0 && estimatedContextTokens > 0
      ? latestActualContextTokens - estimatedContextTokens
      : null;
  const latestVisibleOutputTokens = Math.max(
    0,
    state.latestCallOutputTokens - state.latestCallThinkingTokens
  );

  rawContextHistory.sort((a, b) => a.stepIdx - b.stepIdx);
  const contextHistory = downsampleContextHistory(rawContextHistory, 24);

  return {
    turnsCount: turns.length,
    stepsCount: steps.length,
    validCallCount: state.validCallCount,
    failedCalls: state.failedCalls,
    failedDurationSec: state.failedDurationSec,
    modelDurationSec: state.totalModelDurationSec,
    toolDurationSec: totalToolDurationSec,
    totalToolCalls: state.totalToolCalls,
    totalToolErrors: state.totalToolErrors,
    toolBreakdown,
    avgTtftSec,
    p50TtftSec,
    p90TtftSec,
    maxTtftSec,
    avgTps,
    tpsIsEndToEnd,
    totalInputTokens: grandTotalInput,
    uncachedInputTokens: state.totalUncachedInput,
    cacheReadTokens: state.totalCacheRead,
    cacheCreationTokens: state.totalCacheCreation,
    outputTokens: state.totalOutput,
    totalThinkingTokens: state.totalThinkingTokens,
    thinkingSharePercent,
    totalTokens: grandTotalTokens,
    cacheHitRate: globalCacheHitRate,
    usedContextTokens,
    remainingContextTokens,
    maxContextTokens,
    contextUsedPercent,
    contextSource,
    contextBreakdownSource,
    actualPromptTokens: state.latestActualPromptTokens,
    estimatedContextTokens,
    contextEstimateDiffTokens,
    latestCallOutputTokens: state.latestCallOutputTokens,
    latestCallThinkingTokens: state.latestCallThinkingTokens,
    latestVisibleOutputTokens,
    peakContextTokens,
    contextHistory,
    systemPromptTokens,
    toolDefTokens,
    conversationTokens,
    otherContextTokens,
    compactionCount: state.compactionCount,
    isPostCompactEstimated,
    latestProvider: state.latestProvider,
    latestModelDisplay: state.latestModelDisplay,
    latestResponseModel: state.latestResponseModel,
    modelBreakdown,
    requestSteps,
    turns
  };
}

/** 判断单会话统计是否包含真实的步骤或 Token（过滤空白新建会话的 0 值占位） */
function hasMeaningfulStats(stats) {
  return Boolean(stats && (stats.stepsCount > 0 || stats.totalTokens > 0));
}

module.exports = {
  getCachedUserInputLen,
  getCachedToolInterval,
  estimateTextTokens,
  getCachedPostCpStepTokens,
  parseTokenBreakdownTree,
  scaleBreakdownToTotal,
  findTurnForStep,
  mergeIntervals,
  mergeAndSumIntervalsSec,
  getTrajectoryPrefixCacheStats,
  clearTrajectoryPrefixCache,
  computeTrajectoryStats,
  hasMeaningfulStats
};
