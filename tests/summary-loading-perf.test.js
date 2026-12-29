'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMockEnvironment } = require('./mock-dom');

const { QUARTER_HOUR_MS } = require('../src/frontend/core/constants');
const { appState } = require('../src/frontend/core/state');
const { resetSettings } = require('../src/frontend/core/settings-store');
const {
  clearGlobalIndexCache,
  loadGlobalIndexCache,
  loadDbStatCache
} = require('../src/frontend/engines/global-usage/cache-store');
const {
  resetIndexerRuntimeCaches,
  discoverAllConversations,
  indexSingleConversation,
  syncGlobalUsageData
} = require('../src/frontend/engines/global-usage/indexer');
const {
  getLiveVisibleConvOverrides,
  aggregateGlobalStatsForRange
} = require('../src/frontend/engines/global-usage/aggregator');
const {
  SUMMARY_MODAL_ID,
  openSummaryModal,
  closeSummaryModal,
  renderSummaryModalContent
} = require('../src/frontend/ui/summary-modal/modal');
const { disposeSummaryModalTimers } = require('../src/frontend/ui/summary-modal/state-and-sync');

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_4 = '44444444-4444-4444-8444-444444444444';

test('会话发现提速：缓存 GetStandaloneDir、直提 ReadDir modTime、跳过静止 72h 旧子代理与 metaMap 已有会话的 StatUri', async () => {
  createMockEnvironment('http://localhost:8908/');
  clearGlobalIndexCache();
  resetIndexerRuntimeCaches();
  appState.sessionCaches.clear();
  appState.visibleCascadeIds.clear();
  appState.activeCascadeId = null;

  const now = Date.now();
  const HOUR = 3600000;
  const DAY = 86400000;

  // 预先在 dbStatCache 记录 UUID_3 是 5 天前的静止子代理（> 72h）
  const dbStat = loadDbStatCache();
  dbStat[UUID_3] = { m: now - 5 * DAY, s: 2048 };

  const rpcCounts = {};
  const statUris = [];
  appState.originalFetch = async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init?.body || '{}');
    rpcCounts[method] = (rpcCounts[method] || 0) + 1;

    if (method === 'GetStandaloneDir') {
      return { ok: true, json: async () => ({ standaloneDir: 'C:\\mock\\.gemini\\antigravity\\scratch' }) };
    }
    if (method === 'SearchConversations') {
      if (body.filters?.archivedOnly) return { ok: true, json: async () => ({ results: [] }) };
      return {
        ok: true,
        json: async () => ({
          results: [
            {
              cascadeId: UUID_1,
              title: 'Main Conv',
              workspaceName: 'proj-fast',
              lastModifiedTime: new Date(now - HOUR).toISOString()
            }
          ]
        })
      };
    }
    if (method === 'GetAllCascadeTrajectories') {
      return { ok: true, json: async () => ({ trajectorySummaries: {} }) };
    }
    if (method === 'ReadDir') {
      return {
        ok: true,
        json: async () => ({
          entries: [
            // UUID_1 已在 metaMap
            { uri: `file:///C:/mock/.gemini/antigravity/conversations/${UUID_1}.db` },
            // UUID_2 ReadDir 直接带 modTime 和 size -> 0 StatUri
            {
              uri: `file:///C:/mock/.gemini/antigravity/conversations/${UUID_2}.db`,
              modTime: new Date(now - 2 * HOUR).toISOString(),
              size: 4096
            },
            // UUID_3 5天前静止无摘要子代理，在 dbStatCache 中已记录 -> 常规 30d 扫描也应跳过 StatUri
            { uri: `file:///C:/mock/.gemini/antigravity/conversations/${UUID_3}.db` },
            // UUID_4 全新未记录的无摘要子代理 -> 必须 StatUri
            { uri: `file:///C:/mock/.gemini/antigravity/conversations/${UUID_4}.db` }
          ]
        })
      };
    }
    if (method === 'StatUri') {
      statUris.push(body.uri);
      return {
        ok: true,
        json: async () => ({
          modTime: new Date(now - 30 * 60000).toISOString(),
          size: 1024
        })
      };
    }
    return { ok: true, json: async () => ({}) };
  };

  // 第 1 次 30d 发现
  const list1 = await discoverAllConversations({
    rangeStartMs: now - 30 * DAY,
    rangeEndMs: now,
    includePreviousPeriod: true
  });
  assert.equal(list1.length, 4);
  assert.equal(rpcCounts.GetStandaloneDir, 1);
  assert.equal(statUris.length, 1, '4 个 .db 中仅全新未知子代理 UUID_4 需发起 StatUri');
  assert.ok(statUris[0].includes(UUID_4));
  const item2 = list1.find((x) => x.id === UUID_2);
  assert.equal(item2.sizeBytes, 4096, 'ReadDir 自带 modTime/size 应直接复用');

  // 超过发现 TTL 后再跑一次非 forceRefresh 发现：GetStandaloneDir 命中进程内缓存，不重发 RPC
  appState.discoverConvsCache.fetchedAt = 0;
  await discoverAllConversations({
    rangeStartMs: now - 30 * DAY,
    rangeEndMs: now,
    includePreviousPeriod: true
  });
  assert.equal(rpcCounts.GetStandaloneDir, 1, 'GetStandaloneDir 应命中进程内缓存不重复请求');

  // 即使 forceRefresh=true，已在 metaMap 拿到权威时间的 UUID_1 也不应多余 StatUri
  statUris.length = 0;
  await discoverAllConversations({
    rangeStartMs: now - 7 * DAY,
    rangeEndMs: now,
    forceRefresh: true
  });
  assert.equal(
    statUris.some((u) => u.includes(UUID_1)),
    false,
    'forceRefresh 时 metaMap 已有最新时间的会话不应发多余 StatUri'
  );
  assert.equal(
    statUris.some((u) => u.includes(UUID_2)),
    false,
    'ReadDir 自带时间戳的条目不应发多余 StatUri'
  );
});

