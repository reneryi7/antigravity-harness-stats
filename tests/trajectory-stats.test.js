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

test('多窗口账号 Token 账本写入合并：并发写入不互覆丢失增量', () => {
  const { localStorage } = createMockEnvironment('http://localhost:8908/');
  const { ACCOUNT_USAGE_STORAGE_KEY } = require('../src/frontend/core/constants');
  const {
    clearAccountUsageStore,
    observeCurrentAccount,
    recordLiveAccountTokenDelta,
    flushAccountUsageStoreNow,
    reloadAccountUsageStoreFromStorage
  } = require('../src/frontend/engines/account-usage');

  clearAccountUsageStore();
  const nowMs = Date.now();
  const hourKey = String(Math.floor(nowMs / 3600000));
  observeCurrentAccount({ id: 'u@test.com', email: 'u@test.com', displayName: 'u@test.com' }, nowMs);
  flushAccountUsageStoreNow();

  // 本窗口记录 1000 tok（尚未落盘）
  recordLiveAccountTokenDelta(
    '11111111-1111-4111-8111-111111111111',
    { calls: 1, uncachedInputTokens: 600, cacheReadTokens: 300, cacheCreationTokens: 0, outputTokens: 100, thinkingTokens: 0 },
    nowMs
  );

  // 模拟另一个窗口先向 localStorage 写入了 2000 tok
  const disk = JSON.parse(localStorage.getItem(ACCOUNT_USAGE_STORAGE_KEY));
  disk.accounts['u@test.com'].hourlyBuckets[hourKey] = [2, 1200, 600, 0, 200, 0];
  localStorage.setItem(ACCOUNT_USAGE_STORAGE_KEY, JSON.stringify(disk));

  // 本窗口落盘时应合并双方增量，而非覆盖掉另一窗口的 2000 tok
  flushAccountUsageStoreNow();
  const merged = reloadAccountUsageStoreFromStorage();
  const bucket = merged.accounts['u@test.com'].hourlyBuckets[hourKey];
  assert.deepEqual(bucket, [3, 1800, 900, 0, 300, 0]);
});
