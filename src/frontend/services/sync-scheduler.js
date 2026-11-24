'use strict';

const { appState, runtimeHooks } = require('../core/state');
const { detectCascadeIdFromUrl } = require('./rpc-client');
const { syncCascadeData } = require('./cascade-sync');

let syncThrottleTimer = null;
let pendingSyncCascadeId = null;
let deferredHiddenCascadeId = null;

function isDocumentHidden() {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

/** 节流触发当前会话增量同步（支持后台隐藏窗口自动挂起延后，降低空转功耗） */
function triggerSync(cascadeId, delayMs = 200, options = {}) {
  if (appState.isDisposed) return;
  const targetId = cascadeId || detectCascadeIdFromUrl() || appState.activeCascadeId;
  if (!targetId) return;

  if (!options.ignoreVisibility && isDocumentHidden()) {
    deferredHiddenCascadeId = targetId;
    return;
  }

  pendingSyncCascadeId = targetId;
  if (syncThrottleTimer) return;
  syncThrottleTimer = setTimeout(async () => {
    syncThrottleTimer = null;
    if (appState.isDisposed) return;
    const id = pendingSyncCascadeId;
    if (!id) return;
    await syncCascadeData(id);
    if (appState.isDisposed) return;
    if (typeof runtimeHooks.onCascadeSyncedRender === 'function') {
      runtimeHooks.onCascadeSyncedRender();
    }
  }, delayMs);
}

/** 当窗口从后台重新切回前台可见态时，合并执行挂起的同步任务 */
function flushDeferredSyncOnVisible() {
  if (appState.isDisposed || isDocumentHidden()) return;
  const cid = deferredHiddenCascadeId || detectCascadeIdFromUrl() || appState.activeCascadeId;
  deferredHiddenCascadeId = null;
  if (cid) {
    triggerSync(cid, 60, { ignoreVisibility: true });
  }
}

function disposeSyncScheduler() {
  if (syncThrottleTimer) {
    clearTimeout(syncThrottleTimer);
    syncThrottleTimer = null;
  }
  pendingSyncCascadeId = null;
  deferredHiddenCascadeId = null;
}

module.exports = {
  isDocumentHidden,
  triggerSync,
  flushDeferredSyncOnVisible,
  disposeSyncScheduler
};
