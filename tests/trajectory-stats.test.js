'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMockEnvironment } = require('./mock-dom');
const {
  computeTrajectoryStats,
  hasMeaningfulStats
} = require('../src/frontend/engines/trajectory-stats');

test('空会话返回无效统计标志，避免新建会话闪烁 0 轮 0 步', () => {
  const stats = computeTrajectoryStats([], []);
  assert.equal(stats.stepsCount, 0);
  assert.equal(stats.totalTokens, 0);
  assert.equal(hasMeaningfulStats(stats), false);
});

test('思考 Token 精确聚合（单次计数不重复累加）及单轮明细正确', () => {
  const steps = [
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      userInput: { items: [{ text: 'hello' }] },
      metadata: { executionId: 'exec-1', createdAt: '2026-11-26T09:00:00Z' }
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { executionId: 'exec-1', completedAt: '2026-11-26T09:00:10Z' }
    }
  ];
  const gmList = [
    {
      executionId: 'exec-1',
      stepIndices: [1],
      chatModel: {
        responseModel: 'gemini-4-neon',
        timeToFirstToken: '1.2s',
        streamingDuration: '4.0s',
        usage: {
          messageId: 'm-1',
          inputTokens: '1000',
          cacheReadTokens: '4000',
          outputTokens: '500',
          thinkingOutputTokens: '200',
          apiProvider: 'API_PROVIDER_GOOGLE_GEMINI'
        },
        chatStartMetadata: {
          contextWindowMetadata: {
            estimatedTokensUsed: 50000,
            maxContextTokens: 256000
          }
        }
      }
    }
  ];

  const stats = computeTrajectoryStats(steps, gmList);
  assert.equal(hasMeaningfulStats(stats), true);
  assert.equal(stats.totalTokens, 5500);
  assert.equal(stats.totalThinkingTokens, 200, '思考 Token 必须精确为 200（无重复累加）');
  assert.equal(stats.turns.length, 1);
  assert.equal(stats.turns[0].thinkingTokens, 200);
  assert.equal(stats.turns[0].totalTokens, 5500);
});

test('子代理无显式 USER_INPUT 步骤也能正确归入 Turn 0 并计算上下文与 /compact 压缩', () => {
  const steps = [
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { executionId: 'sub-exec-1', createdAt: '2026-11-26T09:10:00Z', completedAt: '2026-11-26T09:10:05Z' }
    },
    {
      type: 'CORTEX_STEP_TYPE_CHECKPOINT',
      status: 'CORTEX_STEP_STATUS_DONE',
      checkpoint: { sessionSummary: 'a'.repeat(3200) },
      metadata: {
        executionId: 'sub-exec-1',
        modelUsage: {
          messageId: 'cp-msg-1',
          inputTokens: '2000',
          cacheReadTokens: '0',
          outputTokens: '1200'
        }
      }
    }
  ];
  const gmList = [
    {
      executionId: 'sub-exec-1',
      stepIndices: [0],
      chatModel: {
        responseModel: 'gemini-3.8-flash-n',
        timeToFirstToken: '0.5s',
        streamingDuration: '1.5s',
        usage: {
          messageId: 'sub-m-1',
          inputTokens: '3000',
          cacheReadTokens: '7000',
          outputTokens: '400'
        },
        chatStartMetadata: {
          contextWindowMetadata: {
            estimatedTokensUsed: 180000,
            maxContextTokens: 256000
          }
        }
      }
    }
  ];

  const stats = computeTrajectoryStats(steps, gmList);
  assert.equal(stats.turns.length, 1);
  assert.equal(stats.compactionCount, 1);
  assert.equal(stats.isPostCompactEstimated, true);
  assert.ok(stats.usedContextTokens < 180000, '执行 /compact 后上下文估算容量应显著下降');
});

