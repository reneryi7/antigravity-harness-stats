'use strict';

const {
  TREND_TOOLTIP_ID,
  MIN_COST_RATE_PER_MILLION,
  MAX_COST_RATE_PER_MILLION
} = require('../../core/constants');
const { appState, runtimeHooks } = require('../../core/state');
const {
  getSettings,
  updateSettings,
  resetSettings,
  sanitizeCostRate,
  calculateLocalEstimatedCost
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
  formatUsdCost,
  escapeHtmlAttr
} = require('../../core/formatters');
const { ICONS } = require('../../core/icons');
const { isValidUuid } = require('../../services/pane-resolver');
const {
  loadAccountUsageStore,
  listKnownAccounts
} = require('../../engines/account-usage');
const {
  UNATTRIBUTED_ACCOUNT_ID,
  loadGlobalIndexCache,
  aggregateGlobalStatsForRange,
  clearGlobalIndexCache
} = require('../../engines/global-usage');
const { injectStyles } = require('../styles-injector');
const { applyColorSchemeToRoot } = require('../theme-sync');
const { hidePopoverImmediate } = require('../popover');
const { TOP_BTN_ID, isNativeBridgeMissing, mountOrUpdateTopSummaryButton } = require('../top-header');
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
  renderTrendTooltipHtml,
  renderTrendPanelHtml,
  renderDrilldownPanelHtml,
  renderCostEstimateBannerHtml,
  renderModelsPanelHtml,
  renderInsightsPanelHtml,
  buildSummaryMarkdownReport
} = require('./panels');
const {
  buildExportFilename,
  buildSummaryCsvReport,
  buildSummaryJsonReport,
  triggerBrowserDownload
} = require('./exporter');
const {
  collectHealthDiagnosticsSnapshot,
  buildHealthDiagnosticSummary,
  renderHealthCardInnerHtml
} = require('./health-diagnostics');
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

function copyTextWithFeedback(text, onDone) {
  const finish = () => {
    try {
      onDone?.();
    } catch {}
  };
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    navigator.clipboard
      .writeText(text)
      .then(finish)
      .catch(() => {
        fallbackCopyText(text);
        finish();
      });
  } else {
    fallbackCopyText(text);
    finish();
  }
}

/** 构造汇总聚合过滤选项（联动多账号筛选、生效时间窗、严格归因隔离、工作区下钻与上期环比） */
function getSummaryFilterOpts(includePreviousPeriod = false) {
  const summaryState = appState.summaryState;
  const store = loadAccountUsageStore();
  const accountFilterId = summaryState.accountFilterId || '';
  const acctRec =
    accountFilterId && accountFilterId !== UNATTRIBUTED_ACCOUNT_ID
      ? store?.accounts?.[accountFilterId]
      : null;
  const accountActiveSinceMs = Number(acctRec?.activeSinceAt || acctRec?.firstSeenAt || 0) || 0;
  return {
    accountFilterId,
    accountActiveSinceMs,
    strictAccountAttribution: Boolean(
      accountFilterId && accountFilterId !== UNATTRIBUTED_ACCOUNT_ID
    ),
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

/** 解析某 YYYY-MM-DD 日期在当前统计区间内的裁剪起止毫秒边界 */
function resolveDayDrillBounds(dayKey, bounds, rawStartAttr = 0, rawEndAttr = 0) {
  const sAttr = Number(rawStartAttr);
  const eAttr = Number(rawEndAttr);
  if (Number.isFinite(sAttr) && Number.isFinite(eAttr) && sAttr > 0 && eAttr >= sAttr) {
    return { startMs: sAttr, endMs: eAttr };
  }
  const m = String(dayKey || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    const startDate = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0);
    const endDate = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1, 0, 0, 0, 0);
    const startMs = Math.max(bounds.startMs, startDate.getTime());
    const endMs = Math.max(startMs, Math.min(bounds.endMs, endDate.getTime()));
    return { startMs, endMs };
  }
  return { startMs: bounds.startMs, endMs: bounds.endMs };
}

/** 切换或取消趋势柱/热力图日期下钻（再次点击同柱/同日自动取消） */
function toggleDrilldown(nextDrill) {
  const summaryState = appState.summaryState;
  if (!nextDrill || !nextDrill.kind || !nextDrill.key) {
    summaryState.drilldown = null;
    return null;
  }
  const cur = summaryState.drilldown;
  if (cur && cur.kind === nextDrill.kind && cur.key === nextDrill.key) {
    summaryState.drilldown = null;
    return null;
  }
  summaryState.drilldown = {
    kind: nextDrill.kind,
    key: String(nextDrill.key),
    label: String(nextDrill.label || nextDrill.key),
    startMs: Number(nextDrill.startMs) || 0,
    endMs: Number(nextDrill.endMs) || 0,
    source: nextDrill.source || 'trend'
  };
  if (nextDrill.kind === 'day') {
    summaryState.selectedDayKey = String(nextDrill.key);
  }
  return summaryState.drilldown;
}

/**
 * 安全路由/URL 导航跳转至指定会话并关闭汇总弹窗
 * 严格校验 UUID 杜绝开放重定向与非法路径注入；优先复用同源 SPA 路由（侧边栏链接或 history.pushState + popstate）
 */
