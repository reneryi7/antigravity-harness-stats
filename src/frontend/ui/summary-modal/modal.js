'use strict';

const { appState, runtimeHooks } = require('../../core/state');
const {
  getSettings,
  updateSettings,
  resetSettings
} = require('../../core/settings-store');
const {
  formatCompactTokens,
  formatExactNumber,
  formatDurationZh,
  formatDateTimeLocalInput,
  formatRangeTimeCompact,
  formatLatencySec,
  escapeHtmlAttr
} = require('../../core/formatters');
const { ICONS } = require('../../core/icons');
const {
  aggregateGlobalStatsForRange,
  clearGlobalIndexCache
} = require('../../engines/global-usage');
const { injectStyles } = require('../styles-injector');
const { hidePopoverImmediate } = require('../popover');
const { isNativeBridgeMissing, mountOrUpdateTopSummaryButton } = require('../top-header');
const {
  SUMMARY_BACKDROP_ID,
  SUMMARY_MODAL_ID,
  getActiveRangeBounds,
  updateSummarySyncBadgeOnly,
  triggerSummarySync
} = require('./state-and-sync');
const {
  renderHeatmapInspectorInnerHtml,
  renderHeatmapPanelHtml,
  renderTrendPanelHtml,
  renderModelsPanelHtml,
  renderInsightsPanelHtml,
  buildSummaryMarkdownReport
} = require('./panels');
const { renderSettingsViewHtml } = require('./settings-view');

function fallbackCopyText(text) {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  } catch {}
}

/** 复制当前选定时间段的 Markdown 使用汇总报告 */
function copySummaryMarkdown() {
  const summaryState = appState.summaryState;
  const bounds = getActiveRangeBounds();
  const stats = aggregateGlobalStatsForRange(bounds.startMs, bounds.endMs);
  const mdText = buildSummaryMarkdownReport(stats, bounds);

  const finishCopyFeedback = () => {
    summaryState.copySuccess = true;
    if (summaryState.copyTimer) clearTimeout(summaryState.copyTimer);
    const copyBtn = document.querySelector(`#${SUMMARY_MODAL_ID} [data-hs-action="copy"]`);
    if (copyBtn) {
      copyBtn.innerHTML = `${ICONS.check}<span>已复制</span>`;
    }
    summaryState.copyTimer = setTimeout(() => {
      summaryState.copySuccess = false;
      const btnNow = document.querySelector(`#${SUMMARY_MODAL_ID} [data-hs-action="copy"]`);
      if (btnNow) btnNow.innerHTML = `${ICONS.copy}<span>复制报告</span>`;
    }, 1800);
  };

  if (navigator.clipboard?.writeText) {
    navigator.clipboard
      .writeText(mdText)
      .then(finishCopyFeedback)
      .catch(() => {
        fallbackCopyText(mdText);
        finishCopyFeedback();
      });
  } else {
    fallbackCopyText(mdText);
    finishCopyFeedback();
  }
}

/** 就地更新热力图底部单日详情检视条（零闪烁） */
function updateHeatmapInspectorInPlace(dayKey) {
  const modal = document.getElementById(SUMMARY_MODAL_ID);
  if (!modal) return;
  modal.querySelectorAll('[data-hs-day-key]').forEach((el) => {
    el.classList.toggle('selected', el.getAttribute('data-hs-day-key') === dayKey);
  });

  const inspector = document.getElementById('agy-hs-hm-inspector');
  if (!inspector) return;

  const bounds = getActiveRangeBounds();
  const stats = aggregateGlobalStatsForRange(bounds.startMs, bounds.endMs);
  const dayObj = (stats.dailySeries || []).find((d) => d.dayKey === dayKey);
  inspector.innerHTML = renderHeatmapInspectorInnerHtml(dayObj);
}

