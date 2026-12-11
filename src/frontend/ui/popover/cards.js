'use strict';

const { appState } = require('../../core/state');
const { getSettings } = require('../../core/settings-store');
const {
  formatCompactTokens,
  formatExactNumber,
  formatPercent1,
  formatTps1,
  formatDurationZh,
  formatLatencySec,
  escapeHtmlAttr
} = require('../../core/formatters');
const { ICONS } = require('../../core/icons');
const { resolveCurrentAccountWindowUsage } = require('../../engines/account-usage');

/** 根据模型 ID 选择品牌色点颜色 */
function resolveModelDotColor(modelId = '') {
  const lower = String(modelId).toLowerCase();
  if (/claude|sonnet|opus|haiku/i.test(lower)) return '#f59e0b';
  if (/gpt|o1-|o3-|openai/i.test(lower)) return '#10b981';
  if (/flash|lite/i.test(lower)) return '#06b6d4';
  return '#3b82f6';
}

/** 计算上下文进度条各分段宽度百分比（仅 tokens > 0 渲染，超限时等比缩放） */
function computeContextBarWidths(stats) {
  const maxCtx = Math.max(1, Number(stats?.maxContextTokens) || 0, Number(stats?.usedContextTokens) || 0);
  const raw = [
    { key: 'sys', tokens: Math.max(0, Number(stats?.systemPromptTokens) || 0) },
    { key: 'tool', tokens: Math.max(0, Number(stats?.toolDefTokens) || 0) },
    { key: 'msg', tokens: Math.max(0, Number(stats?.conversationTokens) || 0) },
    { key: 'other', tokens: Math.max(0, Number(stats?.otherContextTokens) || 0) }
  ];
  const widths = { sys: 0, tool: 0, msg: 0, other: 0 };
  const totalUsedPct = Math.min(
    100,
    Math.max(0, ((Number(stats?.usedContextTokens) || 0) / maxCtx) * 100)
  );
  let sum = 0;
  for (const item of raw) {
    if (item.tokens <= 0) continue;
    const pct = Math.max(0.8, (item.tokens / maxCtx) * 100);
    widths[item.key] = pct;
    sum += pct;
  }
  const cap = Math.max(totalUsedPct, sum > 0 && totalUsedPct === 0 ? sum : totalUsedPct);
  if (sum > 100 || (cap > 0 && sum > cap + 1.5)) {
    const target = Math.min(100, Math.max(cap, 0.8));
    const scale = target / sum;
    widths.sys *= scale;
    widths.tool *= scale;
    widths.msg *= scale;
    widths.other *= scale;
  }
  return widths;
}

/** 渲染 Token 高级明细中的官方具体型号卡片列表（含缓存命中率、TTFT 与流式 TPS） */
function renderModelBreakdownItemsHtml(models = []) {
  if (!models || models.length === 0) {
    return `<div style="color:var(--muted-foreground,#8b949e);font-size:11.5px;text-align:center;padding:8px 0;">暂无型号用量数据</div>`;
  }
  return models
    .map((m) => {
      const pctStr = formatPercent1(m.sharePercent);
      const exactId = m.exactModel || m.responseModel || 'gemini';
      const dotColor = resolveModelDotColor(exactId);
      const effortLabel = m.thinkingLevel
        ? m.thinkingLevel.includes('思考')
          ? m.thinkingLevel
          : `思考 ${m.thinkingLevel}`
        : '';
      const secondaryBadgeHtml = effortLabel
        ? `<span class="agy-hs-effort-badge">${escapeHtmlAttr(effortLabel)}</span>`
        : `<span>${escapeHtmlAttr(m.provider)}</span>`;
      const mTotalIn = m.uncachedInputTokens + m.cacheReadTokens + m.cacheCreationTokens;
      const mHitRate =
        typeof m.cacheHitRate === 'number'
          ? m.cacheHitRate
          : mTotalIn > 0
            ? (m.cacheReadTokens / mTotalIn) * 100
            : 0;

      const tooltipParts = [`官方型号: ${exactId}`];
      if (m.thinkingLevel) tooltipParts.push(`思考等级: ${m.thinkingLevel}`);
      tooltipParts.push(`提供方: ${m.provider}`);
      tooltipParts.push(`缓存命中率: ${formatPercent1(mHitRate)}`);
      if (m.thinkingTokens > 0) {
        tooltipParts.push(`思考输出: ${formatExactNumber(m.thinkingTokens)} tok`);
      }

      return `
        <div class="agy-hs-model-card" title="${escapeHtmlAttr(tooltipParts.join(' · '))}">
          <div class="agy-hs-model-top">
            <span class="agy-hs-model-name">
              <span class="agy-hs-model-dot" style="background:${dotColor};"></span>
              <span class="agy-hs-model-name-text">${escapeHtmlAttr(exactId)}</span>
            </span>
            <span class="agy-hs-model-tok">${formatExactNumber(m.totalTokens)} tok</span>
          </div>
          <div class="agy-hs-model-bar">
            <div class="agy-hs-model-bar-fill" style="width:${Math.max(m.totalTokens > 0 ? 2 : 0, Math.min(100, m.sharePercent)).toFixed(1)}%;background:${dotColor};"></div>
          </div>
          <div class="agy-hs-model-sub">
            <span class="agy-hs-model-meta-left">${secondaryBadgeHtml}<span>· ${m.callCount} 次</span></span>
            <span>入 ${formatCompactTokens(mTotalIn, 1)} · 出 ${formatCompactTokens(m.outputTokens, 1)} (${pctStr})</span>
          </div>
          <div class="agy-hs-model-micro">
            <span>缓存 <strong>${formatPercent1(mHitRate)}</strong></span>
            <span>TTFT <strong>${formatLatencySec(m.avgTtftSec)}</strong></span>
            <span>${m.tpsIsEndToEnd ? '均速' : 'TPS'} <strong>${formatTps1(m.avgTps, { emptyText: '-' })}</strong></span>
          </div>
        </div>`;
    })
    .join('');
}