function navigateToConversation(cascadeId) {
  if (!isValidUuid(cascadeId)) {
    return { ok: false, reason: 'invalid_conversation_id' };
  }
  const cid = cascadeId.trim();

  // 1. 若宿主页面侧边栏已存在该会话的原生同源 <a> 链接，优先点击以无缝触发宿主路由
  if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
    try {
      const links = document.querySelectorAll(`a[href*="/c/${cid}"]`);
      for (let i = 0; i < links.length; i++) {
        const link = links[i];
        if (!link || link.closest?.(`#${SUMMARY_BACKDROP_ID}`)) continue;
        const href = String(link.getAttribute?.('href') || '').trim();
        if (!href || href.startsWith('//')) continue;
        if (typeof location !== 'undefined') {
          try {
            const baseUrl = new URL(location.href);
            const parsed = new URL(href, baseUrl.origin);
            if (parsed.origin !== baseUrl.origin) continue;
            if (parsed.pathname !== `/c/${cid}`) continue;
          } catch {
            continue;
          }
        } else if (href !== `/c/${cid}`) {
          continue;
        }
        if (typeof link.click === 'function') {
          closeSummaryModal();
          link.click();
          return { ok: true, targetUrl: `/c/${cid}`, method: 'dom-link' };
        }
      }
    } catch {}
  }

  // 2. 根据当前 URL 模式构造安全的同源相对路径（默认 /c/<uuid>，若当前为 query 参数路由则保留路径更新参数）
  let targetUrl = `/c/${cid}`;
  if (typeof location !== 'undefined') {
    try {
      const pathname = String(location.pathname || '/');
      const search = String(location.search || '');
      if (!/\/c\/[0-9a-f-]{36}/i.test(pathname) && search) {
        const params = new URLSearchParams(search);
        if (params.has('cascadeId') || params.has('conversationId')) {
          const key = params.has('cascadeId') ? 'cascadeId' : 'conversationId';
          params.set(key, cid);
          targetUrl = `${pathname}?${params.toString()}`;
        }
      }
    } catch {}
  }

  // 3. 优先通过 history.pushState + popstate 事件无刷新切换 SPA 路由
  if (typeof window !== 'undefined' && typeof window.history?.pushState === 'function') {
    try {
      closeSummaryModal();
      window.history.pushState(null, '', targetUrl);
      if (typeof window.dispatchEvent === 'function') {
        const popEvt =
          typeof PopStateEvent === 'function'
            ? new PopStateEvent('popstate', { state: null })
            : { type: 'popstate', state: null };
        window.dispatchEvent(popEvt);
      }
      return { ok: true, targetUrl, method: 'pushState' };
    } catch {}
  }

  // 4. 兜底同源相对跳转
  if (typeof location !== 'undefined') {
    try {
      if (typeof location.assign === 'function') {
        closeSummaryModal();
        location.assign(targetUrl);
        return { ok: true, targetUrl, method: 'location-assign' };
      }
      if (typeof location.setHref === 'function') {
        closeSummaryModal();
        location.setHref(targetUrl);
        return { ok: true, targetUrl, method: 'location-href' };
      }
    } catch {}
  }

  return { ok: false, reason: 'navigation_unavailable', targetUrl };
}

/** 高消耗会话榜/下钻列表：一键复制会话 ID 与标题（含就地按钮状态反馈） */
function copyConversationInfo(convId, convTitle, btnEl = null) {
  const id = String(convId || '').trim();
  if (!id) return false;
  const title = String(convTitle || '').trim();
  const payload = title ? `${title} (${id})` : id;
  const summaryState = appState.summaryState;

  copyTextWithFeedback(payload, () => {
    summaryState.rowCopyConvId = id;
    if (summaryState.rowCopyTimer) {
      clearTimeout(summaryState.rowCopyTimer);
      summaryState.rowCopyTimer = null;
    }

    const modal = document.getElementById(SUMMARY_MODAL_ID);
    const updateButtons = (activeId) => {
      const targets = modal
        ? Array.from(modal.querySelectorAll('[data-hs-copy-conv-id]'))
        : [];
      if (btnEl && !targets.includes(btnEl)) targets.push(btnEl);
      for (let i = 0; i < targets.length; i++) {
        const b = targets[i];
        const bId = b.getAttribute?.('data-hs-copy-conv-id') || '';
        const bTitle = b.getAttribute?.('data-hs-copy-conv-title') || bId;
        const isHit = Boolean(activeId && bId === activeId);
        b.classList?.toggle('is-copied', isHit);
        b.setAttribute?.('aria-label', isHit ? `已复制 ${bTitle}` : `复制会话 ID 与标题: ${bTitle}`);
        b.setAttribute?.('title', isHit ? '已复制会话 ID 与标题' : '复制会话 ID 与标题');
        b.innerHTML = isHit ? ICONS.check : ICONS.copy;
      }
    };

    updateButtons(id);
    summaryState.rowCopyTimer = setTimeout(() => {
      summaryState.rowCopyTimer = null;
      summaryState.rowCopyConvId = '';
      if (appState.isDisposed) return;
      updateButtons('');
    }, 1600);
  });
  return true;
}

/** 确保趋势柱自定义悬浮 Tooltip 节点存在（挂载于 backdrop 层，避免被弹窗滚动区裁剪） */
function ensureTrendTooltipElement() {
  let tip = document.getElementById(TREND_TOOLTIP_ID);
  if (tip) return tip;
  const backdrop = document.getElementById(SUMMARY_BACKDROP_ID);
  if (!backdrop) return null;

  tip = document.createElement('div');
  tip.id = TREND_TOOLTIP_ID;
  tip.className = 'agy-hs-trend-tooltip';
  tip.setAttribute('role', 'tooltip');
  tip.setAttribute('hidden', '');
  tip.style.display = 'none';
  applyColorSchemeToRoot(tip);

  tip.addEventListener('mouseover', () => {
    if (appState.summaryState.trendTooltipTimer) {
      clearTimeout(appState.summaryState.trendTooltipTimer);
      appState.summaryState.trendTooltipTimer = null;
    }
  });
  tip.addEventListener('mouseleave', () => {
    scheduleHideTrendTooltip(90);
  });

  backdrop.appendChild(tip);
  return tip;
}

function hideTrendTooltipImmediate() {
  const summaryState = appState.summaryState;
  if (summaryState.trendTooltipTimer) {
    clearTimeout(summaryState.trendTooltipTimer);
    summaryState.trendTooltipTimer = null;
  }
  const prevAnchor = summaryState.trendTooltipAnchorEl;
  if (prevAnchor && prevAnchor.getAttribute?.('aria-describedby') === TREND_TOOLTIP_ID) {
    prevAnchor.removeAttribute?.('aria-describedby');
  }
  summaryState.trendTooltipAnchorEl = null;
  summaryState.trendTooltipOpen = false;

  const tip = document.getElementById(TREND_TOOLTIP_ID);
  if (tip) {
    tip.classList.remove('is-visible');
    tip.style.display = 'none';
    tip.setAttribute('hidden', '');
  }
}

function scheduleHideTrendTooltip(delayMs = 110) {
  const summaryState = appState.summaryState;
  if (summaryState.trendTooltipTimer) {
    clearTimeout(summaryState.trendTooltipTimer);
    summaryState.trendTooltipTimer = null;
  }
  summaryState.trendTooltipTimer = setTimeout(() => {
    summaryState.trendTooltipTimer = null;
    if (!appState.isDisposed) {
      hideTrendTooltipImmediate();
    }
  }, delayMs);
}

