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
  formatFixed1,
  formatPercent1,
  formatTps1,
  formatDurationZh,
  formatDateTimeLocalInput,
  formatRangeTimeCompact,
  formatLatencySec,
  escapeHtmlAttr
} = require('../../core/formatters');
const { ICONS } = require('../../core/icons');
const {
  loadAccountUsageStore,
  listKnownAccounts
} = require('../../engines/account-usage');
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

/** 构造汇总聚合过滤选项（联动多账号筛选、工作区下钻与上期环比） */
function getSummaryFilterOpts(includePreviousPeriod = false) {
  const summaryState = appState.summaryState;
  const store = loadAccountUsageStore();
  return {
    accountFilterId: summaryState.accountFilterId || '',
    workspaceFilter: summaryState.workspaceFilter || '',
    convAccountMap: store?.convAccountMap || null,
    includePreviousPeriod
  };
}

/** 渲染与上一等长时段的环比变化徽标（强制保留一位小数） */
function renderDeltaBadgeHtml(current, previous, options = {}) {
  const { mode = 'rel', lowerIsBetter = false, hasPrevData = true } = options;
  if (!hasPrevData) return '';
  const cur = Number(current) || 0;
  const prev = Number(previous) || 0;
  if (mode === 'rel' && prev <= 0) return '';
  const diff = mode === 'pp' ? cur - prev : ((cur - prev) / prev) * 100;
  if (!Number.isFinite(diff)) return '';
  const absDiff = Math.abs(diff);
  let cls = 'is-flat';
  if (absDiff >= 0.05) {
    const isPositiveGood = !lowerIsBetter;
    const isGood = diff > 0 ? isPositiveGood : !isPositiveGood;
    cls = isGood ? 'is-good' : 'is-bad';
  }
  const text = mode === 'pp' ? `${formatFixed1(diff, true)}pp` : formatPercent1(diff, { clamp: false, signed: true });
  const tip =
    mode === 'pp'
      ? `较上一等长时段 ${formatFixed1(diff, true)} 个百分点（上期 ${formatPercent1(prev)}）`
      : `较上一等长时段 ${formatPercent1(diff, { clamp: false, signed: true })}`;
  return `<span class="agy-hs-delta-badge ${cls}" title="${escapeHtmlAttr(tip)}">${text}</span>`;
}

/** 解析筛选栏中的多账号展示标签（严格遵守隐私保护模式） */
function resolveAccountChipLabel(acctId, idx, knownAccounts, maskIdentity) {
  if (maskIdentity) return `账号 ${idx + 1}`;
  const matched = knownAccounts.find((a) => a.id === acctId);
  if (matched?.displayName) return matched.displayName;
  return acctId.length > 14 ? `${acctId.slice(0, 12)}…` : acctId;
}

