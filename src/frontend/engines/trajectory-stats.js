'use strict';

const {
  fastParseIsoMs,
  parseProtoDurationSec,
  formatProviderName
} = require('../core/formatters');
const {
  isRealModelId,
  parseModelDisplayAndEffort,
  resolveExactModelInfo
} = require('../core/model-resolver');

const stepParsedCache = new WeakMap();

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

function getCachedToolInterval(step) {
  const meta = step?.metadata;
  if (!meta?.toolCall) return null;
  const isDone = step?.status === 'CORTEX_STEP_STATUS_DONE';
  let entry = stepParsedCache.get(step);
  if (isDone && entry && entry.toolInterval !== undefined) {
    return entry.toolInterval;
  }

  let startMs = meta.startedAt ? fastParseIsoMs(meta.startedAt) : NaN;
  let endMs = meta.completedAt ? fastParseIsoMs(meta.completedAt) : NaN;

  if (Array.isArray(meta.internalMetadata?.statusTransitions)) {
    for (const tr of meta.internalMetadata.statusTransitions) {
      if (tr.updatedStatus === 'CORTEX_STEP_STATUS_RUNNING' && tr.timestamp) {
        startMs = fastParseIsoMs(tr.timestamp);
      } else if (tr.updatedStatus === 'CORTEX_STEP_STATUS_DONE' && tr.timestamp) {
        endMs = fastParseIsoMs(tr.timestamp);
      }
    }
  }

  let result = null;
  if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
    const durSec = (endMs - startMs) / 1000;
    if (durSec >= 0 && durSec < 3600) {
      result = { startMs, endMs, durSec };
    }
  }

  if (isDone) {
    if (!entry) {
      entry = {};
      stepParsedCache.set(step, entry);
    }
    entry.toolInterval = result;
  }
  return result;
}

