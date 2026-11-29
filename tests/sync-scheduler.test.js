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
