'use strict';

const { appState } = require('../../core/state');
const { getSettings } = require('../../core/settings-store');
const {
  formatCompactTokens,
  formatExactNumber,
  formatDurationZh,
  escapeHtmlAttr
} = require('../../core/formatters');
const { ICONS } = require('../../core/icons');
const { resolveCurrentAccountWindowUsage } = require('../../engines/account-usage');

/** 渲染 Token 高级明细中的官方具体型号卡片列表 */
function renderModelBreakdownItemsHtml(models = []) {
  if (!models || models.length === 0) {
    return `<div style="color:var(--muted-foreground,#8b949e);font-size:11.5px;text-align:center;padding:8px 0;">暂无型号用量数据</div>`;
  }
  return models
    .map((m) => {
      const pctStr = m.sharePercent >= 99.95 ? '100%' : `${m.sharePercent.toFixed(1)}%`;
      const exactId = m.exactModel || m.responseModel || 'gemini';
      const effortLabel = m.thinkingLevel
        ? m.thinkingLevel.includes('思考')
          ? m.thinkingLevel
          : `思考 ${m.thinkingLevel}`
        : '';
      const secondaryBadgeHtml = effortLabel
        ? `<span class="agy-hs-effort-badge">${escapeHtmlAttr(effortLabel)}</span>`
        : `<span>${escapeHtmlAttr(m.provider)}</span>`;

      const tooltipParts = [`官方型号: ${exactId}`];
      if (m.thinkingLevel) tooltipParts.push(`思考等级: ${m.thinkingLevel}`);
      tooltipParts.push(`提供方: ${m.provider}`);
      if (m.thinkingTokens > 0) {
        tooltipParts.push(`思考输出: ${formatExactNumber(m.thinkingTokens)} tok`);
      }

      return `
        <div class="agy-hs-model-card" title="${escapeHtmlAttr(tooltipParts.join(' · '))}">
          <div class="agy-hs-model-top">
            <span class="agy-hs-model-name">
              <span class="agy-hs-model-dot"></span>
              <span class="agy-hs-model-name-text">${escapeHtmlAttr(exactId)}</span>
            </span>
            <span class="agy-hs-model-tok">${formatExactNumber(m.totalTokens)} tok</span>
          </div>
          <div class="agy-hs-model-bar">
            <div class="agy-hs-model-bar-fill" style="width:${Math.max(2, Math.min(100, m.sharePercent)).toFixed(1)}%"></div>
          </div>
          <div class="agy-hs-model-sub">
            <span class="agy-hs-model-meta-left">${secondaryBadgeHtml}<span>· ${m.callCount} 次调用</span></span>
            <span>入 ${formatCompactTokens(m.uncachedInputTokens + m.cacheReadTokens + m.cacheCreationTokens, 1)} · 出 ${formatCompactTokens(m.outputTokens, 1)} (${pctStr})</span>
          </div>
        </div>`;
    })
    .join('');
}

/** 根据模型 ID 选择品牌色点颜色 */
function resolveModelDotColor(modelId = '') {
  const lower = String(modelId).toLowerCase();
  if (/claude|sonnet|opus|haiku/i.test(lower)) return '#f59e0b';
  if (/gpt|o1-|o3-|openai/i.test(lower)) return '#10b981';
  if (/flash|lite/i.test(lower)) return '#06b6d4';
  return '#3b82f6';
}