function getCachedPostCpStepTokens(step) {
  if (!step || typeof step !== 'object') return 0;
  const isDone = step.status === 'CORTEX_STEP_STATUS_DONE';
  let entry = stepParsedCache.get(step);
  if (isDone && entry && entry.postCpTok !== undefined) {
    return entry.postCpTok;
  }
  let tok = 0;
  try {
    tok = Math.round(JSON.stringify(step).length / 3.5);
  } catch {}
  if (isDone) {
    if (!entry) {
      entry = {};
      stepParsedCache.set(step, entry);
    }
    entry.postCpTok = tok;
  }
  return tok;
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

function computeTrajectoryStats(steps = [], generatorMetadata = []) {
  // 4.1 识别所有用户提问轮次 (Turns) 与 Checkpoint 压缩节点
  const turns = [];
  const turnByExecId = new Map();
  let currentTurn = null;
  let latestCheckpointStep = null;
  let latestCheckpointStepIdx = -1;
  let compactionCount = 0;

  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx];
    if (step?.type === 'CORTEX_STEP_TYPE_CHECKPOINT' || step?.checkpoint) {
      latestCheckpointStep = step;
      latestCheckpointStepIdx = idx;
      compactionCount++;
    }

    const isUserInput =
      step?.userInput !== undefined ||
      step?.type === 'CORTEX_STEP_TYPE_USER_INPUT' ||
      step?.metadata?.source === 'CORTEX_STEP_SOURCE_USER_EXPLICIT';

    if (isUserInput) {
      const userTextLen = getCachedUserInputLen(step);
      const execId = step?.metadata?.executionId || '';
      currentTurn = {
        turnIndex: turns.length,
        startStepIndex: idx,
        endStepIndex: idx,
        executionId: execId,
        createdAt: step?.metadata?.createdAt || '',
        completedAt: step?.metadata?.completedAt || step?.metadata?.createdAt || '',
        userTextLen,
        stepCount: 0,
        modelStepCount: 0,
        toolStepCount: 0,
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        totalTokens: 0,
        cacheHitRate: 0,
        modelDurationSec: 0,
        toolDurationSec: 0,
        providerName: 'google-gemini',
        modelName: '',
        responseModel: '',
        thinkingLevel: '',
        modelVariants: []
      };
      turns.push(currentTurn);
      if (execId) turnByExecId.set(execId, currentTurn);
    } else if (!currentTurn) {
      const execId = step?.metadata?.executionId || '';
      currentTurn = {
        turnIndex: 0,
        startStepIndex: 0,
        endStepIndex: idx,
        executionId: execId,
        createdAt: step?.metadata?.createdAt || '',
        completedAt: '',
        userTextLen: 0,
        stepCount: 0,
        modelStepCount: 0,
        toolStepCount: 0,
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        totalTokens: 0,
        cacheHitRate: 0,
        modelDurationSec: 0,
        toolDurationSec: 0,
        providerName: 'google-gemini',
        modelName: '',
        responseModel: '',
        thinkingLevel: '',
        modelVariants: []
      };
      turns.push(currentTurn);
      if (execId) turnByExecId.set(execId, currentTurn);
    }

    currentTurn.endStepIndex = idx;
    currentTurn.stepCount++;
    if (!currentTurn.executionId && step?.metadata?.executionId) {
      currentTurn.executionId = step.metadata.executionId;
      turnByExecId.set(currentTurn.executionId, currentTurn);
    }
    const stepTime =
      step?.metadata?.completedAt ||
      step?.metadata?.finishedGeneratingAt ||
      step?.metadata?.createdAt;
    if (stepTime) {
      currentTurn.completedAt = stepTime;
    }
  }

  // 4.2 计算工具调用耗时（合并重叠时间段以准确反映并发工具调用用时）
  const toolIntervals = [];
  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx];
    const ti = getCachedToolInterval(step);
    if (!ti) continue;
    toolIntervals.push([ti.startMs, ti.endMs]);
    const turn = findTurnForStep(turns, turnByExecId, idx, step.metadata?.executionId);
    if (turn) {
      turn.toolStepCount++;
      turn.toolDurationSec += ti.durSec;
    }
  }

  const totalToolDurationSec = mergeAndSumIntervalsSec(toolIntervals);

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

  let latestContextMeta = null;
  let latestContextStepIdx = -1;
  let firstContextMeta = null;
  let latestExactSysTokens = 0;
  let latestExactToolTokens = 0;
  let latestExactMsgTokens = 0;
  let latestExactBreakdownStepIdx = -1;

  let latestModelDisplay = '';
  let latestResponseModel = '';
  let latestThinkingLevel = '';
  let latestProvider = 'google-gemini';

  const modelMap = new Map(); // `${provider}::${exactModel}::${thinkingKey}` -> stats
  const enumFallbackMap = new Map(); // MODEL_PLACEHOLDER_Mxxx -> { exactModel, thinkingLevel }
  const requestSteps = []; // 每一步模型请求的 TTFT 与完成用时列表
  const coveredMessageIds = new Set();

  // 轻量预扫描：建立内部枚举占位符到真实官方型号/思考等级的保底映射（供极少数缺失 responseModel 的步骤或 4.3b 压缩步反查）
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
    durSec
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
    if (!entry.thinkingLevel && thinkingLevel) {
      entry.thinkingLevel = thinkingLevel;
    }
  }

  for (let i = 0; i < generatorMetadata.length; i++) {
    const gm = generatorMetadata[i];
    const cm = gm?.chatModel;
    if (!cm) continue;

    const usage = cm.usage || {};
    if (usage.messageId) {
      coveredMessageIds.add(usage.messageId);
    }

    const inTok = parseInt(usage.inputTokens || '0', 10) || 0;
    const cacheReadTok = parseInt(usage.cacheReadTokens || '0', 10) || 0;
    const cacheCreateTok = parseInt(usage.cacheCreationInputTokens || '0', 10) || 0;
    const outTok = parseInt(usage.outputTokens || usage.responseOutputTokens || '0', 10) || 0;
    const thinkingTok = parseInt(usage.thinkingOutputTokens || '0', 10) || 0;
    const stepTotalTokens = inTok + cacheReadTok + cacheCreateTok + outTok;

    const ttftSec = parseProtoDurationSec(cm.timeToFirstToken);
    const streamSec = parseProtoDurationSec(cm.streamingDuration);
    const stepModelDur = ttftSec + streamSec;

    totalUncachedInput += inTok;
    totalCacheRead += cacheReadTok;
    totalCacheCreation += cacheCreateTok;
    totalOutput += outTok;
    totalThinkingTokens += thinkingTok;
    totalModelDurationSec += stepModelDur;

    if (ttftSec > 0) {
      ttftSumSec += ttftSec;
      ttftCount++;
    }
    if (streamSec > 0 && outTok > 0) {
      totalStreamingDurationSec += streamSec;
      totalStreamingOutputTokens += outTok;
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

    if (exactModel) {
      latestResponseModel = exactModel;
      latestModelDisplay = exactModel;
    }
    if (thinkingLevel) latestThinkingLevel = thinkingLevel;
    if (provider) latestProvider = provider;

    // 仅对产生了实际 Token 用量的有效请求记录型号明细（过滤因网络 EOF/中断而产生 0 tok 的无效重试记录）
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
        durSec: stepModelDur
      });
    }

    const stepIndices = Array.isArray(gm.stepIndices) ? gm.stepIndices : [];
    const firstStepIdx = stepIndices.length > 0 ? stepIndices[0] : -1;
    const lastStepIdx = stepIndices.length > 0 ? stepIndices[stepIndices.length - 1] : firstStepIdx;
    const turn = findTurnForStep(turns, turnByExecId, firstStepIdx, gm.executionId);

    // 记录每一步有效模型请求的首 token 时间与完成用时
    if (stepTotalTokens > 0 || stepModelDur > 0) {
      const stepRangeLabel =
        stepIndices.length > 1
          ? `步 ${firstStepIdx + 1}-${lastStepIdx + 1}`
          : firstStepIdx >= 0
            ? `步 ${firstStepIdx + 1}`
            : `请求 ${i + 1}`;

      requestSteps.push({
        sortStepIdx: firstStepIdx >= 0 ? firstStepIdx : i * 2,
        reqIndex: 0,
        turnNumber: turn ? turn.turnIndex + 1 : 1,
        stepRangeLabel,
        modelName: thinkingLevel ? `${exactModel} (思考 ${thinkingLevel})` : exactModel,
        ttftSec,
        streamSec,
        totalDurSec: stepModelDur,
        outputTokens: outTok,
        totalTokens: stepTotalTokens
      });
    }

    const ctxMeta = cm.chatStartMetadata?.contextWindowMetadata;
    if (ctxMeta && (ctxMeta.estimatedTokensUsed > 0 || ctxMeta.maxContextTokens > 0)) {
      if (!firstContextMeta) firstContextMeta = ctxMeta;
      latestContextMeta = ctxMeta;
      if (lastStepIdx >= 0) {
        latestContextStepIdx = lastStepIdx;
      }
      // 若官方返回了精确的 tokenBreakdown 树，直接提取 System Prompt / Tools / Chat Messages
      const children = ctxMeta.tokenBreakdown?.children;
      if (Array.isArray(children) && children.length > 0) {
        for (const ch of children) {
          if (ch.type === 'TOKEN_TYPE_SYSTEM_PROMPT' && ch.numTokens > 0) {
            latestExactSysTokens = ch.numTokens;
          } else if (ch.type === 'TOKEN_TYPE_TOOLS' && ch.numTokens > 0) {
            latestExactToolTokens = ch.numTokens;
          } else if (ch.type === 'TOKEN_TYPE_CHAT_MESSAGES' && ch.numTokens >= 0) {
            latestExactMsgTokens = ch.numTokens;
          }
        }
        latestExactBreakdownStepIdx = lastStepIdx;
      }
    }

    if (turn && stepTotalTokens > 0) {
      turn.modelStepCount++;
      turn.uncachedInputTokens += inTok;
      turn.cacheReadTokens += cacheReadTok;
      turn.cacheCreationTokens += cacheCreateTok;
      turn.outputTokens += outTok;
      turn.thinkingTokens += thinkingTok;
      turn.modelDurationSec += stepModelDur;
      turn.providerName = provider;
      turn.modelName = exactModel;
      turn.responseModel = exactModel;
      if (thinkingLevel) turn.thinkingLevel = thinkingLevel;
      if (exactModel && !turn.modelVariants.includes(exactModel)) {
        turn.modelVariants.push(exactModel);
      }
    }
  }

  // 4.3b 补充未进入 generatorMetadata 的特殊模型调用步（如 /compact 的 CORTEX_STEP_TYPE_CHECKPOINT 或刚生成的步）
  for (let idx = 0; idx < steps.length; idx++) {
    const s = steps[idx];
    const mu = s?.metadata?.modelUsage;
    if (!mu) continue;
    if (mu.messageId && coveredMessageIds.has(mu.messageId)) continue;

    const inTok = parseInt(mu.inputTokens || '0', 10) || 0;
    const cacheReadTok = parseInt(mu.cacheReadTokens || '0', 10) || 0;
    const cacheCreateTok = parseInt(mu.cacheCreationInputTokens || '0', 10) || 0;
    const outTok = parseInt(mu.outputTokens || mu.responseOutputTokens || '0', 10) || 0;
    const thinkingTok = parseInt(mu.thinkingOutputTokens || '0', 10) || 0;
    if (inTok + cacheReadTok + cacheCreateTok + outTok <= 0) continue;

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
        outputTokens: outTok,
        totalTokens: inTok + cacheReadTok + cacheCreateTok + outTok
      });
    }
  }

  // 按实际步骤顺序排列每步请求并编号 #1..#N
  requestSteps.sort((a, b) => a.sortStepIdx - b.sortStepIdx);
  for (let i = 0; i < requestSteps.length; i++) {
    requestSteps[i].reqIndex = i + 1;
  }

  // 完善每个 Turn 的汇总派生指标
  for (const t of turns) {
    const totalIn = t.uncachedInputTokens + t.cacheReadTokens + t.cacheCreationTokens;
    t.totalTokens = totalIn + t.outputTokens;
    t.cacheHitRate = totalIn > 0 ? (t.cacheReadTokens / totalIn) * 100 : 0;
  }

  const grandTotalInput = totalUncachedInput + totalCacheRead + totalCacheCreation;
  const grandTotalTokens = grandTotalInput + totalOutput;
  const globalCacheHitRate = grandTotalInput > 0 ? (totalCacheRead / grandTotalInput) * 100 : 0;
  const avgTtftSec = ttftCount > 0 ? ttftSumSec / ttftCount : 0;
  const avgTps =
    totalStreamingDurationSec > 0
      ? Math.round(totalStreamingOutputTokens / totalStreamingDurationSec)
      : totalModelDurationSec > 0
        ? Math.round(totalOutput / totalModelDurationSec)
        : 0;

  // 整理按模型统计列表（按总 Token 数降序）
  const modelBreakdown = [...modelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  for (const m of modelBreakdown) {
    m.sharePercent = grandTotalTokens > 0 ? (m.totalTokens / grandTotalTokens) * 100 : 0;
  }

  // 4.4 计算上下文已用与三级拆分（优先使用官方 tokenBreakdown + 实时感知 /compact 压缩后状态）
  const maxContextTokens = latestContextMeta?.maxContextTokens || 256000;
  let usedContextTokens = latestContextMeta?.estimatedTokensUsed || 0;
  let systemPromptTokens = 0;
  let toolDefTokens = 0;
  let conversationTokens = 0;
  let isPostCompactEstimated = false;

  // 先确定系统提示词与工具定义的基线 Token
  if (latestExactSysTokens > 0 || latestExactToolTokens > 0) {
    systemPromptTokens = latestExactSysTokens;
    toolDefTokens = latestExactToolTokens;
  } else if (usedContextTokens > 0) {
    const firstUsed = firstContextMeta?.estimatedTokensUsed || usedContextTokens;
    const firstUserChars = turns[0]?.userTextLen || 600;
    const estimatedFirstMsgTokens = Math.min(Math.round(firstUserChars / 3), Math.round(firstUsed * 0.35));
    // 缺少官方 tokenBreakdown 时，将启发式系统提示词+工具定义基线封顶在合理区间（36K），防止 fork 子代理或首轮大附件误把对话历史算作系统开销
    const baseOverhead = Math.max(
      0,
      Math.min(usedContextTokens, firstUsed - estimatedFirstMsgTokens, 36000)
    );
    systemPromptTokens = Math.round(baseOverhead * 0.72);
    toolDefTokens = Math.round(baseOverhead * 0.28);
  }

  // 关键增强：若最新完成的 /compact (CORTEX_STEP_TYPE_CHECKPOINT) 发生在最后一次 generatorMetadata 之后，
  // 说明用户刚刚执行了上下文压缩且尚未发送下一条消息，此时旧的 estimatedTokensUsed 是压缩前的数据，立即重算压缩后的新上下文大小！
  if (latestCheckpointStep && latestCheckpointStepIdx > latestContextStepIdx) {
    isPostCompactEstimated = true;
    if (systemPromptTokens <= 0) systemPromptTokens = 16400;
    if (toolDefTokens <= 0) toolDefTokens = 6100;

    // 计算 Checkpoint 摘要本身的 Token 占用（summary + 保留的最近用户请求与制品元数据列表）
    const cpOutTok = parseInt(latestCheckpointStep?.metadata?.modelUsage?.outputTokens || '0', 10) || 0;
    const summaryChars = (latestCheckpointStep?.checkpoint?.sessionSummary || '').length;
    const summaryTok = cpOutTok > 0 ? cpOutTok : Math.max(1500, Math.round(summaryChars / 3.2));
    const artifactsCount = Array.isArray(latestCheckpointStep?.checkpoint?.artifactSnapshots)
      ? latestCheckpointStep.checkpoint.artifactSnapshots.length
      : 0;
    const requestsCount = Array.isArray(latestCheckpointStep?.checkpoint?.capturedUserRequests)
      ? latestCheckpointStep.checkpoint.capturedUserRequests.length
      : 0;
    const checkpointMetaOverhead = 4200 + artifactsCount * 140 + requestsCount * 350;

    // 加上 Checkpoint 步之后可能已产生的步骤 Token（使用 WeakMap 缓存避免重复 JSON.stringify）
    let postCpTokens = 0;
    for (let idx = latestCheckpointStepIdx + 1; idx < steps.length; idx++) {
      postCpTokens += getCachedPostCpStepTokens(steps[idx]);
    }

    conversationTokens = summaryTok + checkpointMetaOverhead + postCpTokens;
    usedContextTokens = systemPromptTokens + toolDefTokens + conversationTokens;
  } else if (usedContextTokens > 0) {
    if (latestExactBreakdownStepIdx === latestContextStepIdx && latestExactMsgTokens > 0) {
      conversationTokens = latestExactMsgTokens;
    } else {
      conversationTokens = Math.max(0, usedContextTokens - systemPromptTokens - toolDefTokens);
    }
  }

  const contextUsedPercent =
    maxContextTokens > 0 ? Math.min(100, Math.round((usedContextTokens / maxContextTokens) * 100)) : 0;

  return {
    turnsCount: turns.length,
    stepsCount: steps.length,
    modelDurationSec: totalModelDurationSec,
    toolDurationSec: totalToolDurationSec,
    avgTtftSec,
    avgTps,
    uncachedInputTokens: totalUncachedInput,
    cacheReadTokens: totalCacheRead,
    cacheCreationTokens: totalCacheCreation,
    outputTokens: totalOutput,
    totalThinkingTokens,
    totalTokens: grandTotalTokens,
    cacheHitRate: globalCacheHitRate,
    usedContextTokens,
    maxContextTokens,
    contextUsedPercent,
    systemPromptTokens,
    toolDefTokens,
    conversationTokens,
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
  getCachedPostCpStepTokens,
  findTurnForStep,
  mergeAndSumIntervalsSec,
  computeTrajectoryStats,
  hasMeaningfulStats
};
