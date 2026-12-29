'use strict';

const { SUMMARY_BACKDROP_ID, SUMMARY_MODAL_ID } = require('../../core/constants');
const { appState, runtimeHooks } = require('../../core/state');
const { syncGlobalUsageData } = require('../../engines/global-usage');

/** 根据当前选中的时间模式计算精确起止毫秒时间戳（默认 24h） */
function getActiveRangeBounds() {
  const summaryState = appState.summaryState;
  const now = Date.now();
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);

  let startMs;
  let endMs = now;
  let presetLabel = '最近 24h';

  if (summaryState.preset === '24h') {
    startMs = now - 24 * 3600000;
    presetLabel = '最近 24h';
  } else if (summaryState.preset === '7d') {
    startMs = todayStart.getTime() - 6 * 86400000;
    presetLabel = '最近一周';
  } else if (summaryState.preset === 'custom') {
    const rawA = Number(summaryState.customStartMs) || now - 7 * 86400000;
    const rawB = Number(summaryState.customEndMs) || now;
    startMs = Math.min(rawA, rawB);
    endMs = Math.max(rawA, rawB);
    presetLabel = '自选区间';
  } else {
    startMs = todayStart.getTime() - 29 * 86400000;
    presetLabel = '最近一个月';
  }

  const spanDays = Math.max(1, Math.ceil((endMs - startMs) / 86400000));
  return { startMs, endMs, presetLabel, spanDays };
}

/** 更新头部同步状态徽标 */
function updateSummarySyncBadgeOnly() {
  const summaryState = appState.summaryState;
  const badge = document.getElementById('agy-hs-m-sync-badge');
  if (!badge) return;
  if (summaryState.syncing) {
    const prog = summaryState.syncProgress;
    const text =
      prog && prog.total > 0 ? `正在增量同步 ${prog.done}/${prog.total}...` : '正在快速校验会话...';
    badge.textContent = text;
    badge.style.display = 'inline-flex';
  } else if (summaryState.syncError) {
    badge.textContent = `同步提示: ${summaryState.syncError}`;
    badge.style.display = 'inline-flex';
  } else if (summaryState.lastSyncedAt > 0) {
    badge.textContent = `已索引 ${summaryState.totalDiscovered || 0} 个会话`;
    badge.style.display = 'inline-flex';
  } else {
    badge.style.display = 'none';
  }
}

