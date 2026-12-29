'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMockEnvironment } = require('./mock-dom');

const { QUARTER_HOUR_MS } = require('../src/frontend/core/constants');
const { appState } = require('../src/frontend/core/state');
const { resetSettings } = require('../src/frontend/core/settings-store');
const {
  clearAccountUsageStore,
  observeCurrentAccount,
  observeQuotaSnapshot,
  recordLiveAccountTokenDelta,
  resolveCurrentAccountWindowUsage,
  flushAccountUsageStoreNow,
  reloadAccountUsageStoreFromStorage,
  loadAccountUsageStore,
  getAccountUsageRevision
} = require('../src/frontend/engines/account-usage');
const {
  clearGlobalIndexCache,
  loadGlobalIndexCache
} = require('../src/frontend/engines/global-usage/cache-store');
const { resolveQuotaViewModel } = require('../src/frontend/engines/official-quota');
const { renderAccountQuotaPopover } = require('../src/frontend/ui/popover/cards');

function makeGlobalBucket(tsMs, calls, uncachedIn, cacheRead, cacheCreate, output, thinking = 0) {
  const epoch = Math.floor(tsMs / QUARTER_HOUR_MS);
  return [
    epoch,
    'gemini-4-neon',
    'High',
    'google-gemini',
    calls,
    uncachedIn,
    cacheRead,
    cacheCreate,
    output,
    thinking,
    500,
    calls,
    1000,
    output,
    1500,
    [500],
    0
  ];
}

function makeQuotaVm(nowMs, { reset5hIso, rem5h = 0.998, resetWeekIso, remWeek = 0.999 }) {
  return resolveQuotaViewModel(
    {
      groups: [
        {
          id: 'gemini-5h',
          displayName: 'Gemini Models · Five Hour Limit Remaining',
          window: '5h',
          remainingFraction: rem5h,
          resetTime: reset5hIso
        },
        {
          id: 'gemini-week',
          displayName: 'Gemini Models · Weekly Limit Remaining',
          window: '7d',
          remainingFraction: remWeek,
          resetTime: resetWeekIso
        },
        {
          id: 'claude-week',
          displayName: 'Claude and GPT models · Weekly Limit Remaining',
          window: '7d',
          remainingFraction: 0.5,
          resetTime: resetWeekIso
        }
      ],
      fetchedAt: nowMs
    },
    { nowMs }
  );
}