/** 渲染会话统计高级面板中的工具耗时 Top 列表 */
function renderToolBreakdownItemsHtml(tools = []) {
  if (!tools || tools.length === 0) {
    return `<div style="color:var(--muted-foreground,#8b949e);font-size:11.5px;text-align:center;padding:8px 0;">当前会话暂无工具调用记录</div>`;
  }
  const maxDur = Math.max(0.1, ...tools.map((t) => Number(t.durationSec) || 0));
  return tools
    .slice(0, 30)
    .map((t) => {
      const barW = Math.max(t.durationSec > 0 ? 3 : 0, Math.min(100, (t.durationSec / maxDur) * 100)).toFixed(1);
      const errTag = t.errorCount > 0 ? `<span class="agy-hs-tool-err">${t.errorCount} 错</span>` : '';
      const avgSec = t.calls > 0 ? t.durationSec / t.calls : 0;
      const tip = `${t.toolName} · 调用 ${t.calls} 次${t.errorCount > 0 ? ` (${t.errorCount} 次失败)` : ''} · 累计 ${formatDurationZh(t.durationSec)} · 单次均耗 ${formatLatencySec(avgSec)}`;
      return `
        <div class="agy-hs-tool-item" title="${escapeHtmlAttr(tip)}">
          <div class="agy-hs-tool-bg" style="width:${barW}%"></div>
          <span class="agy-hs-tool-name">${escapeHtmlAttr(t.toolName)}${errTag}</span>
          <span class="agy-hs-tool-meta">${t.calls} 次 · <strong>${formatLatencySec(t.durationSec) === '-' ? '0.0s' : formatLatencySec(t.durationSec)}</strong></span>
        </div>`;
    })
    .join('');
}

function renderQuotaUsageMetricCardHtml(title, winStats, accentClass) {
  const tok = winStats?.totalTokens || 0;
  const calls = winStats?.calls || 0;
  const hitRate = winStats?.cacheHitRate || 0;
  const hitText = tok > 0 ? formatPercent1(hitRate) : '--';
  const hitBarW = tok > 0 ? Math.max(2, Math.min(100, hitRate)).toFixed(1) : '0.0';
  const totalIn = winStats?.totalInputTokens || 0;
  const outTok = winStats?.outputTokens || 0;

  const tip =
    tok > 0
      ? `${title}\n总计: ${formatExactNumber(tok)} tok (${calls} 次请求)\n缓存命中率: ${formatPercent1(hitRate)}\n未缓存输入: ${formatExactNumber(winStats.uncachedInputTokens || 0)} · 缓存读取: ${formatExactNumber(winStats.cacheReadTokens || 0)}${winStats.cacheCreationTokens > 0 ? ` · 缓存写入: ${formatExactNumber(winStats.cacheCreationTokens)}` : ''}\n输出: ${formatExactNumber(outTok)}${winStats.thinkingOutputTokens > 0 ? ` (含思考 ${formatExactNumber(winStats.thinkingOutputTokens)})` : ''}`
      : `${title}内当前账号暂无消耗记录`;

  return `
    <div class="agy-hs-qpop-usage-card ${accentClass}" title="${escapeHtmlAttr(tip)}">
      <div class="agy-hs-qpop-usage-head">
        <span class="agy-hs-qpop-usage-title">${escapeHtmlAttr(title)}</span>
        <span class="agy-hs-qpop-usage-calls">${calls} 次</span>
      </div>
      <div class="agy-hs-qpop-usage-tok">
        <strong>${tok > 0 ? formatCompactTokens(tok, 1) : '0'}</strong>
        <span>tok</span>
      </div>
      <div class="agy-hs-qpop-usage-cache-row">
        <span>缓存率</span>
        <strong class="agy-hs-qpop-usage-cache-val">${hitText}</strong>
      </div>
      <div class="agy-hs-qpop-usage-bar">
        <div class="agy-hs-qpop-usage-fill" style="width:${hitBarW}%"></div>
      </div>
      <div class="agy-hs-qpop-usage-io">
        <span>入 ${formatCompactTokens(totalIn, 1)}</span>
        <span>出 ${formatCompactTokens(outTok, 1)}</span>
      </div>
    </div>`;
}

/** 渲染配额浮窗高级区中的各模型/窗口配额桶明细列表 */
function renderQuotaBucketsBreakdownHtml(groups = []) {
  if (!Array.isArray(groups) || groups.length === 0) return '';
  const rowsHtml = groups
    .map((g) => {
      const clrCls = `agy-hs-q-clr-${g.statusLevel || 'normal'}`;
      const bgCls = `agy-hs-q-bg-${g.statusLevel || 'normal'}`;
      const pctStr = formatPercent1(g.remainingPercent);
      const resetBrief = g.countdownText || g.resetClockText || (g.disabled ? '暂时受限' : '');
      const tagHtml = g.windowLabel
        ? `<span class="agy-hs-qpop-win-tag">${escapeHtmlAttr(g.windowLabel)}</span>`
        : '';
      const tip = `${g.displayName}${g.windowLabel ? ` (${g.windowLabel})` : ''} · 剩余 ${pctStr} / 已用 ${formatPercent1(g.usedPercent)}${g.resetFullText ? ` · ${g.resetFullText}` : ''}`;
      return `
        <div class="agy-hs-qpop-bucket-row" title="${escapeHtmlAttr(tip)}">
          <div class="agy-hs-qpop-bucket-top">
            <span class="agy-hs-qpop-bucket-name"><span>${escapeHtmlAttr(g.displayName)}</span>${tagHtml}</span>
            <strong class="agy-hs-qpop-bucket-pct ${clrCls}">${pctStr}</strong>
          </div>
          <div class="agy-hs-qpop-usage-bar">
            <div class="agy-hs-qpop-fill ${bgCls}" style="width:${pctStr}"></div>
          </div>
          ${resetBrief ? `<div class="agy-hs-qpop-bucket-sub">${escapeHtmlAttr(resetBrief)}</div>` : ''}
        </div>`;
    })
    .join('');

  return `
    <div class="agy-hs-qpop-buckets-wrap">
      <div class="agy-hs-qpop-adv-toolbar" style="margin-top:9px;margin-bottom:6px;">
        <span class="agy-hs-qpop-adv-label">配额桶明细 (${groups.length})</span>
        <span class="agy-hs-qpop-adv-scope">实时余量</span>
      </div>
      <div class="agy-hs-scroll-list agy-hs-qpop-buckets-list">${rowsHtml}</div>
    </div>`;
}

