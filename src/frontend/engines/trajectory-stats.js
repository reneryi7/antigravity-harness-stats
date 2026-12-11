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

/** 递归解析官方 tokenBreakdown 树（每次调用全新计数，杜绝旧值残留与父子重复累加，未知类型归入 other） */
function parseTokenBreakdownTree(breakdownNode) {
  const acc = { system: 0, tools: 0, messages: 0, other: 0, total: 0 };
  if (!breakdownNode || typeof breakdownNode !== 'object') return acc;

  const visitChildren = (children) => {
    for (let i = 0; i < children.length; i++) {
      const ch = children[i];
      if (!ch || typeof ch !== 'object') continue;
      const subChildren = Array.isArray(ch.children) && ch.children.length > 0 ? ch.children : null;
      const typeStr = String(ch.type || ch.name || ch.category || '').toUpperCase();
      const n = Math.max(0, Number(ch.numTokens ?? ch.tokens ?? ch.tokenCount ?? 0) || 0);

      if (typeStr.includes('TOOL') || typeStr.includes('FUNCTION') || typeStr.includes('MCP')) {
        acc.tools += n;
      } else if (
        typeStr.includes('SYSTEM') ||
        typeStr.includes('INSTRUCTION') ||
        typeStr.includes('RULE') ||
        typeStr.includes('SKILL') ||
        (typeStr.includes('PROMPT') && !typeStr.includes('USER') && !typeStr.includes('CHAT'))
      ) {
        acc.system += n;
      } else if (
        typeStr.includes('CHAT') ||
        typeStr.includes('MESSAGE') ||
        typeStr.includes('CONVERSATION') ||
        typeStr.includes('HISTORY') ||
        typeStr.includes('USER') ||
        typeStr.includes('ASSISTANT') ||
        typeStr.includes('TURN')
      ) {
        acc.messages += n;
      } else if (subChildren) {
        visitChildren(subChildren);
      } else if (n > 0) {
        acc.other += n;
      }
    }
  };

  if (Array.isArray(breakdownNode.children) && breakdownNode.children.length > 0) {
    visitChildren(breakdownNode.children);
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

function mergeAndSumIntervalsSec(intervals) {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let totalMs = 0;
  let [curStart, curEnd] = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const [nextStart, nextEnd] = sorted[i];
    if (nextStart <= curEnd) {
      if (nextEnd > curEnd) curEnd = nextEnd;
    } else {
      totalMs += curEnd - curStart;
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }
  totalMs += curEnd - curStart;
  return totalMs / 1000;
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

function computeTrajectoryStats(steps = [], generatorMetadata = []) {
  // 4.1 识别所有用户提问轮次 (Turns) 与 Checkpoint 压缩节点
  const turns = [];
  const turnByExecId = new Map();
  let currentTurn = null;
  let latestCheckpointStep = null;
  let latestCheckpointStepIdx = -1;
  const checkpointStepIndices = [];
  let compactionCount = 0;

  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx];
    if (step?.type === 'CORTEX_STEP_TYPE_CHECKPOINT' || step?.checkpoint) {
      latestCheckpointStep = step;
      latestCheckpointStepIdx = idx;
      checkpointStepIndices.push(idx);
      compactionCount++;
    }

    const isUserInput =
      step?.userInput !== undefined ||
      step?.type === 'CORTEX_STEP_TYPE_USER_INPUT' ||
      step?.metadata?.source === 'CORTEX_STEP_SOURCE_USER_EXPLICIT';

    if (isUserInput) {
      const userTextLen = getCachedUserInputLen(step);
      const execId = step?.metadata?.executionId || '';
      currentTurn = createTurnRecord(turns.length, idx, execId, step, userTextLen);
      turns.push(currentTurn);
      if (execId && !turnByExecId.has(execId)) turnByExecId.set(execId, currentTurn);
    } else if (!currentTurn) {
      const execId = step?.metadata?.executionId || '';
      currentTurn = createTurnRecord(0, 0, execId, step, 0);
      turns.push(currentTurn);
      if (execId && !turnByExecId.has(execId)) turnByExecId.set(execId, currentTurn);
    }

    currentTurn.endStepIndex = idx;
    currentTurn.stepCount++;
    if (!currentTurn.executionId && step?.metadata?.executionId) {
      currentTurn.executionId = step.metadata.executionId;
      if (!turnByExecId.has(currentTurn.executionId)) {
        turnByExecId.set(currentTurn.executionId, currentTurn);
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

  // 4.2 计算工具调用耗时（全局与各轮次分别合并重叠并发区间）与按工具名分布 Top
  const toolIntervals = [];
  const turnToolIntervals = new Map();
  const toolBreakdownMap = new Map();
  let totalToolCalls = 0;
  let totalToolErrors = 0;

  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx];
    const ti = getCachedToolInterval(step);
    if (!ti) continue;
    totalToolCalls++;
    if (ti.isError) totalToolErrors++;
    toolIntervals.push([ti.startMs, ti.endMs]);

    let tb = toolBreakdownMap.get(ti.toolName);
    if (!tb) {
      tb = { toolName: ti.toolName, calls: 0, errorCount: 0, durationSec: 0 };
      toolBreakdownMap.set(ti.toolName, tb);
    }
    tb.calls++;
    if (ti.isError) tb.errorCount++;
    tb.durationSec += ti.durSec;

    const turn = findTurnForStep(turns, turnByExecId, idx, step.metadata?.executionId);
    if (turn) {
      turn.toolStepCount++;
      if (ti.isError) turn.toolErrorCount++;
      let list = turnToolIntervals.get(turn);
      if (!list) {
        list = [];
        turnToolIntervals.set(turn, list);
      }
      list.push([ti.startMs, ti.endMs]);
    }
  }

  const totalToolDurationSec = mergeAndSumIntervalsSec(toolIntervals);
  for (const [turn, intervals] of turnToolIntervals.entries()) {
    turn.toolDurationSec = mergeAndSumIntervalsSec(intervals);
  }
  const toolBreakdown = [...toolBreakdownMap.values()].sort(
    (a, b) => b.durationSec - a.durationSec || b.calls - a.calls
  );

  // 4.3 遍历 generatorMetadata 聚合全局、按官方具体型号分组、每步请求耗时与上下文数据
  let totalUncachedInput = 0;
  let totalCacheRead = 0;
  let totalCacheCreation = 0;
  let totalOutput = 0;
  let totalThinkingTokens = 0;
  let totalModelDurationSec = 0;
  let totalStreamingDurationSec = 0;
  let totalStreamingOutputTokens = 0;
  let ttftSumSec = 0;
  let ttftCount = 0;
  const ttftSamples = [];
  let validCallCount = 0;
  let failedCalls = 0;
  let failedDurationSec = 0;

  let firstContextMeta = null;
  let latestContextMeta = null;
  let latestContextStepIdx = -1;
  let latestContextOrderIdx = -1;
  let latestExactBreakdown = null;
  let latestExactBreakdownStepIdx = -1;

  let firstActualPromptTokens = 0;
  let latestActualPromptTokens = 0;
  let latestActualStepIdx = -1;
  let latestActualOrderIdx = -1;
  let latestCallOutputTokens = 0;
  let latestCallThinkingTokens = 0;
  let latestCallRawEnum = '';
  let peakContextTokens = 0;
  const rawContextHistory = [];

  let latestModelDisplay = '';
  let latestResponseModel = '';
  let latestThinkingLevel = '';
  let latestProvider = 'google-gemini';

  const modelMap = new Map();
  const enumFallbackMap = new Map();
  const requestSteps = [];
  const coveredMessageIds = new Set();
  const coveredStepIndices = new Set();

  // 轻量预扫描：建立内部枚举占位符到真实官方型号/思考等级的保底映射
  for (let i = 0; i < generatorMetadata.length; i++) {
    const cm = generatorMetadata[i]?.chatModel;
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

  function recordModelUsage({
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
  }) {
    const thinkingKey = (thinkingLevel || 'default').toLowerCase();
    const key = `${provider}::${exactModel}::${thinkingKey}`;
    let entry = modelMap.get(key);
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
      modelMap.set(key, entry);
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

  let prevPromptTokens = 0;

  for (let i = 0; i < generatorMetadata.length; i++) {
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

    // 区分有效调用与 0-token 失败/EOF 重试记录，防止失败耗时污染成功请求均耗与 TTFT
    if (stepTotalTokens <= 0) {
      if (stepModelDur > 0) {
        failedCalls++;
        failedDurationSec += stepModelDur;
      }
    } else {
      validCallCount++;
      if (usage.messageId) coveredMessageIds.add(usage.messageId);
      for (let si = 0; si < stepIndices.length; si++) {
        if (typeof stepIndices[si] === 'number') coveredStepIndices.add(stepIndices[si]);
      }

      totalUncachedInput += inTok;
      totalCacheRead += cacheReadTok;
      totalCacheCreation += cacheCreateTok;
      totalOutput += outTok;
      totalThinkingTokens += thinkingTok;
      totalModelDurationSec += stepModelDur;

      if (ttftSec > 0) {
        ttftSumSec += ttftSec;
        ttftCount++;
        ttftSamples.push(ttftSec);
      }
      if (streamSec > 0 && outTok > 0) {
        totalStreamingDurationSec += streamSec;
        totalStreamingOutputTokens += outTok;
      }
    }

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
    if (exactModel && (stepTotalTokens > 0 || !latestResponseModel)) {
      latestResponseModel = exactModel;
      latestModelDisplay = exactModel;
    }
    if (thinkingLevel && (stepTotalTokens > 0 || !latestThinkingLevel)) {
      latestThinkingLevel = thinkingLevel;
    }
    if (provider && (stepTotalTokens > 0 || !latestProvider)) {
      latestProvider = provider;
    }

    const turn = findTurnForStep(turns, turnByExecId, firstStepIdx, gm.executionId);

    if (stepTotalTokens > 0) {
      recordModelUsage({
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

      requestSteps.push({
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
        if (firstActualPromptTokens <= 0) firstActualPromptTokens = stepTotalIn;
        const crossedCompact =
          latestActualStepIdx >= 0 &&
          lastStepIdx > latestActualStepIdx &&
          checkpointStepIndices.some((cpIdx) => cpIdx > latestActualStepIdx && cpIdx < lastStepIdx);
        rawContextHistory.push({
          stepIdx: orderIdx,
          tokens: stepContextTokens,
          isCompact: crossedCompact
        });
        if (stepContextTokens > peakContextTokens) peakContextTokens = stepContextTokens;
        if (orderIdx >= latestActualOrderIdx) {
          latestActualOrderIdx = orderIdx;
          if (lastStepIdx >= 0) latestActualStepIdx = lastStepIdx;
          latestActualPromptTokens = stepTotalIn;
          latestCallOutputTokens = outTok;
          latestCallThinkingTokens = thinkingTok;
          latestCallRawEnum = rawEnum;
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
            turn.baseContextTokens = prevPromptTokens;
          }
          turn.endContextTokens = stepContextTokens;
          prevPromptTokens = stepContextTokens;
        }
        turn.providerName = provider;
        turn.modelName = exactModel;
        turn.responseModel = exactModel;
        if (thinkingLevel) turn.thinkingLevel = thinkingLevel;
        if (exactModel && !turn.modelVariants.includes(exactModel)) {
          turn.modelVariants.push(exactModel);
        }
      } else if (stepTotalIn > 0) {
        prevPromptTokens = stepTotalIn + outTok;
      }
    }

    // 仅由有效调用（或尚无任何有效调用时的首轮流式请求）更新 contextWindowMetadata，且禁止乱序回退覆盖
    const ctxMeta = cm.chatStartMetadata?.contextWindowMetadata;
    const canAcceptCtx = stepTotalTokens > 0 || latestActualPromptTokens <= 0;
    if (
      canAcceptCtx &&
      ctxMeta &&
      (ctxMeta.estimatedTokensUsed > 0 || ctxMeta.maxContextTokens > 0)
    ) {
      if (!firstContextMeta) firstContextMeta = ctxMeta;
      if (orderIdx >= latestContextOrderIdx) {
        latestContextOrderIdx = orderIdx;
        latestContextMeta = ctxMeta;
        if (lastStepIdx >= 0) {
          latestContextStepIdx = lastStepIdx;
        }
        const parsedBd = parseTokenBreakdownTree(ctxMeta.tokenBreakdown);
        if (parsedBd.total > 0) {
          latestExactBreakdown = parsedBd;
          latestExactBreakdownStepIdx = lastStepIdx;
        }
      }
    }
  }

  // 4.3b 补充未进入 generatorMetadata 的特殊模型调用步（如 /compact 压缩步），messageId + stepIndices 双重去重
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
    const thinkingTok = parseInt(mu.thinkingOutputTokens || '0', 10) || 0;
    const stepTotalIn = inTok + cacheReadTok + cacheCreateTok;
    const stepTotalTokens = stepTotalIn + outTok;
    if (stepTotalTokens <= 0) continue;

    validCallCount++;
    if (mu.messageId) coveredMessageIds.add(mu.messageId);
    coveredStepIndices.add(idx);

    totalUncachedInput += inTok;
    totalCacheRead += cacheReadTok;
    totalCacheCreation += cacheCreateTok;
    totalOutput += outTok;
    totalThinkingTokens += thinkingTok;

    let durSec = 0;
    const startIso = s.metadata?.startedAt || s.metadata?.createdAt;
    const endIso = s.metadata?.completedAt || s.metadata?.finishedGeneratingAt;
    if (startIso && endIso) {
      const d = (fastParseIsoMs(endIso) - fastParseIsoMs(startIso)) / 1000;
      if (Number.isFinite(d) && d > 0 && d < 600) {
        durSec = d;
        totalModelDurationSec += durSec;
      }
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

    recordModelUsage({
      exactModel,
      thinkingLevel: thinkingLevel || latestThinkingLevel,
      provider,
      inTok,
      cacheReadTok,
      cacheCreateTok,
      outTok,
      thinkingTok,
      durSec
    });

    const turn = findTurnForStep(turns, turnByExecId, idx, s.metadata?.executionId);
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
      if (!turn.thinkingLevel && (thinkingLevel || latestThinkingLevel)) {
        turn.thinkingLevel = thinkingLevel || latestThinkingLevel;
      }
    }

    if (s.type === 'CORTEX_STEP_TYPE_CHECKPOINT' || s.checkpoint) {
      requestSteps.push({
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

  // 按实际步骤顺序排列每步请求并编号 #1..#N
  requestSteps.sort((a, b) => a.sortStepIdx - b.sortStepIdx);
  for (let i = 0; i < requestSteps.length; i++) {
    requestSteps[i].reqIndex = i + 1;
  }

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

  const grandTotalInput = totalUncachedInput + totalCacheRead + totalCacheCreation;
  const grandTotalTokens = grandTotalInput + totalOutput;
  const globalCacheHitRate = grandTotalInput > 0 ? clampPercent((totalCacheRead / grandTotalInput) * 100) : 0;
  const thinkingSharePercent =
    totalOutput > 0 ? clampPercent((totalThinkingTokens / totalOutput) * 100) : 0;
  const avgTtftSec = ttftCount > 0 ? ttftSumSec / ttftCount : 0;
  ttftSamples.sort((a, b) => a - b);
  const p50TtftSec = calcPercentile(ttftSamples, 0.5);
  const p90TtftSec = calcPercentile(ttftSamples, 0.9);
  const maxTtftSec = ttftSamples.length > 0 ? ttftSamples[ttftSamples.length - 1] : 0;

  let avgTps = 0;
  let tpsIsEndToEnd = false;
  if (totalStreamingDurationSec > 0 && totalStreamingOutputTokens > 0) {
    avgTps = totalStreamingOutputTokens / totalStreamingDurationSec;
  } else if (totalModelDurationSec > 0 && totalOutput > 0) {
    avgTps = totalOutput / totalModelDurationSec;
    tpsIsEndToEnd = true;
  }

  // 整理按模型统计列表（按总 Token 数降序，保留缓存命中率/TTFT/TPS）
  const modelBreakdown = [...modelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);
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

  // 4.4 计算上下文窗口占用：优先采信服务端最新有效请求的真实总上下文（输入 + 输出，与官方原生指示器精确对齐），
  //     保留客户端请求前预估 estimatedTokensUsed 作对照，并在 /compact 后或首轮流式态平滑回退估算
  const maxContextTokens =
    latestContextMeta?.maxContextTokens ||
    resolveFallbackMaxContext(latestResponseModel, latestCallRawEnum);
  const estimatedContextTokens = latestContextMeta?.estimatedTokensUsed || 0;
  const latestActualContextTokens =
    latestActualPromptTokens > 0 ? latestActualPromptTokens + latestCallOutputTokens : 0;
  const latestDataStepIdx = Math.max(latestActualStepIdx, latestContextStepIdx);

  let usedContextTokens = 0;
  let systemPromptTokens = 0;
  let toolDefTokens = 0;
  let conversationTokens = 0;
  let otherContextTokens = 0;
  let contextSource = 'none'; // 'actual' | 'estimated' | 'post-compact-estimated' | 'none'
  let contextBreakdownSource = 'heuristic'; // 'official' | 'official-scaled' | 'heuristic'
  let isPostCompactEstimated = false;

  const computeHeuristicBase = (refUsed) => {
    // 优先使用首个 chatStartMetadata.estimatedTokensUsed（跳过早期不含完整系统/工具开销的轻量调用）
    const firstUsed = firstContextMeta?.estimatedTokensUsed || firstActualPromptTokens || refUsed;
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

  if (latestCheckpointStep && latestCheckpointStepIdx > latestDataStepIdx) {
    isPostCompactEstimated = true;
    contextSource = 'post-compact-estimated';
    contextBreakdownSource = 'heuristic';

    if (latestExactBreakdown && (latestExactBreakdown.system > 0 || latestExactBreakdown.tools > 0)) {
      systemPromptTokens = latestExactBreakdown.system;
      toolDefTokens = latestExactBreakdown.tools;
    } else if (estimatedContextTokens > 0 || firstActualPromptTokens > 0) {
      const base = computeHeuristicBase(estimatedContextTokens || firstActualPromptTokens);
      systemPromptTokens = base.sys;
      toolDefTokens = base.tools;
    } else {
      systemPromptTokens = 16400;
      toolDefTokens = 6100;
    }

    const cpOutTok = parseInt(latestCheckpointStep?.metadata?.modelUsage?.outputTokens || '0', 10) || 0;
    const summaryText = latestCheckpointStep?.checkpoint?.sessionSummary || '';
    const summaryTok = cpOutTok > 0 ? cpOutTok : Math.max(800, estimateTextTokens(summaryText));
    const artifactsCount = Array.isArray(latestCheckpointStep?.checkpoint?.artifactSnapshots)
      ? latestCheckpointStep.checkpoint.artifactSnapshots.length
      : 0;
    const requestsCount = Array.isArray(latestCheckpointStep?.checkpoint?.capturedUserRequests)
      ? latestCheckpointStep.checkpoint.capturedUserRequests.length
      : 0;
    const checkpointMetaOverhead = 1800 + artifactsCount * 120 + requestsCount * 240;

    let postCpTokens = 0;
    for (let idx = latestCheckpointStepIdx + 1; idx < steps.length; idx++) {
      postCpTokens += getCachedPostCpStepTokens(steps[idx]);
    }

    conversationTokens = summaryTok + checkpointMetaOverhead + postCpTokens;
    usedContextTokens = systemPromptTokens + toolDefTokens + conversationTokens;
    if (usedContextTokens > 0) {
      rawContextHistory.push({ stepIdx: latestCheckpointStepIdx, tokens: usedContextTokens, isCompact: true });
    }
  } else if (latestActualContextTokens > 0) {
    contextSource = 'actual';
    usedContextTokens = latestActualContextTokens;
    const hasFreshBreakdown =
      latestExactBreakdown &&
      latestExactBreakdown.total > 0 &&
      (latestExactBreakdownStepIdx < 0 ||
        latestActualStepIdx < 0 ||
        latestExactBreakdownStepIdx === latestActualStepIdx);
    if (hasFreshBreakdown) {
      const scaled = scaleBreakdownToTotal(latestExactBreakdown, usedContextTokens);
      systemPromptTokens = scaled.system;
      toolDefTokens = scaled.tools;
      conversationTokens = scaled.messages;
      otherContextTokens = scaled.other;
      contextBreakdownSource =
        latestExactBreakdown.total === usedContextTokens ? 'official' : 'official-scaled';
    } else if (latestExactBreakdown && (latestExactBreakdown.system > 0 || latestExactBreakdown.tools > 0)) {
      const baseSum = latestExactBreakdown.system + latestExactBreakdown.tools;
      const ratio = baseSum > usedContextTokens ? usedContextTokens / baseSum : 1;
      systemPromptTokens = Math.round(latestExactBreakdown.system * ratio);
      toolDefTokens = Math.round(latestExactBreakdown.tools * ratio);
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
    if (latestExactBreakdown && latestExactBreakdown.total > 0) {
      const scaled = scaleBreakdownToTotal(latestExactBreakdown, usedContextTokens);
      systemPromptTokens = scaled.system;
      toolDefTokens = scaled.tools;
      conversationTokens = scaled.messages;
      otherContextTokens = scaled.other;
      contextBreakdownSource =
        latestExactBreakdown.total === usedContextTokens ? 'official' : 'official-scaled';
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
  const latestVisibleOutputTokens = Math.max(0, latestCallOutputTokens - latestCallThinkingTokens);

  rawContextHistory.sort((a, b) => a.stepIdx - b.stepIdx);
  const contextHistory = downsampleContextHistory(rawContextHistory, 24);

  return {
    turnsCount: turns.length,
    stepsCount: steps.length,
    validCallCount,
    failedCalls,
    failedDurationSec,
    modelDurationSec: totalModelDurationSec,
    toolDurationSec: totalToolDurationSec,
    totalToolCalls,
    totalToolErrors,
    toolBreakdown,
    avgTtftSec,
    p50TtftSec,
    p90TtftSec,
    maxTtftSec,
    avgTps,
    tpsIsEndToEnd,
    totalInputTokens: grandTotalInput,
    uncachedInputTokens: totalUncachedInput,
    cacheReadTokens: totalCacheRead,
    cacheCreationTokens: totalCacheCreation,
    outputTokens: totalOutput,
    totalThinkingTokens,
    thinkingSharePercent,
    totalTokens: grandTotalTokens,
    cacheHitRate: globalCacheHitRate,
    usedContextTokens,
    remainingContextTokens,
    maxContextTokens,
    contextUsedPercent,
    contextSource,
    contextBreakdownSource,
    actualPromptTokens: latestActualPromptTokens,
    estimatedContextTokens,
    contextEstimateDiffTokens,
    latestCallOutputTokens,
    latestVisibleOutputTokens,
    peakContextTokens,
    contextHistory,
    systemPromptTokens,
    toolDefTokens,
    conversationTokens,
    otherContextTokens,
    compactionCount,
    isPostCompactEstimated,
    latestProvider,
    latestModelDisplay,
    latestResponseModel,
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
  mergeAndSumIntervalsSec,
  computeTrajectoryStats,
  hasMeaningfulStats
};