test('多窗口账号 Token 账本写入合并：并发增量不互覆，且同会话快照按高水位去重不翻倍', () => {
  const { localStorage } = createMockEnvironment('http://localhost:8908/');
  const { ACCOUNT_USAGE_STORAGE_KEY, QUARTER_HOUR_MS } = require('../src/frontend/core/constants');
  const {
    clearAccountUsageStore,
    observeCurrentAccount,
    recordLiveAccountTokenDelta,
    flushAccountUsageStoreNow,
    reloadAccountUsageStoreFromStorage
  } = require('../src/frontend/engines/account-usage');

  clearAccountUsageStore();
  const nowMs = Date.now();
  const quarterKey = String(Math.floor(nowMs / QUARTER_HOUR_MS));
  observeCurrentAccount({ id: 'u@test.com', email: 'u@test.com', displayName: 'u@test.com' }, nowMs);
  flushAccountUsageStoreNow();

  // 1. 兼容旧式增量写入合并
  recordLiveAccountTokenDelta(
    '11111111-1111-4111-8111-111111111111',
    { calls: 1, uncachedInputTokens: 600, cacheReadTokens: 300, cacheCreationTokens: 0, outputTokens: 100, thinkingTokens: 0 },
    nowMs
  );
  const disk = JSON.parse(localStorage.getItem(ACCOUNT_USAGE_STORAGE_KEY));
  disk.accounts['u@test.com'].quarterBuckets[quarterKey] = [2, 1200, 600, 0, 200, 0];
  localStorage.setItem(ACCOUNT_USAGE_STORAGE_KEY, JSON.stringify(disk));
  flushAccountUsageStoreNow();
  const merged = reloadAccountUsageStoreFromStorage();
  assert.deepEqual(merged.accounts['u@test.com'].quarterBuckets[quarterKey], [3, 1800, 900, 0, 300, 0]);

  // 2. 同会话绝对快照多窗口并发上报：另一个窗口已先写入 1000 -> 1500，本窗口再落盘 1000 -> 1500 绝不翻倍
  clearAccountUsageStore();
  observeCurrentAccount({ id: 'u@test.com', email: 'u@test.com', displayName: 'u@test.com' }, nowMs);
  flushAccountUsageStoreNow();

  const cid = '22222222-2222-4222-8222-222222222222';
  recordLiveAccountTokenDelta(
    cid,
    { isSnapshot: true, baselineOnly: true, calls: 2, uncachedInputTokens: 400, cacheReadTokens: 500, cacheCreationTokens: 0, outputTokens: 100, thinkingTokens: 0 },
    nowMs
  );
  recordLiveAccountTokenDelta(
    cid,
    { isSnapshot: true, baselineOnly: false, calls: 3, uncachedInputTokens: 600, cacheReadTokens: 750, cacheCreationTokens: 0, outputTokens: 150, thinkingTokens: 20 },
    nowMs
  );
  // 模拟另一窗口已先将同一增量（500 tok）与水位（1500 tok）写入 localStorage
  const diskSnap = JSON.parse(localStorage.getItem(ACCOUNT_USAGE_STORAGE_KEY));
  diskSnap.accounts['u@test.com'].quarterBuckets[quarterKey] = [1, 200, 250, 0, 50, 20];
  diskSnap.convWatermarks[cid] = { acctId: 'u@test.com', v: [3, 600, 750, 0, 150, 20], updatedAt: nowMs };
  localStorage.setItem(ACCOUNT_USAGE_STORAGE_KEY, JSON.stringify(diskSnap));

  flushAccountUsageStoreNow();
  const deduped = reloadAccountUsageStoreFromStorage();
  assert.deepEqual(deduped.accounts['u@test.com'].quarterBuckets[quarterKey], [1, 200, 250, 0, 50, 20]);
});