test('单会话索引提速：内存 liveCache 零 RPC 直通、完整 summary 元数据免 GetConversationMetadata、空会话短路', async () => {
  createMockEnvironment('http://localhost:8908/');
  clearGlobalIndexCache();
  appState.sessionCaches.clear();
  appState.visibleCascadeIds.clear();
  appState.activeCascadeId = null;

  const now = Date.now();
  const calledMethods = [];
  appState.originalFetch = async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init?.body || '{}');
    calledMethods.push(method);
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
      if (body.cascadeId === UUID_3) {
        return { ok: true, json: async () => ({ generatorMetadata: [] }) };
      }
      return {
        ok: true,
        json: async () => ({
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                responseModel: 'gemini-4-neon',
                usage: { inputTokens: '1200', cacheReadTokens: '800', outputTokens: '300' }
              }
            }
          ]
        })
      };
    }
    if (method === 'GetConversationMetadata') {
      return {
        ok: true,
        json: async () => ({
          numSteps: 10,
          metadata: {
            createdAt: new Date(now - 5 * 3600000).toISOString(),
            lastModifiedTime: new Date(now - 60000).toISOString()
          }
        })
      };
    }
    return { ok: true, json: async () => ({}) };
  };

  // 1. 内存已有完整最新 liveCache + summary 元数据完备 -> 0 次 RPC！
  appState.sessionCaches.set(UUID_1, {
    cascadeId: UUID_1,
    evictedRaw: false,
    isHydrated: true,
    lastFetchAt: now,
    steps: [
      { metadata: { completedAt: new Date(now - 60000).toISOString() } },
      { metadata: { completedAt: new Date(now - 30000).toISOString() } }
    ],
    generatorMetadata: [
      {
        stepIndices: [1],
        chatModel: {
          responseModel: 'gemini-4-neon',
          usage: { inputTokens: '500', cacheReadTokens: '1500', outputTokens: '200' }
        }
      }
    ]
  });
  const recLive = await indexSingleConversation({
    id: UUID_1,
    modTimeMs: now - 30000,
    sizeBytes: 100,
    createdAtMs: now - 3600000,
    title: 'Active Live Conv',
    workspaceName: 'proj-live',
    stepCount: 2,
    hasTrajectorySummary: true,
    isSubagentHint: false
  });
  assert.equal(calledMethods.length, 0, '内存已有最新完整数据且 summary 元数据完备时应 0 RPC 完成索引');
  assert.equal(recLive.b.length, 1);

  // 2. 非内存主会话但 summary 元数据完备 -> 跳过 GetConversationMetadata，仅 1 次 GM RPC
  calledMethods.length = 0;
  const recFastMeta = await indexSingleConversation({
    id: UUID_2,
    modTimeMs: now - 60000,
    sizeBytes: 100,
    createdAtMs: now - 1800000,
    title: 'Summary Ready Conv',
    workspaceName: 'proj-meta',
    stepCount: 2,
    hasTrajectorySummary: true,
    isSubagentHint: false
  });
  assert.deepEqual(
    calledMethods,
    ['GetCascadeTrajectoryGeneratorMetadata'],
    'summary 元数据完备的主会话应免发 GetConversationMetadata'
  );
  assert.equal(recFastMeta.t, 'Summary Ready Conv');

  // 3. 跨度 > 2h 但 gmList 为空的空会话 -> 短路跳过 GetTrajectoryTurns
  calledMethods.length = 0;
  await indexSingleConversation({
    id: UUID_3,
    modTimeMs: now - 60000,
    sizeBytes: 100,
    createdAtMs: now - 5 * 3600000,
    title: 'Empty Conv',
    workspaceName: '未绑定工作区',
    stepCount: 0,
    hasTrajectorySummary: false,
    isSubagentHint: false
  });
  assert.equal(
    calledMethods.includes('GetTrajectoryTurns'),
    false,
    'gmList 为空的会话必须短路跳过 GetTrajectoryTurns'
  );
});