/** 渲染汇总与设置模态窗内容 */
function renderSummaryModalContent() {
  const modal = document.getElementById(SUMMARY_MODAL_ID);
  if (!modal) return;
  const summaryState = appState.summaryState;
  const isSettingsTab = summaryState.activeTab === 'settings';

  const bounds = getActiveRangeBounds();
  const stats = isSettingsTab
    ? null
    : aggregateGlobalStatsForRange(bounds.startMs, bounds.endMs);

  const presets = [
    { key: '24h', label: '最近 24h' },
    { key: '7d', label: '最近一周' },
    { key: '30d', label: '最近一个月' },
    { key: 'custom', label: '自选起止时间' }
  ];

  const customBarHtml =
    !isSettingsTab && summaryState.preset === 'custom'
      ? `
      <div class="agy-hs-custom-bar">
        <div class="agy-hs-custom-inputs">
          <span style="color:var(--muted-foreground,#8b949e);">起止</span>
          <input type="datetime-local" id="agy-hs-custom-start" class="agy-hs-dt-input" value="${escapeHtmlAttr(formatDateTimeLocalInput(bounds.startMs))}" />
          <span style="color:var(--muted-foreground,#8b949e);">至</span>
          <input type="datetime-local" id="agy-hs-custom-end" class="agy-hs-dt-input" value="${escapeHtmlAttr(formatDateTimeLocalInput(bounds.endMs))}" />
          <button type="button" class="agy-hs-apply-btn" data-hs-action="apply-custom">应用区间</button>
        </div>
        <div class="agy-hs-custom-presets">
          <button type="button" class="agy-hs-chip-btn" data-hs-custom-preset="3d">近 3 天</button>
          <button type="button" class="agy-hs-chip-btn" data-hs-custom-preset="14d">近 14 天</button>
          <button type="button" class="agy-hs-chip-btn" data-hs-custom-preset="month">本月至今</button>
          <button type="button" class="agy-hs-chip-btn" data-hs-custom-preset="90d">近 90 天</button>
        </div>
      </div>`
      : '';

  let bodyInnerHtml = '';
  if (isSettingsTab) {
    bodyInnerHtml = renderSettingsViewHtml();
  } else {
    const totalTokSafe = Math.max(1, stats.totalTokens);
    const inUncachedPct = (stats.uncachedInputTokens / totalTokSafe) * 100;
    const inCacheReadPct = (stats.cacheReadTokens / totalTokSafe) * 100;
    const inCacheWritePct = (stats.cacheCreationTokens / totalTokSafe) * 100;
    const outPct = (stats.outputTokens / totalTokSafe) * 100;
    const totalInputTok =
      stats.uncachedInputTokens + stats.cacheReadTokens + stats.cacheCreationTokens;
    const showHeatmap =
      summaryState.preset === '30d' || (summaryState.preset === 'custom' && bounds.spanDays >= 14);

    bodyInnerHtml = `
      <div class="agy-hs-kpi-grid">
        <div class="agy-hs-kpi-card agy-hs-kpi-accent-purple">
          <div class="agy-hs-kpi-head">
            <span>时段 Token 总用量</span>
            <span>${stats.totalCalls} 次请求</span>
          </div>
          <div class="agy-hs-kpi-val">${formatCompactTokens(stats.totalTokens, 2)}</div>
          <div class="agy-hs-kpi-sub">
            <span>精确: ${formatExactNumber(stats.totalTokens)} tok</span>
          </div>
          <div class="agy-hs-kpi-bar" title="蓝:缓读 / 青:未缓输入 / 琥珀:缓写 / 紫:输出">
            <div class="agy-hs-kpi-bar-seg" style="width:${inCacheReadPct.toFixed(1)}%;background:#3b82f6;"></div>
            <div class="agy-hs-kpi-bar-seg" style="width:${inUncachedPct.toFixed(1)}%;background:#06b6d4;"></div>
            <div class="agy-hs-kpi-bar-seg" style="width:${inCacheWritePct.toFixed(1)}%;background:#f59e0b;"></div>
            <div class="agy-hs-kpi-bar-seg" style="width:${outPct.toFixed(1)}%;background:#c02fe9;"></div>
          </div>
          <div class="agy-hs-kpi-mini-grid">
            <div class="agy-hs-kpi-mini-item">新输入 <strong>${formatCompactTokens(stats.uncachedInputTokens, 1)}</strong></div>
            <div class="agy-hs-kpi-mini-item">缓读 <strong>${formatCompactTokens(stats.cacheReadTokens, 1)}</strong></div>
            <div class="agy-hs-kpi-mini-item">输出 <strong>${formatCompactTokens(stats.outputTokens, 1)}</strong></div>
            <div class="agy-hs-kpi-mini-item">思考 <strong>${formatCompactTokens(stats.thinkingOutputTokens, 1)}</strong></div>
          </div>
        </div>

        <div class="agy-hs-kpi-card agy-hs-kpi-accent-blue">
          <div class="agy-hs-kpi-head">
            <span>总体缓存率</span>
            <span>Prompt 复用</span>
          </div>
          <div class="agy-hs-kpi-val" style="color:#3b82f6;">${stats.cacheHitRate.toFixed(1)}%</div>
          <div class="agy-hs-kpi-sub">
            <span>复用 ${formatCompactTokens(stats.cacheReadTokens, 1)} / 总入 ${formatCompactTokens(totalInputTok, 1)}</span>
          </div>
          <div class="agy-hs-kpi-bar">
            <div class="agy-hs-kpi-bar-seg" style="width:${Math.min(100, stats.cacheHitRate).toFixed(1)}%;background:linear-gradient(90deg,#3b82f6,#60a5fa);"></div>
          </div>
          <div class="agy-hs-kpi-mini-grid">
            <div class="agy-hs-kpi-mini-item">缓读 <strong>${formatCompactTokens(stats.cacheReadTokens, 1)}</strong></div>
            <div class="agy-hs-kpi-mini-item">总入 <strong>${formatCompactTokens(totalInputTok, 1)}</strong></div>
            <div class="agy-hs-kpi-mini-item">缓写 <strong>${formatCompactTokens(stats.cacheCreationTokens, 1)}</strong></div>
            <div class="agy-hs-kpi-mini-item">净新 <strong>${formatCompactTokens(stats.uncachedInputTokens, 1)}</strong></div>
          </div>
        </div>

        <div class="agy-hs-kpi-card agy-hs-kpi-accent-cyan">
          <div class="agy-hs-kpi-head">
            <span>TTFT 首字延迟</span>
            <span>响应分布</span>
          </div>
          <div class="agy-hs-kpi-val">${formatLatencySec(stats.avgTtftSec)}</div>
          <div class="agy-hs-kpi-sub">
            <span>平均首 Token 响应耗时</span>
          </div>
          <div class="agy-hs-kpi-mini-grid" style="margin-top:auto;">
            <div class="agy-hs-kpi-mini-item">P50 <strong>${formatLatencySec(stats.p50TtftSec)}</strong></div>
            <div class="agy-hs-kpi-mini-item">P90 <strong>${formatLatencySec(stats.p90TtftSec)}</strong></div>
            <div class="agy-hs-kpi-mini-item">P95 <strong>${formatLatencySec(stats.p95TtftSec)}</strong></div>
            <div class="agy-hs-kpi-mini-item">样本 <strong>${stats.ttftCount || 0}</strong></div>
          </div>
        </div>

        <div class="agy-hs-kpi-card agy-hs-kpi-accent-violet">
          <div class="agy-hs-kpi-head">
            <span>生成吞吐与耗时</span>
            <span>流式速度</span>
          </div>
          <div class="agy-hs-kpi-val" style="color:#c02fe9;">${stats.avgTps > 0 ? `${stats.avgTps} tok/s` : formatLatencySec(stats.avgReqDurSec)}</div>
          <div class="agy-hs-kpi-sub">
            <span>平均流式生成速率 (TPS)</span>
          </div>
          <div class="agy-hs-kpi-mini-grid" style="margin-top:auto;">
            <div class="agy-hs-kpi-mini-item">单次均耗 <strong>${formatLatencySec(stats.avgReqDurSec)}</strong></div>
            <div class="agy-hs-kpi-mini-item">累计耗时 <strong>${formatDurationZh(stats.totalModelDurationSec, true)}</strong></div>
            <div class="agy-hs-kpi-mini-item">总输出 <strong>${formatCompactTokens(stats.outputTokens, 1)}</strong></div>
            <div class="agy-hs-kpi-mini-item">思考占比 <strong>${stats.thinkingSharePercent.toFixed(1)}%</strong></div>
          </div>
        </div>
      </div>

      ${showHeatmap ? renderHeatmapPanelHtml(stats) : ''}
      ${renderTrendPanelHtml(stats, bounds)}
      ${renderModelsPanelHtml(stats)}
      ${renderInsightsPanelHtml(stats)}
    `;
  }

  const prevScrollTop = document.getElementById('agy-hs-m-body')?.scrollTop || 0;
  const subTitleHtml = isSettingsTab
    ? '自定义功能组件显隐、实时配额预警与汇总默认视图 · 修改实时保存生效'
    : `${escapeHtmlAttr(bounds.presetLabel)} · ${escapeHtmlAttr(formatRangeTimeCompact(bounds.startMs))} ~ ${escapeHtmlAttr(formatRangeTimeCompact(bounds.endMs))} · ${stats.activeSessionsCount} 个活跃会话 / ${stats.totalCalls} 次请求`;

  // 统一采用稳定清晰的两行头部布局（图二风格），消除切换时间区间时单/双行跳变，并清除设置页重复按钮
  modal.innerHTML = `
    <header class="agy-hs-m-header">
      <div class="agy-hs-m-header-top">
        <div class="agy-hs-m-title-wrap">
          <div class="agy-hs-m-logo">${isSettingsTab ? ICONS.settings : ICONS.chart}</div>
          <div class="agy-hs-m-title-text">
            <div class="agy-hs-m-title">
              <span>${isSettingsTab ? 'Antigravity 扩展功能设置' : 'Antigravity 全局使用汇总'}</span>
              <span class="agy-hs-m-sync-badge" id="agy-hs-m-sync-badge" style="display:none;"></span>
              ${
                isNativeBridgeMissing()
                  ? '<span class="agy-hs-m-native-warn" title="完全退出并重启一次 Antigravity 即可恢复原生顶部菜单栏">⚠ 重启可恢复原生菜单栏</span>'
                  : ''
              }
            </div>
            <div class="agy-hs-m-sub">${subTitleHtml}</div>
          </div>
        </div>
        <button type="button" class="agy-hs-m-icon-btn icon-only agy-hs-m-close-btn" data-hs-action="close" title="关闭 (Esc)">
          ${ICONS.close}
        </button>
      </div>
      <div class="agy-hs-m-toolbar">
        ${
          !isSettingsTab
            ? `<div class="agy-hs-seg-group" role="tablist" aria-label="时间跨度选择">
                ${presets
                  .map(
                    (p) =>
                      `<button type="button" class="agy-hs-seg-btn ${summaryState.preset === p.key ? 'active' : ''}" data-hs-preset="${p.key}">${p.label}</button>`
                  )
                  .join('')}
              </div>
              <div class="agy-hs-m-actions">
                <button type="button" class="agy-hs-m-icon-btn" data-hs-action="copy" title="复制当前区间 Markdown 用量报告">
                  ${summaryState.copySuccess ? ICONS.check : ICONS.copy}<span>${summaryState.copySuccess ? '已复制' : '复制报告'}</span>
                </button>
                <button type="button" class="agy-hs-m-icon-btn icon-only" data-hs-action="refresh" title="强制重新扫描并刷新统计">
                  ${ICONS.refresh}
                </button>
                <button type="button" class="agy-hs-m-icon-btn" data-hs-action="toggle-settings" title="扩展功能与界面开关设置">
                  ${ICONS.settings}<span>设置</span>
                </button>
              </div>`
            : `<button type="button" class="agy-hs-m-icon-btn agy-hs-m-back-btn" data-hs-action="toggle-settings" title="返回全局使用汇总看板">
                ${ICONS.chart}<span>返回统计看板</span>
              </button>`
        }
      </div>
    </header>
    ${customBarHtml}
    <div class="agy-hs-m-body" id="agy-hs-m-body">${bodyInnerHtml}</div>
  `;

  const newBodyEl = document.getElementById('agy-hs-m-body');
  if (newBodyEl && prevScrollTop > 0) {
    newBodyEl.scrollTop = prevScrollTop;
  }
  if (!isSettingsTab) {
    updateSummarySyncBadgeOnly();
    const refreshIcon = modal.querySelector('[data-hs-action="refresh"] svg');
    if (refreshIcon) {
      refreshIcon.classList.toggle('agy-hs-spin', !!summaryState.syncing);
    }
  }
}

