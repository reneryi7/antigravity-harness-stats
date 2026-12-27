'use strict';

const {
  GLOBAL_CACHE_STORAGE_KEY,
  DB_STAT_CACHE_STORAGE_KEY
} = require('../../core/constants');
const { appState } = require('../../core/state');

const GLOBAL_CACHE_VERSION = 3;
const DB_STAT_CACHE_VERSION = 2;

let idleSaveHandle = null;
let idleSaveIsRic = false;
let dbStatSaveTimer = null;
let globalCacheDirty = false;
let dbStatCacheDirty = false;
let dbStatClearEpoch = 0;
let dbStatClearedAt = 0;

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

function createEmptyGlobalIndexCache(clearEpoch = 0, clearedAt = 0) {
  return {
    v: GLOBAL_CACHE_VERSION,
    clearEpoch: Math.max(0, Number(clearEpoch) || 0),
    clearedAt: Math.max(0, Number(clearedAt) || 0),
    convs: {}
  };
}

function normalizeGlobalIndexCache(rawObj) {
  if (!rawObj || typeof rawObj !== 'object' || rawObj.v !== GLOBAL_CACHE_VERSION) {
    return null;
  }
  if (!rawObj.convs || typeof rawObj.convs !== 'object') {
    return null;
  }
  return {
    v: GLOBAL_CACHE_VERSION,
    clearEpoch: Math.max(0, Number(rawObj.clearEpoch) || 0),
    clearedAt: Math.max(0, Number(rawObj.clearedAt) || 0),
    convs: rawObj.convs
  };
}

function readGlobalIndexCacheFromStorageRaw(rawOverride) {
  try {
    let raw = rawOverride;
    if (raw === undefined) {
      if (typeof localStorage === 'undefined') return null;
      raw = localStorage.getItem(GLOBAL_CACHE_STORAGE_KEY);
    }
    if (!raw) return null;
    return normalizeGlobalIndexCache(JSON.parse(raw));
  } catch {}
  return null;
}

function isPlaceholderTitle(title) {
  return !title || String(title).startsWith('会话 ') || String(title).startsWith('当前会话 (');
}

function pickFresherConvEntry(diskEntry, memEntry) {
  if (!diskEntry) return memEntry;
  if (!memEntry) return diskEntry;
  const diskSynced = Number(diskEntry.syncedAt || 0) || 0;
  const memSynced = Number(memEntry.syncedAt || 0) || 0;
  let winner;
  let loser;
  if (memSynced > diskSynced) {
    winner = memEntry;
    loser = diskEntry;
  } else if (diskSynced > memSynced) {
    winner = diskEntry;
    loser = memEntry;
  } else {
    const diskM = Number(diskEntry.m || 0) || 0;
    const memM = Number(memEntry.m || 0) || 0;
    if (memM >= diskM) {
      winner = memEntry;
      loser = diskEntry;
    } else {
      winner = diskEntry;
      loser = memEntry;
    }
  }

  // 保留跨窗口高价值元数据（账号归因、真实标题、工作区、checkpoint 标记）避免稀疏覆盖
  const merged = { ...winner };
  if (!merged.acct && loser.acct) merged.acct = loser.acct;
  if (isPlaceholderTitle(merged.t) && !isPlaceholderTitle(loser.t)) merged.t = loser.t;
  if ((!merged.w || merged.w === '未绑定工作区') && loser.w && loser.w !== '未绑定工作区') {
    merged.w = loser.w;
  }
  if (!merged.cp && loser.cp) merged.cp = loser.cp;
  if ((!Array.isArray(merged.cpIdx) || merged.cpIdx.length === 0) && Array.isArray(loser.cpIdx) && loser.cpIdx.length > 0) {
    merged.cpIdx = loser.cpIdx;
  }
  return merged;
}

/**
 * 基于 clearEpoch/clearedAt（防已清空缓存复活）与会话 syncedAt（防多窗口互相覆盖）合并两份全局索引缓存
 */
