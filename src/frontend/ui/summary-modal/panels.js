'use strict';

const { appState } = require('../../core/state');
const { calculateLocalEstimatedCost } = require('../../core/settings-store');
const {
  formatCompactTokens,
  formatExactNumber,
  formatPercent1,
  formatTps1,
  formatDurationZh,
  formatRangeTimeCompact,
  formatLatencySec,
  formatUsdCost,
  escapeHtmlAttr
} = require('../../core/formatters');
const { ICONS } = require('../../core/icons');

/** 计算热力图单日等级 (0-4) */
function calcHeatmapLevel(tokens, maxTokens, sortedNonZero) {
  if (!tokens || tokens <= 0 || maxTokens <= 0) return 0;
  let rankPct = 1;
  if (sortedNonZero.length > 1) {
    let idx = sortedNonZero.findIndex((v) => v >= tokens);
    if (idx < 0) idx = sortedNonZero.length - 1;
    rankPct = idx / (sortedNonZero.length - 1);
  }
  const magnitudePct = Math.pow(tokens / maxTokens, 0.55);
  const score = 0.52 * magnitudePct + 0.48 * rankPct;
  if (score > 0.78) return 4;
  if (score > 0.52) return 3;
  if (score > 0.25) return 2;
  return 1;
}

/** 渲染热力图单日检视栏内部 HTML */
function renderHeatmapInspectorInnerHtml(dayObj, options = {}) {
  if (!dayObj) {
    return `<span style="color:var(--muted-foreground,#8b949e);">悬停预览当日数据，点击任意日期格子可下钻查看当天会话明细</span>`;
  }
  const weekdayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const wd = dayObj.dateObj ? weekdayNames[dayObj.dateObj.getDay()] || '' : '';
  const cacheStr = dayObj.totalTokens > 0 ? formatPercent1(dayObj.cacheHitRate) : '-';
  const outStr = dayObj.outputTokens > 0 ? formatCompactTokens(dayObj.outputTokens, 1) : '0';
  const topModelStr = dayObj.topModel && dayObj.topModel !== '-' ? dayObj.topModel : '无';
  const drilldown = options.drilldown !== undefined ? options.drilldown : appState.summaryState.drilldown;
  const isDrilled = Boolean(drilldown && drilldown.kind === 'day' && drilldown.key === dayObj.dayKey);
  const costHtml = options.enableCostEstimate
    ? `<span>本地估算 <strong class="agy-hs-cost-inline">${formatUsdCost(
        calculateLocalEstimatedCost(dayObj, options.costRates).totalUsd
      )}</strong></span>`
    : '';
  const drillHintHtml = isDrilled
    ? `<button type="button" class="agy-hs-inline-clear-btn" data-hs-clear-drilldown="1" title="取消当前日期下钻">已下钻当日 · 清除 ×</button>`
    : `<span class="agy-hs-hm-drill-hint">点击日期格下钻当日会话</span>`;

  return `
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
      <span style="font-weight:600;color:var(--foreground,#e6edf3);">${escapeHtmlAttr(dayObj.dayKey)}${wd ? ` (${wd})` : ''}</span>
      <span class="agy-hs-pill-tag">总用量 <strong style="color:var(--agy-hs-accent-purple-fg,#a855f7);">${formatCompactTokens(dayObj.totalTokens, 1)}</strong> (${formatExactNumber(dayObj.totalTokens)} tok)</span>
      ${drillHintHtml}
    </div>
    <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;font-size:11.5px;color:var(--muted-foreground,#8b949e);">
      <span>调用 <strong style="color:var(--foreground,#e6edf3);">${dayObj.calls}</strong> 次</span>
      <span>会话 <strong style="color:var(--foreground,#e6edf3);">${dayObj.sessionsCount}</strong> 个</span>
      <span>输出 <strong style="color:var(--foreground,#e6edf3);">${outStr}</strong></span>
      <span>缓存率 <strong style="color:var(--agy-hs-accent-blue-fg,#3b82f6);">${cacheStr}</strong></span>
      ${costHtml}
      <span>主力模型 <strong style="color:var(--foreground,#e6edf3);font-family:ui-monospace,monospace;">${escapeHtmlAttr(topModelStr)}</strong></span>
    </div>
  `;
}

