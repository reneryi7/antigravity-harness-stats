'use strict';

const {
  GLOBAL_CACHE_STORAGE_KEY,
  DB_STAT_CACHE_STORAGE_KEY,
  USER_SETTINGS_STORAGE_KEY,
  SHARED_QUOTA_STORAGE_KEY,
  ACCOUNT_USAGE_STORAGE_KEY
} = require('./constants');
const { appState, runtimeHooks } = require('./state');
const { reloadSettingsFromStorage } = require('./settings-store');

function loadSharedQuotaFromStorage() {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(SHARED_QUOTA_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      Array.isArray(parsed.groups) &&
      typeof parsed.fetchedAt === 'number' &&
      Date.now() - parsed.fetchedAt < 10 * 60 * 1000
    ) {
      return parsed;
    }
  } catch {}
  return null;
}

function saveSharedQuotaToStorage(quotaData) {
  try {
    if (typeof localStorage === 'undefined' || !quotaData || !Array.isArray(quotaData.groups)) {
      return;
    }
    localStorage.setItem(
      SHARED_QUOTA_STORAGE_KEY,
      JSON.stringify({
        groups: quotaData.groups,
        description: quotaData.description || '',
        account: quotaData.account || null,
        fetchedAt: quotaData.fetchedAt || Date.now()
      })
    );
  } catch {}
}

/**
 * 安装跨窗口实时联动监听（多开窗口同步设置变更与最新配额缓存）
 */
function installCrossWindowSyncListener() {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => {};
  }

  const onStorage = (e) => {
    if (appState.isDisposed || !e) return;
    if (e.key === null) {
      reloadSettingsFromStorage();
      runtimeHooks.onAccountUsageStorageChanged?.();
      runtimeHooks.onGlobalCacheStorageChanged?.(null);
      runtimeHooks.onDbStatCacheStorageChanged?.(null);
      return;
    }
    if (e.key === USER_SETTINGS_STORAGE_KEY) {
      // reloadSettingsFromStorage 内部会触发 onSettingsChange 回调，自动同步默认周期并执行单次重绘
      reloadSettingsFromStorage();
    } else if (e.key === ACCOUNT_USAGE_STORAGE_KEY) {
      runtimeHooks.onAccountUsageStorageChanged?.();
    } else if (e.key === GLOBAL_CACHE_STORAGE_KEY) {
      runtimeHooks.onGlobalCacheStorageChanged?.(e.newValue ?? null);
    } else if (e.key === DB_STAT_CACHE_STORAGE_KEY) {
      runtimeHooks.onDbStatCacheStorageChanged?.(e.newValue ?? null);
    } else if (e.key === SHARED_QUOTA_STORAGE_KEY && e.newValue) {
      try {
        const parsed = JSON.parse(e.newValue);
        if (
          parsed &&
          Array.isArray(parsed.groups) &&
          parsed.fetchedAt > (appState.globalQuotaCache.fetchedAt || 0)
        ) {
          appState.globalQuotaCache.data = parsed;
          appState.globalQuotaCache.fetchedAt = parsed.fetchedAt;
          appState.globalQuotaCache.stale = false;
          appState.globalQuotaCache.error = '';
          if (parsed.account?.id) {
            appState.activeAccountId = parsed.account.id;
            appState.activeAccountInfo = parsed.account;
          }
          runtimeHooks.onQuotaUpdated?.(parsed);
        }
      } catch {}
    }
  };

  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener('storage', onStorage);
  };
}

module.exports = {
  loadSharedQuotaFromStorage,
  saveSharedQuotaToStorage,
  installCrossWindowSyncListener
};