/** 渲染配额浮窗「高级显示」内部：统计当前登录账号 5h/本周 Token 消耗与各配额桶明细 */
function renderQuotaAdvancedBodyHtml(quotaVm) {
  const usage = resolveCurrentAccountWindowUsage(quotaVm);
  const scopeTag = usage.isMultiAccountIsolated ? '已按账号隔离' : '当前账号统计';
  const bucketsHtml = renderQuotaBucketsBreakdownHtml(quotaVm?.groups || []);

  return `
    <div class="agy-hs-qpop-adv-toolbar">
      <span class="agy-hs-qpop-adv-label">当前账号 Token 消耗</span>
      <span class="agy-hs-qpop-adv-scope">${escapeHtmlAttr(scopeTag)}</span>
    </div>
    <div class="agy-hs-qpop-usage-grid">
      ${renderQuotaUsageMetricCardHtml(usage.window5h.label, usage.window5h, 'agy-hs-qpop-usage-5h')}
      ${renderQuotaUsageMetricCardHtml(usage.windowWeek.label, usage.windowWeek, 'agy-hs-qpop-usage-wk')}
    </div>
    ${bucketsHtml}
  `;
}

/** 渲染单个额度窗口主卡片（5h 滚动额度 / 每周总额度） */
function renderQuotaWindowCardHtml(title, tag, bucket, emptyHint) {
  if (!bucket) {
    return `
      <div class="agy-hs-qpop-card agy-hs-qpop-card-empty">
        <div class="agy-hs-qpop-card-top">
          <span class="agy-hs-qpop-card-title">
            <span>${escapeHtmlAttr(title)}</span>
            <span class="agy-hs-qpop-win-tag">${escapeHtmlAttr(tag)}</span>
          </span>
          <span class="agy-hs-qpop-card-muted">未限制 / 未返回</span>
        </div>
        <div class="agy-hs-qpop-card-sub">
          <span>${escapeHtmlAttr(emptyHint)}</span>
        </div>
      </div>`;
  }

  const clrCls = `agy-hs-q-clr-${bucket.statusLevel || 'normal'}`;
  const bgCls = `agy-hs-q-bg-${bucket.statusLevel || 'normal'}`;
  const remStr = formatPercent1(bucket.remainingPercent);
  const usedStr = formatPercent1(bucket.usedPercent);
  const resetStr = bucket.resetFullText || (bucket.disabled ? '配额已耗尽' : '滚动窗口自动恢复');
  const amtNote = bucket.remainingAmount ? ` · 余 ${escapeHtmlAttr(bucket.remainingAmount)}` : '';

  return `
    <div class="agy-hs-qpop-card">
      <div class="agy-hs-qpop-card-top">
        <span class="agy-hs-qpop-card-title">
          <span class="agy-hs-qpop-status-dot ${bgCls}"></span>
          <span>${escapeHtmlAttr(title)}</span>
          <span class="agy-hs-qpop-win-tag">${escapeHtmlAttr(tag)}</span>
        </span>
        <span class="agy-hs-qpop-card-metrics">
          <span class="agy-hs-qpop-used-pill">已用 ${usedStr}</span>
          <strong class="agy-hs-qpop-pct ${clrCls}">${remStr}</strong>
        </span>
      </div>
      <div class="agy-hs-qpop-bar">
        <div class="agy-hs-qpop-fill ${bgCls}" style="width:${remStr}"></div>
      </div>
      <div class="agy-hs-qpop-card-sub">
        <span>${bucket.disabled ? '暂时受限' : `剩余 ${remStr}${amtNote}`}</span>
        <span class="agy-hs-qpop-reset" data-hs-reset-iso="${escapeHtmlAttr(bucket.resetTime || '')}">${escapeHtmlAttr(resetStr)}</span>
      </div>
    </div>`;
}