/** 渲染月度使用热力图（支持点击日期格下钻当日会话明细，再次点击取消） */
function renderHeatmapPanelHtml(stats, options = {}) {
  const summaryState = appState.summaryState;
  const days = stats.dailySeries || [];
  if (days.length === 0) return '';

  const drilldown = options.drilldown !== undefined ? options.drilldown : summaryState.drilldown;
  const nonZero = days
    .map((d) => d.totalTokens)
    .filter((v) => v > 0)
    .sort((a, b) => a - b);
  const maxTok = nonZero.length > 0 ? nonZero[nonZero.length - 1] : 0;
  const activeDays = nonZero.length;
  const avgActiveDay = activeDays > 0 ? stats.totalTokens / activeDays : 0;

  let peakDay = null;
  let curStreak = 0;
  let maxStreak = 0;
  for (const d of days) {
    if (d.totalTokens > 0) {
      curStreak++;
      if (curStreak > maxStreak) maxStreak = curStreak;
      if (!peakDay || d.totalTokens > peakDay.totalTokens) peakDay = d;
    } else {
      curStreak = 0;
    }
  }

  let selectedDay = days.find((d) => d.dayKey === summaryState.selectedDayKey);
  if (!selectedDay) {
    selectedDay = peakDay || [...days].reverse().find((d) => d.totalTokens > 0) || days[days.length - 1];
    if (selectedDay) summaryState.selectedDayKey = selectedDay.dayKey;
  }

  const leadingEmptyCount = (days[0].dateObj.getDay() + 6) % 7;
  const isCompact = days.length > 45;

  let gridHtml = '';
  if (!isCompact) {
    const padCells = Array.from({ length: leadingEmptyCount })
      .map(() => `<div class="agy-hs-hm-cell empty-pad" aria-hidden="true"></div>`)
      .join('');
    const dayCells = days
      .map((d, idx) => {
        const lvl = calcHeatmapLevel(d.totalTokens, maxTok, nonZero);
        const monthNum = d.dateObj.getMonth() + 1;
        const dateNum = d.dateObj.getDate();
        const dateLabel =
          idx === 0 || dateNum === 1 ? `${monthNum}/${dateNum}` : String(dateNum).padStart(2, '0');
        const valStr = d.totalTokens > 0 ? formatCompactTokens(d.totalTokens, 1) : '-';
        const isSel = selectedDay && selectedDay.dayKey === d.dayKey;
        const isDrilled = Boolean(drilldown && drilldown.kind === 'day' && drilldown.key === d.dayKey);
        const ariaLabel = `${d.dayKey}，总用量 ${formatExactNumber(d.totalTokens)} Token，${d.calls} 次调用${isDrilled ? '，已下钻，点击取消下钻' : '，点击下钻当日会话明细'}`;
        return `
          <button type="button" class="agy-hs-hm-cell agy-hs-hm-lvl-${lvl} ${isSel ? 'selected' : ''} ${isDrilled ? 'is-drilled' : ''}" data-hs-day-key="${escapeHtmlAttr(d.dayKey)}" data-hs-drill-start="${d.startMs || 0}" data-hs-drill-end="${d.endMs || 0}" aria-pressed="${isDrilled ? 'true' : 'false'}" aria-label="${escapeHtmlAttr(ariaLabel)}" title="${escapeHtmlAttr(`${d.dayKey} · ${formatExactNumber(d.totalTokens)} tok · ${d.calls} 次调用 · 点击${isDrilled ? '取消下钻' : '下钻当日会话'}`)}">
            <span class="agy-hs-hm-cell-date">${dateLabel}</span>
            <span class="agy-hs-hm-cell-val" style="${d.totalTokens <= 0 ? 'opacity:0.35;font-weight:400;' : ''}">${valStr}</span>
          </button>`;
      })
      .join('');

    gridHtml = `
      <div class="agy-hs-hm-weekdays">
        <span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span>
      </div>
      <div class="agy-hs-hm-cal-grid">${padCells}${dayCells}</div>`;
  } else {
    const padSquares = Array.from({ length: leadingEmptyCount })
      .map(() => `<div class="agy-hs-hm-sq agy-hs-hm-lvl-0" style="opacity:0.18;cursor:default;" aria-hidden="true"></div>`)
      .join('');
    const daySquares = days
      .map((d) => {
        const lvl = calcHeatmapLevel(d.totalTokens, maxTok, nonZero);
        const isSel = selectedDay && selectedDay.dayKey === d.dayKey;
        const isDrilled = Boolean(drilldown && drilldown.kind === 'day' && drilldown.key === d.dayKey);
        const ariaLabel = `${d.dayKey}，总用量 ${formatExactNumber(d.totalTokens)} Token，${d.calls} 次调用${isDrilled ? '，已下钻' : '，点击下钻'}`;
        return `<button type="button" class="agy-hs-hm-sq agy-hs-hm-lvl-${lvl} ${isSel ? 'selected' : ''} ${isDrilled ? 'is-drilled' : ''}" data-hs-day-key="${escapeHtmlAttr(d.dayKey)}" data-hs-drill-start="${d.startMs || 0}" data-hs-drill-end="${d.endMs || 0}" aria-pressed="${isDrilled ? 'true' : 'false'}" aria-label="${escapeHtmlAttr(ariaLabel)}" title="${escapeHtmlAttr(`${d.dayKey} · ${formatExactNumber(d.totalTokens)} tok · 点击${isDrilled ? '取消下钻' : '下钻当日会话'}`)}"></button>`;
      })
      .join('');

    gridHtml = `<div class="agy-hs-hm-compact-scroll"><div class="agy-hs-hm-compact-grid">${padSquares}${daySquares}</div></div>`;
  }

  return `
    <section class="agy-hs-panel">
      <div class="agy-hs-panel-head">
        <div class="agy-hs-panel-title">${ICONS.calendar}<span>月度使用热力图</span></div>
        <div class="agy-hs-panel-meta">
          <span class="agy-hs-pill-tag">活跃 <strong>${activeDays}/${days.length}</strong> 天</span>
          <span class="agy-hs-pill-tag">活跃日均 <strong>${formatCompactTokens(avgActiveDay, 1)}</strong></span>
          ${peakDay ? `<span class="agy-hs-pill-tag">峰值 <strong>${escapeHtmlAttr(peakDay.dayKey.slice(5))} (${formatCompactTokens(peakDay.totalTokens, 1)})</strong></span>` : ''}
          <span class="agy-hs-pill-tag">最长连击 <strong>${maxStreak}</strong> 天</span>
          <span class="agy-hs-hm-legend">
            <span>少</span>
            <span class="agy-hs-hm-legend-box agy-hs-hm-lvl-0"></span>
            <span class="agy-hs-hm-legend-box agy-hs-hm-lvl-1"></span>
            <span class="agy-hs-hm-legend-box agy-hs-hm-lvl-2"></span>
            <span class="agy-hs-hm-legend-box agy-hs-hm-lvl-3"></span>
            <span class="agy-hs-hm-legend-box agy-hs-hm-lvl-4"></span>
            <span>多</span>
          </span>
        </div>
      </div>
      ${gridHtml}
      <div class="agy-hs-hm-inspector" id="agy-hs-hm-inspector">
        ${renderHeatmapInspectorInnerHtml(selectedDay, {
          drilldown,
          enableCostEstimate: options.enableCostEstimate,
          costRates: options.costRates
        })}
      </div>
    </section>`;
}