test('优先级调度与渐进式流式刷新：当前期会话优先索引，onBatchReady 提前触发且保留弹窗头部 DOM 节点', async () => {
  const { document } = createMockEnvironment('http://localhost:8908/');
  clearGlobalIndexCache();
  resetIndexerRuntimeCaches();
  resetSettings();
  appState.isDisposed = false;
  appState.sessionCaches.clear();
  appState.visibleCascadeIds.clear();
  appState.activeCascadeId = null;

  const now = Date.now();
  const HOUR = 3600000;
  const DAY = 86400000;

  // 构造 6 个当前 24h 会话 + 4 个上一 24h 环比会话（故意把老会话排在 API 返回前面，验证优先级重排）
  const prevIds = Array.from({ length: 4 }, (_, i) => `aaaa000${i}-1111-4111-8111-111111111111`);
  const curIds = Array.from({ length: 6 }, (_, i) => `bbbb000${i}-1111-4111-8111-111111111111`);
  const tsMap = {};
  prevIds.forEach((id, i) => {
    tsMap[id] = now - (30 + i) * HOUR;
  });
  curIds.forEach((id, i) => {
    tsMap[id] = now - (1 + i) * HOUR;
  });

  const indexedOrder = [];
  appState.originalFetch = async (url, init) => {
    const method = String(url).split('/').pop();
    const body = JSON.parse(init?.body || '{}');
    if (method === 'GetStandaloneDir') {
      return { ok: true, json: async () => ({ standaloneDir: 'C:\\mock\\.gemini\\antigravity\\scratch' }) };
    }
    if (method === 'SearchConversations') {
      if (body.filters?.archivedOnly) return { ok: true, json: async () => ({ results: [] }) };
      return {
        ok: true,
        json: async () => ({
          results: [...prevIds, ...curIds].map((id) => ({
            cascadeId: id,
            title: `Conv ${id.slice(0, 8)}`,
            workspaceName: 'ws-prio',
            lastModifiedTime: new Date(tsMap[id]).toISOString()
          }))
        })
      };
    }
    if (method === 'GetAllCascadeTrajectories') {
      return { ok: true, json: async () => ({ trajectorySummaries: {} }) };
    }
    if (method === 'ReadDir') {
      return { ok: true, json: async () => ({ entries: [] }) };
    }
    if (method === 'GetConversationMetadata') {
      const ts = tsMap[body.conversationId] || now;
      return {
        ok: true,
        json: async () => ({
          numSteps: 2,
          metadata: { createdAt: new Date(ts - 60000).toISOString(), lastModifiedTime: new Date(ts).toISOString() }
        })
      };
    }
    if (method === 'GetCascadeTrajectoryGeneratorMetadata') {
      indexedOrder.push(body.cascadeId);
      await new Promise((r) => setTimeout(r, 8));
      return {
        ok: true,
        json: async () => ({
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                responseModel: 'gemini-4-neon',
                usage: { inputTokens: '1000', cacheReadTokens: '2000', outputTokens: '500' }
              }
            }
          ]
        })
      };
    }
    return { ok: true, json: async () => ({}) };
  };

  // 验证优先级顺序与渐进式 onBatchReady 回调
  const batches = [];
  const res = await syncGlobalUsageData({
    rangeStartMs: now - DAY,
    rangeEndMs: now,
    includePreviousPeriod: true,
    concurrency: 2,
    onBatchReady: (info) => batches.push(info)
  });

  assert.equal(res.syncedCount, 10);
  assert.ok(batches.length >= 1, '同步过程中必须提前触发渐进式 onBatchReady 回调');
  assert.ok(batches[0].done < 10, '首批渐进回调应在全量同步完成前提前触发');
  assert.deepEqual(
    indexedOrder.slice(0, 6).every((id) => curIds.includes(id)),
    true,
    '前 6 个被索引的会话必须全部属于当前展示周期（优先于上期环比会话）'
  );

  // 验证 progressive 局部渲染不摧毁头部按钮引用且正确刷新正文（在轻量 mock-dom 下挂载真实子骨架节点）
  appState.summaryState.open = false;
  appState.summaryState.preset = '24h';
  openSummaryModal('dashboard');
  const modal = document.getElementById(SUMMARY_MODAL_ID);

  const headerBefore = document.createElement('header');
  headerBefore.className = 'agy-hs-m-header';
  const subEl = document.createElement('div');
  subEl.className = 'agy-hs-m-sub';
  const refreshBtnBefore = document.createElement('button');
  refreshBtnBefore.setAttribute('data-hs-action', 'refresh');
  headerBefore.appendChild(subEl);
  headerBefore.appendChild(refreshBtnBefore);
  const filterSlot = document.createElement('div');
  filterSlot.id = 'agy-hs-m-filter-slot';
  const bodyEl = document.createElement('div');
  bodyEl.id = 'agy-hs-m-body';
  modal.appendChild(headerBefore);
  modal.appendChild(filterSlot);
  modal.appendChild(bodyEl);

  renderSummaryModalContent({ progressive: true });
  assert.equal(
    modal.querySelector('.agy-hs-m-header'),
    headerBefore,
    'progressive 局部更新严禁重建顶部 header DOM'
  );
  assert.equal(
    modal.querySelector('[data-hs-action="refresh"]'),
    refreshBtnBefore,
    'progressive 局部更新必须保持头部按钮节点与焦点稳定'
  );
  assert.ok(subEl.textContent.includes('6 个活跃会话'), 'progressive 更新应原地刷新副标题会话数');
  assert.ok(bodyEl.innerHTML.includes('agy-hs-kpi-grid'), 'progressive 更新应原地刷新看板正文');

  closeSummaryModal();
  disposeSummaryModalTimers();
});