/** 渲染卡片 0（底栏最左侧第 1 胶囊）：「账号额度」浮层 */
function renderAccountQuotaPopover(quotaVm, isRefreshing = false) {
  const isAdv = !!appState.advancedExpanded.quota;
  let syncTimeStr = isRefreshing ? '刷新中...' : '等待同步';
  if (!isRefreshing && quotaVm?.fetchedAt > 0) {
    const d = new Date(quotaVm.fetchedAt);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    syncTimeStr = `${hh}:${mm}:${ss}`;
  }

  const activeAcct = appState.activeAccountInfo;
  const maskIdentity = !!getSettings().maskAccountIdentity;
  let acctBadgeHtml = '';
  let planBadgeHtml = '';
  if (activeAcct?.displayName || activeAcct?.email) {
    if (maskIdentity) {
      acctBadgeHtml = `<span class="agy-hs-qpop-acct-badge" title="已开启隐私保护模式（账号名称与邮箱已隐藏）">已隐藏</span>`;
    } else {
      acctBadgeHtml = `<span class="agy-hs-qpop-acct-badge" title="${escapeHtmlAttr(
        `当前登录账号: ${activeAcct.email || activeAcct.displayName}${activeAcct.planName ? ` (${activeAcct.planName})` : ''}`
      )}">${escapeHtmlAttr(activeAcct.displayName)}</span>`;
      if (activeAcct.planName) {
        planBadgeHtml = `<span class="agy-hs-qpop-plan-badge" title="当前订阅计划">${escapeHtmlAttr(activeAcct.planName)}</span>`;
      }
    }
  }

  const headerHtml = `
    <div class="agy-hs-pop-header">
      <span class="agy-hs-pop-title">${ICONS.quotaBolt}<span>账号额度</span>${acctBadgeHtml}${planBadgeHtml}</span>
      <span class="agy-hs-pop-header-right">
        <span class="agy-hs-pop-subtime" data-hs-qpop-time="1">${escapeHtmlAttr(syncTimeStr)}</span>
        <button type="button" class="agy-hs-adv-btn" data-hs-quota-refresh="1" title="穿透缓存立即刷新云端额度">
          <span class="${isRefreshing ? 'agy-hs-spin' : ''}" style="display:inline-flex;">${ICONS.refresh}</span>
        </button>
        <button type="button" class="agy-hs-adv-btn ${isAdv ? 'agy-hs-adv-btn-active' : ''}" data-hs-adv-toggle="quota" title="${isAdv ? '收起高级明细' : '高级显示：查看当前账号 5h/本周 Token 消耗与各配额桶明细'}">
          ${ICONS.advanced}
        </button>
      </span>
    </div>`;

  if (!quotaVm || !quotaVm.loaded) {
    return `
      ${headerHtml}
      <div style="color:var(--muted-foreground,#8b949e);font-size:12px;text-align:center;padding:14px 0;">
        正在连接官方服务获取实时账号额度...
      </div>
    `;
  }

  if (!quotaVm.hasGroups) {
    return `
      ${headerHtml}
      <div style="color:var(--muted-foreground,#8b949e);font-size:12px;text-align:center;padding:12px 4px;">
        当前账号未返回配额上限（可能为无上限通道或尚未完成登录握手）
      </div>
    `;
  }

  const card5hHtml = renderQuotaWindowCardHtml(
    '5 小时额度',
    '5h',
    quotaVm.bucket5h,
    '当前账号未下发独立 5 小时配额窗口'
  );
  const cardWeeklyHtml = quotaVm.bucketWeekly
    ? renderQuotaWindowCardHtml('每周总额度', '7d', quotaVm.bucketWeekly, '')
    : `
      <div class="agy-hs-qpop-weekly-note">
        <span>每周总额度</span>
        <span>未返回独立周限</span>
      </div>`;

  const advInnerHtml = isAdv ? renderQuotaAdvancedBodyHtml(quotaVm) : '';

  return `
    ${headerHtml}
    <div class="agy-hs-qpop-stack">
      ${card5hHtml}
      ${cardWeeklyHtml}
    </div>
    <div class="agy-hs-adv-drawer ${isAdv ? 'agy-hs-adv-open' : ''}" data-hs-adv-drawer="quota">
      <div class="agy-hs-adv-inner">
        <div class="agy-hs-adv-section" data-hs-quota-adv-body="1">
          ${advInnerHtml}
        </div>
      </div>
    </div>
  `;
}

/** 渲染会话统计浮层主指标行（供初次渲染与原地更新复用） */
function renderSessionStatsRowsHtml(stats) {
  const toolTip =
    (stats.totalToolCalls || 0) > 0
      ? `共 ${stats.totalToolCalls} 次工具调用${stats.totalToolErrors > 0 ? `（${stats.totalToolErrors} 次失败）` : ''}，已自动合并并发重叠区间`
      : '已自动合并并发重叠工具调用区间';
  const ttftTip =
    (stats.maxTtftSec || 0) > 0
      ? `均值 ${formatLatencySec(stats.avgTtftSec)} · P50 ${formatLatencySec(stats.p50TtftSec)} · P90 ${formatLatencySec(stats.p90TtftSec)} · 最慢 ${formatLatencySec(stats.maxTtftSec)}`
      : '首次返回 Token 的平均响应耗时';
  const tpsLabel = stats.tpsIsEndToEnd ? '输出速度 (端到端)' : '输出速度 (TPS)';
  const tpsTip = stats.tpsIsEndToEnd
    ? '服务端未返回流式时长，按 总输出 / 模型总耗时 计算'
    : '按 总流式输出 / 总流式时长 计算';

  return `
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">模型用时</span>
        <span class="agy-hs-pop-val">${formatDurationZh(stats.modelDurationSec)}</span>
      </div>
      <div class="agy-hs-pop-row" title="${escapeHtmlAttr(toolTip)}">
        <span class="agy-hs-pop-label">工具调用用时${stats.totalToolCalls > 0 ? ` (${stats.totalToolCalls}次)` : ''}</span>
        <span class="agy-hs-pop-val">${formatDurationZh(stats.toolDurationSec)}</span>
      </div>
      <div class="agy-hs-pop-row" title="${escapeHtmlAttr(ttftTip)}">
        <span class="agy-hs-pop-label">首 token 平均 (TTFT)</span>
        <span class="agy-hs-pop-val">${formatDurationZh(stats.avgTtftSec)}</span>
      </div>
      ${
        stats.p50TtftSec > 0 && (stats.requestSteps?.length || 0) > 1
          ? `<div class="agy-hs-pop-row" title="${escapeHtmlAttr(ttftTip)}">
              <span class="agy-hs-pop-label">TTFT (P50 / P90)</span>
              <span class="agy-hs-pop-val">${formatLatencySec(stats.p50TtftSec)} / ${formatLatencySec(stats.p90TtftSec)}</span>
            </div>`
          : ''
      }
      <div class="agy-hs-pop-row" title="${escapeHtmlAttr(tpsTip)}">
        <span class="agy-hs-pop-label">${tpsLabel}</span>
        <span class="agy-hs-pop-val">${formatTps1(stats.avgTps)}</span>
      </div>
      ${
        stats.failedCalls > 0
          ? `<div class="agy-hs-pop-row" title="产生 0 tok 的 EOF/网络中断重试已单独记录，不计入有效请求 TTFT 与单次均耗">
              <span class="agy-hs-pop-label">空输出 / 失败重试</span>
              <span class="agy-hs-pop-val agy-hs-q-clr-warn">${stats.failedCalls} 次 · ${formatDurationZh(stats.failedDurationSec)}</span>
            </div>`
          : ''
      }`;
}

