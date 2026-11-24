'use strict';

const {
  GLOBAL_CACHE_STORAGE_KEY,
  DB_STAT_CACHE_STORAGE_KEY
} = require('../../core/constants');
const { appState } = require('../../core/state');

let idleSaveHandle = null;
let idleSaveIsRic = false;
let dbStatSaveTimer = null;

function cancelPendingIdleSave() {
  if (idleSaveHandle === null) return;
  if (idleSaveIsRic && typeof cancelIdleCallback === 'function') {
    cancelIdleCallback(idleSaveHandle);
  } else {
    clearTimeout(idleSaveHandle);
  }
  idleSaveHandle = null;
  idleSaveIsRic = false;
}

function loadGlobalIndexCache() {
  if (appState.globalIndexCache) return appState.globalIndexCache;
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(GLOBAL_CACHE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.v === 2 && parsed.convs && typeof parsed.convs === 'object') {
          appState.globalIndexCache = parsed;
          return appState.globalIndexCache;
        }
      }
    }
  } catch {}
  appState.globalIndexCache = { v: 2, convs: {} };
  return appState.globalIndexCache;
}

function flushGlobalIndexCacheNow() {
  cancelPendingIdleSave();
  const globalIndexCache = appState.globalIndexCache;
  if (!globalIndexCache || typeof localStorage === 'undefined') return;

  const tryWrite = () => {
    localStorage.setItem(GLOBAL_CACHE_STORAGE_KEY, JSON.stringify(globalIndexCache));
  };

  try {
    tryWrite();
  } catch {
    // 存储配额不足时自动分级裁剪，绝不阻塞 UI
    try {
      const cutoffSamplesMs = Date.now() - 45 * 86400 * 1000;
      const cutoffConvMs = Date.now() - 120 * 86400 * 1000;
      for (const [cid, entry] of Object.entries(globalIndexCache.convs)) {
        if ((entry.m || 0) < cutoffConvMs) {
          delete globalIndexCache.convs[cid];
          continue;
        }
        if ((entry.m || 0) < cutoffSamplesMs && Array.isArray(entry.b)) {
          for (const bucket of entry.b) {
            if (Array.isArray(bucket) && bucket.length > 15) {
              bucket[15] = [];
            }
          }
        }
      }
      tryWrite();
    } catch {
      try {
        const cutoff45Ms = Date.now() - 45 * 86400 * 1000;
        for (const [cid, entry] of Object.entries(globalIndexCache.convs)) {
          if ((entry.m || 0) < cutoff45Ms) {
            delete globalIndexCache.convs[cid];
          }
        }
        tryWrite();
      } catch {}
    }
  }
}

/**
 * 异步空闲帧防抖持久化（消除同步 JSON.stringify 大对象阻塞渲染主线程）
 */
function scheduleSaveGlobalIndexCache(immediate = false) {
  if (immediate) {
    flushGlobalIndexCacheNow();
    return;
  }
  if (idleSaveHandle !== null) return;

  const runner = () => {
    idleSaveHandle = null;
    idleSaveIsRic = false;
    if (appState.isDisposed) return;
    flushGlobalIndexCacheNow();
  };

  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    idleSaveIsRic = true;
    idleSaveHandle = window.requestIdleCallback(runner, { timeout: 2200 });
  } else {
    idleSaveIsRic = false;
    idleSaveHandle = setTimeout(runner, 600);
  }
}

function loadDbStatCache() {
  if (appState.dbStatCache) return appState.dbStatCache;
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(DB_STAT_CACHE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          appState.dbStatCache = parsed;
          return appState.dbStatCache;
        }
      }
    }
  } catch {}
  appState.dbStatCache = {};
  return appState.dbStatCache;
}

function scheduleSaveDbStatCache() {
  if (dbStatSaveTimer) return;
  dbStatSaveTimer = setTimeout(() => {
    dbStatSaveTimer = null;
    if (appState.isDisposed || !appState.dbStatCache || typeof localStorage === 'undefined') return;
    try {
      const entries = Object.entries(appState.dbStatCache);
      if (entries.length > 2000) {
        entries.sort((a, b) => (b[1]?.m || 0) - (a[1]?.m || 0));
        appState.dbStatCache = Object.fromEntries(entries.slice(0, 1500));
      }
      localStorage.setItem(DB_STAT_CACHE_STORAGE_KEY, JSON.stringify(appState.dbStatCache));
    } catch {}
  }, 900);
}

/** 清空本地持久化的全局统计索引缓存（供设置面板一键重建缓存调用） */
function clearGlobalIndexCache() {
  cancelPendingIdleSave();
  if (dbStatSaveTimer) {
    clearTimeout(dbStatSaveTimer);
    dbStatSaveTimer = null;
  }
  appState.globalIndexCache = { v: 2, convs: {} };
  appState.dbStatCache = {};
  appState.discoverConvsCache = { list: null, fastMode: true, fetchedAt: 0 };
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(GLOBAL_CACHE_STORAGE_KEY);
      localStorage.removeItem(DB_STAT_CACHE_STORAGE_KEY);
    }
  } catch {}
}

function disposeGlobalCacheTimers() {
  cancelPendingIdleSave();
  if (dbStatSaveTimer) {
    clearTimeout(dbStatSaveTimer);
    dbStatSaveTimer = null;
  }
}

module.exports = {
  loadGlobalIndexCache,
  saveGlobalIndexCache: flushGlobalIndexCacheNow,
  scheduleSaveGlobalIndexCache,
  loadDbStatCache,
  scheduleSaveDbStatCache,
  clearGlobalIndexCache,
  disposeGlobalCacheTimers
};