/** 展示并自适应定位趋势柱状图悬浮/聚焦明细 Tooltip（支持上下自动翻转与左右视口防溢出） */
function showTrendTooltipForBar(barEl, options = {}) {
  if (!barEl) return false;
  const summaryState = appState.summaryState;
  if (summaryState.trendTooltipTimer) {
    clearTimeout(summaryState.trendTooltipTimer);
    summaryState.trendTooltipTimer = null;
  }

  const tip = ensureTrendTooltipElement();
  if (!tip) return false;

  if (
    !options.force &&
    summaryState.trendTooltipOpen &&
    summaryState.trendTooltipAnchorEl === barEl &&
    !tip.hasAttribute?.('hidden') &&
    tip.style.display === 'block'
  ) {
    return true;
  }

  const idx = Number(barEl.getAttribute?.('data-hs-trend-idx'));
  const cachedBuckets = Array.isArray(summaryState.trendBucketsCache)
    ? summaryState.trendBucketsCache
    : [];
  const bucket =
    Number.isInteger(idx) && idx >= 0 && idx < cachedBuckets.length
      ? cachedBuckets[idx]
      : {
          label: barEl.getAttribute?.('data-hs-drill-label') || '',
          fullLabel: barEl.getAttribute?.('data-hs-drill-label') || '',
          dayKey: barEl.getAttribute?.('data-hs-drill-key') || '',
          totalTokens: 0,
          uncachedInputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          thinkingOutputTokens: 0,
          calls: 0,
          sessionsCount: 0,
          cacheHitRate: 0
        };

  const drillKind = barEl.getAttribute?.('data-hs-drill-kind') || (summaryState.trendUseHourly ? 'hour' : 'day');
  const drillKey = barEl.getAttribute?.('data-hs-drill-key') || '';
  const isDrilled = Boolean(
    summaryState.drilldown &&
      summaryState.drilldown.kind === drillKind &&
      summaryState.drilldown.key === drillKey
  );
  const s = getSettings();

  tip.innerHTML = renderTrendTooltipHtml(bucket, {
    useHourly: drillKind === 'hour',
    isDrilled,
    enableCostEstimate: !!s.enableCostEstimate,
    costRates: s.costRates
  });
  applyColorSchemeToRoot(tip);
  tip.removeAttribute('hidden');
  tip.style.display = 'block';
  tip.classList.add('is-visible');

  // 自适应定位：优先柱子上方，顶部空间不足时自动翻至下方，水平居中并严格钳位至视口边界内
  const anchorRect = barEl.getBoundingClientRect?.() || {
    left: 200,
    top: 240,
    right: 224,
    bottom: 332,
    width: 24,
    height: 92
  };
  const tipRect = tip.getBoundingClientRect?.() || { width: 256, height: 158 };
  const tipW = tipRect.width > 0 ? tipRect.width : 256;
  const tipH = tipRect.height > 0 ? tipRect.height : 158;
  const vw = (typeof window !== 'undefined' && window.innerWidth) || 1280;
  const vh = (typeof window !== 'undefined' && window.innerHeight) || 800;

  let placement = 'top';
  let top = anchorRect.top - tipH - 10;
  if (top < 12) {
    placement = 'bottom';
    top = anchorRect.bottom + 10;
  }
  top = Math.max(8, Math.min(vh - tipH - 8, top));

  const anchorCenterX = anchorRect.left + anchorRect.width / 2;
  let left = anchorCenterX - tipW / 2;
  left = Math.max(10, Math.min(vw - tipW - 10, left));
  const arrowX = Math.max(14, Math.min(tipW - 14, anchorCenterX - left));

  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
  tip.setAttribute('data-placement', placement);
  if (typeof tip.style.setProperty === 'function') {
    tip.style.setProperty('--agy-hs-tip-arrow-x', `${Math.round(arrowX)}px`);
  }

  const prevAnchor = summaryState.trendTooltipAnchorEl;
  if (prevAnchor && prevAnchor !== barEl && prevAnchor.getAttribute?.('aria-describedby') === TREND_TOOLTIP_ID) {
    prevAnchor.removeAttribute?.('aria-describedby');
  }
  barEl.setAttribute?.('aria-describedby', TREND_TOOLTIP_ID);
  summaryState.trendTooltipAnchorEl = barEl;
  summaryState.trendTooltipOpen = true;
  return true;
}

/** 一键导出当前筛选条件下的 CSV 或 JSON 报表（遵守隐私脱敏与本地单价设置） */
function exportSummaryData(format = 'csv') {
  const summaryState = appState.summaryState;
  const bounds = getActiveRangeBounds();
  const stats = aggregateGlobalStatsForRange(bounds.startMs, bounds.endMs, getSummaryFilterOpts(false));
  const drilldown = summaryState.drilldown || null;
  const drilldownStats = drilldown
    ? aggregateGlobalStatsForRange(drilldown.startMs, drilldown.endMs, getSummaryFilterOpts(false))
    : null;
  const s = getSettings();
  const knownAccounts = listKnownAccounts();
  const useHourly = summaryState.preset === '24h' || bounds.spanDays <= 2;

  const exportOpts = {
    preset: summaryState.preset,
    accountFilterId: summaryState.accountFilterId || '',
    workspaceFilter: summaryState.workspaceFilter || '',
    maskAccountIdentity: !!s.maskAccountIdentity,
    knownAccounts,
    enableCostEstimate: !!s.enableCostEstimate,
    costRates: s.costRates,
    useHourly,
    drilldown,
    drilldownStats
  };

  const isJson = format === 'json';
  const content = isJson
    ? buildSummaryJsonReport(stats, bounds, exportOpts)
    : buildSummaryCsvReport(stats, bounds, exportOpts);
  const filename = buildExportFilename(summaryState.preset, isJson ? 'json' : 'csv');
  const mimeType = isJson ? 'application/json;charset=utf-8' : 'text/csv;charset=utf-8';
  const downloaded = triggerBrowserDownload(content, filename, mimeType);

  const actionName = isJson ? 'export-json' : 'export-csv';
  const timerKey = isJson ? 'json' : 'csv';
  const btn = document.querySelector(`#${SUMMARY_MODAL_ID} [data-hs-action="${actionName}"]`);
  if (btn && downloaded) {
    const labelText = isJson ? 'JSON' : 'CSV';
    btn.innerHTML = `${ICONS.check}<span>已导出</span>`;
    if (!summaryState.exportFeedbackTimers || typeof summaryState.exportFeedbackTimers !== 'object') {
      summaryState.exportFeedbackTimers = { csv: null, json: null };
    }
    if (summaryState.exportFeedbackTimers[timerKey]) {
      clearTimeout(summaryState.exportFeedbackTimers[timerKey]);
      summaryState.exportFeedbackTimers[timerKey] = null;
    }
    summaryState.exportFeedbackTimers[timerKey] = setTimeout(() => {
      summaryState.exportFeedbackTimers[timerKey] = null;
      if (appState.isDisposed) return;
      const btnNow = document.querySelector(`#${SUMMARY_MODAL_ID} [data-hs-action="${actionName}"]`);
      if (btnNow) btnNow.innerHTML = `${ICONS.download}<span>${labelText}</span>`;
    }, 1600);
  }

  return { ok: downloaded, filename, content };
}