test('上下文校准：优先采用服务端实测 Prompt，重置并按比例缩放 tokenBreakdown，合并单轮并发工具且 4.3b 双重去重', () => {
  const steps = [
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      userInput: { items: [{ text: 'analyze' }] },
      metadata: { executionId: 'e-1', createdAt: '2026-12-12T00:00:00Z' }
    },
    {
      type: 'CORTEX_STEP_TYPE_TOOL',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        executionId: 'e-1',
        toolCall: { name: 'read_file' },
        startedAt: '2026-12-12T00:00:01Z',
        completedAt: '2026-12-12T00:00:05Z'
      }
    },
    {
      type: 'CORTEX_STEP_TYPE_TOOL',
      status: 'CORTEX_STEP_STATUS_ERROR',
      metadata: {
        executionId: 'e-1',
        toolCall: { name: 'run_command' },
        startedAt: '2026-12-12T00:00:03Z',
        completedAt: '2026-12-12T00:00:07Z'
      }
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        executionId: 'e-1',
        completedAt: '2026-12-12T00:00:10Z',
        // 无 messageId 且已被 gmList[1].stepIndices 覆盖，不得双倍累加
        modelUsage: { inputTokens: '5400', cacheReadTokens: '120000', outputTokens: '600' }
      }
    }
  ];
  const gmList = [
    {
      executionId: 'e-1',
      stepIndices: [1],
      chatModel: {
        responseModel: 'gemini-4-neon',
        timeToFirstToken: '1.0s',
        streamingDuration: '2.0s',
        usage: { inputTokens: '20000', cacheReadTokens: '0', outputTokens: '200' },
        chatStartMetadata: {
          contextWindowMetadata: {
            estimatedTokensUsed: 22000,
            maxContextTokens: 512000,
            tokenBreakdown: {
              children: [
                { type: 'TOKEN_TYPE_SYSTEM_PROMPT', numTokens: 15000 },
                { type: 'TOKEN_TYPE_TOOLS', numTokens: 5000 },
                { type: 'TOKEN_TYPE_CHAT_MESSAGES', numTokens: 2000 }
              ]
            }
          }
        }
      }
    },
    {
      executionId: 'e-1',
      stepIndices: [3],
      chatModel: {
        responseModel: 'gemini-4-neon',
        timeToFirstToken: '2.0s',
        streamingDuration: '3.0s',
        usage: { inputTokens: '5400', cacheReadTokens: '120000', outputTokens: '600', thinkingOutputTokens: '150' },
        chatStartMetadata: {
          contextWindowMetadata: {
            estimatedTokensUsed: 129000,
            maxContextTokens: 512000,
            tokenBreakdown: {
              children: [
                { type: 'TOKEN_TYPE_SYSTEM_PROMPT', numTokens: 20000 },
                { type: 'TOKEN_TYPE_CHAT_MESSAGES', numTokens: 100000 },
                { type: 'TOKEN_TYPE_ATTACHMENTS', numTokens: 9000 }
              ]
            }
          }
        }
      }
    },
    // 0-token 失败重试：不得覆盖上下文或污染有效请求均值
    {
      executionId: 'e-1',
      stepIndices: [3],
      chatModel: {
        responseModel: 'gemini-4-neon',
        timeToFirstToken: '9.0s',
        streamingDuration: '1.0s',
        usage: { inputTokens: '0', cacheReadTokens: '0', outputTokens: '0' },
        chatStartMetadata: {
          contextWindowMetadata: { estimatedTokensUsed: 999999, maxContextTokens: 512000 }
        }
      }
    }
  ];

  const stats = computeTrajectoryStats(steps, gmList);
  assert.equal(stats.contextSource, 'actual');
  assert.equal(stats.actualPromptTokens, 125400);
  assert.equal(stats.latestCallOutputTokens, 600);
  assert.equal(stats.usedContextTokens, 126000, '应采信服务端真实上下文（输入 125,400 + 输出 600）以对齐官方原生指示器');
  assert.equal(stats.remainingContextTokens, 512000 - 126000);
  assert.equal(stats.contextEstimateDiffTokens, 126000 - 129000);
  assert.equal(stats.toolDefTokens, 0, '新帧未返回 TOKEN_TYPE_TOOLS 时不得残留旧帧 5000');
  assert.ok(stats.otherContextTokens > 0, '未归类子类型应计入 otherContextTokens');
  assert.equal(
    stats.systemPromptTokens + stats.toolDefTokens + stats.conversationTokens + stats.otherContextTokens,
    126000,
    '缩放后的各分段之和必须严格等于 usedContextTokens'
  );
  assert.equal(stats.totalTokens, 20200 + 126000, '无 messageId 的重复 step.modelUsage 不得双倍累加');
  assert.equal(stats.failedCalls, 1);
  assert.equal(stats.avgTtftSec, 1.5, '失败重试的 9s TTFT 不得污染有效均值');
  assert.equal(stats.toolDurationSec, 6);
  assert.equal(stats.turns[0].toolDurationSec, 6, '单轮并发工具耗时应合并为 6s 而非 8s');
  assert.equal(stats.turns[0].toolErrorCount, 1);
  assert.equal(stats.toolBreakdown.length, 2);
});