function renderQuotaUsageMetricCardHtml(title, winStats, accentClass) {
  const tok = winStats?.totalTokens || 0;
  const calls = winStats?.calls || 0;
  const hitRate = winStats?.cacheHitRate || 0;
  const hitText = tok > 0 ? `${hitRate.toFixed(1)}%` : '--';
  const hitBarW = tok > 0 ? Math.max(2, Math.min(100, hitRate)).toFixed(1) : '0';
  const totalIn = winStats?.totalInputTokens || 0;
  const outTok = winStats?.outputTokens || 0;

  const tip =
    tok > 0
      ? `${title}\n总计: ${formatExactNumber(tok)} tok (${calls} 次请求)\n缓存命中率: ${hitRate.toFixed(1)}%\n未缓存输入: ${formatExactNumber(winStats.uncachedInputTokens || 0)} · 缓存读取: ${formatExactNumber(winStats.cacheReadTokens || 0)}\n输出: ${formatExactNumber(outTok)}${winStats.thinkingOutputTokens > 0 ? ` (含思考 ${formatExactNumber(winStats.thinkingOutputTokens)})` : ''}`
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

/** 渲染配额浮窗「高级显示」内部：统计当前登录账号 5h 与本周精确 Token 消耗和缓存命中率 */
function renderQuotaAdvancedBodyHtml(quotaVm) {
  const usage = resolveCurrentAccountWindowUsage(quotaVm);
  const scopeTag = usage.isMultiAccountIsolated ? '已按账号隔离' : '当前账号统计';

  return `
    <div class="agy-hs-qpop-adv-toolbar">
      <span class="agy-hs-qpop-adv-label">当前账号 Token 消耗</span>
      <span class="agy-hs-qpop-adv-scope">${escapeHtmlAttr(scopeTag)}</span>
    </div>
    <div class="agy-hs-qpop-usage-grid">
      ${renderQuotaUsageMetricCardHtml(usage.window5h.label, usage.window5h, 'agy-hs-qpop-usage-5h')}
      ${renderQuotaUsageMetricCardHtml(usage.windowWeek.label, usage.windowWeek, 'agy-hs-qpop-usage-wk')}
    </div>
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
          <span class="agy-hs-qpop-used-pill">已用 ${bucket.usedPercent}%</span>
          <strong class="agy-hs-qpop-pct ${clrCls}">${bucket.remainingPercent}%</strong>
        </span>
      </div>
      <div class="agy-hs-qpop-bar">
        <div class="agy-hs-qpop-fill ${bgCls}" style="width:${bucket.remainingPercent}%"></div>
      </div>
      <div class="agy-hs-qpop-card-sub">
        <span>${bucket.disabled ? '暂时受限' : `剩余 ${bucket.remainingPercent}%${amtNote}`}</span>
        <span class="agy-hs-qpop-reset" data-hs-reset-iso="${escapeHtmlAttr(bucket.resetTime || '')}">${escapeHtmlAttr(resetStr)}</span>
      </div>
    </div>`;
}

/**
 * 渲染卡片 0（底栏最左侧第 1 胶囊）：简洁优雅的「账号额度」浮层
 * 主视图展示 5h 滚动额度与每周总额度；右上角「高级显示」统计当前账号 5h 与周 Token 消耗及缓存率
 */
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
  if (activeAcct?.displayName || activeAcct?.email) {
    if (maskIdentity) {
      acctBadgeHtml = `<span class="agy-hs-qpop-acct-badge" title="已开启隐私保护模式（账号名称与邮箱已隐藏）">已隐藏</span>`;
    } else {
      acctBadgeHtml = `<span class="agy-hs-qpop-acct-badge" title="${escapeHtmlAttr(
        `当前登录账号: ${activeAcct.email || activeAcct.displayName}${activeAcct.planName ? ` (${activeAcct.planName})` : ''}`
      )}">${escapeHtmlAttr(activeAcct.displayName)}</span>`;
    }
  }

  const headerHtml = `
    <div class="agy-hs-pop-header">
      <span class="agy-hs-pop-title">${ICONS.quotaBolt}<span>账号额度</span>${acctBadgeHtml}</span>
      <span class="agy-hs-pop-header-right">
        <span class="agy-hs-pop-subtime" data-hs-qpop-time="1">${escapeHtmlAttr(syncTimeStr)}</span>
        <button type="button" class="agy-hs-adv-btn" data-hs-quota-refresh="1" title="穿透缓存立即刷新云端额度">
          <span class="${isRefreshing ? 'agy-hs-spin' : ''}" style="display:inline-flex;">${ICONS.refresh}</span>
        </button>
        <button type="button" class="agy-hs-adv-btn ${isAdv ? 'agy-hs-adv-btn-active' : ''}" data-hs-adv-toggle="quota" title="${isAdv ? '收起 Token 消耗统计' : '高级显示：查看当前账号 5h 与本周 Token 消耗及缓存率'}">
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

/**
 * 渲染卡片 1：会话统计浮层（默认收起时不拼接海量步骤 DOM）
 */
function renderSessionStatsPopover(stats) {
  const isAdv = !!appState.advancedExpanded.session;
  const reqSteps = stats.requestSteps || [];

  return `
    <div class="agy-hs-pop-header">
      <span class="agy-hs-pop-title">${ICONS.gauge}<span>会话统计</span></span>
      <span class="agy-hs-pop-header-right">
        <span class="agy-hs-pop-value">${stats.turnsCount} 轮 ${stats.stepsCount} 步</span>
        <button type="button" class="agy-hs-adv-btn ${isAdv ? 'agy-hs-adv-btn-active' : ''}" data-hs-adv-toggle="session" title="${isAdv ? '收起每步耗时明细' : '高级显示：查看每步请求首 token 与完成用时'}">
          ${ICONS.advanced}
        </button>
      </span>
    </div>
    <div class="agy-hs-pop-rows">
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">模型用时</span>
        <span class="agy-hs-pop-val">${formatDurationZh(stats.modelDurationSec, false)}</span>
      </div>
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">工具调用用时</span>
        <span class="agy-hs-pop-val">${formatDurationZh(stats.toolDurationSec, true)}</span>
      </div>
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">首 token 平均 (TTFT)</span>
        <span class="agy-hs-pop-val">${formatDurationZh(stats.avgTtftSec, false)}</span>
      </div>
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">输出速度 (TPS)</span>
        <span class="agy-hs-pop-val">${stats.avgTps} tok/s</span>
      </div>
    </div>
    <div class="agy-hs-adv-drawer ${isAdv ? 'agy-hs-adv-open' : ''}" data-hs-adv-drawer="session">
      <div class="agy-hs-adv-inner">
        <div class="agy-hs-adv-section">
          <div class="agy-hs-adv-head">
            <span>请求步骤 (${reqSteps.length} 次调用)</span>
            <span>首字 TTFT / 完成用时</span>
          </div>
          <div class="agy-hs-scroll-list"></div>
        </div>
      </div>
    </div>
  `;
}

/** 渲染单会话 Token 浮层内的统计行（供初次渲染与原地更新复用） */
function renderGlobalTokenRowsHtml(stats) {
  const hitPercent = Math.round(stats.cacheHitRate);
  const thinkTok =
    stats.totalThinkingTokens ??
    (stats.modelBreakdown || []).reduce((s, m) => s + (m.thinkingTokens || 0), 0);
  const thinkShareStr =
    thinkTok > 0 && stats.outputTokens > 0
      ? ` (${Math.round((thinkTok / stats.outputTokens) * 100)}%)`
      : '';

  return `
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">缓存命中</span>
        <span class="agy-hs-pop-val">${hitPercent}%</span>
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
        <button type="button" class="agy-hs-adv-btn ${isAdv ? 'agy-hs-adv-btn-active' : ''}" data-hs-adv-toggle="token" title="${isAdv ? '收起具体型号明细' : '高级显示：查看各官方具体型号 Token 用量'}">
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

/** 渲染卡片 3：上下文已用浮层 */
function renderContextWindowPopover(stats) {
  const barDenom = Math.max(1, stats.maxContextTokens, stats.usedContextTokens);
  const sysPct = Math.max(0.5, Math.min(100, (stats.systemPromptTokens / barDenom) * 100)).toFixed(2);
  const toolPct = Math.max(0.8, Math.min(100, (stats.toolDefTokens / barDenom) * 100)).toFixed(2);
  const msgPct = Math.max(0.8, Math.min(100, (stats.conversationTokens / barDenom) * 100)).toFixed(2);
  const compactBadge =
    stats.compactionCount > 0
      ? `<span class="agy-hs-compact-tag" title="当前会话已执行 ${stats.compactionCount} 次 /compact 上下文压缩">已压缩${stats.compactionCount > 1 ? ' ' + stats.compactionCount + ' 次' : ''}</span>`
      : '';

  return `
    <div class="agy-hs-pop-header agy-hs-pop-header-no-border">
      <span class="agy-hs-pop-title">
        <span class="agy-hs-pop-title-muted">上下文已用</span>
        <span class="agy-hs-pop-title-strong">${stats.contextUsedPercent}%</span>
        ${compactBadge}
      </span>
      <span class="agy-hs-pop-value">~${formatCompactTokens(stats.usedContextTokens, 0)} / ${formatCompactTokens(stats.maxContextTokens, 0)}</span>
    </div>
    <div class="agy-hs-ctx-bar">
      <div class="agy-hs-ctx-seg agy-hs-color-sys" style="width:${sysPct}%"></div>
      <div class="agy-hs-ctx-seg agy-hs-color-tool" style="width:${toolPct}%"></div>
      <div class="agy-hs-ctx-seg agy-hs-color-msg" style="width:${msgPct}%"></div>
    </div>
    <div class="agy-hs-pop-rows">
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label"><span class="agy-hs-dot agy-hs-color-sys"></span>系统提示词</span>
        <span class="agy-hs-pop-val">~${formatCompactTokens(stats.systemPromptTokens, 1)}</span>
      </div>
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label"><span class="agy-hs-dot agy-hs-color-tool"></span>工具定义</span>
        <span class="agy-hs-pop-val">~${formatCompactTokens(stats.toolDefTokens, 1)}</span>
      </div>
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label"><span class="agy-hs-dot agy-hs-color-msg"></span>对话消息</span>
        <span class="agy-hs-pop-val">~${formatCompactTokens(stats.conversationTokens, 0)}</span>
      </div>
    </div>
  `;
}

/** 渲染卡片 4：每轮输出对下方的本轮用量浮层 */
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
  const hitStr = turn.cacheHitRate > 0 ? `${turn.cacheHitRate.toFixed(1)}%` : '0%';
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
        <span class="agy-hs-pop-val">${turn.stepCount} 步 (${turn.modelStepCount} 次调用) · ${formatDurationZh(turn.modelDurationSec, true)}</span>
      </div>
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">缓存命中</span>
        <span class="agy-hs-pop-val">${hitStr}</span>
      </div>
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">未缓存输入</span>
        <span class="agy-hs-pop-val">${formatExactNumber(turn.uncachedInputTokens)} tok</span>
      </div>
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">缓存读取</span>
        <span class="agy-hs-pop-val">${formatExactNumber(turn.cacheReadTokens)} tok</span>
      </div>
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">缓存写入</span>
        <span class="agy-hs-pop-val">${formatExactNumber(turn.cacheCreationTokens)} tok</span>
      </div>
      <div class="agy-hs-pop-row">
        <span class="agy-hs-pop-label">输出</span>
        <span class="agy-hs-pop-val">${formatExactNumber(turn.outputTokens)} tok</span>
      </div>
      ${
        turn.thinkingTokens > 0
          ? `<div class="agy-hs-pop-row">
              <span class="agy-hs-pop-label">其中思考推理</span>
              <span class="agy-hs-pop-val">${formatExactNumber(turn.thinkingTokens)} tok</span>
            </div>`
          : ''
      }
    </div>
  `;
}

module.exports = {
  resolveModelDotColor,
  renderModelBreakdownItemsHtml,
  renderQuotaAdvancedBodyHtml,
  renderQuotaWindowCardHtml,
  renderAccountQuotaPopover,
  renderSessionStatsPopover,
  renderGlobalTokenRowsHtml,
  renderGlobalTokenPopover,
  renderContextWindowPopover,
  renderTurnUsagePopover
};