test('单账号严格隔离：首次识别当前账号时，绝不把磁盘未归因历史 (1.1B tok) 混入本周重置周期消耗', () => {
  createMockEnvironment('http://localhost:8908/');
  clearAccountUsageStore();
  clearGlobalIndexCache();
  appState.sessionCaches.clear();
  appState.visibleCascadeIds.clear();
  appState.activeCascadeId = null;

  const nowMs = Date.parse('2026-12-29T08:10:00Z'); // 16:10 +08:00
  const reset5hIso = '2026-12-29T13:02:00Z'; // 21:02 +08:00
  const resetWeekIso = '2026-12-30T22:23:00Z'; // 12-31 06:23 +08:00

  // 磁盘里存在前几天其他账号留下的 1.1B tok 未归因历史
  const cache = loadGlobalIndexCache();
  const prevDayMs = Date.parse('2026-12-27T08:00:00Z');
  cache.convs = {
    'other-acct-history-1': {
      m: prevDayMs,
      c: prevDayMs - 3600000,
      t: '历史重度任务',
      w: 'proj-x',
      sub: 0,
      acct: '',
      syncedAt: prevDayMs,
      b: [makeGlobalBucket(prevDayMs, 4696, 50_000_000, 1_040_800_000, 0, 9_200_000)]
    }
  };

  // 当前仅观测到 1 个账号（h73...5@gmail.com），刚在 16:02 发起 1 次 22.6K tok 调用
  const loginMs = Date.parse('2026-12-29T08:02:00Z');
  observeCurrentAccount(
    {
      id: 'h730005@gmail.com',
      email: 'h730005@gmail.com',
      planName: 'Google AI Pro'
    },
    loginMs
  );
  const qvm = makeQuotaVm(nowMs, { reset5hIso, rem5h: 0.998, resetWeekIso, remWeek: 0.999 });
  observeQuotaSnapshot(qvm, nowMs);

  recordLiveAccountTokenDelta(
    'conv-cur-1',
    {
      isSnapshot: true,
      baselineOnly: false,
      calls: 1,
      uncachedInputTokens: 22100,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 500,
      thinkingTokens: 100
    },
    Date.parse('2026-12-29T08:03:00Z')
  );

  const usage = resolveCurrentAccountWindowUsage(qvm, { nowMs });
  assert.equal(usage.knownAccountsCount, 1);
  assert.equal(usage.window5h.totalTokens, 22600, '5h 周期应精准统计当前账号 22.6K');
  assert.equal(usage.window5h.calls, 1);
  assert.equal(usage.windowWeek.totalTokens, 22600, '周周期严禁混入 1.1B 未归因历史');
  assert.equal(usage.windowWeek.activeTokens, 22600);
  assert.equal(usage.windowWeek.calls, 1);
  assert.equal(usage.windowWeek.trackingPartial, true, '周周期起点早于首次追踪时间时应标记部分追踪');
  assert.equal(
    usage.windowWeek.excludedUnattributedTokens,
    1_100_000_000,
    '应准确记录被隔离的 1.1B 未归因历史 Token'
  );
});

test('防串账：浏览历史旧会话 (baselineOnly) 不改写归因；换号续聊同会话保留全局水位不重复记账', () => {
  createMockEnvironment('http://localhost:8908/');
  clearAccountUsageStore();
  clearGlobalIndexCache();
  appState.sessionCaches.clear();

  const t0 = Date.parse('2026-12-28T04:00:00Z');
  const t1 = Date.parse('2026-12-28T05:00:00Z');
  const t2 = Date.parse('2026-12-28T06:00:00Z');
  const resetWeekIso = '2026-12-31T00:00:00Z';
  const reset5hIso = '2026-12-28T09:00:00Z';

  // 1. 账号 A 在 conv-shared 中消耗 100,000 tok
  observeCurrentAccount({ id: 'alice@example.com', email: 'alice@example.com' }, t0);
  recordLiveAccountTokenDelta(
    'conv-shared',
    {
      isSnapshot: true,
      baselineOnly: false,
      calls: 10,
      uncachedInputTokens: 20000,
      cacheReadTokens: 75000,
      cacheCreationTokens: 0,
      outputTokens: 5000,
      thinkingTokens: 1000
    },
    t0 + 60000
  );

  // 磁盘索引中存在 conv-old-a (属于 alice 的旧会话) 与 conv-shared
  const cache = loadGlobalIndexCache();
  cache.convs = {
    'conv-old-a': {
      m: t0,
      c: t0,
      t: 'Alice Old',
      w: 'ws',
      sub: 0,
      acct: '',
      syncedAt: t0,
      b: [makeGlobalBucket(t0, 20, 50000, 450000, 0, 10000)]
    },
    'conv-shared': {
      m: t2,
      c: t0,
      t: 'Shared Conv',
      w: 'ws',
      sub: 0,
      acct: 'bob@example.com', // 模拟 indexer 将整会话 acct 改写为后来的 bob
      syncedAt: t2,
      b: [
        makeGlobalBucket(t0 + 60000, 10, 20000, 75000, 0, 5000),
        makeGlobalBucket(t2, 1, 1000, 3500, 0, 500)
      ]
    }
  };

  // 2. 切换到账号 B
  observeCurrentAccount({ id: 'bob@example.com', email: 'bob@example.com' }, t1);

  // 2a. 仅点开浏览 conv-old-a (baselineOnly: true) -> 严禁改写 convAccountMap['conv-old-a']
  recordLiveAccountTokenDelta(
    'conv-old-a',
    {
      isSnapshot: true,
      baselineOnly: true,
      calls: 20,
      uncachedInputTokens: 50000,
      cacheReadTokens: 450000,
      cacheCreationTokens: 0,
      outputTokens: 10000,
      thinkingTokens: 0
    },
    t1 + 30000
  );
  const storeMid = loadAccountUsageStore();
  assert.equal(
    storeMid.convAccountMap['conv-old-a'],
    undefined,
    'baselineOnly 浏览旧会话严禁将其归因改写给当前账号'
  );

  // 2b. 账号 B 在 conv-shared 中追问 1 句（总量由 100,000 增至 105,000，无 prevBaseline 模拟新窗口打开）
  recordLiveAccountTokenDelta(
    'conv-shared',
    {
      isSnapshot: true,
      baselineOnly: false,
      prevBaseline: null,
      calls: 11,
      uncachedInputTokens: 21000,
      cacheReadTokens: 78500,
      cacheCreationTokens: 0,
      outputTokens: 5500,
      thinkingTokens: 1100
    },
    t2
  );

  const storeAfter = loadAccountUsageStore();
  assert.equal(storeAfter.mixedConvIds['conv-shared'], 1, '跨账号续聊会话应被标记为混合会话');
  assert.equal(
    storeAfter.convAccountMap['conv-shared'],
    undefined,
    '混合会话应从单一 convAccountMap 中移出'
  );

  const qvm = makeQuotaVm(t2 + 60000, { reset5hIso, rem5h: 0.99, resetWeekIso, remWeek: 0.99 });
  const usageBob = resolveCurrentAccountWindowUsage(qvm, { nowMs: t2 + 60000 });
  assert.equal(
    usageBob.windowWeek.totalTokens,
    5000,
    '账号 B 仅应计入其实际新增的 5,000 tok，绝不把账号 A 之前的 100,000 tok 算进 B'
  );
  assert.equal(usageBob.windowWeek.calls, 1);
  assert.equal(usageBob.windowWeek.activeTokens, 1500, '有效净耗应为未缓存入 1000 + 输出 500 = 1500');
});