function mergeGlobalIndexCaches(diskCache, memCache) {
  const disk = normalizeGlobalIndexCache(diskCache);
  const mem = normalizeGlobalIndexCache(memCache);
  if (!disk && !mem) return createEmptyGlobalIndexCache();
  if (!disk) return { ...mem, convs: { ...mem.convs } };
  if (!mem) return { ...disk, convs: { ...disk.convs } };

  // 若一侧拥有更高的显式清空代次 (clearEpoch)，严格丢弃旧代次残留，杜绝已清空缓存复活
  if (disk.clearEpoch > mem.clearEpoch) {
    return {
      v: GLOBAL_CACHE_VERSION,
      clearEpoch: disk.clearEpoch,
      clearedAt: Math.max(disk.clearedAt, mem.clearedAt),
      convs: { ...disk.convs }
    };
  }
  if (mem.clearEpoch > disk.clearEpoch) {
    return {
      v: GLOBAL_CACHE_VERSION,
      clearEpoch: mem.clearEpoch,
      clearedAt: Math.max(disk.clearedAt, mem.clearedAt),
      convs: { ...mem.convs }
    };
  }

  const effectiveClearedAt = Math.max(disk.clearedAt, mem.clearedAt);
  const mergedConvs = {};
  const allIds = new Set([...Object.keys(disk.convs), ...Object.keys(mem.convs)]);
  for (const cid of allIds) {
    const chosen = pickFresherConvEntry(disk.convs[cid], mem.convs[cid]);
    if (!chosen) continue;
    // 若同时存在更高 clearedAt，过滤掉早于该清空时刻（或无 syncedAt）的陈旧条目
    if (effectiveClearedAt > 0 && (Number(chosen.syncedAt || 0) || 0) < effectiveClearedAt) {
      continue;
    }
    mergedConvs[cid] = chosen;
  }

  return {
    v: GLOBAL_CACHE_VERSION,
    clearEpoch: Math.max(disk.clearEpoch, mem.clearEpoch),
    clearedAt: effectiveClearedAt,
    convs: mergedConvs
  };
}

function loadGlobalIndexCache() {
  if (appState.globalIndexCache) {
    if (typeof appState.globalIndexCache.clearEpoch !== 'number') {
      appState.globalIndexCache.clearEpoch = 0;
    }
    if (typeof appState.globalIndexCache.clearedAt !== 'number') {
      appState.globalIndexCache.clearedAt = 0;
    }
    return appState.globalIndexCache;
  }
  const disk = readGlobalIndexCacheFromStorageRaw();
  appState.globalIndexCache = disk || createEmptyGlobalIndexCache();
  return appState.globalIndexCache;
}

/** 响应跨窗口 storage 事件：拉取并增量合并其他窗口写入的全局索引或显式清空标记 */
function reloadGlobalIndexCacheFromStorage(rawNewValue) {
  const prev = normalizeGlobalIndexCache(appState.globalIndexCache);
  if (rawNewValue === null) {
    // 外部直接 removeItem/clear 不会在磁盘写入递增墓碑，须将本地代次归零以接受其他窗口随后写入的 clearEpoch=0 新数据
    appState.globalIndexCache = createEmptyGlobalIndexCache(0, Date.now());
    appState.discoverConvsCache = {
      list: null,
      fastMode: true,
      fetchedAt: 0,
      coveredLookbackStartMs: Infinity
    };
    globalCacheDirty = false;
    return appState.globalIndexCache;
  }

  const disk = readGlobalIndexCacheFromStorageRaw(rawNewValue);
  if (!disk) return loadGlobalIndexCache();

  const prevEpoch = prev ? prev.clearEpoch : 0;
  const merged = mergeGlobalIndexCaches(disk, prev);
  appState.globalIndexCache = merged;
  if (disk.clearEpoch > prevEpoch) {
    appState.discoverConvsCache = {
      list: null,
      fastMode: true,
      fetchedAt: 0,
      coveredLookbackStartMs: Infinity
    };
    globalCacheDirty = false;
  }
  return appState.globalIndexCache;
}