/** 复制当前选定时间段的 Markdown 使用汇总报告 */
function copySummaryMarkdown() {
  const summaryState = appState.summaryState;
  const bounds = getActiveRangeBounds();
  const stats = aggregateGlobalStatsForRange(bounds.startMs, bounds.endMs, getSummaryFilterOpts(false));
  const maskIdentity = !!getSettings().maskAccountIdentity;
  const mdText = buildSummaryMarkdownReport(stats, bounds, {
    workspaceFilter: summaryState.workspaceFilter || '',
    accountLabel: summaryState.accountFilterId
      ? maskIdentity
        ? '已隐藏账号'
        : summaryState.accountFilterId
      : ''
  });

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
  const stats = aggregateGlobalStatsForRange(bounds.startMs, bounds.endMs, getSummaryFilterOpts(false));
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
    : aggregateGlobalStatsForRange(bounds.startMs, bounds.endMs, getSummaryFilterOpts(true));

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

  let filterBarHtml = '';
  let bodyInnerHtml = '';
  if (isSettingsTab) {
    bodyInnerHtml = renderSettingsViewHtml();
  } else {
    const knownAccounts = listKnownAccounts();
    const accountIdPool = [
      ...new Set([
        ...knownAccounts.map((a) => a.id),
        ...(stats.availableAccountIds || []),
        ...(summaryState.accountFilterId ? [summaryState.accountFilterId] : [])
      ])
    ];
    const showAccountFilter = accountIdPool.length > 1 || Boolean(summaryState.accountFilterId);
    if (showAccountFilter || summaryState.workspaceFilter) {
      const maskIdentity = !!getSettings().maskAccountIdentity;
      const acctChipsHtml = showAccountFilter
        ? `<div class="agy-hs-filter-group">
            <span class="agy-hs-filter-label">账号</span>
            <button type="button" class="agy-hs-filter-chip ${!summaryState.accountFilterId ? 'active' : ''}" data-hs-account-filter="">全部</button>
            ${accountIdPool
              .map((aid, idx) => {
                const lbl = resolveAccountChipLabel(aid, idx, knownAccounts, maskIdentity);
                return `<button type="button" class="agy-hs-filter-chip ${summaryState.accountFilterId === aid ? 'active' : ''}" data-hs-account-filter="${escapeHtmlAttr(aid)}" title="${escapeHtmlAttr(maskIdentity ? lbl : aid)}">${escapeHtmlAttr(lbl)}</button>`;
              })
              .join('')}
          </div>`
        : '';
      const wsChipHtml = summaryState.workspaceFilter
        ? `<div class="agy-hs-filter-group">
            <span class="agy-hs-filter-label">工作区</span>
            <button type="button" class="agy-hs-filter-chip active" data-hs-clear-workspace="1" title="点击清除工作区筛选">
              <span>${escapeHtmlAttr(summaryState.workspaceFilter)}</span>
              <span aria-hidden="true">×</span>
            </button>
          </div>`
        : '';
      filterBarHtml = `<div class="agy-hs-filter-bar">${acctChipsHtml}${wsChipHtml}</div>`;
    }

    const totalTokSafe = Math.max(1, stats.totalTokens);
    const inUncachedPct = (stats.uncachedInputTokens / totalTokSafe) * 100;
    const inCacheReadPct = (stats.cacheReadTokens / totalTokSafe) * 100;
    const inCacheWritePct = (stats.cacheCreationTokens / totalTokSafe) * 100;
    const outPct = (stats.outputTokens / totalTokSafe) * 100;
    const totalInputTok =
      stats.uncachedInputTokens + stats.cacheReadTokens + stats.cacheCreationTokens;
    const showHeatmap =
      summaryState.preset === '30d' || (summaryState.preset === 'custom' && bounds.spanDays >= 14);
    const prev = stats.previousPeriod;
    const hasPrevTok = Boolean(prev && prev.totalTokens > 0);
    const tokDeltaHtml = renderDeltaBadgeHtml(stats.totalTokens, prev?.totalTokens, { mode: 'rel', hasPrevData: hasPrevTok });
    const cacheDeltaHtml = renderDeltaBadgeHtml(stats.cacheHitRate, prev?.cacheHitRate, { mode: 'pp', hasPrevData: hasPrevTok && stats.totalTokens > 0 });
    const ttftDeltaHtml = renderDeltaBadgeHtml(stats.avgTtftSec, prev?.avgTtftSec, { mode: 'rel', lowerIsBetter: true, hasPrevData: Boolean(prev && prev.avgTtftSec > 0 && stats.avgTtftSec > 0) });
    const tpsDeltaHtml = renderDeltaBadgeHtml(stats.avgTps, prev?.avgTps, { mode: 'rel', lowerIsBetter: false, hasPrevData: Boolean(prev && prev.avgTps > 0 && stats.avgTps > 0) });
    const reqHeadTip =
      stats.totalFailedCalls > 0
        ? `另检测到 ${stats.totalFailedCalls} 次空输出/失败重试，已从均耗与 TTFT 中剔除`
        : '区间内产生 Token 的有效模型推理次数';

    bodyInnerHtml = `
      <div class="agy-hs-kpi-grid">
        <div class="agy-hs-kpi-card agy-hs-kpi-accent-purple">
          <div class="agy-hs-kpi-head">
            <span>时段 Token 总用量</span>
            <span title="${escapeHtmlAttr(reqHeadTip)}">${stats.totalCalls} 次请求${stats.totalFailedCalls > 0 ? ` · ${stats.totalFailedCalls} 重试` : ''}</span>
          </div>
          <div class="agy-hs-kpi-val-row">
            <div class="agy-hs-kpi-val">${formatCompactTokens(stats.totalTokens, 1)}</div>
            ${tokDeltaHtml}
          </div>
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
          <div class="agy-hs-kpi-val-row">
            <div class="agy-hs-kpi-val" style="color:#3b82f6;">${formatPercent1(stats.cacheHitRate)}</div>
            ${cacheDeltaHtml}
          </div>
          <div class="agy-hs-kpi-sub" title="Token 加权公式: 缓存读取 / (未缓存输入 + 缓存读取 + 缓存写入)">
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
          <div class="agy-hs-kpi-val-row">
            <div class="agy-hs-kpi-val">${formatLatencySec(stats.avgTtftSec)}</div>
            ${ttftDeltaHtml}
          </div>
          <div class="agy-hs-kpi-sub">
            <span>平均首 Token 响应耗时 (R-7 分位)</span>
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
            <span>${stats.tpsIsEndToEnd ? '端到端速率' : '流式速度'}</span>
          </div>
          <div class="agy-hs-kpi-val-row">
            <div class="agy-hs-kpi-val" style="color:#c02fe9;">${stats.avgTps > 0 ? formatTps1(stats.avgTps) : formatLatencySec(stats.avgReqDurSec)}</div>
            ${tpsDeltaHtml}
          </div>
          <div class="agy-hs-kpi-sub">
            <span>${stats.tpsIsEndToEnd ? '平均端到端输出速率 (含 TTFT)' : '平均流式生成速率 (TPS)'}</span>
          </div>
          <div class="agy-hs-kpi-mini-grid" style="margin-top:auto;">
            <div class="agy-hs-kpi-mini-item">单次均耗 <strong>${formatLatencySec(stats.avgReqDurSec)}</strong></div>
            <div class="agy-hs-kpi-mini-item">累计耗时 <strong>${formatDurationZh(stats.totalModelDurationSec)}</strong></div>
            <div class="agy-hs-kpi-mini-item">总输出 <strong>${formatCompactTokens(stats.outputTokens, 1)}</strong></div>
            <div class="agy-hs-kpi-mini-item">思考占比 <strong>${formatPercent1(stats.thinkingSharePercent)}</strong></div>
          </div>
        </div>
      </div>

      ${showHeatmap ? renderHeatmapPanelHtml(stats) : ''}
      ${renderTrendPanelHtml(stats, bounds)}
      ${renderModelsPanelHtml(stats)}
      ${renderInsightsPanelHtml(stats, summaryState.workspaceFilter || '')}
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
    ${filterBarHtml}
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

    const trendMetricBtn = e.target.closest?.('[data-hs-trend-metric]');
    if (trendMetricBtn) {
      const m = trendMetricBtn.getAttribute('data-hs-trend-metric');
      if ((m === 'tokens' || m === 'calls' || m === 'cache') && summaryState.trendMetric !== m) {
        summaryState.trendMetric = m;
        renderSummaryModalContent();
      }
      return;
    }

    const acctFilterBtn = e.target.closest?.('[data-hs-account-filter]');
    if (acctFilterBtn) {
      const nextAcct = acctFilterBtn.getAttribute('data-hs-account-filter') || '';
      if (summaryState.accountFilterId !== nextAcct) {
        summaryState.accountFilterId = nextAcct;
        summaryState.selectedDayKey = null;
        renderSummaryModalContent();
      }
      return;
    }

    const wsFilterBtn = e.target.closest?.('[data-hs-workspace-filter]');
    if (wsFilterBtn) {
      const targetWs = wsFilterBtn.getAttribute('data-hs-workspace-filter') || '';
      summaryState.workspaceFilter = summaryState.workspaceFilter === targetWs ? '' : targetWs;
      summaryState.selectedDayKey = null;
      renderSummaryModalContent();
      return;
    }

    const clearWsBtn = e.target.closest?.('[data-hs-clear-workspace]');
    if (clearWsBtn) {
      summaryState.workspaceFilter = '';
      summaryState.selectedDayKey = null;
      renderSummaryModalContent();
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
    const trendMetricBtn = e.target.closest?.('[data-hs-trend-metric]');
    if (trendMetricBtn) {
      const m = trendMetricBtn.getAttribute('data-hs-trend-metric');
      if ((m === 'tokens' || m === 'calls' || m === 'cache') && summaryState.trendMetric !== m) {
        summaryState.trendMetric = m;
        renderSummaryModalContent();
      }
      return;
    }

    const acctFilterBtn = e.target.closest?.('[data-hs-account-filter]');
    if (acctFilterBtn) {
      const nextAcct = acctFilterBtn.getAttribute('data-hs-account-filter') || '';
      if (summaryState.accountFilterId !== nextAcct) {
        summaryState.accountFilterId = nextAcct;
        summaryState.selectedDayKey = null;
        renderSummaryModalContent();
      }
      return;
    }

    const wsFilterBtn = e.target.closest?.('[data-hs-workspace-filter]');
    if (wsFilterBtn) {
      const targetWs = wsFilterBtn.getAttribute('data-hs-workspace-filter') || '';
      summaryState.workspaceFilter = summaryState.workspaceFilter === targetWs ? '' : targetWs;
      summaryState.selectedDayKey = null;
      renderSummaryModalContent();
      return;
    }

    const clearWsBtn = e.target.closest?.('[data-hs-clear-workspace]');
    if (clearWsBtn) {
      summaryState.workspaceFilter = '';
      summaryState.selectedDayKey = null;
      renderSummaryModalContent();
      return;
    }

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