/** 渲染卡片 1：会话统计浮层（支持「请求步骤」与「工具耗时 Top」双子页签） */
function renderSessionStatsPopover(stats) {
  const isAdv = !!appState.advancedExpanded.session;
  const activeTab = appState.advancedExpanded.sessionTab === 'tools' ? 'tools' : 'steps';
  const reqSteps = stats.requestSteps || [];
  const tools = stats.toolBreakdown || [];
  const listInnerHtml = isAdv && activeTab === 'tools' ? renderToolBreakdownItemsHtml(tools) : '';

  return `
    <div class="agy-hs-pop-header">
      <span class="agy-hs-pop-title">${ICONS.gauge}<span>会话统计</span></span>
      <span class="agy-hs-pop-header-right">
        <span class="agy-hs-pop-value">${stats.turnsCount} 轮 ${stats.stepsCount} 步</span>
        <button type="button" class="agy-hs-adv-btn ${isAdv ? 'agy-hs-adv-btn-active' : ''}" data-hs-adv-toggle="session" title="${isAdv ? '收起高级明细' : '高级显示：查看每步请求耗时与工具耗时 Top'}">
          ${ICONS.advanced}
        </button>
      </span>
    </div>
    <div class="agy-hs-pop-rows">
      ${renderSessionStatsRowsHtml(stats)}
    </div>
    <div class="agy-hs-adv-drawer ${isAdv ? 'agy-hs-adv-open' : ''}" data-hs-adv-drawer="session">
      <div class="agy-hs-adv-inner">
        <div class="agy-hs-adv-section">
          <div class="agy-hs-adv-head">
            <span class="agy-hs-mini-tabs">
              <button type="button" class="agy-hs-mini-tab ${activeTab === 'steps' ? 'active' : ''}" data-hs-session-tab="steps">请求 (${reqSteps.length})</button>
              <button type="button" class="agy-hs-mini-tab ${activeTab === 'tools' ? 'active' : ''}" data-hs-session-tab="tools">工具 (${tools.length})</button>
            </span>
            <span data-hs-session-adv-col="1">${activeTab === 'tools' ? '次数 / 累计耗时' : 'TTFT / 完成用时'}</span>
          </div>
          <div class="agy-hs-scroll-list">${listInnerHtml}</div>
        </div>
      </div>
    </div>
  `;
}

/** 渲染单会话 Token 浮层内的统计行（供初次渲染与原地更新复用） */
function renderGlobalTokenRowsHtml(stats) {
  const totalIn =
    stats.totalInputTokens ??
    (stats.uncachedInputTokens || 0) +
      (stats.cacheReadTokens || 0) +
      (stats.cacheCreationTokens || 0);
  const thinkTok =
    stats.totalThinkingTokens ??
    (stats.modelBreakdown || []).reduce((s, m) => s + (m.thinkingTokens || 0), 0);
  const thinkShare =
    thinkTok > 0 && stats.outputTokens > 0
      ? Math.max(0, Math.min(100, (thinkTok / stats.outputTokens) * 100))
      : 0;
  const thinkShareStr = thinkTok > 0 && stats.outputTokens > 0 ? ` (${formatPercent1(thinkShare)})` : '';

  return `
      <div class="agy-hs-pop-row" title="Token 加权公式: 缓存读取 / (未缓存输入 + 缓存读取 + 缓存写入)">
        <span class="agy-hs-pop-label">缓存命中</span>
        <span class="agy-hs-pop-val">${formatPercent1(stats.cacheHitRate)}</span>
      </div>
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">总输入</span>
        <span class="agy-hs-pop-val">${formatExactNumber(totalIn)} tok</span>
      </div>
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">未缓存输入</span>
        <span class="agy-hs-pop-val">${formatExactNumber(stats.uncachedInputTokens)} tok</span>
      </div>
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">缓存读取</span>
        <span class="agy-hs-pop-val">${formatExactNumber(stats.cacheReadTokens)} tok</span>
      </div>
      ${
        stats.cacheCreationTokens > 0
          ? `<div class="agy-hs-pop-row">
              <span class="agy-hs-pop-label">缓存写入</span>
              <span class="agy-hs-pop-val">${formatExactNumber(stats.cacheCreationTokens)} tok</span>
            </div>`
          : ''
      }
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">输出</span>
        <span class="agy-hs-pop-val">${formatExactNumber(stats.outputTokens)} tok</span>
      </div>
      ${
        thinkTok > 0
          ? `<div class="agy-hs-pop-row">
              <span class="agy-hs-pop-label">其中思考推理</span>
              <span class="agy-hs-pop-val">${formatExactNumber(thinkTok)} tok${thinkShareStr}</span>
            </div>`
          : ''
      }`;
}

/** 渲染卡片 2：会话 Token 用量浮层 */
function renderGlobalTokenPopover(stats) {
  const isAdv = !!appState.advancedExpanded.token;
  const models = stats.modelBreakdown || [];
  const modelsHtml = isAdv ? renderModelBreakdownItemsHtml(models) : '';

  return `
    <div class="agy-hs-pop-header">
      <span class="agy-hs-pop-title">${ICONS.database}<span>Token 用量</span></span>
      <span class="agy-hs-pop-header-right">
        <span class="agy-hs-pop-value">${formatExactNumber(stats.totalTokens)} tok</span>
        <button type="button" class="agy-hs-adv-btn ${isAdv ? 'agy-hs-adv-btn-active' : ''}" data-hs-adv-toggle="token" title="${isAdv ? '收起具体型号明细' : '高级显示：查看各官方具体型号 Token 与性能明细'}">
          ${ICONS.advanced}
        </button>
      </span>
    </div>
    <div class="agy-hs-pop-rows">
      ${renderGlobalTokenRowsHtml(stats)}
    </div>
    <div class="agy-hs-adv-drawer ${isAdv ? 'agy-hs-adv-open' : ''}" data-hs-adv-drawer="token">
      <div class="agy-hs-adv-inner">
        <div class="agy-hs-adv-section">
          <div class="agy-hs-adv-head">
            <span>会话型号明细 (${models.length} 个型号)</span>
            <span>累计 Token 用量</span>
          </div>
          <div class="agy-hs-scroll-list">${modelsHtml}</div>
        </div>
      </div>
    </div>
  `;
}