/** 触发跨会话全局索引极速同步（支持首批/分批渐进流式刷新，秒开呈现当前窗口数据） */
async function triggerSummarySync(forceRefresh = false) {
  const summaryState = appState.summaryState;
  const bounds = getActiveRangeBounds();
  summaryState.syncing = true;
  summaryState.syncError = '';
  summaryState.syncProgress = null;
  updateSummarySyncBadgeOnly();
  const refreshBtn = document.querySelector(`#${SUMMARY_MODAL_ID} [data-hs-action="refresh"] svg`);
  if (refreshBtn) refreshBtn.classList.add('agy-hs-spin');

  let lastProgressiveWritten = 0;
  const scheduleProgressiveRender = (writtenNow) => {
    if (
      appState.isDisposed ||
      !summaryState.open ||
      summaryState.activeTab !== 'dashboard' ||
      typeof runtimeHooks.renderSummaryModalContent !== 'function'
    ) {
      return;
    }
    lastProgressiveWritten = Math.max(lastProgressiveWritten, Number(writtenNow || 0));
    if (summaryState.progressiveRenderRaf) return;
    const runRender = () => {
      summaryState.progressiveRenderRaf = null;
      if (appState.isDisposed || !summaryState.open || summaryState.activeTab !== 'dashboard') return;
      runtimeHooks.renderSummaryModalContent({ progressive: true });
    };
    if (typeof requestAnimationFrame === 'function') {
      summaryState.progressiveRenderRaf = requestAnimationFrame(runRender);
    } else {
      runRender();
    }
  };

  try {
    const res = await syncGlobalUsageData({
      rangeStartMs: bounds.startMs,
      rangeEndMs: bounds.endMs,
      includePreviousPeriod: true,
      forceRefresh,
      onProgress: (prog) => {
        summaryState.syncProgress = prog;
        updateSummarySyncBadgeOnly();
      },
      onBatchReady: (batchInfo) => {
        scheduleProgressiveRender(batchInfo?.writtenCount || 0);
      }
    });
    if (summaryState.progressiveRenderRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(summaryState.progressiveRenderRaf);
      summaryState.progressiveRenderRaf = null;
    }
    summaryState.totalDiscovered = res?.totalDiscovered || 0;
    summaryState.lastSyncedAt = Date.now();
    // 仅当存在尚未渲染的同步结果或强制刷新时才执行最终收尾重绘，避免无变更闪烁
    const syncedCount = res?.syncedCount || 0;
    const hasUnrenderedDelta = syncedCount > lastProgressiveWritten || (syncedCount > 0 && lastProgressiveWritten === 0);
    if (
      summaryState.open &&
      summaryState.activeTab === 'dashboard' &&
      (forceRefresh || hasUnrenderedDelta) &&
      typeof runtimeHooks.renderSummaryModalContent === 'function'
    ) {
      runtimeHooks.renderSummaryModalContent({ progressive: !forceRefresh });
    } else {
      updateSummarySyncBadgeOnly();
    }
  } catch (err) {
    summaryState.syncError = err?.message || '请求失败';
    updateSummarySyncBadgeOnly();
  } finally {
    summaryState.syncing = false;
    const iconNow = document.querySelector(`#${SUMMARY_MODAL_ID} [data-hs-action="refresh"] svg`);
    if (iconNow) iconNow.classList.remove('agy-hs-spin');
    updateSummarySyncBadgeOnly();
  }
}

function disposeSummaryModalTimers() {
  const summaryState = appState.summaryState;
  if (summaryState.copyTimer) {
    clearTimeout(summaryState.copyTimer);
    summaryState.copyTimer = null;
  }
  if (summaryState.rowCopyTimer) {
    clearTimeout(summaryState.rowCopyTimer);
    summaryState.rowCopyTimer = null;
  }
  summaryState.rowCopyConvId = '';
  if (summaryState.healthCopyTimer) {
    clearTimeout(summaryState.healthCopyTimer);
    summaryState.healthCopyTimer = null;
  }
  summaryState.healthCopySuccess = false;
  if (summaryState.exportFeedbackTimers && typeof summaryState.exportFeedbackTimers === 'object') {
    for (const k of Object.keys(summaryState.exportFeedbackTimers)) {
      if (summaryState.exportFeedbackTimers[k]) {
        clearTimeout(summaryState.exportFeedbackTimers[k]);
        summaryState.exportFeedbackTimers[k] = null;
      }
    }
  }
  if (summaryState.trendTooltipTimer) {
    clearTimeout(summaryState.trendTooltipTimer);
    summaryState.trendTooltipTimer = null;
  }
  summaryState.trendTooltipOpen = false;
  summaryState.trendTooltipAnchorEl = null;
  if (summaryState.closeTimer) {
    clearTimeout(summaryState.closeTimer);
    summaryState.closeTimer = null;
  }
  if (summaryState.clearCacheTimer) {
    clearTimeout(summaryState.clearCacheTimer);
    summaryState.clearCacheTimer = null;
  }
  if (summaryState.openRaf) {
    if (typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(summaryState.openRaf);
    }
    summaryState.openRaf = null;
  }
  if (summaryState.progressiveRenderRaf) {
    if (typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(summaryState.progressiveRenderRaf);
    }
    summaryState.progressiveRenderRaf = null;
  }
  summaryState.lastTriggerEl = null;
}

module.exports = {
  SUMMARY_BACKDROP_ID,
  SUMMARY_MODAL_ID,
  getActiveRangeBounds,
  updateSummarySyncBadgeOnly,
  triggerSummarySync,
  disposeSummaryModalTimers
};