function flushGlobalIndexCacheNow() {
  cancelPendingIdleSave();
  globalCacheDirty = false;
  const memCache = appState.globalIndexCache;
  if (!memCache || typeof localStorage === 'undefined') return;

  // 落盘前先读取磁盘最新持久化内容并基于 clearEpoch + syncedAt 做增量合并
  const diskCache = readGlobalIndexCacheFromStorageRaw();
  const merged = diskCache ? mergeGlobalIndexCaches(diskCache, memCache) : normalizeGlobalIndexCache(memCache);
  if (!merged) return;

  const wasSupersededByClear = Boolean(
    diskCache && diskCache.clearEpoch > (Number(memCache.clearEpoch) || 0)
  );
  appState.globalIndexCache = merged;
  if (wasSupersededByClear) {
    appState.discoverConvsCache = {
      list: null,
      fastMode: true,
      fetchedAt: 0,
      coveredLookbackStartMs: Infinity
    };
    // 磁盘已被其他窗口的新代次清空覆盖，直接同步内存并跳过回写陈旧数据
    return;
  }

  const tryWrite = () => {
    localStorage.setItem(GLOBAL_CACHE_STORAGE_KEY, JSON.stringify(merged));
  };

  try {
    tryWrite();
  } catch {
    // 存储配额不足时自动分级裁剪，绝不阻塞 UI
    try {
      const cutoffSamplesMs = Date.now() - 45 * 86400 * 1000;
      const cutoffConvMs = Date.now() - 120 * 86400 * 1000;
      for (const [cid, entry] of Object.entries(merged.convs)) {
        if ((entry.m || 0) < cutoffConvMs) {
          delete merged.convs[cid];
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
        for (const [cid, entry] of Object.entries(merged.convs)) {
          if ((entry.m || 0) < cutoff45Ms) {
            delete merged.convs[cid];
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
  globalCacheDirty = true;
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

function readDbStatEnvelopeFromStorageRaw(rawOverride) {
  try {
    let raw = rawOverride;
    if (raw === undefined) {
      if (typeof localStorage === 'undefined') return null;
      raw = localStorage.getItem(DB_STAT_CACHE_STORAGE_KEY);
    }
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.v === DB_STAT_CACHE_VERSION && parsed.stats && typeof parsed.stats === 'object') {
      return {
        v: DB_STAT_CACHE_VERSION,
        clearEpoch: Math.max(0, Number(parsed.clearEpoch) || 0),
        clearedAt: Math.max(0, Number(parsed.clearedAt) || 0),
        stats: parsed.stats
      };
    }
    // 向下兼容 v1 扁平对象格式
    return {
      v: DB_STAT_CACHE_VERSION,
      clearEpoch: 0,
      clearedAt: 0,
      stats: parsed
    };
  } catch {}
  return null;
}

function mergeDbStatMaps(diskStats, memStats) {
  const merged = { ...(diskStats || {}) };
  for (const [cid, memSt] of Object.entries(memStats || {})) {
    if (!memSt || typeof memSt !== 'object') continue;
    const diskSt = merged[cid];
    if (!diskSt) {
      merged[cid] = memSt;
      continue;
    }
    const dm = Number(diskSt.m || 0) || 0;
    const mm = Number(memSt.m || 0) || 0;
    if (mm > dm || (mm === dm && (Number(memSt.s || 0) || 0) >= (Number(diskSt.s || 0) || 0))) {
      merged[cid] = memSt;
    }
  }
  return merged;
}

function loadDbStatCache() {
  if (appState.dbStatCache) return appState.dbStatCache;
  const env = readDbStatEnvelopeFromStorageRaw();
  if (env) {
    dbStatClearEpoch = env.clearEpoch;
    dbStatClearedAt = env.clearedAt;
    appState.dbStatCache = env.stats;
    return appState.dbStatCache;
  }
  dbStatClearEpoch = 0;
  dbStatClearedAt = 0;
  appState.dbStatCache = {};
  return appState.dbStatCache;
}

function getDbStatClearEpoch() {
  return dbStatClearEpoch;
}

function reloadDbStatCacheFromStorage(rawNewValue) {
  if (rawNewValue === null) {
    dbStatClearEpoch = 0;
    dbStatClearedAt = Date.now();
    appState.dbStatCache = {};
    dbStatCacheDirty = false;
    return appState.dbStatCache;
  }
  const disk = readDbStatEnvelopeFromStorageRaw(rawNewValue);
  if (!disk) return loadDbStatCache();

  if (disk.clearEpoch > dbStatClearEpoch) {
    dbStatClearEpoch = disk.clearEpoch;
    dbStatClearedAt = disk.clearedAt;
    appState.dbStatCache = { ...disk.stats };
    dbStatCacheDirty = false;
  } else if (disk.clearEpoch === dbStatClearEpoch) {
    appState.dbStatCache = mergeDbStatMaps(disk.stats, appState.dbStatCache);
  }
  return appState.dbStatCache;
}

function flushDbStatCacheNow() {
  if (dbStatSaveTimer) {
    clearTimeout(dbStatSaveTimer);
    dbStatSaveTimer = null;
  }
  dbStatCacheDirty = false;
  if (!appState.dbStatCache || typeof localStorage === 'undefined') return;
  try {
    const disk = readDbStatEnvelopeFromStorageRaw();
    let mergedStats;
    if (disk && disk.clearEpoch > dbStatClearEpoch) {
      dbStatClearEpoch = disk.clearEpoch;
      dbStatClearedAt = disk.clearedAt;
      appState.dbStatCache = { ...disk.stats };
      return;
    } else if (disk && disk.clearEpoch === dbStatClearEpoch) {
      mergedStats = mergeDbStatMaps(disk.stats, appState.dbStatCache);
    } else {
      mergedStats = { ...appState.dbStatCache };
    }

    const entries = Object.entries(mergedStats);
    if (entries.length > 2000) {
      entries.sort((a, b) => (b[1]?.m || 0) - (a[1]?.m || 0));
      mergedStats = Object.fromEntries(entries.slice(0, 1500));
    }
    appState.dbStatCache = mergedStats;
    localStorage.setItem(
      DB_STAT_CACHE_STORAGE_KEY,
      JSON.stringify({
        v: DB_STAT_CACHE_VERSION,
        clearEpoch: dbStatClearEpoch,
        clearedAt: dbStatClearedAt,
        stats: mergedStats
      })
    );
  } catch {}
}

function scheduleSaveDbStatCache(immediate = false) {
  dbStatCacheDirty = true;
  if (immediate) {
    flushDbStatCacheNow();
    return;
  }
  if (dbStatSaveTimer) return;
  dbStatSaveTimer = setTimeout(() => {
    dbStatSaveTimer = null;
    if (appState.isDisposed) return;
    flushDbStatCacheNow();
  }, 900);
}

/** 同步刷写尚未落盘的全局索引与 dbStat 增量（用于 pagehide / beforeunload 与热重载清理） */
function flushPendingGlobalCaches() {
  if (idleSaveHandle !== null || globalCacheDirty) {
    flushGlobalIndexCacheNow();
  }
  if (dbStatSaveTimer !== null || dbStatCacheDirty) {
    flushDbStatCacheNow();
  }
}

/** 清空本地持久化的全局统计索引缓存并写入递增值清空墓碑（防止多窗口未刷新缓存回写复活） */
function clearGlobalIndexCache() {
  cancelPendingIdleSave();
  if (dbStatSaveTimer) {
    clearTimeout(dbStatSaveTimer);
    dbStatSaveTimer = null;
  }
  globalCacheDirty = false;
  dbStatCacheDirty = false;

  const nowMs = Date.now();
  const diskGlobal = readGlobalIndexCacheFromStorageRaw();
  const prevGlobalEpoch = Math.max(
    Number(diskGlobal?.clearEpoch || 0) || 0,
    Number(appState.globalIndexCache?.clearEpoch || 0) || 0
  );
  const nextGlobalEpoch = prevGlobalEpoch + 1;

  const diskDbStat = readDbStatEnvelopeFromStorageRaw();
  const prevDbEpoch = Math.max(
    Number(diskDbStat?.clearEpoch || 0) || 0,
    Number(dbStatClearEpoch || 0) || 0
  );
  dbStatClearEpoch = prevDbEpoch + 1;
  dbStatClearedAt = nowMs;

  appState.globalIndexCache = createEmptyGlobalIndexCache(nextGlobalEpoch, nowMs);
  appState.dbStatCache = {};
  appState.discoverConvsCache = {
    list: null,
    fastMode: true,
    fetchedAt: 0,
    coveredLookbackStartMs: Infinity
  };

  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(GLOBAL_CACHE_STORAGE_KEY, JSON.stringify(appState.globalIndexCache));
      localStorage.setItem(
        DB_STAT_CACHE_STORAGE_KEY,
        JSON.stringify({
          v: DB_STAT_CACHE_VERSION,
          clearEpoch: dbStatClearEpoch,
          clearedAt: dbStatClearedAt,
          stats: {}
        })
      );
    }
  } catch {}
}

function disposeGlobalCacheTimers() {
  flushPendingGlobalCaches();
  cancelPendingIdleSave();
  if (dbStatSaveTimer) {
    clearTimeout(dbStatSaveTimer);
    dbStatSaveTimer = null;
  }
}

module.exports = {
  mergeGlobalIndexCaches,
  loadGlobalIndexCache,
  reloadGlobalIndexCacheFromStorage,
  saveGlobalIndexCache: flushGlobalIndexCacheNow,
  flushGlobalIndexCacheNow,
  scheduleSaveGlobalIndexCache,
  loadDbStatCache,
  getDbStatClearEpoch,
  reloadDbStatCacheFromStorage,
  flushDbStatCacheNow,
  scheduleSaveDbStatCache,
  flushPendingGlobalCaches,
  clearGlobalIndexCache,
  disposeGlobalCacheTimers
};