/** 渲染趋势柱状图自定义悬浮/聚焦明细 Tooltip 内部 HTML */
function renderTrendTooltipHtml(bucket, options = {}) {
  if (!bucket) return '';
  const useHourly = !!options.useHourly;
  const isDrilled = !!options.isDrilled;
  const enableCostEstimate = !!options.enableCostEstimate;

  let rangeTitle = '';
  if (useHourly) {
    const startLbl = bucket.fullLabel || bucket.label || '';
    const endHour =
      Number.isFinite(Number(bucket.hourEpoch))
        ? `${String(new Date((Number(bucket.hourEpoch) + 1) * 3600000).getHours()).padStart(2, '0')}:00`
        : '';
    rangeTitle = endHour ? `${startLbl} ~ ${endHour}` : startLbl;
  } else {
    rangeTitle = bucket.dayKey || '';
  }

  const totalTok = bucket.totalTokens || 0;
  const uncachedIn = bucket.uncachedInputTokens || 0;
  const cacheRead = bucket.cacheReadTokens || 0;
  const cacheWrite = bucket.cacheCreationTokens || 0;
  const outputTok = bucket.outputTokens || 0;
  const thinkTok = bucket.thinkingOutputTokens || 0;
  const cacheRateText = totalTok > 0 ? formatPercent1(bucket.cacheHitRate || 0) : '-';
  const costRowHtml = enableCostEstimate
    ? `<div class="agy-hs-tip-row">
        <span>本地估算费用</span>
        <strong class="agy-hs-cost-inline">${formatUsdCost(
          calculateLocalEstimatedCost(bucket, options.costRates).totalUsd
        )}</strong>
      </div>`
    : '';

  return `
    <div class="agy-hs-tip-head">
      <span class="agy-hs-tip-title">${escapeHtmlAttr(rangeTitle)}</span>
      <span class="agy-hs-tip-badge">${bucket.calls || 0} 次 · ${bucket.sessionsCount || 0} 会话</span>
    </div>
    <div class="agy-hs-tip-grid">
      <div class="agy-hs-tip-row agy-hs-tip-row-main">
        <span>Token 总量</span>
        <strong>${formatCompactTokens(totalTok, 1)} <small>(${formatExactNumber(totalTok)})</small></strong>
      </div>
      <div class="agy-hs-tip-row">
        <span>新输入 / 缓写</span>
        <strong>${formatCompactTokens(uncachedIn, 1)} / ${formatCompactTokens(cacheWrite, 1)}</strong>
      </div>
      <div class="agy-hs-tip-row">
        <span>缓存读取</span>
        <strong style="color:var(--agy-hs-accent-blue-fg,#3b82f6);">${formatCompactTokens(cacheRead, 1)}</strong>
      </div>
      <div class="agy-hs-tip-row">
        <span>输出${thinkTok > 0 ? ' (含思考)' : ''}</span>
        <strong style="color:var(--agy-hs-accent-purple-fg,#a855f7);">${formatCompactTokens(outputTok, 1)}${thinkTok > 0 ? ` (${formatCompactTokens(thinkTok, 1)})` : ''}</strong>
      </div>
      <div class="agy-hs-tip-row">
        <span>缓存命中率</span>
        <strong>${cacheRateText}</strong>
      </div>
      ${costRowHtml}
    </div>
    <div class="agy-hs-tip-foot">${isDrilled ? '当前已下钻 · 再次点击取消下钻' : '点击柱子下钻查看该时段会话明细'}</div>
  `;
}

/** 根据模型名解析品牌指示点颜色 */
function resolvePanelModelDotColor(modelId = '') {
  const lower = String(modelId).toLowerCase();
  if (/claude|sonnet|opus|haiku/i.test(lower)) return '#f59e0b';
  if (/gpt|o1-|o3-|openai/i.test(lower)) return '#10b981';
  if (/flash|lite/i.test(lower)) return '#06b6d4';
  return '#3b82f6';
}