test('毫秒级重置边界切分：重置前 10 秒的旧周期消耗绝不混入新 5h 周期（即使同在一分钟内）', () => {
  createMockEnvironment('http://localhost:8908/');
  clearAccountUsageStore();
  clearGlobalIndexCache();
  appState.sessionCaches.clear();

  // 新 5h 周期开始于 16:02:15Z，结束于 21:02:15Z
  const prevCycleStart = Date.parse('2026-12-29T11:02:15Z');
  const boundaryMs = Date.parse('2026-12-29T16:02:15Z');
  const nextResetMs = Date.parse('2026-12-29T21:02:15Z');
  const resetWeekIso = '2026-12-31T06:23:00Z';

  observeCurrentAccount({ id: 'precise@example.com', email: 'precise@example.com' }, prevCycleStart);
  const oldQvm = makeQuotaVm(boundaryMs - 20000, {
    reset5hIso: new Date(boundaryMs).toISOString(),
    rem5h: 0.4,
    resetWeekIso,
    remWeek: 0.8
  });
  observeQuotaSnapshot(oldQvm, boundaryMs - 20000);

  // 16:02:05（旧周期最后 10 秒）消耗 50,000 tok
  recordLiveAccountTokenDelta(
    'conv-b-1',
    { calls: 2, uncachedInputTokens: 10000, cacheReadTokens: 35000, outputTokens: 5000 },
    boundaryMs - 10000
  );

  // 16:02:20（新周期开始后 5 秒，尚早于下一次配额拉取！）消耗 2,000 tok
  recordLiveAccountTokenDelta(
    'conv-b-1',
    { calls: 1, uncachedInputTokens: 1500, cacheReadTokens: 0, outputTokens: 500 },
    boundaryMs + 5000
  );

  // 16:02:22 拉取到官方新 5h 周期配额
  const queryMs = boundaryMs + 7000;
  const newQvm = makeQuotaVm(queryMs, {
    reset5hIso: new Date(nextResetMs).toISOString(),
    rem5h: 0.995,
    resetWeekIso,
    remWeek: 0.799
  });
  observeQuotaSnapshot(newQvm, queryMs);

  const usage = resolveCurrentAccountWindowUsage(newQvm, { nowMs: queryMs });
  assert.equal(
    usage.window5h.totalTokens,
    2000,
    '同分钟内早于重置点 10 秒的 50,000 tok 必须被精确剔除，新周期只计入 2,000 tok'
  );
  assert.equal(usage.window5h.calls, 1);
  assert.equal(
    usage.windowWeek.totalTokens,
    52000,
    '同一周周期内的两笔消费应完整累计为 52,000 tok'
  );
});