/** 复制当前选定时间段的 Markdown 使用汇总报告 */
function copySummaryMarkdown() {
  const summaryState = appState.summaryState;
  const bounds = getActiveRangeBounds();
  const stats = aggregateGlobalStatsForRange(bounds.startMs, bounds.endMs, getSummaryFilterOpts(false));
  const s = getSettings();
  const maskIdentity = !!s.maskAccountIdentity;
  const mdText = buildSummaryMarkdownReport(stats, bounds, {
    workspaceFilter: summaryState.workspaceFilter || '',
    drilldownLabel: summaryState.drilldown?.label || '',
    enableCostEstimate: !!s.enableCostEstimate,
    costRates: s.costRates,
    accountLabel:
      summaryState.accountFilterId === UNATTRIBUTED_ACCOUNT_ID
        ? '未归因历史会话'
        : summaryState.accountFilterId
          ? maskIdentity
            ? '已隐藏账号'
            : summaryState.accountFilterId
          : ''
  });

  copyTextWithFeedback(mdText, () => {
    summaryState.copySuccess = true;
    if (summaryState.copyTimer) clearTimeout(summaryState.copyTimer);
    const copyBtn = document.querySelector(`#${SUMMARY_MODAL_ID} [data-hs-action="copy"]`);
    if (copyBtn) {
      copyBtn.innerHTML = `${ICONS.check}<span>已复制</span>`;
    }
    summaryState.copyTimer = setTimeout(() => {
      summaryState.copyTimer = null;
      summaryState.copySuccess = false;
      if (appState.isDisposed) return;
      const btnNow = document.querySelector(`#${SUMMARY_MODAL_ID} [data-hs-action="copy"]`);
      if (btnNow) btnNow.innerHTML = `${ICONS.copy}<span>复制报告</span>`;
    }, 1800);
  });
}

/** 复制扩展运行健康自检摘要（遵守隐私脱敏设置，就地更新按钮反馈不重建设置页） */
function copyHealthDiagnosticsSummary() {
  const summaryState = appState.summaryState;
  const s = getSettings();
  const snap = collectHealthDiagnosticsSnapshot();
  const text = buildHealthDiagnosticSummary(snap, {
    maskAccountIdentity: !!s.maskAccountIdentity
  });

  copyTextWithFeedback(text, () => {
    summaryState.healthCopySuccess = true;
    if (summaryState.healthCopyTimer) {
      clearTimeout(summaryState.healthCopyTimer);
      summaryState.healthCopyTimer = null;
    }
    const copyBtn = document.querySelector(`#${SUMMARY_MODAL_ID} [data-hs-action="copy-health"]`);
    if (copyBtn) {
      copyBtn.innerHTML = `${ICONS.check}<span>已复制摘要</span>`;
    }
    summaryState.healthCopyTimer = setTimeout(() => {
      summaryState.healthCopyTimer = null;
      summaryState.healthCopySuccess = false;
      if (appState.isDisposed) return;
      const btnNow = document.querySelector(`#${SUMMARY_MODAL_ID} [data-hs-action="copy-health"]`);
      if (btnNow) btnNow.innerHTML = `${ICONS.copy}<span>复制诊断摘要</span>`;
    }, 1800);
  });

  return text;
}

/** 就地刷新设置页「运行健康自检卡片」（保留当前键盘焦点） */
function updateHealthCardInPlace() {
  const modal = document.getElementById(SUMMARY_MODAL_ID);
  if (!modal || appState.summaryState.activeTab !== 'settings') return false;
  const card = modal.querySelector('[data-hs-health-card]');
  if (!card) return false;

  const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
  const activeAction =
    activeEl && card.contains(activeEl) ? activeEl.getAttribute?.('data-hs-action') || '' : '';

  const s = getSettings();
  const snap = collectHealthDiagnosticsSnapshot();
  card.innerHTML = renderHealthCardInnerHtml(snap, {
    copySuccess: appState.summaryState.healthCopySuccess,
    maskAccountIdentity: s.maskAccountIdentity
  });

  if (activeAction) {
    const nextBtn = card.querySelector(`[data-hs-action="${activeAction}"]`);
    if (nextBtn) focusElementSafely(nextBtn);
  }
  return true;
}

/** 就地更新热力图底部单日详情检视条（优先 O(1) 命中已聚合缓存，零闪烁零重复聚合） */
function updateHeatmapInspectorInPlace(dayKey) {
  const modal = document.getElementById(SUMMARY_MODAL_ID);
  if (!modal) return;
  modal.querySelectorAll('[data-hs-day-key]').forEach((el) => {
    el.classList.toggle('selected', el.getAttribute('data-hs-day-key') === dayKey);
  });

  const inspector = document.getElementById('agy-hs-hm-inspector');
  if (!inspector) return;

  const summaryState = appState.summaryState;
  let dayObj = Array.isArray(summaryState.lastDailySeries)
    ? summaryState.lastDailySeries.find((d) => d.dayKey === dayKey)
    : null;
  if (!dayObj) {
    const bounds = getActiveRangeBounds();
    const stats = aggregateGlobalStatsForRange(bounds.startMs, bounds.endMs, getSummaryFilterOpts(false));
    summaryState.lastDailySeries = stats.dailySeries || null;
    dayObj = (stats.dailySeries || []).find((d) => d.dayKey === dayKey);
  }
  const s = getSettings();
  inspector.innerHTML = renderHeatmapInspectorInnerHtml(dayObj, {
    drilldown: summaryState.drilldown,
    enableCostEstimate: !!s.enableCostEstimate,
    costRates: s.costRates
  });
}