/** 渲染时段流量趋势柱状图（支持三维度切换、自定义悬浮/聚焦明细 Tooltip 与点击下钻） */
function renderTrendPanelHtml(stats, bounds, options = {}) {
  const summaryState = appState.summaryState;
  const useHourly = summaryState.preset === '24h' || bounds.spanDays <= 2;
  const metric = summaryState.trendMetric || 'tokens';
  const rawBuckets = useHourly ? stats.hourlySeries || [] : stats.dailySeries || [];
  if (rawBuckets.length === 0) {
    summaryState.trendBucketsCache = [];
    summaryState.trendUseHourly = useHourly;
    return '';
  }

  summaryState.trendBucketsCache = rawBuckets;
  summaryState.trendUseHourly = useHourly;

  const drilldown = options.drilldown !== undefined ? options.drilldown : summaryState.drilldown;
  const getMetricValue = (b) =>
    metric === 'calls' ? b.calls || 0 : metric === 'cache' ? (b.totalTokens > 0 ? b.cacheHitRate || 0 : 0) : b.totalTokens || 0;

  let peakBucket = null;
  let hasAnyData = false;
  for (const b of rawBuckets) {
    if (b.totalTokens > 0 || b.calls > 0) hasAnyData = true;
    const val = getMetricValue(b);
    if (val > 0 && (!peakBucket || val > getMetricValue(peakBucket))) {
      peakBucket = b;
    }
  }
  const maxVal = metric === 'cache' ? 100 : peakBucket ? getMetricValue(peakBucket) : 1;

  const barsHtml = hasAnyData
    ? rawBuckets
        .map((b, idx) => {
          const drillKind = useHourly ? 'hour' : 'day';
          const drillKey = useHourly ? String(b.hourEpoch) : b.dayKey;
          const endHour =
            useHourly && Number.isFinite(Number(b.hourEpoch))
              ? `${String(new Date((Number(b.hourEpoch) + 1) * 3600000).getHours()).padStart(2, '0')}:00`
              : '';
          const drillLabel = useHourly
            ? endHour
              ? `${b.fullLabel} ~ ${endHour}`
              : b.fullLabel
            : b.dayKey;
          const isPeak = peakBucket && b === peakBucket;
          const isDrilled = Boolean(
            drilldown && drilldown.kind === drillKind && drilldown.key === drillKey
          );
          const ariaLabel = `${drillLabel}，总计 ${formatExactNumber(b.totalTokens)} Token，${b.calls} 次调用，缓存命中率 ${b.totalTokens > 0 ? formatPercent1(b.cacheHitRate) : '无'}${isDrilled ? '，已下钻，点击取消下钻' : '，点击下钻查看会话明细'}`;

          let innerSegs = '';
          if (metric === 'tokens') {
            let activePct = b.totalTokens > 0 ? (b.activeTokens / maxVal) * 100 : 0;
            let cachePct = b.totalTokens > 0 ? (b.cacheReadTokens / maxVal) * 100 : 0;
            if (activePct > 0 && activePct < 1.5) activePct = 1.5;
            if (cachePct > 0 && cachePct < 1.5) cachePct = 1.5;
            const sumPct = activePct + cachePct;
            if (sumPct > 100) {
              const scale = 100 / sumPct;
              activePct *= scale;
              cachePct *= scale;
            }
            innerSegs = `${activePct > 0 ? `<div class="agy-hs-chart-seg-active" style="height:${activePct.toFixed(1)}%"></div>` : ''}${cachePct > 0 ? `<div class="agy-hs-chart-seg-cache" style="height:${cachePct.toFixed(1)}%"></div>` : ''}`;
          } else if (metric === 'calls') {
            const h = b.calls > 0 ? Math.max(2, Math.min(100, (b.calls / maxVal) * 100)) : 0;
            innerSegs = h > 0 ? `<div class="agy-hs-chart-seg-calls" style="height:${h.toFixed(1)}%"></div>` : '';
          } else {
            const h = b.totalTokens > 0 ? Math.max(2, Math.min(100, b.cacheHitRate || 0)) : 0;
            innerSegs = h > 0 ? `<div class="agy-hs-chart-seg-rate" style="height:${h.toFixed(1)}%"></div>` : '';
          }
          return `
            <button type="button" class="agy-hs-chart-col ${isPeak ? 'agy-hs-chart-col-peak' : ''} ${isDrilled ? 'is-drilled' : ''}" data-hs-trend-idx="${idx}" data-hs-drill-kind="${drillKind}" data-hs-drill-key="${escapeHtmlAttr(drillKey)}" data-hs-drill-start="${b.startMs || 0}" data-hs-drill-end="${b.endMs || 0}" data-hs-drill-label="${escapeHtmlAttr(drillLabel)}" aria-pressed="${isDrilled ? 'true' : 'false'}" aria-label="${escapeHtmlAttr(ariaLabel)}">
              <div class="agy-hs-chart-bar-wrap">${innerSegs}</div>
            </button>`;
        })
        .join('')
    : `<div class="agy-hs-chart-empty">当前选定时间段内暂无 Token 流量记录</div>`;

  const firstAxis = useHourly ? rawBuckets[0].label : rawBuckets[0].dayKey.slice(5);
  const midIdx = Math.floor(rawBuckets.length / 2);
  const midAxis = useHourly ? rawBuckets[midIdx].label : rawBuckets[midIdx].dayKey.slice(5);
  const lastIdx = rawBuckets.length - 1;
  const lastAxis = useHourly ? rawBuckets[lastIdx].label : rawBuckets[lastIdx].dayKey.slice(5);
  const peakLabel = peakBucket ? (useHourly ? peakBucket.label : peakBucket.dayKey.slice(5)) : '';
  const headingText = useHourly
    ? summaryState.preset === '24h'
      ? '近 24h 逐小时趋势'
      : `逐小时趋势 (${rawBuckets.length}h)`
    : '每日使用趋势';
  const legendHtml =
    metric === 'tokens'
      ? `<span style="display:inline-flex;align-items:center;gap:4px;"><span style="width:8px;height:8px;border-radius:2px;background:rgba(59,130,246,0.75);"></span>缓存读取</span>
         <span style="display:inline-flex;align-items:center;gap:4px;"><span style="width:8px;height:8px;border-radius:2px;background:linear-gradient(135deg,#c02fe9,#6366f1);"></span>新输入+缓写+输出</span>`
      : metric === 'calls'
        ? `<span style="display:inline-flex;align-items:center;gap:4px;"><span style="width:8px;height:8px;border-radius:2px;background:linear-gradient(135deg,#8b5cf6,#06b6d4);"></span>有效请求次数</span>`
        : `<span style="display:inline-flex;align-items:center;gap:4px;"><span style="width:8px;height:8px;border-radius:2px;background:linear-gradient(135deg,#3b82f6,#34d399);"></span>缓存命中率 (0.0%–100.0%)</span>`;
  const peakBadgeHtml =
    hasAnyData && peakBucket
      ? metric === 'cache'
        ? `<span class="agy-hs-pill-tag">均值 <strong>${formatPercent1(stats.cacheHitRate)}</strong></span>`
        : metric === 'calls'
          ? `<span class="agy-hs-pill-tag">峰值 ${escapeHtmlAttr(peakLabel)} <strong>${peakBucket.calls} 次</strong></span>`
          : `<span class="agy-hs-pill-tag">峰值 ${escapeHtmlAttr(peakLabel)} <strong>${formatCompactTokens(peakBucket.totalTokens, 1)}</strong></span>`
      : '';
  const drillActionHtml = drilldown
    ? `<button type="button" class="agy-hs-inline-clear-btn" data-hs-clear-drilldown="1" title="一键清除当前时间下钻">下钻: ${escapeHtmlAttr(drilldown.label)} ×</button>`
    : hasAnyData
      ? `<span class="agy-hs-chart-hint">悬浮/聚焦看明细 · 点击柱子下钻</span>`
      : '';

  return `
    <section class="agy-hs-panel">
      <div class="agy-hs-panel-head">
        <div class="agy-hs-panel-title">${ICONS.chart}<span>${escapeHtmlAttr(headingText)}</span></div>
        <div class="agy-hs-panel-meta">
          ${legendHtml}
          ${peakBadgeHtml}
          ${drillActionHtml}
          <span class="agy-hs-mini-seg" role="tablist" aria-label="趋势指标切换">
            <button type="button" class="agy-hs-mini-seg-btn ${metric === 'tokens' ? 'active' : ''}" data-hs-trend-metric="tokens">Token</button>
            <button type="button" class="agy-hs-mini-seg-btn ${metric === 'calls' ? 'active' : ''}" data-hs-trend-metric="calls">调用</button>
            <button type="button" class="agy-hs-mini-seg-btn ${metric === 'cache' ? 'active' : ''}" data-hs-trend-metric="cache">缓存率</button>
          </span>
        </div>
      </div>
      <div class="agy-hs-chart-bars">${barsHtml}</div>
      ${
        hasAnyData
          ? `<div class="agy-hs-chart-axis">
              <span>${escapeHtmlAttr(firstAxis)}</span>
              <span>${escapeHtmlAttr(midAxis)}</span>
              <span>${escapeHtmlAttr(lastAxis)}</span>
            </div>`
          : ''
      }
    </section>`;
}