test('中途重置额度但不重置倒计时：完整保留本周期总消耗，同时精准追踪重置后消耗并持久化跨窗口恢复', () => {
  createMockEnvironment('http://localhost:8908/');
  clearAccountUsageStore();
  clearGlobalIndexCache();
  appState.sessionCaches.clear();

  const weekResetIso = '2026-12-31T06:23:00Z';
  const tStart = Date.parse('2026-12-24T05:00:00Z'); // 早于周周期起点，完整追踪
  const tUse1 = Date.parse('2026-12-26T10:00:00Z');
  const tRefill = Date.parse('2026-12-29T02:00:00Z');
  const tUse2 = Date.parse('2026-12-29T08:05:00Z');
  const tNow = Date.parse('2026-12-29T08:10:00Z');
  const reset5hIso = '2026-12-29T13:02:00Z';

  observeCurrentAccount({ id: 'refill@example.com', email: 'refill@example.com' }, tStart);

  // 12-26：本周期已消耗 800,000 tok，周余量降至 40.0%
  observeQuotaSnapshot(
    makeQuotaVm(tUse1 - 60000, { reset5hIso: '2026-12-26T14:00:00Z', rem5h: 0.9, resetWeekIso: weekResetIso, remWeek: 0.9 }),
    tUse1 - 60000
  );
  recordLiveAccountTokenDelta(
    'conv-w1',
    { calls: 20, uncachedInputTokens: 100000, cacheReadTokens: 650000, outputTokens: 50000 },
    tUse1
  );
  observeQuotaSnapshot(
    makeQuotaVm(tUse1 + 60000, { reset5hIso: '2026-12-26T14:00:00Z', rem5h: 0.3, resetWeekIso: weekResetIso, remWeek: 0.4 }),
    tUse1 + 60000
  );

  // 12-29 02:00：官方中途重置额度回到 100.0%，但周倒计时依然锁定在 12-31 06:23 不变！
  observeQuotaSnapshot(
    makeQuotaVm(tRefill, { reset5hIso: '2026-12-29T07:00:00Z', rem5h: 1.0, resetWeekIso: weekResetIso, remWeek: 1.0 }),
    tRefill
  );

  // 12-29 08:05：重置后发了 1 次请求消耗 22,600 tok，周余量变为 99.9%
  const curQvm = makeQuotaVm(tNow, {
    reset5hIso,
    rem5h: 0.998,
    resetWeekIso: weekResetIso,
    remWeek: 0.999
  });
  observeQuotaSnapshot(curQvm, tUse2 - 10000);
  recordLiveAccountTokenDelta(
    'conv-w2',
    { calls: 1, uncachedInputTokens: 22100, cacheReadTokens: 0, outputTokens: 500 },
    tUse2
  );
  observeQuotaSnapshot(curQvm, tNow);

  // 刷盘并从 localStorage 重新加载，验证跨会话持久化无损
  flushAccountUsageStoreNow();
  reloadAccountUsageStoreFromStorage();

  const usage = resolveCurrentAccountWindowUsage(curQvm, { nowMs: tNow });
  assert.equal(usage.windowWeek.trackingPartial, false, '周期起点前已追踪应为完整周期');
  assert.equal(usage.windowWeek.totalTokens, 822600, '完整重置周期总消耗应为 800,000 + 22,600');
  assert.equal(usage.windowWeek.calls, 21);
  assert.equal(usage.windowWeek.refillCount, 1, '应准确记录 1 次中途重置');
  assert.ok(usage.windowWeek.postRefill, '应附带重置后独立统计对象');
  assert.equal(usage.windowWeek.postRefill.totalTokens, 22600, '重置后消耗应精准为 22,600 tok');
  assert.equal(usage.windowWeek.postRefill.calls, 1);
  assert.equal(usage.windowWeek.postRefill.preRefillMinRemainingPct, 40);
});