/** 渲染上下文已用浮层主明细行 */
function renderContextRowsHtml(stats) {
  const maxCtx = Math.max(1, Number(stats.maxContextTokens) || 1);
  const isEstTotal =
    stats.contextSource === 'estimated' || stats.contextSource === 'post-compact-estimated';
  const isHeuristicBd = stats.contextBreakdownSource !== 'official';
  const bdPrefix = isHeuristicBd ? '~' : '';
  const bdTip =
    stats.contextBreakdownSource === 'official'
      ? '来自官方 tokenBreakdown 精确细分'
      : stats.contextBreakdownSource === 'official-scaled'
        ? '按官方 tokenBreakdown 占比缩放校准至服务端真实总上下文'
        : '服务端未返回 tokenBreakdown，系统提示词与工具定义按 72.0% / 28.0% 启发式基线拆分';
  const remaining = stats.remainingContextTokens ?? Math.max(0, maxCtx - (stats.usedContextTokens || 0));

  return `
      <div class="agy-hs-pop-row" title="${escapeHtmlAttr(bdTip)}">
        <span class="agy-hs-pop-label"><span class="agy-hs-dot agy-hs-color-sys"></span>系统提示词</span>
        <span class="agy-hs-pop-val">${bdPrefix}${formatCompactTokens(stats.systemPromptTokens, 1)} <span class="agy-hs-muted-pct">(${formatPercent1((stats.systemPromptTokens / maxCtx) * 100)})</span></span>
      </div>
      <div class="agy-hs-pop-row" title="${escapeHtmlAttr(bdTip)}">
        <span class="agy-hs-pop-label"><span class="agy-hs-dot agy-hs-color-tool"></span>工具定义</span>
        <span class="agy-hs-pop-val">${bdPrefix}${formatCompactTokens(stats.toolDefTokens, 1)} <span class="agy-hs-muted-pct">(${formatPercent1((stats.toolDefTokens / maxCtx) * 100)})</span></span>
      </div>
      <div class="agy-hs-pop-row" title="${escapeHtmlAttr(bdTip)}">
        <span class="agy-hs-pop-label"><span class="agy-hs-dot agy-hs-color-msg"></span>对话消息</span>
        <span class="agy-hs-pop-val">${bdPrefix}${formatCompactTokens(stats.conversationTokens, 1)} <span class="agy-hs-muted-pct">(${formatPercent1((stats.conversationTokens / maxCtx) * 100)})</span></span>
      </div>
      ${
        stats.otherContextTokens > 0
          ? `<div class="agy-hs-pop-row" title="${escapeHtmlAttr(bdTip)}">
              <span class="agy-hs-pop-label"><span class="agy-hs-dot agy-hs-color-other"></span>其他上下文</span>
              <span class="agy-hs-pop-val">${bdPrefix}${formatCompactTokens(stats.otherContextTokens, 1)} <span class="agy-hs-muted-pct">(${formatPercent1((stats.otherContextTokens / maxCtx) * 100)})</span></span>
            </div>`
          : ''
      }
      <div class="agy-hs-pop-row agy-hs-pop-row-sep">
        <span class="agy-hs-pop-label"><span class="agy-hs-dot agy-hs-color-free"></span>剩余可用</span>
        <span class="agy-hs-pop-val">${isEstTotal ? '~' : ''}${formatCompactTokens(remaining, 1)} <span class="agy-hs-muted-pct">(${formatPercent1((remaining / maxCtx) * 100)})</span></span>
      </div>`;
}