function applyCustomRangeFromInputs() {
  const summaryState = appState.summaryState;
  const startInput = document.getElementById('agy-hs-custom-start');
  const endInput = document.getElementById('agy-hs-custom-end');
  if (!startInput || !endInput) return;

  const sMs = startInput.value ? Date.parse(startInput.value) : NaN;
  const eMs = endInput.value ? Date.parse(endInput.value) : NaN;
  if (!Number.isFinite(sMs) || !Number.isFinite(eMs)) return;

  summaryState.customStartMs = Math.min(sMs, eMs);
  summaryState.customEndMs = Math.max(sMs, eMs);
  summaryState.selectedDayKey = null;
  renderSummaryModalContent();
  triggerSummarySync(false);
}

/** 打开全局使用汇总（或直接进入设置页） */
function openSummaryModal(initialTab = 'dashboard') {
  if (appState.isDisposed) return;
  const summaryState = appState.summaryState;
  runtimeHooks.renderSummaryModalContent = renderSummaryModalContent;

  hidePopoverImmediate();
  injectStyles();

  if (summaryState.closeTimer) {
    clearTimeout(summaryState.closeTimer);
    summaryState.closeTimer = null;
  }

  // 每次全新打开面板时对齐用户设置的默认统计周期（默认 24h）
  if (!summaryState.open && initialTab !== 'settings') {
    summaryState.preset = getSettings().defaultSummaryPreset || '24h';
  }
  summaryState.activeTab = initialTab === 'settings' ? 'settings' : 'dashboard';

  const backdrop = ensureSummaryModal();
  summaryState.open = true;
  mountOrUpdateTopSummaryButton();
  renderSummaryModalContent();

  backdrop.style.display = 'flex';
  backdrop.offsetHeight;
  requestAnimationFrame(() => {
    if (summaryState.open) {
      backdrop.classList.add('agy-hs-modal-open');
    }
  });

  if (summaryState.activeTab === 'dashboard') {
    triggerSummarySync(false);
  }
}