test('在线时间线精准补盲：仅补采当前账号在线期间的后台子代理，拒绝其他账号时段与离线未归因历史', () => {
  createMockEnvironment('http://localhost:8908/');
  clearAccountUsageStore();
  clearGlobalIndexCache();
  appState.sessionCaches.clear();

  const tOnlineStart = Date.parse('2026-12-29T06:00:00Z');
  const tSubagent = Date.parse('2026-12-29T06:20:00Z');
  const tOnlineEnd = Date.parse('2026-12-29T06:40:00Z');
  const tOtherAcct = Date.parse('2026-12-29T04:00:00Z');
  const tOldHistory = Date.parse('2026-12-27T04:00:00Z');
  const reset5hIso = '2026-12-29T10:30:00Z';
  const resetWeekIso = '2026-12-31T06:23:00Z';

  // 先由账号 B 在 04:00 在线
  observeCurrentAccount({ id: 'bob@example.com', email: 'bob@example.com' }, tOtherAcct);
  // 切换到账号 A，06:00 ~ 06:40 在线
  observeCurrentAccount({ id: 'alice@example.com', email: 'alice@example.com' }, tOnlineStart);
  observeCurrentAccount({ id: 'alice@example.com', email: 'alice@example.com' }, tOnlineEnd);

  const cache = loadGlobalIndexCache();
  cache.convs = {
    'sub-alice-bg': {
      m: tSubagent + 60000,
      c: tSubagent,
      t: '后台研究子代理',
      w: 'ws',
      sub: 1,
      acct: '', // 未打开分屏，无显式 acct 标记
      syncedAt: tOnlineEnd,
      b: [makeGlobalBucket(tSubagent, 3, 5000, 9000, 0, 1000)]
    },
    'sub-bob-bg': {
      m: tOtherAcct + 60000,
      c: tOtherAcct,
      t: 'Bob 子代理',
      w: 'ws',
      sub: 1,
      acct: '',
      syncedAt: tOnlineEnd,
      b: [makeGlobalBucket(tOtherAcct, 5, 10000, 15000, 0, 5000)]
    },
    'unattr-old': {
      m: tOldHistory,
      c: tOldHistory,
      t: '早期未知历史',
      w: 'ws',
      sub: 0,
      acct: '',
      syncedAt: tOnlineEnd,
      b: [makeGlobalBucket(tOldHistory, 100, 100000, 350000, 0, 50000)]
    }
  };

  const qvm = makeQuotaVm(tOnlineEnd, { reset5hIso, rem5h: 0.98, resetWeekIso, remWeek: 0.99 });
  const usage = resolveCurrentAccountWindowUsage(qvm, { nowMs: tOnlineEnd });

  assert.equal(usage.window5h.totalTokens, 15000, '应精准补盲当前账号在线期间的后台子代理 (15K)');
  assert.equal(usage.windowWeek.totalTokens, 15000, '绝不计入账号 B 时段子代理或早期未归因历史');
  assert.equal(usage.windowWeek.calls, 3);
});