/** 渲染上下文已用浮层「高级显示」：数据源口径、与请求前预估对照差值 Δ、峰值与迷你趋势条 */
function renderContextAdvancedBodyHtml(stats) {
  const maxCtx = Math.max(1, Number(stats.maxContextTokens) || 1);
  const sourceLabel =
    stats.contextSource === 'actual'
      ? '服务端实测 (入 + 出)'
      : stats.contextSource === 'post-compact-estimated'
        ? '压缩后载荷预估'
        : stats.contextSource === 'estimated'
          ? '请求前本地预估'
          : '暂无数据';

  const promptRow =
    stats.actualPromptTokens > 0
      ? `<div class="agy-hs-pop-row" title="最新一次已完成请求的 未缓存输入 + 缓存读取 + 缓存写入">
          <span class="agy-hs-pop-label">末次实测输入</span>
          <span class="agy-hs-pop-val">${formatCompactTokens(stats.actualPromptTokens, 1)} tok</span>
        </div>`
      : '';

  const outRow =
    stats.latestCallOutputTokens > 0
      ? `<div class="agy-hs-pop-row" title="最新一次已完成推理生成的输出 Token，已并入当前上下文占用以对齐官方显示">
          <span class="agy-hs-pop-label">末次实测输出</span>
          <span class="agy-hs-pop-val">${formatCompactTokens(stats.latestCallOutputTokens, 1)} tok${stats.latestCallThinkingTokens > 0 ? ` (正文 ${formatCompactTokens(stats.latestVisibleOutputTokens, 1)})` : ''}</span>
        </div>`
      : '';

  let estCompareRows = '';
  if (stats.actualPromptTokens > 0 && stats.estimatedContextTokens > 0) {
    const actualTotal = stats.actualPromptTokens + (stats.latestCallOutputTokens || 0);
    const diff = stats.contextEstimateDiffTokens ?? actualTotal - stats.estimatedContextTokens;
    const diffPct = (diff / stats.estimatedContextTokens) * 100;
    estCompareRows = `
      <div class="agy-hs-pop-row" title="chatStartMetadata.contextWindowMetadata.estimatedTokensUsed（发起推理前的客户端估算）">
        <span class="agy-hs-pop-label">请求前预估</span>
        <span class="agy-hs-pop-val">~${formatCompactTokens(stats.estimatedContextTokens, 1)} tok</span>
      </div>
      <div class="agy-hs-pop-row" title="服务端实测上下文 (入 + 出) 减去客户端请求前预估">
        <span class="agy-hs-pop-label">实测 − 预估 (Δ)</span>
        <span class="agy-hs-pop-val">${formatCompactTokens(diff, 1, { signed: true })} (${formatPercent1(diffPct, { clamp: false, signed: true })})</span>
      </div>`;
  }

  const peakTok = stats.peakContextTokens || stats.usedContextTokens || 0;
  const peakRow =
    peakTok > 0
      ? `<div class="agy-hs-pop-row">
          <span class="agy-hs-pop-label">会话峰值</span>
          <span class="agy-hs-pop-val">${formatCompactTokens(peakTok, 1)} (${formatPercent1((peakTok / maxCtx) * 100)})</span>
        </div>`
      : '';

  const hist = Array.isArray(stats.contextHistory) ? stats.contextHistory : [];
  let sparkHtml = '';
  if (hist.length >= 2) {
    const scaleMax = Math.max(1, ...hist.map((p) => p.tokens || 0));
    const bars = hist
      .map((p, idx) => {
        const h = Math.max(8, Math.min(100, (p.tokens / scaleMax) * 100)).toFixed(1);
        const cls = p.isCompact ? 'agy-hs-ctx-spark-bar is-compact' : 'agy-hs-ctx-spark-bar';
        const tip = `#${idx + 1} · ${formatCompactTokens(p.tokens, 1)} (${formatPercent1((p.tokens / maxCtx) * 100)})${p.isCompact ? ' · 压缩后' : ''}`;
        return `<span class="${cls}" style="height:${h}%" title="${escapeHtmlAttr(tip)}"></span>`;
      })
      .join('');
    sparkHtml = `
      <div class="agy-hs-ctx-spark-wrap">
        <div class="agy-hs-adv-head" style="margin-top:8px;margin-bottom:4px;">
          <span>上下文增长趋势</span>
          <span>${hist.length} 个采样点</span>
        </div>
        <div class="agy-hs-ctx-spark">${bars}</div>
      </div>`;
  }

  return `
    <div class="agy-hs-pop-rows" style="gap:5px;">
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">计数口径</span>
        <span class="agy-hs-pop-val">${escapeHtmlAttr(sourceLabel)}</span>
      </div>
      ${promptRow}
      ${outRow}
      ${estCompareRows}
      ${peakRow}
    </div>
    ${sparkHtml}
  `;
}

/** 渲染卡片 3：上下文已用浮层 */
function renderContextWindowPopover(stats) {
  const isAdv = !!appState.advancedExpanded.context;
  const w = computeContextBarWidths(stats);
  const isEst =
    stats.contextSource === 'estimated' || stats.contextSource === 'post-compact-estimated';
  const compactBadge =
    stats.compactionCount > 0
      ? `<span class="agy-hs-compact-tag" title="当前会话已执行 ${stats.compactionCount} 次 /compact 上下文压缩">已压缩${stats.compactionCount > 1 ? ' ' + stats.compactionCount + ' 次' : ''}</span>`
      : '';
  const sourceBadge =
    stats.contextSource === 'post-compact-estimated'
      ? `<span class="agy-hs-est-tag" title="尚未发送压缩后的下一轮请求，当前为载荷估算值">预估</span>`
      : stats.contextSource === 'estimated'
        ? `<span class="agy-hs-est-tag" title="服务端尚未返回本次请求的真实 usage，暂以请求前预估值展示">预估</span>`
        : '';

  return `
    <div class="agy-hs-pop-header agy-hs-pop-header-no-border">
      <span class="agy-hs-pop-title">
        <span class="agy-hs-pop-title-muted">上下文已用</span>
        <span class="agy-hs-pop-title-strong">${formatPercent1(stats.contextUsedPercent)}</span>
        ${compactBadge}${sourceBadge}
      </span>
      <span class="agy-hs-pop-header-right">
        <span class="agy-hs-pop-value">${isEst ? '~' : ''}${formatCompactTokens(stats.usedContextTokens, 1)} / ${formatCompactTokens(stats.maxContextTokens, 1)}</span>
        <button type="button" class="agy-hs-adv-btn ${isAdv ? 'agy-hs-adv-btn-active' : ''}" data-hs-adv-toggle="context" title="${isAdv ? '收起口径对照与趋势' : '高级显示：查看预估差值 Δ、峰值与上下文趋势'}">
          ${ICONS.advanced}
        </button>
      </span>
    </div>
    <div class="agy-hs-ctx-bar">
      <div class="agy-hs-ctx-seg agy-hs-color-sys" style="width:${w.sys.toFixed(1)}%;display:${w.sys > 0 ? 'block' : 'none'}"></div>
      <div class="agy-hs-ctx-seg agy-hs-color-tool" style="width:${w.tool.toFixed(1)}%;display:${w.tool > 0 ? 'block' : 'none'}"></div>
      <div class="agy-hs-ctx-seg agy-hs-color-msg" style="width:${w.msg.toFixed(1)}%;display:${w.msg > 0 ? 'block' : 'none'}"></div>
      <div class="agy-hs-ctx-seg agy-hs-color-other" style="width:${w.other.toFixed(1)}%;display:${w.other > 0 ? 'block' : 'none'}"></div>
    </div>
    <div class="agy-hs-pop-rows" data-hs-ctx-rows="1">
      ${renderContextRowsHtml(stats)}
    </div>
    <div class="agy-hs-adv-drawer ${isAdv ? 'agy-hs-adv-open' : ''}" data-hs-adv-drawer="context">
      <div class="agy-hs-adv-inner">
        <div class="agy-hs-adv-section" data-hs-ctx-adv-body="1">
          ${isAdv ? renderContextAdvancedBodyHtml(stats) : ''}
        </div>
      </div>
    </div>
  `;
}