test('聚合剪枝与签名缓存：liveOverrides 复用缓存对象，且 500 个会话 O(1) 区间剪枝结果精确', () => {
  createMockEnvironment('http://localhost:8908/');
  clearGlobalIndexCache();
  appState.sessionCaches.clear();
  appState.visibleCascadeIds.clear();
  appState.activeCascadeId = UUID_1;

  const now = Date.now();
  const DAY = 86400000;

  // 1. liveOverrides 签名缓存命中
  appState.sessionCaches.set(UUID_1, {
    cascadeId: UUID_1,
    evictedRaw: false,
    lastDataSig: 'sig-v1',
    lastFetchAt: now,
    steps: [{ metadata: { completedAt: new Date(now - 10000).toISOString() } }],
    generatorMetadata: [
      {
        stepIndices: [0],
        chatModel: {
          responseModel: 'gemini-4-neon',
          usage: { inputTokens: '400', cacheReadTokens: '600', outputTokens: '100' }
        }
      }
    ]
  });
  const ov1 = getLiveVisibleConvOverrides();
  const ov2 = getLiveVisibleConvOverrides();
  assert.equal(ov1.get(UUID_1), ov2.get(UUID_1), 'liveCache 未变动时应直接命中签名缓存返回同一对象');

  // 2. 写入 500 个历史老会话（15~60 天前）+ 2 个近期会话，验证 O(1) 剪枝精确
  const cache = loadGlobalIndexCache();
  cache.convs = {};
  for (let i = 0; i < 500; i++) {
    const oldTs = now - (15 + (i % 45)) * DAY;
    const ep = Math.floor(oldTs / QUARTER_HOUR_MS);
    cache.convs[`old-${i}`] = {
      m: oldTs,
      c: oldTs,
      t: `Old ${i}`,
      w: 'ws-old',
      sub: 0,
      acct: '',
      syncedAt: oldTs,
      b: [[ep, 'gemini-4-neon', '', 'google-gemini', 1, 1000, 0, 0, 100, 0, 100, 1, 100, 100, 200, [100], 0]]
    };
  }
  const recentTs = now - 2 * 3600000;
  const recentEp = Math.floor(recentTs / QUARTER_HOUR_MS);
  cache.convs[UUID_2] = {
    m: recentTs,
    c: recentTs,
    t: 'Recent Conv',
    w: 'ws-new',
    sub: 0,
    acct: '',
    syncedAt: recentTs,
    b: [[recentEp, 'gemini-4-neon', '', 'google-gemini', 2, 2000, 3000, 0, 500, 0, 200, 2, 400, 500, 600, [100, 100], 0]]
  };

  const stats24 = aggregateGlobalStatsForRange(now - DAY, now, { includePreviousPeriod: true });
  assert.equal(stats24.activeSessionsCount, 2, '近 24h 应精准匹配 UUID_1 (live) 与 UUID_2');
  assert.equal(stats24.totalTokens, 1100 + 5500, '剪枝后聚合总 Token 必须完全精确');
});