test('账号额度高级显示 UI：彻底移除冗杂的「配额桶明细」，精简呈现周期范围、总消耗、净耗、缓存率与中途重置提示', () => {
  createMockEnvironment('http://localhost:8908/');
  resetSettings();
  clearAccountUsageStore();
  clearGlobalIndexCache();
  appState.sessionCaches.clear();

  const nowMs = Date.parse('2026-12-29T08:10:00Z');
  const reset5hIso = '2026-12-29T13:02:00Z';
  const resetWeekIso = '2026-12-30T22:23:00Z';

  observeCurrentAccount(
    {
      id: 'h730005@gmail.com',
      email: 'h730005@gmail.com',
      displayName: 'h73…5@gmail.com',
      planName: 'Google AI Pro'
    },
    Date.parse('2026-12-24T00:00:00Z')
  );
  appState.activeAccountId = 'h730005@gmail.com';
  appState.activeAccountInfo = {
    id: 'h730005@gmail.com',
    email: 'h730005@gmail.com',
    displayName: 'h73…5@gmail.com',
    planName: 'Google AI Pro'
  };

  // 先产生周期内消耗，再模拟中途额度重置 + 重置后新消耗
  observeQuotaSnapshot(
    makeQuotaVm(Date.parse('2026-12-26T00:00:00Z'), {
      reset5hIso: '2026-12-26T05:00:00Z',
      rem5h: 0.5,
      resetWeekIso,
      remWeek: 0.4
    }),
    Date.parse('2026-12-26T00:00:00Z')
  );
  const revBefore = getAccountUsageRevision();
  recordLiveAccountTokenDelta(
    'conv-ui-1',
    { calls: 5, uncachedInputTokens: 40000, cacheReadTokens: 150000, outputTokens: 10000 },
    Date.parse('2026-12-26T01:00:00Z')
  );
  assert.ok(getAccountUsageRevision() > revBefore, '写入增量后 revision 必须递增以驱动浮层原地刷新');

  observeQuotaSnapshot(
    makeQuotaVm(Date.parse('2026-12-29T02:00:00Z'), {
      reset5hIso: '2026-12-29T07:00:00Z',
      rem5h: 1.0,
      resetWeekIso,
      remWeek: 1.0
    }),
    Date.parse('2026-12-29T02:00:00Z')
  );
  recordLiveAccountTokenDelta(
    'conv-ui-2',
    { calls: 1, uncachedInputTokens: 22100, cacheReadTokens: 0, outputTokens: 500 },
    Date.parse('2026-12-29T08:05:00Z')
  );

  const qvm = makeQuotaVm(nowMs, { reset5hIso, rem5h: 0.998, resetWeekIso, remWeek: 0.999 });
  observeQuotaSnapshot(qvm, nowMs);

  appState.advancedExpanded.quota = true;
  const html = renderAccountQuotaPopover(qvm, false);
  appState.advancedExpanded.quota = false;

  // 1. 彻底移除「配额桶明细」相关冗余 DOM 与文案
  assert.doesNotMatch(html, /配额桶明细/);
  assert.doesNotMatch(html, /agy-hs-qpop-buckets/);
  assert.doesNotMatch(html, /Claude and GPT models/);
  assert.doesNotMatch(html, /实时余量/);

  // 2. 精简清晰地展示双周期核心 Token 消耗信息（总消耗、净耗、缓存率、入/出、周期范围、中途重置）
  assert.match(html, /本周期 Token 消耗/);
  assert.match(html, /5h 重置周期/);
  assert.match(html, /周重置周期/);
  assert.match(html, /agy-hs-qpop-usage-range/);
  assert.match(html, /净耗/);
  assert.match(html, /22\.6K/);
  assert.match(html, /222\.6K/);
  assert.match(html, /重置后/);
  assert.match(html, /已感知中途额度重置（倒计时不变）/);
});