test('统一一位小数格式化、R-7 分位数、EXTRA_HIGH 型号解析与配额互补精度', () => {
  const {
    formatPercent1,
    formatTps1,
    formatCompactTokens,
    formatDurationZh,
    formatStepSecCompact,
    formatLatencySec,
    calcPercentile
  } = require('../src/frontend/core/formatters');
  const { resolveExactModelInfo } = require('../src/frontend/core/model-resolver');
  const { resolveQuotaViewModel, extractModelContextLimits } = require('../src/frontend/engines/official-quota');

  assert.equal(formatPercent1(81), '81.0%');
  assert.equal(formatPercent1(100), '100.0%');
  assert.equal(formatPercent1(0), '0.0%');
  assert.equal(formatPercent1(120), '100.0%');
  assert.equal(formatTps1(213), '213.0 tok/s');
  assert.equal(formatTps1(213.46), '213.5 tok/s');
  assert.equal(formatCompactTokens(950, 1), '950');
  assert.equal(formatCompactTokens(120000, 1), '120.0K');
  assert.equal(formatCompactTokens(999960, 1), '1.0M');
  assert.equal(formatCompactTokens(1_250_000_000, 1), '1.3B');
  assert.equal(formatDurationZh(0), '0.0秒');
  assert.equal(formatDurationZh(1), '1.0秒');
  assert.equal(formatDurationZh(59.96), '1分0.0秒');
  assert.equal(formatStepSecCompact(2.34), '2.3s');
  assert.equal(formatLatencySec(60), '1m0.0s');
  assert.equal(calcPercentile([10, 20, 30, 40], 0.5), 25);

  const info = resolveExactModelInfo({ rawModel: 'MODEL_GOOGLE_GEMINI_4_NEON_EXTRA_HIGH' });
  assert.equal(info.thinkingLevel, 'XHigh');

  const qvm = resolveQuotaViewModel({
    groups: [
      { id: 'g5h', displayName: 'Gemini 5h', window: '5h', remainingFraction: 0.914 },
      { id: 'gwk', displayName: 'Weekly', window: '7d', remainingFraction: 0.67 }
    ],
    fetchedAt: Date.now()
  });
  assert.equal(qvm.bucket5h.remainingPercent, 91.4);
  assert.equal(qvm.bucket5h.usedPercent, 8.6);
  assert.equal(qvm.pillText, '5h 91.4% · 周 67.0%');

  const limits = extractModelContextLimits({
    clientModelConfigs: [{ modelOrAlias: { model: 'gemini-4-neon' }, maxContextTokens: 512000 }]
  });
  assert.equal(limits['gemini-4-neon'], 512000);
});

test('全局汇总 15 分钟半开边界、失败重试隔离、工作区下钻与上期环比', () => {
  createMockEnvironment('http://localhost:8908/');
  const { QUARTER_HOUR_MS } = require('../src/frontend/core/constants');
  const { appState } = require('../src/frontend/core/state');
  const { buildQuarterBucketsFromData } = require('../src/frontend/engines/global-usage/indexer');
  const { aggregateGlobalStatsForRange } = require('../src/frontend/engines/global-usage/aggregator');

  const baseMs = Math.floor(Date.parse('2026-12-12T00:00:00Z') / QUARTER_HOUR_MS) * QUARTER_HOUR_MS;
  const gmList = [
    {
      stepIndices: [0],
      chatModel: {
        responseModel: 'gemini-4-neon',
        timeToFirstToken: '1.0s',
        streamingDuration: '2.0s',
        usage: { inputTokens: '1000', cacheReadTokens: '3000', outputTokens: '400' }
      }
    },
    {
      stepIndices: [1],
      chatModel: {
        responseModel: 'gemini-4-neon',
        timeToFirstToken: '8.0s',
        streamingDuration: '0.0s',
        usage: { inputTokens: '0', cacheReadTokens: '0', outputTokens: '0' }
      }
    }
  ];
  const curBuckets = buildQuarterBucketsFromData(gmList, () => baseMs + 60_000);
  const prevBuckets = buildQuarterBucketsFromData([gmList[0]], () => baseMs - QUARTER_HOUR_MS + 60_000);

  appState.sessionCaches.clear();
  appState.visibleCascadeIds.clear();
  appState.activeCascadeId = null;
  appState.globalIndexCache = {
    v: 3,
    convs: {
      'conv-cur': { m: baseMs + 60_000, s: 0, c: baseMs, t: 'Cur', w: 'proj-a', sub: 0, acct: 'a@x.com', syncedAt: baseMs + 60_000, b: curBuckets },
      'conv-prev': { m: baseMs - 60_000, s: 0, c: baseMs - QUARTER_HOUR_MS, t: 'Prev', w: 'proj-b', sub: 0, acct: 'b@x.com', syncedAt: baseMs, b: prevBuckets }
    }
  };

  const stats = aggregateGlobalStatsForRange(baseMs, baseMs + QUARTER_HOUR_MS, { includePreviousPeriod: true });
  assert.equal(stats.totalTokens, 4400, '上一 15 分钟桶不得混入当前半开区间');
  assert.equal(stats.totalCalls, 1);
  assert.equal(stats.totalFailedCalls, 1);
  assert.equal(stats.avgReqDurSec, 3, '失败重试不得拉高有效请求单次均耗');
  assert.equal(stats.previousPeriod.totalTokens, 4400);

  const filtered = aggregateGlobalStatsForRange(baseMs - QUARTER_HOUR_MS, baseMs + QUARTER_HOUR_MS, {
    workspaceFilter: 'proj-a'
  });
  assert.equal(filtered.activeSessionsCount, 1);
  assert.equal(filtered.topWorkspaces.length, 2, '下钻工作区后仍应保留可选工作区排行列表');
});