function closeSummaryModal() {
  const summaryState = appState.summaryState;
  summaryState.open = false;
  mountOrUpdateTopSummaryButton();

  const backdrop = document.getElementById(SUMMARY_BACKDROP_ID);
  if (!backdrop) return;
  backdrop.classList.remove('agy-hs-modal-open');

  if (summaryState.closeTimer) clearTimeout(summaryState.closeTimer);
  summaryState.closeTimer = setTimeout(() => {
    summaryState.closeTimer = null;
    if (!summaryState.open) {
      backdrop.style.display = 'none';
    }
  }, 180);
}

function ensureSummaryModal() {
  let backdrop = document.getElementById(SUMMARY_BACKDROP_ID);
  if (backdrop) return backdrop;

  const summaryState = appState.summaryState;

  backdrop = document.createElement('div');
  backdrop.id = SUMMARY_BACKDROP_ID;
  backdrop.className = 'notranslate';
  backdrop.setAttribute('translate', 'no');
  backdrop.setAttribute('data-i18n-translated', 'skip');

  const modal = document.createElement('div');
  modal.id = SUMMARY_MODAL_ID;
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', 'Antigravity 全局 AI 用量汇总与设置');
  modal.setAttribute('data-i18n-translated', 'skip');
  backdrop.appendChild(modal);

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) {
      closeSummaryModal();
    }
  });

  modal.addEventListener('click', (e) => {
    // 1. 设置面板开关切换（updateSettings 内部会触发 onSettingsChange 自动执行单次重绘）
    const toggleBtn = e.target.closest?.('[data-hs-setting-toggle]');
    if (toggleBtn) {
      const key = toggleBtn.getAttribute('data-hs-setting-toggle');
      if (key) {
        const cur = getSettings();
        updateSettings({ [key]: !cur[key] });
      }
      return;
    }

    const defPresetBtn = e.target.closest?.('[data-hs-setting-preset]');
    if (defPresetBtn) {
      const val = defPresetBtn.getAttribute('data-hs-setting-preset');
      if (val) {
        summaryState.preset = val;
        updateSettings({ defaultSummaryPreset: val });
      }
      return;
    }

    const warnBtn = e.target.closest?.('[data-hs-setting-warn]');
    if (warnBtn) {
      const val = Number(warnBtn.getAttribute('data-hs-setting-warn'));
      if (Number.isFinite(val)) {
        updateSettings({ quotaWarnThreshold: val });
      }
      return;
    }

    // 2. 看板时间维度切换
    const presetBtn = e.target.closest?.('[data-hs-preset]');
    if (presetBtn) {
      const nextPreset = presetBtn.getAttribute('data-hs-preset');
      if (nextPreset && nextPreset !== summaryState.preset) {
        if (nextPreset === 'custom' && summaryState.preset !== 'custom') {
          const now = Date.now();
          if (!summaryState.customEndMs || !summaryState.customStartMs) {
            summaryState.customStartMs = now - 7 * 86400000;
            summaryState.customEndMs = now;
          }
        }
        summaryState.preset = nextPreset;
        summaryState.selectedDayKey = null;
        renderSummaryModalContent();
        const bodyEl = document.getElementById('agy-hs-m-body');
        if (bodyEl) bodyEl.scrollTop = 0;
        triggerSummarySync(false);
      }
      return;
    }

    const customChip = e.target.closest?.('[data-hs-custom-preset]');
    if (customChip) {
      const kind = customChip.getAttribute('data-hs-custom-preset');
      const now = Date.now();
      if (kind === '3d') {
        summaryState.customStartMs = now - 3 * 86400000;
      } else if (kind === '14d') {
        summaryState.customStartMs = now - 14 * 86400000;
      } else if (kind === 'month') {
        const mStart = new Date(now);
        mStart.setDate(1);
        mStart.setHours(0, 0, 0, 0);
        summaryState.customStartMs = mStart.getTime();
      } else if (kind === '90d') {
        summaryState.customStartMs = now - 90 * 86400000;
      }
      summaryState.customEndMs = now;
      summaryState.selectedDayKey = null;
      renderSummaryModalContent();
      triggerSummarySync(false);
      return;
    }

    const dayCell = e.target.closest?.('[data-hs-day-key]');
    if (dayCell) {
      const dayKey = dayCell.getAttribute('data-hs-day-key');
      if (dayKey) {
        summaryState.selectedDayKey = dayKey;
        updateHeatmapInspectorInPlace(dayKey);
      }
      return;
    }

    const actionBtn = e.target.closest?.('[data-hs-action]');
    if (!actionBtn) return;
    const action = actionBtn.getAttribute('data-hs-action');
    if (action === 'close') {
      closeSummaryModal();
    } else if (action === 'toggle-settings') {
      summaryState.activeTab = summaryState.activeTab === 'settings' ? 'dashboard' : 'settings';
      renderSummaryModalContent();
      const bodyEl = document.getElementById('agy-hs-m-body');
      if (bodyEl) bodyEl.scrollTop = 0;
      if (summaryState.activeTab === 'dashboard') {
        const shouldForce = !!summaryState.forceNextSync;
        summaryState.forceNextSync = false;
        triggerSummarySync(shouldForce);
      }
    } else if (action === 'refresh') {
      triggerSummarySync(true);
    } else if (action === 'copy') {
      copySummaryMarkdown();
    } else if (action === 'apply-custom') {
      applyCustomRangeFromInputs();
    } else if (action === 'clear-cache') {
      clearGlobalIndexCache();
      summaryState.lastSyncedAt = 0;
      summaryState.totalDiscovered = 0;
      summaryState.forceNextSync = true;
      renderSummaryModalContent();
      const clearBtn = document.querySelector(`#${SUMMARY_MODAL_ID} [data-hs-action="clear-cache"]`);
      if (clearBtn) {
        clearBtn.textContent = '✓ 已清空，返回看板重建';
        clearBtn.disabled = true;
        setTimeout(() => {
          if (clearBtn.isConnected) {
            clearBtn.textContent = '重建统计缓存';
            clearBtn.disabled = false;
          }
        }, 1800);
      }
    } else if (action === 'reset-settings') {
      summaryState.preset = '24h';
      resetSettings();
    }
  });

  modal.addEventListener('mouseover', (e) => {
    const dayCell = e.target.closest?.('[data-hs-day-key]');
    if (!dayCell) return;
    const dayKey = dayCell.getAttribute('data-hs-day-key');
    if (dayKey && dayKey !== summaryState.selectedDayKey) {
      summaryState.selectedDayKey = dayKey;
      updateHeatmapInspectorInPlace(dayKey);
    }
  });

  modal.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.classList?.contains('agy-hs-dt-input')) {
      e.preventDefault();
      applyCustomRangeFromInputs();
    }
  });

  document.body.appendChild(backdrop);
  return backdrop;
}

/** 全局快捷键（Esc 关闭；Alt+Shift+S 随时唤出汇总与设置窗口） */
const onSummaryKeyDown = (e) => {
  if (e.key === 'Escape' && appState.summaryState.open) {
    e.preventDefault();
    e.stopPropagation();
    closeSummaryModal();
    return;
  }
  if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && (e.code === 'KeyS' || e.key === 'S' || e.key === 's')) {
    e.preventDefault();
    e.stopPropagation();
    if (appState.summaryState.open) {
      closeSummaryModal();
    } else {
      openSummaryModal('dashboard');
    }
  }
};

module.exports = {
  SUMMARY_BACKDROP_ID,
  SUMMARY_MODAL_ID,
  ensureSummaryModal,
  applyCustomRangeFromInputs,
  openSummaryModal,
  closeSummaryModal,
  onSummaryKeyDown,
  updateHeatmapInspectorInPlace,
  renderSummaryModalContent,
  copySummaryMarkdown
};