/** 渲染单条会话排行/明细行（含一键复制 ID/标题与点击跳转会话） */
function renderConversationRowHtml(c, maxConvTok, options = {}) {
  const barW = Math.max(4, Math.min(100, ((c.totalTokens || 0) / Math.max(1, maxConvTok)) * 100)).toFixed(1);
  const copiedId = options.copiedConvId || '';
  const isCopied = Boolean(copiedId && copiedId === c.id);
  const showWorkspace = !!options.showWorkspace;
  const wsMeta = showWorkspace && c.workspaceName ? ` · ${escapeHtmlAttr(c.workspaceName)}` : '';
  const costMeta = options.enableCostEstimate
    ? ` · ${formatUsdCost(calculateLocalEstimatedCost(c, options.costRates).totalUsd)}`
    : '';
  const jumpTip = `${c.title}\n会话 ID: ${c.id}\n工作区: ${c.workspaceName}\n总用量: ${formatExactNumber(c.totalTokens)} tok (${c.calls} 次调用)\n缓存命中: ${formatPercent1(c.cacheHitRate)}\n点击跳转到此会话并关闭汇总弹窗`;

  return `
    <div class="agy-hs-rank-row agy-hs-conv-row" data-hs-conv-id="${escapeHtmlAttr(c.id)}">
      <div class="agy-hs-rank-bg agy-hs-rank-bg-purple" style="width:${barW}%"></div>
      <button type="button" class="agy-hs-conv-jump-btn" data-hs-jump-conv="${escapeHtmlAttr(c.id)}" title="${escapeHtmlAttr(jumpTip)}" aria-label="${escapeHtmlAttr(`跳转到会话 ${c.title}`)}">
        <span class="agy-hs-role-badge ${c.isSubagent ? 'agy-hs-role-sub' : 'agy-hs-role-main'}">${c.isSubagent ? '子代理' : '主会话'}</span>
        <span class="agy-hs-rank-title">${escapeHtmlAttr(c.title)}</span>
        <span class="agy-hs-rank-meta">${c.calls}次 · 缓 ${formatPercent1(c.cacheHitRate)}${wsMeta}${costMeta}</span>
      </button>
      <div class="agy-hs-conv-row-right">
        <span class="agy-hs-rank-val" style="color:var(--agy-hs-accent-purple-fg,#a855f7);">${formatCompactTokens(c.totalTokens, 1)}</span>
        <button type="button" class="agy-hs-conv-act-btn ${isCopied ? 'is-copied' : ''}" data-hs-copy-conv-id="${escapeHtmlAttr(c.id)}" data-hs-copy-conv-title="${escapeHtmlAttr(c.title)}" aria-label="${escapeHtmlAttr(isCopied ? `已复制 ${c.title}` : `复制会话 ID 与标题: ${c.title}`)}" title="${isCopied ? '已复制会话 ID 与标题' : '复制会话 ID 与标题'}">
          ${isCopied ? ICONS.check : ICONS.copy}
        </button>
        <button type="button" class="agy-hs-conv-act-btn agy-hs-conv-open-btn" data-hs-jump-conv="${escapeHtmlAttr(c.id)}" aria-label="${escapeHtmlAttr(`打开会话 ${c.title}`)}" title="跳转到此会话">
          ${ICONS.jump}
        </button>
      </div>
    </div>`;
}

/** 渲染趋势柱/热力图日期点击后的下钻会话明细面板 */
function renderDrilldownPanelHtml(drillStats, drilldown, options = {}) {
  if (!drilldown || !drillStats) return '';
  const convs = Array.isArray(drillStats.conversations)
    ? drillStats.conversations
    : drillStats.topConversations || [];
  const maxTok = Math.max(1, ...convs.map((c) => c.totalTokens || 0));
  const kindLabel = drilldown.kind === 'hour' ? '小时下钻' : '单日下钻';
  const costPillHtml = options.enableCostEstimate
    ? `<span class="agy-hs-pill-tag">本地估算 <strong class="agy-hs-cost-inline">${formatUsdCost(
        calculateLocalEstimatedCost(drillStats, options.costRates).totalUsd
      )}</strong></span>`
    : '';

  const rowsHtml =
    convs.length === 0
      ? `<div class="agy-hs-drilldown-empty">该时段内暂无活跃会话记录</div>`
      : convs
          .map((c) =>
            renderConversationRowHtml(c, maxTok, {
              showWorkspace: true,
              copiedConvId: options.copiedConvId || '',
              enableCostEstimate: options.enableCostEstimate,
              costRates: options.costRates
            })
          )
          .join('');

  return `
    <section class="agy-hs-panel agy-hs-drilldown-panel" id="agy-hs-drilldown-panel" aria-label="下钻会话明细">
      <div class="agy-hs-panel-head">
        <div class="agy-hs-panel-title">
          ${ICONS.advanced}
          <span>下钻会话明细 · ${escapeHtmlAttr(drilldown.label)}</span>
          <span class="agy-hs-drilldown-badge">${kindLabel}</span>
        </div>
        <div class="agy-hs-panel-meta">
          <span class="agy-hs-pill-tag"><strong>${drillStats.activeSessionsCount || 0}</strong> 会话</span>
          <span class="agy-hs-pill-tag"><strong>${drillStats.totalCalls || 0}</strong> 请求</span>
          <span class="agy-hs-pill-tag">总计 <strong>${formatCompactTokens(drillStats.totalTokens || 0, 1)}</strong></span>
          <span class="agy-hs-pill-tag">缓存率 <strong>${drillStats.totalTokens > 0 ? formatPercent1(drillStats.cacheHitRate || 0) : '-'}</strong></span>
          ${costPillHtml}
          <button type="button" class="agy-hs-drilldown-clear-btn" data-hs-clear-drilldown="1" title="清除当前时间下钻">清除下钻 ×</button>
        </div>
      </div>
      <div class="agy-hs-drilldown-list">${rowsHtml}</div>
    </section>`;
}