/** 渲染卡片 4：每轮输出下方的本轮用量浮层 */
function renderTurnUsagePopover(turn, stats) {
  const provider = turn.providerName || stats.latestProvider || 'google-gemini';
  const variants = Array.isArray(turn.modelVariants) && turn.modelVariants.length > 0 ? turn.modelVariants : [];
  const primaryModel =
    turn.responseModel ||
    variants[variants.length - 1] ||
    turn.modelName ||
    stats.latestResponseModel ||
    'gemini';
  const displayModel = variants.length > 1 ? `${primaryModel} (+${variants.length - 1})` : primaryModel;
  const fullModelsTooltip =
    variants.length > 1
      ? `${provider}: ${variants.join(', ')}${turn.thinkingLevel ? ` (思考 ${turn.thinkingLevel})` : ''}`
      : `${provider}/${primaryModel}${turn.thinkingLevel ? ` (思考 ${turn.thinkingLevel})` : ''}`;
  const thinkShare =
    turn.thinkingTokens > 0 && turn.outputTokens > 0
      ? Math.max(0, Math.min(100, (turn.thinkingTokens / turn.outputTokens) * 100))
      : 0;
  const thinkShareStr = turn.thinkingTokens > 0 && turn.outputTokens > 0 ? ` (${formatPercent1(thinkShare)})` : '';

  return `
    <div class="agy-hs-pop-header">
      <span class="agy-hs-pop-title">${ICONS.database}<span>本轮用量</span></span>
      <span class="agy-hs-pop-value">${formatExactNumber(turn.totalTokens)} tok</span>
    </div>
    <div class="agy-hs-pop-rows">
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">提供方 / 型号</span>
        <span class="agy-hs-pop-val" title="${escapeHtmlAttr(fullModelsTooltip)}">${escapeHtmlAttr(`${provider}/${displayModel}`)}</span>
      </div>
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">本轮步数 / 耗时</span>
        <span class="agy-hs-pop-val">${turn.stepCount} 步 (${turn.modelStepCount} 次) · ${formatDurationZh(turn.modelDurationSec)}</span>
      </div>
      ${
        turn.toolStepCount > 0
          ? `<div class="agy-hs-pop-row" title="已自动合并本轮内并发工具调用的重叠区间">
              <span class="agy-hs-pop-label">工具调用</span>
              <span class="agy-hs-pop-val">${turn.toolStepCount} 次 · ${formatDurationZh(turn.toolDurationSec)}${turn.toolErrorCount > 0 ? ` (${turn.toolErrorCount} 错)` : ''}</span>
            </div>`
          : ''
      }
      ${
        turn.avgTps > 0 || turn.avgTtftSec > 0
          ? `<div class="agy-hs-pop-row">
              <span class="agy-hs-pop-label">${turn.tpsIsEndToEnd ? '均速' : 'TPS'} / TTFT</span>
              <span class="agy-hs-pop-val">${formatTps1(turn.avgTps, { emptyText: '-' })} · ${formatLatencySec(turn.avgTtftSec)}</span>
            </div>`
          : ''
      }
      ${
        turn.contextDeltaTokens !== null && turn.contextDeltaTokens !== undefined
          ? `<div class="agy-hs-pop-row" title="相对上一轮末次请求服务端实测上下文 (入 + 出) 的净增量">
              <span class="agy-hs-pop-label">上下文净变化</span>
              <span class="agy-hs-pop-val">${formatCompactTokens(turn.contextDeltaTokens, 1, { signed: true })} tok</span>
            </div>`
          : ''
      }
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">缓存命中</span>
        <span class="agy-hs-pop-val">${formatPercent1(turn.cacheHitRate)}</span>
      </div>
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">未缓存输入</span>
        <span class="agy-hs-pop-val">${formatExactNumber(turn.uncachedInputTokens)} tok</span>
      </div>
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">缓存读取</span>
        <span class="agy-hs-pop-val">${formatExactNumber(turn.cacheReadTokens)} tok</span>
      </div>
      ${
        turn.cacheCreationTokens > 0
          ? `<div class="agy-hs-pop-row">
              <span class="agy-hs-pop-label">缓存写入</span>
              <span class="agy-hs-pop-val">${formatExactNumber(turn.cacheCreationTokens)} tok</span>
            </div>`
          : ''
      }
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">输出</span>
        <span class="agy-hs-pop-val">${formatExactNumber(turn.outputTokens)} tok</span>
      </div>
      ${
        turn.thinkingTokens > 0
          ? `<div class="agy-hs-pop-row">
              <span class="agy-hs-pop-label">其中思考推理</span>
              <span class="agy-hs-pop-val">${formatExactNumber(turn.thinkingTokens)} tok${thinkShareStr}</span>
            </div>`
          : ''
      }
    </div>
  `;
}

module.exports = {
  resolveModelDotColor,
  computeContextBarWidths,
  renderModelBreakdownItemsHtml,
  renderToolBreakdownItemsHtml,
  renderQuotaBucketsBreakdownHtml,
  renderQuotaAdvancedBodyHtml,
  renderQuotaWindowCardHtml,
  renderAccountQuotaPopover,
  renderSessionStatsRowsHtml,
  renderSessionStatsPopover,
  renderGlobalTokenRowsHtml,
  renderGlobalTokenPopover,
  renderContextRowsHtml,
  renderContextAdvancedBodyHtml,
  renderContextWindowPopover,
  renderTurnUsagePopover
};