/** 收集模态窗内当前可键盘聚焦的交互元素（兼容原生 DOM 与轻量 mock-dom） */
function getModalFocusableElements(modal) {
  if (!modal) return [];
  const candidates = modal.querySelectorAll('button, a, input, select, textarea, [tabindex]');
  const result = [];
  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i];
    if (!el || el.disabled || el.getAttribute?.('disabled') !== null) continue;
    if (el.getAttribute?.('aria-hidden') === 'true') continue;
    if (el.tagName === 'A' && !el.hasAttribute?.('href')) continue;
    const ti = el.getAttribute?.('tabindex');
    if (ti !== null && ti !== undefined && Number(ti) < 0) continue;

    let hidden = false;
    let cur = el;
    while (cur && cur !== modal) {
      if (
        cur.hidden === true ||
        cur.style?.display === 'none' ||
        cur.style?.visibility === 'hidden' ||
        cur.hasAttribute?.('hidden')
      ) {
        hidden = true;
        break;
      }
      if (typeof getComputedStyle === 'function') {
        try {
          const cs = getComputedStyle(cur);
          if (cs?.display === 'none' || cs?.visibility === 'hidden') {
            hidden = true;
            break;
          }
        } catch {}
      }
      cur = cur.parentElement;
    }
    if (!hidden) result.push(el);
  }
  return result;
}

function focusElementSafely(el) {
  if (!el || typeof el.focus !== 'function') return;
  try {
    el.focus({ preventScroll: true });
  } catch {
    try {
      el.focus();
    } catch {}
  }
}

/** 设置页就地局部更新 DOM（切换开关、默认周期、阈值、费用估算单价或清空缓存时不重建 modal.innerHTML，完整保留键盘焦点） */
function syncSettingsViewInPlace() {
  const modal = document.getElementById(SUMMARY_MODAL_ID);
  if (!modal || appState.summaryState.activeTab !== 'settings') return false;
  const wrap = modal.querySelector('.agy-hs-settings-wrap');
  if (!wrap) return false;

  const s = getSettings();
  const switches = wrap.querySelectorAll('[data-hs-setting-toggle]');
  for (let i = 0; i < switches.length; i++) {
    const btn = switches[i];
    const key = btn.getAttribute('data-hs-setting-toggle');
    if (!key) continue;
    const checked = !!s[key];
    btn.classList.toggle('on', checked);
    btn.setAttribute('aria-checked', checked ? 'true' : 'false');
  }

  const presetBtns = wrap.querySelectorAll('[data-hs-setting-preset]');
  for (let i = 0; i < presetBtns.length; i++) {
    const btn = presetBtns[i];
    const isActive = btn.getAttribute('data-hs-setting-preset') === s.defaultSummaryPreset;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  }

  const warnBtns = wrap.querySelectorAll('[data-hs-setting-warn]');
  for (let i = 0; i < warnBtns.length; i++) {
    const btn = warnBtns[i];
    const isActive = Number(btn.getAttribute('data-hs-setting-warn')) === Number(s.quotaWarnThreshold);
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  }

  // 纯本地费用估算表单显隐与单价输入就地同步（跳过当前正聚焦的输入框，绝不打断键入与焦点）
  const costForm = wrap.querySelector('[data-hs-cost-form]');
  if (costForm) {
    costForm.hidden = !s.enableCostEstimate;
    if (s.enableCostEstimate) costForm.removeAttribute('hidden');
    else costForm.setAttribute('hidden', '');
  }
  const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
  const rateInputs = wrap.querySelectorAll('[data-hs-cost-rate]');
  for (let i = 0; i < rateInputs.length; i++) {
    const input = rateInputs[i];
    if (input === activeEl) continue;
    const rateKey = input.getAttribute('data-hs-cost-rate');
    if (!rateKey || !s.costRates || s.costRates[rateKey] === undefined) continue;
    const nextVal = String(s.costRates[rateKey]);
    if (input.value !== nextVal) {
      input.value = nextVal;
    }
  }

  const indexedEl = wrap.querySelector('[data-hs-indexed-count]');
  if (indexedEl) {
    indexedEl.textContent = String(Object.keys(loadGlobalIndexCache().convs || {}).length);
  }

  // 若健康卡片当前无内部焦点且非单价键入态，顺带就地刷新（保持隐私开关与缓存计数实时一致）
  const healthCard = wrap.querySelector('[data-hs-health-card]');
  const isEditingCostRate = Boolean(activeEl?.hasAttribute?.('data-hs-cost-rate'));
  if (healthCard && !isEditingCostRate && (!activeEl || !healthCard.contains(activeEl))) {
    updateHealthCardInPlace();
  }

  return true;
}