/** 渲染可选的纯本地自定义单价费用估算 KPI 概览条（仅开启 enableCostEstimate 时展示） */
function renderCostEstimateBannerHtml(stats, costSettings, deltaBadgeHtml = '') {
  if (!costSettings || !costSettings.enableCostEstimate) return '';
  const cost = calculateLocalEstimatedCost(stats, costSettings.costRates);
  const r = cost.rates;
  return `
    <section class="agy-hs-cost-banner" aria-label="本地估算费用">
      <div class="agy-hs-cost-banner-main">
        <div class="agy-hs-cost-banner-head">
          <span class="agy-hs-cost-title">本地估算费用</span>
          <span class="agy-hs-cost-tag">纯本地自定义单价 · 仅供参考</span>
        </div>
        <div class="agy-hs-cost-val-row">
          <strong class="agy-hs-cost-total">${formatUsdCost(cost.totalUsd)}</strong>
          ${deltaBadgeHtml}
        </div>
      </div>
      <div class="agy-hs-cost-breakdown">
        <span>未命中输入 <strong>${formatUsdCost(cost.uncachedInputUsd)}</strong> <small>($${r.uncachedInput}/1M)</small></span>
        <span>缓存读取 <strong>${formatUsdCost(cost.cacheReadUsd)}</strong> <small>($${r.cacheRead}/1M)</small></span>
        <span>缓存写入 <strong>${formatUsdCost(cost.cacheWriteUsd)}</strong> <small>($${r.cacheWrite}/1M)</small></span>
        <span>输出 <strong>${formatUsdCost(cost.outputUsd)}</strong> <small>($${r.output}/1M)</small></span>
      </div>
      <button type="button" class="agy-hs-cost-cfg-btn" data-hs-action="toggle-settings" title="前往设置页调整本地估算单价或关闭费用估算">调整单价</button>
    </section>`;
}

/** 渲染时段内各官方具体模型用量与性能细分卡片（纯净真实遥测；可选附带本地估算费用） */
function renderModelsPanelHtml(stats, options = {}) {
  const models = [...(stats.modelBreakdown || [])].sort((a, b) => b.totalTokens - a.totalTokens);
  const enableCostEstimate = !!options.enableCostEstimate;
  const costRates = options.costRates;

  const cardsHtml =
    models.length === 0
      ? `<div style="grid-column:1/-1;text-align:center;padding:22px 0;font-size:12.5px;color:var(--muted-foreground,#8b949e);">当前选定时间段内暂无模型调用记录</div>`
      : models
          .map((m) => {
            const pctStr = formatPercent1(m.sharePercent);
            const effortBadge = m.thinkingLevel
              ? `<span class="agy-hs-effort-badge">${escapeHtmlAttr(
                  m.thinkingLevel.includes('思考') ? m.thinkingLevel : `思考 ${m.thinkingLevel}`
                )}</span>`
              : '';
            const mInTotal = m.uncachedInputTokens + m.cacheReadTokens + m.cacheCreationTokens;
            const thinkNote =
              m.thinkingTokens > 0 ? ` · 含思考 ${formatCompactTokens(m.thinkingTokens, 1)}` : '';
            const retryNote = m.failedCalls > 0 ? ` · ${m.failedCalls} 重试` : '';
            const dotColor = resolvePanelModelDotColor(m.exactModel);
            const costMetricHtml = enableCostEstimate
              ? `<span title="基于本地自定义单价估算，非官方账单">本地估算 <strong class="agy-hs-cost-inline">${formatUsdCost(
                  calculateLocalEstimatedCost(m, costRates).totalUsd
                )}</strong></span>`
              : '';

            return `
              <article class="agy-hs-m-model-card">
                <div class="agy-hs-model-top">
                  <span class="agy-hs-model-name" title="${escapeHtmlAttr(`${m.exactModel} (${m.provider})`)}">
                    <span class="agy-hs-model-dot" style="background:${dotColor};box-shadow:0 0 6px ${dotColor}66;"></span>
                    <span class="agy-hs-model-name-text">${escapeHtmlAttr(m.exactModel)}</span>
                    ${effortBadge}
                  </span>
                  <span class="agy-hs-model-tok">${formatCompactTokens(m.totalTokens, 1)} (${pctStr})</span>
                </div>
                <div class="agy-hs-model-bar">
                  <div class="agy-hs-model-bar-fill" style="width:${Math.max(m.totalTokens > 0 ? 2 : 0, Math.min(100, m.sharePercent)).toFixed(1)}%;background:linear-gradient(90deg,${dotColor},${dotColor}cc);"></div>
                </div>
                <div class="agy-hs-model-sub">
                  <span class="agy-hs-model-meta-left">${escapeHtmlAttr(m.provider)} · ${m.calls} 次${retryNote}</span>
                  <span>入 ${formatCompactTokens(mInTotal, 1)} (缓 ${formatCompactTokens(m.cacheReadTokens, 1)}) · 出 ${formatCompactTokens(m.outputTokens, 1)}${thinkNote}</span>
                </div>
                <div class="agy-hs-m-model-metrics">
                  <span>缓存率 <strong>${formatPercent1(m.cacheHitRate)}</strong></span>
                  <span>TTFT <strong>${formatLatencySec(m.avgTtftSec)}</strong></span>
                  <span>${m.tpsIsEndToEnd ? '均速' : 'TPS'} <strong>${formatTps1(m.avgTps, { emptyText: '-' })}</strong></span>
                  <span>均耗 <strong>${formatLatencySec(m.avgReqDurSec)}</strong></span>
                  ${costMetricHtml}
                </div>
              </article>`;
          })
          .join('');

  return `
    <section class="agy-hs-panel agy-hs-models-panel">
      <div class="agy-hs-panel-head">
        <div class="agy-hs-panel-title">${ICONS.database}<span>各模型用量与性能明细</span></div>
        <div class="agy-hs-panel-meta">
          <span>共 <strong>${models.length}</strong> 个模型规格</span>
          <span>区间合计 <strong>${formatExactNumber(stats.totalTokens)}</strong> tok</span>
        </div>
      </div>
      <div class="agy-hs-m-model-grid">${cardsHtml}</div>
    </section>`;
}

