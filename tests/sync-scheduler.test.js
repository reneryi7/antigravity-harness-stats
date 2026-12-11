'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMockEnvironment } = require('./mock-dom');

const UUID_A = 'aaaa1111-1111-4111-8111-111111111111';
const UUID_B = 'bbbb2222-2222-4222-8222-222222222222';

test('并发同步调度器：多会话同时触发互不覆盖，各自完成同步并触发回调', async () => {
  createMockEnvironment(`http://localhost:8908/c/${UUID_A}`);
  const { appState, runtimeHooks } = require('../src/frontend/core/state');

  const requestedIds = new Set();
  appState.isDisposed = false;
  appState.originalFetch = async (_url, init) => {
    const body = JSON.parse(init?.body || '{}');
    if (body.cascadeId) requestedIds.add(body.cascadeId);
    return {
      ok: true,
      json: async () => ({ steps: [], generatorMetadata: [] })
    };
  };

  const renderedIds = [];
  runtimeHooks.onCascadeSyncedRender = (cid) => renderedIds.push(cid);

  const { triggerSync, disposeSyncScheduler } = require('../src/frontend/services/sync-scheduler');

  triggerSync(UUID_A, 15);
  triggerSync(UUID_B, 15);

  await new Promise((r) => setTimeout(r, 90));
  disposeSyncScheduler();

  assert.ok(requestedIds.has(UUID_A), '应同步会话 A');
  assert.ok(requestedIds.has(UUID_B), '应同步会话 B');
  assert.ok(renderedIds.includes(UUID_A), '应回调渲染会话 A');
  assert.ok(renderedIds.includes(UUID_B), '应回调渲染会话 B');
});

test('后台隐藏挂起与前台全量唤醒：窗口隐藏时零请求，切回前台同时唤醒所有挂起会话', async () => {
  const { document } = createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');

  const requestedIds = new Set();
  appState.isDisposed = false;
  appState.visibleCascadeIds = new Set([UUID_A, UUID_B]);
  appState.originalFetch = async (_url, init) => {
    const body = JSON.parse(init?.body || '{}');
    if (body.cascadeId) requestedIds.add(body.cascadeId);
    return {
      ok: true,
      json: async () => ({ steps: [], generatorMetadata: [] })
    };
  };

  const {
    triggerSync,
    flushDeferredSyncOnVisible,
    disposeSyncScheduler
  } = require('../src/frontend/services/sync-scheduler');

  document.visibilityState = 'hidden';
  triggerSync(UUID_A, 10);
  triggerSync(UUID_B, 10);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(requestedIds.size, 0, '后台隐藏态必须零网络请求');

  document.visibilityState = 'visible';
  flushDeferredSyncOnVisible();
  await new Promise((r) => setTimeout(r, 180));
  disposeSyncScheduler();

  assert.ok(requestedIds.has(UUID_A));
  assert.ok(requestedIds.has(UUID_B));
});

test('同步飞行中脏标记合并与更短延迟抢占：不丢弃尾帧更新且能加速已排队定时器', async () => {
  createMockEnvironment(`http://localhost:8908/c/${UUID_A}`);
  const { appState } = require('../src/frontend/core/state');

  let stepCalls = 0;
  let releaseFirstFetch = null;
  appState.isDisposed = false;
  appState.sessionCaches.clear();
  appState.originalFetch = (url) => {
    if (String(url).endsWith('/GetCascadeTrajectorySteps')) {
      stepCalls++;
      if (stepCalls === 1) {
        return new Promise((resolve) => {
          releaseFirstFetch = () =>
            resolve({ ok: true, json: async () => ({ steps: [{ status: 'CORTEX_STEP_STATUS_RUNNING' }] }) });
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ steps: [{ status: 'CORTEX_STEP_STATUS_DONE' }] })
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({ generatorMetadata: [] }) });
  };

  const { triggerSync, disposeSyncScheduler } = require('../src/frontend/services/sync-scheduler');

  // 先排一个 400ms 长延迟，再用 15ms 抢占加速
  triggerSync(UUID_A, 400);
  triggerSync(UUID_A, 15);
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(stepCalls, 1, '更短延迟应抢占加速既有定时器');

  // 在第一次同步仍处于飞行中时连续触发，应合并登记脏标记并在结束后自动补拉一次
  triggerSync(UUID_A, 10);
  triggerSync(UUID_A, 10);
  releaseFirstFetch();

  await new Promise((r) => setTimeout(r, 170));
  disposeSyncScheduler();
  assert.equal(stepCalls, 2, '飞行期间收到新触发时应在结束后自动补拉一次尾帧');
});

test('配额同步飞行中收到 stale 标记：不吞掉过期信号，完成后自动排队续刷一次', async () => {
  createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');

  let quotaCalls = 0;
  let releaseFirst = null;
  appState.isDisposed = false;
  appState.globalQuotaCache = {
    data: null,
    fetchedAt: 0,
    stale: true,
    fetchingPromise: null,
    error: ''
  };
  appState.activeAccountInfo = { id: 'u@test.com', displayName: 'u@test.com' };
  appState.originalFetch = (url) => {
    if (String(url).endsWith('/RetrieveUserQuotaSummary')) {
      quotaCalls++;
      if (quotaCalls === 1) {
        return new Promise((resolve) => {
          releaseFirst = () =>
            resolve({
              ok: true,
              json: async () => ({ groups: [{ id: 'g5h', displayName: '5h', window: '5h', remainingFraction: 0.9 }] })
            });
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ groups: [{ id: 'g5h', displayName: '5h', window: '5h', remainingFraction: 0.85 }] })
      });
    }
    return Promise.resolve({ ok: true, json: async () => ({}) });
  };

  const {
    fetchOfficialQuotaSummary,
    markOfficialQuotaStale,
    disposeQuotaSyncService
  } = require('../src/frontend/services/quota-sync');

  const p1 = fetchOfficialQuotaSummary(true);
  await new Promise((r) => setTimeout(r, 15));
  markOfficialQuotaStale();
  releaseFirst();
  await p1;

  assert.equal(appState.globalQuotaCache.stale, true, '飞行期间被标 stale 后首次返回不得误清 stale');
  await new Promise((r) => setTimeout(r, 430));
  disposeQuotaSyncService();

  assert.equal(quotaCalls, 2, '应在首次配额请求结束后自动补刷一次最新额度');
  assert.equal(appState.globalQuotaCache.data.groups[0].remainingFraction, 0.85);
});