/** 渲染汇总与设置模态窗内容 */
function renderSummaryModalContent(options = {}) {
  const modal = document.getElementById(SUMMARY_MODAL_ID);
  if (!modal) return;
  const summaryState = appState.summaryState;
  const isSettingsTab = summaryState.activeTab === 'settings';

  if (isSettingsTab && !options?.forceFullRebuild && syncSettingsViewInPlace()) {
    return;
  }

  hideTrendTooltipImmediate();

  const s = getSettings();
  const bounds = getActiveRangeBounds();
  const stats = isSettingsTab
    ? null
    : aggregateGlobalStatsForRange(bounds.startMs, bounds.endMs, getSummaryFilterOpts(true));
  summaryState.lastDailySeries = stats ? stats.dailySeries || null : null;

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
        ...(summaryState.accountFilterId && summaryState.accountFilterId !== UNATTRIBUTED_ACCOUNT_ID
          ? [summaryState.accountFilterId]
          : [])
      ])
    ];
    const hasUnattributed =
      (stats.unattributedConvCount || 0) > 0 ||
      summaryState.accountFilterId === UNATTRIBUTED_ACCOUNT_ID;
    const showAccountFilter =
      accountIdPool.length > 1 ||
      (accountIdPool.length === 1 && hasUnattributed) ||
      Boolean(summaryState.accountFilterId);
    const activeDrilldown = summaryState.drilldown || null;
    if (showAccountFilter || summaryState.workspaceFilter || activeDrilldown) {
      const maskIdentity = !!s.maskAccountIdentity;
      const unattributedChipHtml = hasUnattributed
        ? `<button type="button" class="agy-hs-filter-chip ${summaryState.accountFilterId === UNATTRIBUTED_ACCOUNT_ID ? 'active' : ''}" data-hs-account-filter="${UNATTRIBUTED_ACCOUNT_ID}" title="尚未归属到具体账号的历史或后台会话（独立分组，不污染各账号统计）">未归因 (${stats.unattributedConvCount || 0})</button>`
        : '';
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
            ${unattributedChipHtml}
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
      const drillChipHtml = activeDrilldown
        ? `<div class="agy-hs-filter-group">
            <span class="agy-hs-filter-label">下钻</span>
            <button type="button" class="agy-hs-filter-chip active agy-hs-filter-chip-drill" data-hs-clear-drilldown="1" title="点击一键清除当前时间下钻">
              <span>${escapeHtmlAttr(activeDrilldown.label)}</span>
              <span aria-hidden="true">×</span>
            </button>
          </div>`
        : '';
      filterBarHtml = `<div class="agy-hs-filter-bar">${acctChipsHtml}${wsChipHtml}${drillChipHtml}</div>`;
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

    const enableCostEstimate = !!s.enableCostEstimate;
    const costOpts = {
      enableCostEstimate,
      costRates: s.costRates,
      drilldown: activeDrilldown,
      copiedConvId: summaryState.rowCopyConvId || ''
    };
    let kpiCostSubHtml = '';
    let costBannerHtml = '';
    if (enableCostEstimate) {
      const curCost = calculateLocalEstimatedCost(stats, s.costRates);
      const prevCost = prev ? calculateLocalEstimatedCost(prev, s.costRates) : null;
      const costDeltaHtml = renderDeltaBadgeHtml(curCost.totalUsd, prevCost?.totalUsd, {
        mode: 'rel',
        lowerIsBetter: true,
        hasPrevData: Boolean(prevCost && prevCost.totalUsd > 0)
      });
      kpiCostSubHtml = `<span class="agy-hs-cost-inline" title="按本地自定义单价估算，仅供参考">估算 ${formatUsdCost(curCost.totalUsd)}</span>`;
      costBannerHtml = renderCostEstimateBannerHtml(stats, s, costDeltaHtml);
    }

    const drillStats = activeDrilldown
      ? aggregateGlobalStatsForRange(
          activeDrilldown.startMs,
          activeDrilldown.endMs,
          getSummaryFilterOpts(false)
        )
      : null;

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
            ${kpiCostSubHtml}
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

      ${costBannerHtml}
      ${showHeatmap ? renderHeatmapPanelHtml(stats, costOpts) : ''}
      ${renderTrendPanelHtml(stats, bounds, costOpts)}
      ${activeDrilldown && drillStats ? renderDrilldownPanelHtml(drillStats, activeDrilldown, costOpts) : ''}
      ${renderModelsPanelHtml(stats, costOpts)}
      ${renderInsightsPanelHtml(stats, summaryState.workspaceFilter || '', costOpts)}
    `;
  }

  const prevScrollTop = document.getElementById('agy-hs-m-body')?.scrollTop || 0;
  const subTitleHtml = isSettingsTab
    ? '自定义功能组件显隐、实时配额预警、本地费用估算与运行健康自检 · 修改实时保存生效'
    : `${escapeHtmlAttr(bounds.presetLabel)} · ${escapeHtmlAttr(formatRangeTimeCompact(bounds.startMs))} ~ ${escapeHtmlAttr(formatRangeTimeCompact(bounds.endMs))} · ${stats.activeSessionsCount} 个活跃会话 / ${stats.totalCalls} 次请求`;

  // 渐进式流式更新快路径：看板壳子已就绪时仅原地刷新副标题、筛选条与滚动主体，绝不摧毁头部按钮与焦点
  if (!isSettingsTab && options?.progressive && !options?.forceFullRebuild) {
    const existingBody = modal.querySelector('#agy-hs-m-body');
    const existingSub = modal.querySelector('.agy-hs-m-sub');
    const existingFilterSlot = modal.querySelector('#agy-hs-m-filter-slot');
    if (existingBody && existingSub && existingFilterSlot) {
      existingSub.textContent = `${bounds.presetLabel} · ${formatRangeTimeCompact(bounds.startMs)} ~ ${formatRangeTimeCompact(bounds.endMs)} · ${stats.activeSessionsCount} 个活跃会话 / ${stats.totalCalls} 次请求`;
      if (existingFilterSlot.innerHTML !== filterBarHtml) {
        existingFilterSlot.innerHTML = filterBarHtml;
      }
      existingBody.innerHTML = bodyInnerHtml;
      if (prevScrollTop > 0) {
        existingBody.scrollTop = prevScrollTop;
      }
      updateSummarySyncBadgeOnly();
      const refreshIcon = modal.querySelector('[data-hs-action="refresh"] svg');
      if (refreshIcon) {
        refreshIcon.classList.toggle('agy-hs-spin', !!summaryState.syncing);
      }
      return;
    }
  }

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
        <button type="button" class="agy-hs-m-icon-btn icon-only agy-hs-m-close-btn" data-hs-action="close" aria-label="关闭汇总弹窗" title="关闭 (Esc)">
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
                <button type="button" class="agy-hs-m-icon-btn" data-hs-action="export-csv" title="导出当前筛选统计为 CSV（UTF-8 BOM 兼容 Excel，已做防公式注入保护）">
                  ${ICONS.download}<span>CSV</span>
                </button>
                <button type="button" class="agy-hs-m-icon-btn" data-hs-action="export-json" title="导出当前筛选完整汇总、趋势与会话明细 JSON">
                  ${ICONS.download}<span>JSON</span>
                </button>
                <button type="button" class="agy-hs-m-icon-btn" data-hs-action="copy" title="复制当前区间 Markdown 用量报告">
                  ${summaryState.copySuccess ? ICONS.check : ICONS.copy}<span>${summaryState.copySuccess ? '已复制' : '复制报告'}</span>
                </button>
                <button type="button" class="agy-hs-m-icon-btn icon-only" data-hs-action="refresh" aria-label="强制重新扫描并刷新统计" title="强制重新扫描并刷新统计">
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
    <div id="agy-hs-m-filter-slot">${filterBarHtml}</div>
    <div class="agy-hs-m-body" id="agy-hs-m-body">${bodyInnerHtml}</div>
  `;

  const newBodyEl = document.getElementById('agy-hs-m-body');
  if (newBodyEl) {
    if (prevScrollTop > 0) {
      newBodyEl.scrollTop = prevScrollTop;
    }
    newBodyEl.addEventListener('scroll', () => {
      if (summaryState.trendTooltipOpen) {
        hideTrendTooltipImmediate();
      }
    }, { passive: true });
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
  summaryState.drilldown = null;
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

  // 每次全新打开面板时记录触发元素（用于关闭时还原焦点）并对齐用户设置的默认统计周期（默认 24h）
  if (!summaryState.open) {
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    summaryState.lastTriggerEl =
      activeEl && activeEl !== document.body && activeEl !== document.documentElement
        ? activeEl
        : document.getElementById(TOP_BTN_ID) || null;
    if (initialTab !== 'settings') {
      summaryState.preset = getSettings().defaultSummaryPreset || '24h';
      summaryState.drilldown = null;
    }
  }
  summaryState.activeTab = initialTab === 'settings' ? 'settings' : 'dashboard';

  const backdrop = ensureSummaryModal();
  const modal = document.getElementById(SUMMARY_MODAL_ID);
  const tip = ensureTrendTooltipElement();
  applyColorSchemeToRoot(backdrop);
  applyColorSchemeToRoot(modal);
  if (tip) applyColorSchemeToRoot(tip);

  summaryState.open = true;
  mountOrUpdateTopSummaryButton();
  renderSummaryModalContent({ forceFullRebuild: true });

  backdrop.style.display = 'flex';
  backdrop.offsetHeight;
  if (summaryState.openRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(summaryState.openRaf);
    summaryState.openRaf = null;
  }
  summaryState.openRaf = requestAnimationFrame(() => {
    summaryState.openRaf = null;
    if (summaryState.open && !appState.isDisposed) {
      backdrop.classList.add('agy-hs-modal-open');
    }
  });

  // 打开模态窗后立即将键盘焦点移入对话框内部首个可聚焦控件（兜底聚焦模态容器）
  if (modal) {
    const focusables = getModalFocusableElements(modal);
    focusElementSafely(focusables[0] || modal);
  }

  if (summaryState.activeTab === 'dashboard') {
    triggerSummarySync(false);
  }
}

function closeSummaryModal() {
  const summaryState = appState.summaryState;
  const wasOpen = !!summaryState.open;
  summaryState.open = false;
  hideTrendTooltipImmediate();
  mountOrUpdateTopSummaryButton();

  if (summaryState.openRaf && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(summaryState.openRaf);
    summaryState.openRaf = null;
  }

  const backdrop = document.getElementById(SUMMARY_BACKDROP_ID);
  if (backdrop) {
    backdrop.classList.remove('agy-hs-modal-open');
    if (summaryState.closeTimer) clearTimeout(summaryState.closeTimer);
    summaryState.closeTimer = setTimeout(() => {
      summaryState.closeTimer = null;
      if (!summaryState.open && !appState.isDisposed) {
        backdrop.style.display = 'none';
      }
    }, 180);
  }

  // 关闭时将键盘焦点精确还原给打开模态窗前的触发元素
  const triggerToRestore = summaryState.lastTriggerEl;
  summaryState.lastTriggerEl = null;
  if (wasOpen && triggerToRestore && triggerToRestore.isConnected) {
    focusElementSafely(triggerToRestore);
  }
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
  applyColorSchemeToRoot(backdrop);

  const modal = document.createElement('div');
  modal.id = SUMMARY_MODAL_ID;
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', 'Antigravity 全局 AI 用量汇总与设置');
  modal.setAttribute('tabindex', '-1');
  modal.setAttribute('data-i18n-translated', 'skip');
  applyColorSchemeToRoot(modal);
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
        summaryState.drilldown = null;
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
      summaryState.drilldown = null;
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

    const clearDrillBtn = e.target.closest?.('[data-hs-clear-drilldown]');
    if (clearDrillBtn) {
      summaryState.drilldown = null;
      renderSummaryModalContent();
      return;
    }

    // 3. 高消耗会话榜 / 下钻会话行操作：复制会话 ID/标题 与 跳转会话
    const copyConvBtn = e.target.closest?.('[data-hs-copy-conv-id]');
    if (copyConvBtn) {
      const cid = copyConvBtn.getAttribute('data-hs-copy-conv-id') || '';
      const ctitle = copyConvBtn.getAttribute('data-hs-copy-conv-title') || '';
      copyConversationInfo(cid, ctitle, copyConvBtn);
      return;
    }

    const jumpConvBtn = e.target.closest?.('[data-hs-jump-conv]');
    if (jumpConvBtn) {
      const cid = jumpConvBtn.getAttribute('data-hs-jump-conv') || '';
      navigateToConversation(cid);
      return;
    }

    // 4. 点击趋势柱子下钻（再次点击同柱取消）
    const trendBarBtn = e.target.closest?.('[data-hs-trend-idx]');
    if (trendBarBtn) {
      const idx = Number(trendBarBtn.getAttribute('data-hs-trend-idx'));
      const cached = Array.isArray(summaryState.trendBucketsCache)
        ? summaryState.trendBucketsCache[idx]
        : null;
      const kind = trendBarBtn.getAttribute('data-hs-drill-kind') || (summaryState.trendUseHourly ? 'hour' : 'day');
      const key =
        trendBarBtn.getAttribute('data-hs-drill-key') ||
        (cached ? (kind === 'hour' ? String(cached.hourEpoch) : cached.dayKey) : '');
      const startMs = Number(trendBarBtn.getAttribute('data-hs-drill-start')) || cached?.startMs || 0;
      const endMs = Number(trendBarBtn.getAttribute('data-hs-drill-end')) || cached?.endMs || 0;
      const label =
        trendBarBtn.getAttribute('data-hs-drill-label') ||
        (cached ? (kind === 'hour' ? cached.fullLabel : cached.dayKey) : key);
      if (key && endMs >= startMs && startMs > 0) {
        toggleDrilldown({ kind, key, label, startMs, endMs, source: 'trend' });
        hideTrendTooltipImmediate();
        renderSummaryModalContent();
      }
      return;
    }

    // 5. 点击热力图日期格下钻当日会话明细（再次点击同日取消）
    const dayCell = e.target.closest?.('[data-hs-day-key]');
    if (dayCell) {
      const dayKey = dayCell.getAttribute('data-hs-day-key');
      if (dayKey) {
        summaryState.selectedDayKey = dayKey;
        const bounds = getActiveRangeBounds();
        const dayBounds = resolveDayDrillBounds(
          dayKey,
          bounds,
          dayCell.getAttribute('data-hs-drill-start'),
          dayCell.getAttribute('data-hs-drill-end')
        );
        toggleDrilldown({
          kind: 'day',
          key: dayKey,
          label: dayKey,
          startMs: dayBounds.startMs,
          endMs: dayBounds.endMs,
          source: 'heatmap'
        });
        renderSummaryModalContent();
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
      renderSummaryModalContent({ forceFullRebuild: true });
      const bodyEl = document.getElementById('agy-hs-m-body');
      if (bodyEl) bodyEl.scrollTop = 0;
      const focusables = getModalFocusableElements(modal);
      focusElementSafely(focusables[0] || modal);
      if (summaryState.activeTab === 'dashboard') {
        const shouldForce = !!summaryState.forceNextSync;
        summaryState.forceNextSync = false;
        triggerSummarySync(shouldForce);
      }
    } else if (action === 'refresh') {
      triggerSummarySync(true);
    } else if (action === 'copy') {
      copySummaryMarkdown();
    } else if (action === 'export-csv') {
      exportSummaryData('csv');
    } else if (action === 'export-json') {
      exportSummaryData('json');
    } else if (action === 'refresh-health') {
      updateHealthCardInPlace();
    } else if (action === 'copy-health') {
      copyHealthDiagnosticsSummary();
    } else if (action === 'apply-custom') {
      applyCustomRangeFromInputs();
    } else if (action === 'clear-cache') {
      clearGlobalIndexCache();
      summaryState.lastSyncedAt = 0;
      summaryState.totalDiscovered = 0;
      summaryState.drilldown = null;
      summaryState.forceNextSync = true;
      renderSummaryModalContent();
      const clearBtn = document.querySelector(`#${SUMMARY_MODAL_ID} [data-hs-action="clear-cache"]`);
      if (clearBtn) {
        clearBtn.textContent = '✓ 已清空，返回看板重建';
        clearBtn.disabled = true;
        if (summaryState.clearCacheTimer) {
          clearTimeout(summaryState.clearCacheTimer);
          summaryState.clearCacheTimer = null;
        }
        summaryState.clearCacheTimer = setTimeout(() => {
          summaryState.clearCacheTimer = null;
          if (appState.isDisposed) return;
          if (clearBtn.isConnected) {
            clearBtn.textContent = '重建统计缓存';
            clearBtn.disabled = false;
          }
        }, 1800);
      }
    } else if (action === 'reset-settings') {
      summaryState.preset = '24h';
      summaryState.drilldown = null;
      resetSettings();
    }
  });

  // 设置页本地自定义单价输入监听（就地更新配置且绝不重建 DOM 丢焦点）
  modal.addEventListener('input', (e) => {
    const rateInput = e.target?.closest?.('[data-hs-cost-rate]');
    if (!rateInput) return;
    const rateKey = rateInput.getAttribute('data-hs-cost-rate');
    if (!rateKey) return;
    const rawStr = String(rateInput.value ?? '').trim();
    if (!rawStr || rawStr.endsWith('.') || rawStr === '-') return;
    const parsed = Number(rawStr);
    if (
      !Number.isFinite(parsed) ||
      parsed < MIN_COST_RATE_PER_MILLION ||
      parsed > MAX_COST_RATE_PER_MILLION
    ) {
      return;
    }
    const cur = getSettings();
    const safeVal = sanitizeCostRate(parsed, cur.costRates?.[rateKey] ?? 0);
    updateSettings({ costRates: { [rateKey]: safeVal } });
  });

  modal.addEventListener('change', (e) => {
    const rateInput = e.target?.closest?.('[data-hs-cost-rate]');
    if (!rateInput) return;
    const rateKey = rateInput.getAttribute('data-hs-cost-rate');
    if (!rateKey) return;
    const cur = getSettings();
    const fallback = cur.costRates?.[rateKey] ?? 0;
    const safeVal = sanitizeCostRate(rateInput.value, fallback);
    updateSettings({ costRates: { [rateKey]: safeVal } });
    rateInput.value = String(safeVal);
  });

  modal.addEventListener('mouseover', (e) => {
    const trendBar = e.target?.closest?.('[data-hs-trend-idx]');
    if (trendBar) {
      showTrendTooltipForBar(trendBar);
      return;
    }
    const dayCell = e.target?.closest?.('[data-hs-day-key]');
    if (!dayCell) return;
    const dayKey = dayCell.getAttribute('data-hs-day-key');
    if (dayKey && dayKey !== summaryState.selectedDayKey) {
      summaryState.selectedDayKey = dayKey;
      updateHeatmapInspectorInPlace(dayKey);
    }
  });

  modal.addEventListener('mouseout', (e) => {
    const fromBar = e.target?.closest?.('[data-hs-trend-idx]');
    if (!fromBar) return;
    const nextEl = e.relatedTarget;
    if (nextEl?.closest?.('[data-hs-trend-idx]') || nextEl?.closest?.(`#${TREND_TOOLTIP_ID}`)) {
      return;
    }
    scheduleHideTrendTooltip(110);
  });

  modal.addEventListener('focusin', (e) => {
    const trendBar = e.target?.closest?.('[data-hs-trend-idx]');
    if (trendBar) {
      showTrendTooltipForBar(trendBar);
    }
  });

  modal.addEventListener('focusout', (e) => {
    if (!summaryState.trendTooltipOpen) return;
    const fromBar = e.target?.closest?.('[data-hs-trend-idx]');
    if (!fromBar) return;
    const nextEl = e.relatedTarget;
    if (nextEl?.closest?.('[data-hs-trend-idx]') || nextEl?.closest?.(`#${TREND_TOOLTIP_ID}`)) {
      return;
    }
    hideTrendTooltipImmediate();
  });

  modal.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.classList?.contains('agy-hs-dt-input')) {
      e.preventDefault();
      applyCustomRangeFromInputs();
    }
  });

  document.body.appendChild(backdrop);
  ensureTrendTooltipElement();
  return backdrop;
}

