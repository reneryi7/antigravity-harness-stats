'use strict';

const { MAX_CONCURRENT_CASCADE_SYNCS } = require('../core/constants');
const { appState, runtimeHooks } = require('../core/state');
const { detectCascadeIdFromUrl } = require('./rpc-client');
const { syncCascadeData } = require('./cascade-sync');

const pendingTimers = new Map();        // cascadeId -> { timerId, dueAt }
const queuedCascadeIds = new Set();     // 等待并发槽位的 cascadeId
const activeSyncIds = new Set();        // 正在同步中的 cascadeId
const resyncAfterActiveIds = new Set(); // 同步飞行期间再次收到更新通知的脏会话集合（防丢尾帧）
const deferredHiddenIds = new Set();    // 后台隐藏期间挂起的 cascadeId

function isDocumentHidden() {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function drainSyncQueue() {
  if (appState.isDisposed) return;
  while (activeSyncIds.size < MAX_CONCURRENT_CASCADE_SYNCS && queuedCascadeIds.size > 0) {
    const nextId = queuedCascadeIds.values().next().value;
    queuedCascadeIds.delete(nextId);
    if (!nextId) continue;
    if (activeSyncIds.has(nextId)) {
      resyncAfterActiveIds.add(nextId);
      continue;
    }

    activeSyncIds.add(nextId);
    syncCascadeData(nextId)
      .then(() => {
        if (!appState.isDisposed && typeof runtimeHooks.onCascadeSyncedRender === 'function') {
          const entry = appState.sessionCaches.get(nextId);
          runtimeHooks.onCascadeSyncedRender(nextId, {
            dataChanged: entry ? entry.dataChanged !== false : true
          });
        }
      })
      .catch(() => {})
      .finally(() => {
        activeSyncIds.delete(nextId);
        if (!appState.isDisposed && resyncAfterActiveIds.delete(nextId)) {
          if (isDocumentHidden()) {
            deferredHiddenIds.add(nextId);
          } else {
            triggerSync(nextId, 90);
          }
        }
        if (!appState.isDisposed && queuedCascadeIds.size > 0) {
          drainSyncQueue();
        }
      });
  }
}

/**
 * 按 cascadeId 独立节流触发增量同步：
 * - 多分屏/子代理并行执行时互不覆盖；
 * - 更早到期的触发会抢占加速已排队的长延迟定时器；
 * - 请求飞行期间若收到新触发，自动登记脏集合并在结束后立即补拉一次，彻底杜绝尾帧漏刷；
 * - 后台隐藏窗口自动按 ID 集合挂起，切回前台时全部唤醒。
 */
function triggerSync(cascadeId, delayMs = 120, options = {}) {
  if (appState.isDisposed) return;
  const targetId = cascadeId || detectCascadeIdFromUrl() || appState.activeCascadeId;
  if (!targetId) return;

  if (!options.ignoreVisibility && isDocumentHidden()) {
    deferredHiddenIds.add(targetId);
    return;
  }

  if (activeSyncIds.has(targetId)) {
    resyncAfterActiveIds.add(targetId);
    return;
  }

  const safeDelay = Math.max(0, Number(delayMs) || 0);
  const dueAt = Date.now() + safeDelay;
  const existing = pendingTimers.get(targetId);
  if (existing) {
    // 任意显著更早的触发（提前 >= 25ms）均可加速既有定时任务
    if (dueAt + 25 < existing.dueAt) {
      clearTimeout(existing.timerId);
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
    if (activeSyncIds.has(targetId)) {
      resyncAfterActiveIds.add(targetId);
      return;
    }
    queuedCascadeIds.add(targetId);
    drainSyncQueue();
  }, safeDelay);

  pendingTimers.set(targetId, { timerId, dueAt });
}

/** 当窗口从后台重新切回前台可见态时，仅唤醒仍处于当前可见分屏/活跃会话集合中的挂起与可见会话，不无差别唤醒已离开的旧会话 */
function flushDeferredSyncOnVisible() {
  if (appState.isDisposed || isDocumentHidden()) return;

  const activeNow = new Set();
  for (const cid of appState.visibleCascadeIds) {
    if (cid) activeNow.add(cid);
  }
  const urlCid = detectCascadeIdFromUrl();
  if (urlCid) activeNow.add(urlCid);
  if (activeNow.size === 0 && appState.activeCascadeId) {
    activeNow.add(appState.activeCascadeId);
  }

  const toSync = new Set();
  for (const cid of deferredHiddenIds) {
    if (cid && activeNow.has(cid)) {
      toSync.add(cid);
    }
  }
  deferredHiddenIds.clear();

  for (const cid of activeNow) {
    toSync.add(cid);
  }

  let stagger = 20;
  for (const cid of toSync) {
    triggerSync(cid, stagger, { ignoreVisibility: true });
    stagger = Math.min(180, stagger + 25);
  }
}

function disposeSyncScheduler() {
  for (const entry of pendingTimers.values()) {
    clearTimeout(entry.timerId);
  }
  pendingTimers.clear();
  queuedCascadeIds.clear();
  activeSyncIds.clear();
  resyncAfterActiveIds.clear();
  deferredHiddenIds.clear();
}

module.exports = {
  isDocumentHidden,
  triggerSync,
  flushDeferredSyncOnVisible,
  disposeSyncScheduler
};
