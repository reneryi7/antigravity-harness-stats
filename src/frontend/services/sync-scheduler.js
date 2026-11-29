'use strict';

const { MAX_CONCURRENT_CASCADE_SYNCS } = require('../core/constants');
const { appState, runtimeHooks } = require('../core/state');
const { detectCascadeIdFromUrl } = require('./rpc-client');
const { syncCascadeData } = require('./cascade-sync');

const pendingTimers = new Map();       // cascadeId -> timeoutId
const queuedCascadeIds = new Set();    // 等待并发槽位的 cascadeId
const activeSyncIds = new Set();       // 正在同步中的 cascadeId
const deferredHiddenIds = new Set();   // 后台隐藏期间挂起的 cascadeId

function isDocumentHidden() {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function drainSyncQueue() {
  if (appState.isDisposed) return;
  while (activeSyncIds.size < MAX_CONCURRENT_CASCADE_SYNCS && queuedCascadeIds.size > 0) {
    const nextId = queuedCascadeIds.values().next().value;
    queuedCascadeIds.delete(nextId);
    if (!nextId || activeSyncIds.has(nextId)) continue;

    activeSyncIds.add(nextId);
    syncCascadeData(nextId)
      .then(() => {
        if (!appState.isDisposed && typeof runtimeHooks.onCascadeSyncedRender === 'function') {
          runtimeHooks.onCascadeSyncedRender(nextId);
        }
      })
      .catch(() => {})
      .finally(() => {
        activeSyncIds.delete(nextId);
        if (!appState.isDisposed && queuedCascadeIds.size > 0) {
          drainSyncQueue();
        }
      });
  }
}

/**
 * 按 cascadeId 独立节流触发增量同步：
 * - 多分屏/子代理并行执行时互不覆盖、绝不丢更新；
 * - 后台隐藏窗口自动按 ID 集合挂起，切回前台时全部唤醒。
 */
function triggerSync(cascadeId, delayMs = 200, options = {}) {
  if (appState.isDisposed) return;
  const targetId = cascadeId || detectCascadeIdFromUrl() || appState.activeCascadeId;
  if (!targetId) return;

  if (!options.ignoreVisibility && isDocumentHidden()) {
    deferredHiddenIds.add(targetId);
    return;
  }

  if (pendingTimers.has(targetId)) {
    // 若新请求的延迟明显更短（例如手动点击刷新），用更短延迟替换
    if (delayMs <= 60) {
      clearTimeout(pendingTimers.get(targetId));
      pendingTimers.delete(targetId);
    } else {
      return;
    }
  }

  const timerId = setTimeout(() => {
    pendingTimers.delete(targetId);
    if (appState.isDisposed) return;
    if (!options.ignoreVisibility && isDocumentHidden()) {
      deferredHiddenIds.add(targetId);
      return;
    }
    queuedCascadeIds.add(targetId);
    drainSyncQueue();
  }, Math.max(0, delayMs));

  pendingTimers.set(targetId, timerId);
}

/** 当窗口从后台重新切回前台可见态时，合并唤醒全部挂起及当前可见分屏的同步任务 */
function flushDeferredSyncOnVisible() {
  if (appState.isDisposed || isDocumentHidden()) return;
  const toSync = new Set(deferredHiddenIds);
  deferredHiddenIds.clear();

  for (const cid of appState.visibleCascadeIds) {
    if (cid) toSync.add(cid);
  }
  const urlCid = detectCascadeIdFromUrl();
  if (urlCid) toSync.add(urlCid);

  let stagger = 40;
  for (const cid of toSync) {
    triggerSync(cid, stagger, { ignoreVisibility: true });
    stagger = Math.min(260, stagger + 35);
  }
}

function disposeSyncScheduler() {
  for (const timerId of pendingTimers.values()) {
    clearTimeout(timerId);
  }
  pendingTimers.clear();
  queuedCascadeIds.clear();
  activeSyncIds.clear();
  deferredHiddenIds.clear();
}

module.exports = {
  isDocumentHidden,
  triggerSync,
  flushDeferredSyncOnVisible,
  disposeSyncScheduler
};