/** 全局快捷键与模态窗键盘焦点陷阱（Esc 优先关闭趋势 Tooltip，再关闭模态窗；Tab/Shift+Tab 循环锁定在模态窗内；Alt+Shift+S 随时唤出） */
const onSummaryKeyDown = (e) => {
  if (appState.summaryState.open) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (appState.summaryState.trendTooltipOpen) {
        hideTrendTooltipImmediate();
        return;
      }
      closeSummaryModal();
      return;
    }
    if (e.key === 'Tab') {
      const modal = document.getElementById(SUMMARY_MODAL_ID);
      if (modal) {
        const focusables = getModalFocusableElements(modal);
        if (focusables.length === 0) {
          e.preventDefault();
          focusElementSafely(modal);
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        if (e.shiftKey) {
          if (!active || !modal.contains(active) || active === first) {
            e.preventDefault();
            focusElementSafely(last);
          }
        } else if (!active || !modal.contains(active) || active === last) {
          e.preventDefault();
          focusElementSafely(first);
        }
      }
      return;
    }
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
  TREND_TOOLTIP_ID,
  getModalFocusableElements,
  syncSettingsViewInPlace,
  updateHealthCardInPlace,
  ensureSummaryModal,
  ensureTrendTooltipElement,
  showTrendTooltipForBar,
  hideTrendTooltipImmediate,
  toggleDrilldown,
  navigateToConversation,
  copyConversationInfo,
  exportSummaryData,
  copyHealthDiagnosticsSummary,
  applyCustomRangeFromInputs,
  openSummaryModal,
  closeSummaryModal,
  onSummaryKeyDown,
  updateHeatmapInspectorInPlace,
  renderSummaryModalContent,
  copySummaryMarkdown
};
