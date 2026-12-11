'use strict';

const { appState } = require('../../core/state');
const {
  formatCompactTokens,
  formatExactNumber,
  formatPercent1,
  formatTps1,
  formatDurationZh,
  formatRangeTimeCompact,
  formatLatencySec,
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
function renderHeatmapInspectorInnerHtml(dayObj) {
  if (!dayObj) {
    return `<span style="color:var(--muted-foreground,#8b949e);">悬停或点击上方任意日期格子，查看当天详细用量与主力模型</span>`;
  }
  const weekdayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const wd = weekdayNames[dayObj.dateObj.getDay()] || '';
  const cacheStr = dayObj.totalTokens > 0 ? formatPercent1(dayObj.cacheHitRate) : '-';
  const outStr = dayObj.outputTokens > 0 ? formatCompactTokens(dayObj.outputTokens, 1) : '0';
  const topModelStr = dayObj.topModel && dayObj.topModel !== '-' ? dayObj.topModel : '无';

  return `
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
      <span style="font-weight:600;color:var(--foreground,#e6edf3);">${escapeHtmlAttr(dayObj.dayKey)} (${wd})</span>
      <span class="agy-hs-pill-tag">总用量 <strong style="color:#a855f7;">${formatCompactTokens(dayObj.totalTokens, 1)}</strong> (${formatExactNumber(dayObj.totalTokens)} tok)</span>
    </div>
    <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;font-size:11.5px;color:var(--muted-foreground,#8b949e);">
      <span>调用 <strong style="color:var(--foreground,#e6edf3);">${dayObj.calls}</strong> 次</span>
      <span>会话 <strong style="color:var(--foreground,#e6edf3);">${dayObj.sessionsCount}</strong> 个</span>
      <span>输出 <strong style="color:var(--foreground,#e6edf3);">${outStr}</strong></span>
      <span>缓存率 <strong style="color:#3b82f6;">${cacheStr}</strong></span>
      <span>主力模型 <strong style="color:var(--foreground,#e6edf3);font-family:ui-monospace,monospace;">${escapeHtmlAttr(topModelStr)}</strong></span>
    </div>
  `;
}

/** 渲染月度使用热力图 */
function renderHeatmapPanelHtml(stats) {
  const summaryState = appState.summaryState;
  const days = stats.dailySeries || [];
  if (days.length === 0) return '';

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
        return `
          <button type="button" class="agy-hs-hm-cell agy-hs-hm-lvl-${lvl} ${isSel ? 'selected' : ''}" data-hs-day-key="${escapeHtmlAttr(d.dayKey)}" title="${escapeHtmlAttr(`${d.dayKey} · ${formatExactNumber(d.totalTokens)} tok · ${d.calls} 次调用`)}">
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
      .map(() => `<div class="agy-hs-hm-sq agy-hs-hm-lvl-0" style="opacity:0.18;cursor:default;"></div>`)
      .join('');
    const daySquares = days
      .map((d) => {
        const lvl = calcHeatmapLevel(d.totalTokens, maxTok, nonZero);
        const isSel = selectedDay && selectedDay.dayKey === d.dayKey;
        return `<div class="agy-hs-hm-sq agy-hs-hm-lvl-${lvl} ${isSel ? 'selected' : ''}" data-hs-day-key="${escapeHtmlAttr(d.dayKey)}" title="${escapeHtmlAttr(`${d.dayKey} · ${formatExactNumber(d.totalTokens)} tok`)}"></div>`;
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
        ${renderHeatmapInspectorInnerHtml(selectedDay)}
      </div>
    </section>`;
}

/** 根据模型名解析品牌指示点颜色 */
function resolvePanelModelDotColor(modelId = '') {
  const lower = String(modelId).toLowerCase();
  if (/claude|sonnet|opus|haiku/i.test(lower)) return '#f59e0b';
  if (/gpt|o1-|o3-|openai/i.test(lower)) return '#10b981';
  if (/flash|lite/i.test(lower)) return '#06b6d4';
  return '#3b82f6';
}

/** 渲染时段流量趋势柱状图（支持 Token / 调用次数 / 缓存命中率 三维度切换） */
function renderTrendPanelHtml(stats, bounds) {
  const useHourly = appState.summaryState.preset === '24h' || bounds.spanDays <= 2;
  const metric = appState.summaryState.trendMetric || 'tokens';
  const rawBuckets = useHourly ? stats.hourlySeries || [] : stats.dailySeries || [];
  if (rawBuckets.length === 0) return '';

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
        .map((b) => {
          const label = useHourly ? b.fullLabel : b.dayKey;
          const isPeak = peakBucket && b === peakBucket;
          const title = `${label}\n总计: ${formatExactNumber(b.totalTokens)} tok (${b.calls} 次调用)\n缓存命中率: ${b.totalTokens > 0 ? formatPercent1(b.cacheHitRate) : '-'}\n缓存命中读取: ${formatExactNumber(b.cacheReadTokens)} tok\n新输入+缓写+输出: ${formatExactNumber(b.activeTokens)} tok`;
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
            <div class="agy-hs-chart-col ${isPeak ? 'agy-hs-chart-col-peak' : ''}" title="${escapeHtmlAttr(title)}">
              <div class="agy-hs-chart-bar-wrap">${innerSegs}</div>
            </div>`;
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
    ? appState.summaryState.preset === '24h'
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

  return `
    <section class="agy-hs-panel">
      <div class="agy-hs-panel-head">
        <div class="agy-hs-panel-title">${ICONS.chart}<span>${escapeHtmlAttr(headingText)}</span></div>
        <div class="agy-hs-panel-meta">
          ${legendHtml}
          ${peakBadgeHtml}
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

/** 渲染时段内各官方具体模型用量与性能细分卡片（纯净真实遥测，零估算误差） */
function renderModelsPanelHtml(stats) {
  const models = [...(stats.modelBreakdown || [])].sort((a, b) => b.totalTokens - a.totalTokens);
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
function renderInsightsPanelHtml(stats, activeWorkspaceFilter = '') {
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
          .map((c) => {
            const barW = Math.max(4, Math.min(100, ((c.totalTokens || 0) / maxConvTok) * 100)).toFixed(1);
            return `
            <div class="agy-hs-rank-row" title="${escapeHtmlAttr(`${c.title}\n工作区: ${c.workspaceName}\n总用量: ${formatExactNumber(c.totalTokens)} tok (${c.calls} 次调用)\n缓存命中: ${formatPercent1(c.cacheHitRate)}`)}">
              <div class="agy-hs-rank-bg agy-hs-rank-bg-purple" style="width:${barW}%"></div>
              <div class="agy-hs-rank-left">
                <span class="agy-hs-role-badge ${c.isSubagent ? 'agy-hs-role-sub' : 'agy-hs-role-main'}">${c.isSubagent ? '子代理' : '主会话'}</span>
                <span class="agy-hs-rank-title">${escapeHtmlAttr(c.title)}</span>
                <span class="agy-hs-rank-meta">${c.calls}次 · 缓 ${formatPercent1(c.cacheHitRate)}</span>
              </div>
              <span class="agy-hs-rank-val" style="color:#a855f7;">${formatCompactTokens(c.totalTokens, 1)}</span>
            </div>`;
          })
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
          <span class="agy-hs-pill-tag">${stats.activeSessionsCount} 个活跃会话</span>
        </div>
        <div style="display:flex;flex-direction:column;gap:5px;">
          ${convRowsHtml}
        </div>
      </section>
    </div>`;
}

/** 生成当前选定时间段的 Markdown 使用汇总报告（统一一位小数） */
function buildSummaryMarkdownReport(stats, bounds, filterInfo = {}) {
  const models = [...(stats.modelBreakdown || [])].sort((a, b) => b.totalTokens - a.totalTokens);
  const filterTags = [];
  if (filterInfo.accountLabel) filterTags.push(`账号: ${filterInfo.accountLabel}`);
  if (filterInfo.workspaceFilter) filterTags.push(`工作区: ${filterInfo.workspaceFilter}`);

  const lines = [
    `# Antigravity 全局使用汇总 (${bounds.presetLabel})`,
    `- **统计时段**: ${formatRangeTimeCompact(bounds.startMs)} ~ ${formatRangeTimeCompact(bounds.endMs)}`,
    ...(filterTags.length > 0 ? [`- **筛选条件**: ${filterTags.join(' · ')}`] : []),
    `- **活跃会话 / 总调用**: ${stats.activeSessionsCount} 个会话 / ${stats.totalCalls} 次有效请求${stats.totalFailedCalls > 0 ? `（另 ${stats.totalFailedCalls} 次空输出/失败重试）` : ''}`,
    `- **Token 总用量**: ${formatExactNumber(stats.totalTokens)} (${formatCompactTokens(stats.totalTokens, 1)})`,
    `  - 未缓存输入: ${formatExactNumber(stats.uncachedInputTokens)} · 缓存读取: ${formatExactNumber(stats.cacheReadTokens)} · 缓存写入: ${formatExactNumber(stats.cacheCreationTokens)} · 输出: ${formatExactNumber(stats.outputTokens)}`,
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
      `| ${m.exactModel} | ${m.thinkingLevel || '-'} | ${m.calls} | ${formatExactNumber(m.totalTokens)} | ${formatPercent1(m.sharePercent)} | ${formatPercent1(m.cacheHitRate)} | ${formatLatencySec(m.avgTtftSec)} | ${formatTps1(m.avgTps, { emptyText: '-' })} | ${formatLatencySec(m.avgReqDurSec)} |`
    );
  }

  return lines.join('\n');
}

module.exports = {
  calcHeatmapLevel,
  renderHeatmapInspectorInnerHtml,
  renderHeatmapPanelHtml,
  renderTrendPanelHtml,
  renderModelsPanelHtml,
  renderInsightsPanelHtml,
  buildSummaryMarkdownReport
};