/**
 * 渲染底部拓展洞察（协同结构、输出构成、工作区排行与高消耗会话 Top 榜）
 */
function renderInsightsPanelHtml(stats, activeWorkspaceFilter = '', options = {}) {
  const rb = stats.roleBreakdown || {
    mainConvCount: 0,
    subConvCount: 0,
    mainTokens: 0,
    subTokens: 0,
    mainCalls: 0,
    subCalls: 0
  };
  const mainShare = stats.totalTokens > 0 ? (rb.mainTokens / stats.totalTokens) * 100 : 0;
  const subShare = stats.totalTokens > 0 ? (rb.subTokens / stats.totalTokens) * 100 : 0;

  const thinkShare = Math.min(100, Math.max(0, stats.thinkingSharePercent || 0));
  const normalOutTokens = Math.max(0, (stats.outputTokens || 0) - (stats.thinkingOutputTokens || 0));
  const normalOutShare = stats.outputTokens > 0 ? 100 - thinkShare : 0;

  const topWsList = (stats.topWorkspaces || []).slice(0, 5);
  const maxWsTok = Math.max(1, ...topWsList.map((w) => w.totalTokens || 0));
  const wsRowsHtml =
    topWsList.length === 0
      ? `<div style="font-size:11.5px;color:var(--muted-foreground,#8b949e);padding:4px 0;">当前时段暂无活跃工作区记录</div>`
      : topWsList
          .map((w, idx) => {
            const barW = Math.max(4, Math.min(100, ((w.totalTokens || 0) / maxWsTok) * 100)).toFixed(1);
            const isSelected = Boolean(activeWorkspaceFilter && activeWorkspaceFilter === w.workspaceName);
            const tip = `${w.workspaceName} · 占比 ${formatPercent1(w.sharePercent)} · ${w.convCount} 会话 · 缓存命中 ${formatPercent1(w.cacheHitRate)}\n点击${isSelected ? '取消' : '按此工作区'}下钻筛选`;
            return `
            <button type="button" class="agy-hs-rank-row agy-hs-rank-clickable ${isSelected ? 'is-selected' : ''}" data-hs-workspace-filter="${escapeHtmlAttr(w.workspaceName)}" title="${escapeHtmlAttr(tip)}">
              <div class="agy-hs-rank-bg agy-hs-rank-bg-blue" style="width:${barW}%"></div>
              <div class="agy-hs-rank-left">
                <span style="color:var(--muted-foreground,#8b949e);width:14px;flex-shrink:0;">${idx + 1}.</span>
                <span class="agy-hs-rank-title">${escapeHtmlAttr(w.workspaceName)}</span>
                <span class="agy-hs-rank-meta">${w.convCount}会话 · 缓 ${formatPercent1(w.cacheHitRate)}</span>
              </div>
              <span class="agy-hs-rank-val" style="color:#3b82f6;">${formatCompactTokens(w.totalTokens, 1)}</span>
            </button>`;
          })
          .join('');

  const topConvList = (stats.topConversations || []).slice(0, 6);
  const maxConvTok = Math.max(1, ...topConvList.map((c) => c.totalTokens || 0));
  const convRowsHtml =
    topConvList.length === 0
      ? `<div style="font-size:11.5px;color:var(--muted-foreground,#8b949e);padding:4px 0;">当前时段暂无活跃会话记录</div>`
      : topConvList
          .map((c) =>
            renderConversationRowHtml(c, maxConvTok, {
              showWorkspace: false,
              copiedConvId: options.copiedConvId || '',
              enableCostEstimate: options.enableCostEstimate,
              costRates: options.costRates
            })
          )
          .join('');

  return `
    <div class="agy-hs-insights-grid">
      <section class="agy-hs-panel">
        <div class="agy-hs-panel-head">
          <div class="agy-hs-panel-title">${ICONS.subagent}<span>智能体协同与思考深度结构</span></div>
          <span class="agy-hs-pill-tag">${rb.mainConvCount} 主会话 · ${rb.subConvCount} 子代理</span>
        </div>

        <div class="agy-hs-insight-box">
          <div style="display:flex;align-items:center;justify-content:space-between;font-size:12px;">
            <span style="font-weight:500;color:var(--foreground,#e6edf3);">主会话 vs Subagent / Swarm 消耗占比</span>
            <span style="color:var(--muted-foreground,#8b949e);font-size:11px;">共 ${stats.totalCalls} 次推理</span>
          </div>
          <div class="agy-hs-kpi-bar">
            <div class="agy-hs-kpi-bar-seg" style="width:${mainShare.toFixed(1)}%;background:#3b82f6;"></div>
            <div class="agy-hs-kpi-bar-seg" style="width:${subShare.toFixed(1)}%;background:#a855f7;"></div>
          </div>
          <div class="agy-hs-kpi-sub">
            <span>主会话 <strong style="color:#3b82f6;">${formatCompactTokens(rb.mainTokens, 1)}</strong> (${formatPercent1(mainShare)}, ${rb.mainCalls}次)</span>
            <span>子代理 <strong style="color:#a855f7;">${formatCompactTokens(rb.subTokens, 1)}</strong> (${formatPercent1(subShare)}, ${rb.subCalls}次)</span>
          </div>
        </div>

        <div class="agy-hs-insight-box">
          <div style="display:flex;align-items:center;justify-content:space-between;font-size:12px;">
            <span style="font-weight:500;color:var(--foreground,#e6edf3);">生成输出构成（思考推理 vs 最终回复）</span>
            <span style="color:var(--muted-foreground,#8b949e);font-size:11px;">总输出 ${formatCompactTokens(stats.outputTokens, 1)}</span>
          </div>
          <div class="agy-hs-kpi-bar">
            <div class="agy-hs-kpi-bar-seg" style="width:${thinkShare.toFixed(1)}%;background:#f59e0b;"></div>
            <div class="agy-hs-kpi-bar-seg" style="width:${normalOutShare.toFixed(1)}%;background:#10b981;"></div>
          </div>
          <div class="agy-hs-kpi-sub">
            <span>思考推理 <strong style="color:#f59e0b;">${formatCompactTokens(stats.thinkingOutputTokens, 1)}</strong> (${formatPercent1(thinkShare)})</span>
            <span>正文与工具输出 <strong style="color:#10b981;">${formatCompactTokens(normalOutTokens, 1)}</strong> (${formatPercent1(normalOutShare)})</span>
          </div>
        </div>

        <div style="display:flex;flex-direction:column;gap:5px;margin-top:2px;">
          <div style="font-size:11px;color:var(--muted-foreground,#8b949e);font-weight:500;">活跃工作区排行（点击可下钻筛选）</div>
          ${wsRowsHtml}
        </div>
      </section>

      <section class="agy-hs-panel">
        <div class="agy-hs-panel-head">
          <div class="agy-hs-panel-title">${ICONS.advanced}<span>时段高消耗会话 Top 榜</span></div>
          <span class="agy-hs-pill-tag">${stats.activeSessionsCount} 个活跃会话 · 点击跳转/复制</span>
        </div>
        <div style="display:flex;flex-direction:column;gap:5px;">
          ${convRowsHtml}
        </div>
      </section>
    </div>`;
}

/** 转义 Markdown 表格单元格中的竖线与换行，防止破坏表格列结构 */
function escapeMarkdownTableCell(val) {
  return String(val ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|');
}

/** 生成当前选定时间段的 Markdown 使用汇总报告（统一一位小数） */
function buildSummaryMarkdownReport(stats, bounds, filterInfo = {}) {
  const models = [...(stats.modelBreakdown || [])].sort((a, b) => b.totalTokens - a.totalTokens);
  const filterTags = [];
  if (filterInfo.accountLabel) filterTags.push(`账号: ${filterInfo.accountLabel}`);
  if (filterInfo.workspaceFilter) filterTags.push(`工作区: ${filterInfo.workspaceFilter}`);
  if (filterInfo.drilldownLabel) filterTags.push(`下钻时段: ${filterInfo.drilldownLabel}`);

  const costLines = [];
  if (filterInfo.enableCostEstimate) {
    const cost = calculateLocalEstimatedCost(stats, filterInfo.costRates);
    costLines.push(
      `- **本地估算费用 (仅供参考)**: ${formatUsdCost(cost.totalUsd)} (未命中输入 ${formatUsdCost(cost.uncachedInputUsd)} · 缓读 ${formatUsdCost(cost.cacheReadUsd)} · 缓写 ${formatUsdCost(cost.cacheWriteUsd)} · 输出 ${formatUsdCost(cost.outputUsd)})`
    );
  }

  const lines = [
    `# Antigravity 全局使用汇总 (${bounds.presetLabel})`,
    `- **统计时段**: ${formatRangeTimeCompact(bounds.startMs)} ~ ${formatRangeTimeCompact(bounds.endMs)}`,
    ...(filterTags.length > 0 ? [`- **筛选条件**: ${filterTags.join(' · ')}`] : []),
    `- **活跃会话 / 总调用**: ${stats.activeSessionsCount} 个会话 / ${stats.totalCalls} 次有效请求${stats.totalFailedCalls > 0 ? `（另 ${stats.totalFailedCalls} 次空输出/失败重试）` : ''}`,
    `- **Token 总用量**: ${formatExactNumber(stats.totalTokens)} (${formatCompactTokens(stats.totalTokens, 1)})`,
    `  - 未缓存输入: ${formatExactNumber(stats.uncachedInputTokens)} · 缓存读取: ${formatExactNumber(stats.cacheReadTokens)} · 缓存写入: ${formatExactNumber(stats.cacheCreationTokens)} · 输出: ${formatExactNumber(stats.outputTokens)}`,
    ...costLines,
    `- **总体缓存率**: ${formatPercent1(stats.cacheHitRate)}`,
    `- **TTFT**: 均值 ${formatLatencySec(stats.avgTtftSec)} · P50 ${formatLatencySec(stats.p50TtftSec)} · P90 ${formatLatencySec(stats.p90TtftSec)} · P95 ${formatLatencySec(stats.p95TtftSec)}`,
    `- **生成吞吐与耗时**: 平均单次耗时 ${formatLatencySec(stats.avgReqDurSec)} · 累计模型耗时 ${formatDurationZh(stats.totalModelDurationSec)} · ${stats.tpsIsEndToEnd ? '平均端到端速率' : '平均吞吐'} ${formatTps1(stats.avgTps)}`,
    '',
    '## 各模型用量明细',
    '| 模型规格 | 思考等级 | 调用 | 总 Token | 占比 | 缓存率 | TTFT | TPS | 单次均耗 |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
  ];

  for (const m of models) {
    lines.push(
      `| ${escapeMarkdownTableCell(m.exactModel)} | ${escapeMarkdownTableCell(m.thinkingLevel || '-')} | ${m.calls} | ${formatExactNumber(m.totalTokens)} | ${formatPercent1(m.sharePercent)} | ${formatPercent1(m.cacheHitRate)} | ${formatLatencySec(m.avgTtftSec)} | ${formatTps1(m.avgTps, { emptyText: '-' })} | ${formatLatencySec(m.avgReqDurSec)} |`
    );
  }

  return lines.join('\n');
}

module.exports = {
  calcHeatmapLevel,
  renderHeatmapInspectorInnerHtml,
  renderHeatmapPanelHtml,
  renderTrendTooltipHtml,
  renderTrendPanelHtml,
  renderConversationRowHtml,
  renderDrilldownPanelHtml,
  renderCostEstimateBannerHtml,
  renderModelsPanelHtml,
  renderInsightsPanelHtml,
  escapeMarkdownTableCell,
  buildSummaryMarkdownReport
};
