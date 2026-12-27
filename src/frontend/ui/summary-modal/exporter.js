'use strict';

const { EXT_VERSION, DEFAULT_COST_RATES } = require('../../core/constants');
const { calculateLocalEstimatedCost, sanitizeCostRates } = require('../../core/settings-store');
const {
  formatRangeTimeCompact,
  formatDateYmd,
  roundTo1,
  roundToDecimals
} = require('../../core/formatters');
const { UNATTRIBUTED_ACCOUNT_ID } = require('../../engines/global-usage');

const CSV_UTF8_BOM = '\uFEFF';
/**
 * OWASP CSV 公式注入防护：
 * 拦截以 = + - @ \t \r \n 及全角 ＝ ＋ － ＠ 开头（含前导空白包裹）的字符串字段
 */
const CSV_FORMULA_TRIGGER_RE = /^(?:[\t\r\n=+\-@＝＋－＠]|\s+[=+\-@＝＋－＠])/;

/**
 * 规范 RFC 4180 CSV 字段转义 + OWASP 公式注入中和
 * - 数值列保留原生数值格式，避免破坏数值排序/求和
 * - 字符串列在命中公式触发前缀时前置单引号 `'` 中和，并严格按 RFC 4180 对 `,` `"` `\r` `\n` 双引号包裹与双写转义
 */
function escapeCsvCell(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'number') {
    return Number.isFinite(val) ? String(val) : '';
  }
  if (typeof val === 'boolean') {
    return val ? 'true' : 'false';
  }
  let s = String(val);
  if (CSV_FORMULA_TRIGGER_RE.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function serializeCsvRows(rows) {
  return rows.map((row) => row.map(escapeCsvCell).join(',')).join('\r\n');
}

/** 构造遵守 maskAccountIdentity 的确定性账号脱敏映射器 */
function createAccountPrivacyMapper(maskAccountIdentity, knownAccounts = []) {
  const mask = !!maskAccountIdentity;
  const aliasMap = new Map();
  const displayNameMap = new Map();

  for (let i = 0; i < knownAccounts.length; i++) {
    const item = knownAccounts[i];
    if (!item?.id) continue;
    if (!aliasMap.has(item.id)) {
      aliasMap.set(item.id, `账号 ${aliasMap.size + 1}`);
    }
    if (item.displayName) {
      displayNameMap.set(item.id, item.displayName);
    }
  }

  return function resolveAccountExportLabel(accountId, emptyFallback = '未归因') {
    if (!accountId) return emptyFallback;
    if (accountId === UNATTRIBUTED_ACCOUNT_ID) return '未归因历史会话';
    if (mask) {
      if (!aliasMap.has(accountId)) {
        aliasMap.set(accountId, `账号 ${aliasMap.size + 1}`);
      }
      return aliasMap.get(accountId);
    }
    return displayNameMap.get(accountId) || accountId;
  };
}

function formatIsoSafe(tsMs) {
  const n = Number(tsMs);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  return isNaN(d.getTime()) ? '' : d.toISOString();
}

function buildExportFilename(preset = '24h', ext = 'csv', nowMs = Date.now()) {
  const d = new Date(nowMs);
  const ymd = formatDateYmd(d.getTime()) || 'export';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const safePreset = String(preset || 'range').replace(/[^a-zA-Z0-9_-]/g, '');
  const safeExt = String(ext || 'txt').replace(/[^a-zA-Z0-9]/g, '');
  return `antigravity-usage-${safePreset}-${ymd}-${hh}${mm}.${safeExt}`;
}

/**
 * 构建全局汇总 CSV 导出文本（UTF-8 BOM + RFC 4180 + 防公式注入 + 隐私脱敏）
 */
function buildSummaryCsvReport(stats, bounds, options = {}) {
  const safeStats = stats || {};
  const safeBounds = bounds || {};
  const maskIdentity = !!options.maskAccountIdentity;
  const knownAccounts = Array.isArray(options.knownAccounts) ? options.knownAccounts : [];
  const resolveAccountLabel = createAccountPrivacyMapper(maskIdentity, knownAccounts);

  const accountFilterId = options.accountFilterId || '';
  const accountFilterLabel = accountFilterId
    ? resolveAccountLabel(accountFilterId, '全部')
    : '全部';
  const workspaceFilter = options.workspaceFilter || '';
  const drilldown = options.drilldown || null;
  const drilldownStats = options.drilldownStats || null;

  const enableCostEstimate = !!options.enableCostEstimate;
  const costRates = sanitizeCostRates(options.costRates || DEFAULT_COST_RATES);
  const totalCost = enableCostEstimate
    ? calculateLocalEstimatedCost(safeStats, costRates)
    : null;

  const useHourly =
    options.useHourly !== undefined
      ? !!options.useHourly
      : safeBounds.preset === '24h' || (safeBounds.spanDays || 0) <= 2;

  const rows = [];

  // 1. 汇总概览
  rows.push(['# 汇总概览', '数值']);
  rows.push(['扩展版本', `v${EXT_VERSION}`]);
  rows.push(['导出时间', formatIsoSafe(options.nowMs || Date.now())]);
  rows.push(['隐私保护脱敏', maskIdentity ? '已开启' : '未开启']);
  rows.push(['统计周期', safeBounds.presetLabel || '自定义区间']);
  rows.push(['起始时间', formatRangeTimeCompact(safeBounds.startMs)]);
  rows.push(['结束时间', formatRangeTimeCompact(safeBounds.endMs)]);
  rows.push(['账号筛选', accountFilterLabel]);
  rows.push(['工作区筛选', workspaceFilter || '全部']);
  if (drilldown) {
    rows.push(['当前下钻时段', drilldown.label || drilldown.key || '']);
  }
  rows.push(['活跃会话数', safeStats.activeSessionsCount || 0]);
  rows.push(['有效请求数', safeStats.totalCalls || 0]);
  rows.push(['失败/空输出重试数', safeStats.totalFailedCalls || 0]);
  rows.push(['总 Token', safeStats.totalTokens || 0]);
  rows.push(['未缓存输入 Token', safeStats.uncachedInputTokens || 0]);
  rows.push(['缓存读取 Token', safeStats.cacheReadTokens || 0]);
  rows.push(['缓存写入 Token', safeStats.cacheCreationTokens || 0]);
  rows.push(['输出 Token', safeStats.outputTokens || 0]);
  rows.push(['思考 Token', safeStats.thinkingOutputTokens || 0]);
  rows.push(['总体缓存命中率(%)', roundTo1(safeStats.cacheHitRate || 0)]);
  rows.push(['平均 TTFT(s)', roundTo1(safeStats.avgTtftSec || 0)]);
  rows.push(['P50 TTFT(s)', roundTo1(safeStats.p50TtftSec || 0)]);
  rows.push(['P90 TTFT(s)', roundTo1(safeStats.p90TtftSec || 0)]);
  rows.push(['P95 TTFT(s)', roundTo1(safeStats.p95TtftSec || 0)]);
  rows.push(['平均 TPS(tok/s)', roundTo1(safeStats.avgTps || 0)]);
  rows.push(['平均单次耗时(s)', roundTo1(safeStats.avgReqDurSec || 0)]);
  rows.push(['累计模型耗时(s)', roundTo1(safeStats.totalModelDurationSec || 0)]);
  if (enableCostEstimate && totalCost) {
    rows.push([
      '本地估算费用(USD·仅供参考)',
      roundToDecimals(totalCost.totalUsd, 4)
    ]);
    rows.push([
      '估算单价($/1M tok)',
      `未命中输入=${costRates.uncachedInput} / 缓读=${costRates.cacheRead} / 缓写=${costRates.cacheWrite} / 输出=${costRates.output}`
    ]);
  }

  // 2. 各模型用量明细
  rows.push([]);
  const modelHeaders = [
    '模型规格',
    '思考等级',
    '提供商',
    '有效调用',
    '失败重试',
    '总Token',
    '占比(%)',
    '未缓存输入',
    '缓存读取',
    '缓存写入',
    '输出Token',
    '思考Token',
    '缓存命中率(%)',
    '平均TTFT(s)',
    '平均TPS',
    '平均单次耗时(s)'
  ];
  if (enableCostEstimate) modelHeaders.push('本地估算费用(USD)');
  rows.push(modelHeaders);

  const models = [...(safeStats.modelBreakdown || [])].sort(
    (a, b) => (b.totalTokens || 0) - (a.totalTokens || 0)
  );
  for (let i = 0; i < models.length; i++) {
    const m = models[i];
    const row = [
      m.exactModel || '',
      m.thinkingLevel || '-',
      m.provider || '',
      m.calls || 0,
      m.failedCalls || 0,
      m.totalTokens || 0,
      roundTo1(m.sharePercent || 0),
      m.uncachedInputTokens || 0,
      m.cacheReadTokens || 0,
      m.cacheCreationTokens || 0,
      m.outputTokens || 0,
      m.thinkingTokens || 0,
      roundTo1(m.cacheHitRate || 0),
      roundTo1(m.avgTtftSec || 0),
      roundTo1(m.avgTps || 0),
      roundTo1(m.avgReqDurSec || 0)
    ];
    if (enableCostEstimate) {
      row.push(roundToDecimals(calculateLocalEstimatedCost(m, costRates).totalUsd, 4));
    }
    rows.push(row);
  }

  // 3. 时段趋势明细
  rows.push([]);
  const trendHeaders = [
    useHourly ? '趋势时间段(小时)' : '趋势日期',
    '调用次数',
    '活跃会话数',
    '总Token',
    '未缓存输入',
    '缓存读取',
    '缓存写入',
    '输出Token',
    '活跃消耗Token',
    '缓存命中率(%)'
  ];
  if (enableCostEstimate) trendHeaders.push('本地估算费用(USD)');
  rows.push(trendHeaders);

  const trendSeries = useHourly ? safeStats.hourlySeries || [] : safeStats.dailySeries || [];
  for (let i = 0; i < trendSeries.length; i++) {
    const b = trendSeries[i];
    const row = [
      useHourly ? b.fullLabel || b.label || '' : b.dayKey || '',
      b.calls || 0,
      b.sessionsCount || 0,
      b.totalTokens || 0,
      b.uncachedInputTokens || 0,
      b.cacheReadTokens || 0,
      b.cacheCreationTokens || 0,
      b.outputTokens || 0,
      b.activeTokens || 0,
      roundTo1(b.cacheHitRate || 0)
    ];
    if (enableCostEstimate) {
      row.push(roundToDecimals(calculateLocalEstimatedCost(b, costRates).totalUsd, 4));
    }
    rows.push(row);
  }

  // 4. 会话明细（全量，不截断）
  rows.push([]);
  const convHeaders = [
    '会话ID',
    '会话标题',
    '类型',
    '工作区',
    '账号',
    '调用次数',
    '总Token',
    '未缓存输入',
    '缓存读取',
    '缓存写入',
    '输出Token',
    '思考Token',
    '缓存命中率(%)',
    '最后活跃时间'
  ];
  if (enableCostEstimate) convHeaders.push('本地估算费用(USD)');
  rows.push(convHeaders);

  const convList = Array.isArray(safeStats.conversations)
    ? safeStats.conversations
    : safeStats.topConversations || [];
  for (let i = 0; i < convList.length; i++) {
    const c = convList[i];
    const row = [
      c.id || '',
      c.title || '',
      c.isSubagent ? '子代理' : '主会话',
      c.workspaceName || '',
      resolveAccountLabel(c.accountId || '', '未归因'),
      c.calls || 0,
      c.totalTokens || 0,
      c.uncachedInputTokens || 0,
      c.cacheReadTokens || 0,
      c.cacheCreationTokens || 0,
      c.outputTokens || 0,
      c.thinkingOutputTokens || 0,
      roundTo1(c.cacheHitRate || 0),
      formatIsoSafe(c.modTimeMs)
    ];
    if (enableCostEstimate) {
      row.push(roundToDecimals(calculateLocalEstimatedCost(c, costRates).totalUsd, 4));
    }
    rows.push(row);
  }

  // 5. 若处于时间下钻态，附带下钻时段会话明细（与 JSON 导出保持一致）
  if (drilldown && drilldownStats) {
    rows.push([]);
    rows.push([
      `# 下钻时段会话明细 (${drilldown.label || drilldown.key || ''})`,
      `会话=${drilldownStats.activeSessionsCount || 0}`,
      `请求=${drilldownStats.totalCalls || 0}`,
      `总Token=${drilldownStats.totalTokens || 0}`
    ]);
    rows.push(convHeaders);
    const dConvs = Array.isArray(drilldownStats.conversations)
      ? drilldownStats.conversations
      : drilldownStats.topConversations || [];
    for (let i = 0; i < dConvs.length; i++) {
      const c = dConvs[i];
      const row = [
        c.id || '',
        c.title || '',
        c.isSubagent ? '子代理' : '主会话',
        c.workspaceName || '',
        resolveAccountLabel(c.accountId || '', '未归因'),
        c.calls || 0,
        c.totalTokens || 0,
        c.uncachedInputTokens || 0,
        c.cacheReadTokens || 0,
        c.cacheCreationTokens || 0,
        c.outputTokens || 0,
        c.thinkingOutputTokens || 0,
        roundTo1(c.cacheHitRate || 0),
        formatIsoSafe(c.modTimeMs)
      ];
      if (enableCostEstimate) {
        row.push(roundToDecimals(calculateLocalEstimatedCost(c, costRates).totalUsd, 4));
      }
      rows.push(row);
    }
  }

  return CSV_UTF8_BOM + serializeCsvRows(rows);
}

/**
 * 构建全局汇总 JSON 导出文本（完整汇总、趋势与会话明细，严格遵守 maskAccountIdentity 隐私脱敏）
 */
function buildSummaryJsonReport(stats, bounds, options = {}) {
  const safeStats = stats || {};
  const safeBounds = bounds || {};
  const maskIdentity = !!options.maskAccountIdentity;
  const knownAccounts = Array.isArray(options.knownAccounts) ? options.knownAccounts : [];
  const resolveAccountLabel = createAccountPrivacyMapper(maskIdentity, knownAccounts);

  const accountFilterId = options.accountFilterId || '';
  const accountFilterLabel = accountFilterId
    ? resolveAccountLabel(accountFilterId, '')
    : '';
  const workspaceFilter = options.workspaceFilter || '';
  const drilldown = options.drilldown || null;
  const drilldownStats = options.drilldownStats || null;

  const enableCostEstimate = !!options.enableCostEstimate;
  const costRates = sanitizeCostRates(options.costRates || DEFAULT_COST_RATES);
  const totalCost = enableCostEstimate
    ? calculateLocalEstimatedCost(safeStats, costRates)
    : null;

  const useHourly =
    options.useHourly !== undefined
      ? !!options.useHourly
      : safeBounds.preset === '24h' || (safeBounds.spanDays || 0) <= 2;

  const mapConv = (c) => {
    const base = {
      id: c.id || '',
      title: c.title || '',
      role: c.isSubagent ? 'subagent' : 'main',
      workspaceName: c.workspaceName || '',
      account: resolveAccountLabel(c.accountId || '', '未归因'),
      calls: c.calls || 0,
      failedCalls: c.failedCalls || 0,
      totalTokens: c.totalTokens || 0,
      uncachedInputTokens: c.uncachedInputTokens || 0,
      cacheReadTokens: c.cacheReadTokens || 0,
      cacheCreationTokens: c.cacheCreationTokens || 0,
      outputTokens: c.outputTokens || 0,
      thinkingOutputTokens: c.thinkingOutputTokens || 0,
      cacheHitRate: roundTo1(c.cacheHitRate || 0),
      lastModifiedAt: formatIsoSafe(c.modTimeMs)
    };
    if (enableCostEstimate) {
      base.localEstimatedCostUsd = roundToDecimals(
        calculateLocalEstimatedCost(c, costRates).totalUsd,
        4
      );
    }
    return base;
  };

  const models = [...(safeStats.modelBreakdown || [])]
    .sort((a, b) => (b.totalTokens || 0) - (a.totalTokens || 0))
    .map((m) => {
      const item = {
        exactModel: m.exactModel || '',
        thinkingLevel: m.thinkingLevel || '',
        provider: m.provider || '',
        calls: m.calls || 0,
        failedCalls: m.failedCalls || 0,
        totalTokens: m.totalTokens || 0,
        sharePercent: roundTo1(m.sharePercent || 0),
        uncachedInputTokens: m.uncachedInputTokens || 0,
        cacheReadTokens: m.cacheReadTokens || 0,
        cacheCreationTokens: m.cacheCreationTokens || 0,
        outputTokens: m.outputTokens || 0,
        thinkingTokens: m.thinkingTokens || 0,
        cacheHitRate: roundTo1(m.cacheHitRate || 0),
        avgTtftSec: roundTo1(m.avgTtftSec || 0),
        avgTps: roundTo1(m.avgTps || 0),
        tpsIsEndToEnd: !!m.tpsIsEndToEnd,
        avgReqDurSec: roundTo1(m.avgReqDurSec || 0)
      };
      if (enableCostEstimate) {
        item.localEstimatedCostUsd = roundToDecimals(
          calculateLocalEstimatedCost(m, costRates).totalUsd,
          4
        );
      }
      return item;
    });

  const trendSeriesRaw = useHourly ? safeStats.hourlySeries || [] : safeStats.dailySeries || [];
  const trendSeries = trendSeriesRaw.map((b) => {
    const item = {
      label: useHourly ? b.fullLabel || b.label || '' : b.dayKey || '',
      startMs: b.startMs || 0,
      endMs: b.endMs || 0,
      calls: b.calls || 0,
      sessionsCount: b.sessionsCount || 0,
      totalTokens: b.totalTokens || 0,
      uncachedInputTokens: b.uncachedInputTokens || 0,
      cacheReadTokens: b.cacheReadTokens || 0,
      cacheCreationTokens: b.cacheCreationTokens || 0,
      outputTokens: b.outputTokens || 0,
      activeTokens: b.activeTokens || 0,
      cacheHitRate: roundTo1(b.cacheHitRate || 0)
    };
    if (enableCostEstimate) {
      item.localEstimatedCostUsd = roundToDecimals(
        calculateLocalEstimatedCost(b, costRates).totalUsd,
        4
      );
    }
    return item;
  });

  const dailySeries = (safeStats.dailySeries || []).map((d) => {
    const item = {
      dayKey: d.dayKey || '',
      startMs: d.startMs || 0,
      endMs: d.endMs || 0,
      calls: d.calls || 0,
      sessionsCount: d.sessionsCount || 0,
      totalTokens: d.totalTokens || 0,
      uncachedInputTokens: d.uncachedInputTokens || 0,
      cacheReadTokens: d.cacheReadTokens || 0,
      cacheCreationTokens: d.cacheCreationTokens || 0,
      outputTokens: d.outputTokens || 0,
      thinkingOutputTokens: d.thinkingOutputTokens || 0,
      cacheHitRate: roundTo1(d.cacheHitRate || 0),
      topModel: d.topModel || '-'
    };
    if (enableCostEstimate) {
      item.localEstimatedCostUsd = roundToDecimals(
        calculateLocalEstimatedCost(d, costRates).totalUsd,
        4
      );
    }
    return item;
  });

  const convList = Array.isArray(safeStats.conversations)
    ? safeStats.conversations
    : safeStats.topConversations || [];

  const payload = {
    schemaVersion: 1,
    extensionVersion: EXT_VERSION,
    exportedAt: formatIsoSafe(options.nowMs || Date.now()),
    privacyMasked: maskIdentity,
    range: {
      preset: options.preset || safeBounds.preset || 'custom',
      presetLabel: safeBounds.presetLabel || '',
      startMs: safeBounds.startMs || 0,
      endMs: safeBounds.endMs || 0,
      startIso: formatIsoSafe(safeBounds.startMs),
      endIso: formatIsoSafe(safeBounds.endMs)
    },
    filters: {
      account: accountFilterLabel,
      workspace: workspaceFilter,
      drilldown: drilldown
        ? {
            kind: drilldown.kind,
            key: drilldown.key,
            label: drilldown.label,
            startMs: drilldown.startMs,
            endMs: drilldown.endMs
          }
        : null
    },
    costEstimate: enableCostEstimate
      ? {
          enabled: true,
          disclaimer: '纯本地自定义单价估算，仅供参考，不代表官方账单',
          currency: 'USD',
          unit: 'USD per 1M tokens',
          rates: costRates,
          totalUsd: roundToDecimals(totalCost.totalUsd, 4),
          breakdownUsd: {
            uncachedInput: roundToDecimals(totalCost.uncachedInputUsd, 4),
            cacheRead: roundToDecimals(totalCost.cacheReadUsd, 4),
            cacheWrite: roundToDecimals(totalCost.cacheWriteUsd, 4),
            output: roundToDecimals(totalCost.outputUsd, 4)
          }
        }
      : { enabled: false },
    summary: {
      activeSessionsCount: safeStats.activeSessionsCount || 0,
      totalCalls: safeStats.totalCalls || 0,
      totalFailedCalls: safeStats.totalFailedCalls || 0,
      totalTokens: safeStats.totalTokens || 0,
      totalInputTokens: safeStats.totalInputTokens || 0,
      uncachedInputTokens: safeStats.uncachedInputTokens || 0,
      cacheReadTokens: safeStats.cacheReadTokens || 0,
      cacheCreationTokens: safeStats.cacheCreationTokens || 0,
      outputTokens: safeStats.outputTokens || 0,
      thinkingOutputTokens: safeStats.thinkingOutputTokens || 0,
      thinkingSharePercent: roundTo1(safeStats.thinkingSharePercent || 0),
      cacheHitRate: roundTo1(safeStats.cacheHitRate || 0),
      avgTtftSec: roundTo1(safeStats.avgTtftSec || 0),
      p50TtftSec: roundTo1(safeStats.p50TtftSec || 0),
      p90TtftSec: roundTo1(safeStats.p90TtftSec || 0),
      p95TtftSec: roundTo1(safeStats.p95TtftSec || 0),
      avgTps: roundTo1(safeStats.avgTps || 0),
      tpsIsEndToEnd: !!safeStats.tpsIsEndToEnd,
      avgReqDurSec: roundTo1(safeStats.avgReqDurSec || 0),
      totalModelDurationSec: roundTo1(safeStats.totalModelDurationSec || 0)
    },
    roleBreakdown: safeStats.roleBreakdown || {
      mainConvCount: 0,
      subConvCount: 0,
      mainTokens: 0,
      subTokens: 0,
      mainCalls: 0,
      subCalls: 0
    },
    availableAccounts: (safeStats.availableAccountIds || []).map((id) =>
      resolveAccountLabel(id, '未归因')
    ),
    topWorkspaces: (safeStats.topWorkspaces || []).map((w) => ({
      workspaceName: w.workspaceName || '',
      totalTokens: w.totalTokens || 0,
      calls: w.calls || 0,
      convCount: w.convCount || 0,
      sharePercent: roundTo1(w.sharePercent || 0),
      cacheHitRate: roundTo1(w.cacheHitRate || 0)
    })),
    models,
    trend: {
      granularity: useHourly ? 'hourly' : 'daily',
      series: trendSeries
    },
    dailySeries,
    conversations: convList.map(mapConv)
  };

  if (drilldown && drilldownStats) {
    const dConvs = Array.isArray(drilldownStats.conversations)
      ? drilldownStats.conversations
      : drilldownStats.topConversations || [];
    payload.drilldownDetails = {
      kind: drilldown.kind,
      key: drilldown.key,
      label: drilldown.label,
      activeSessionsCount: drilldownStats.activeSessionsCount || 0,
      totalCalls: drilldownStats.totalCalls || 0,
      totalTokens: drilldownStats.totalTokens || 0,
      cacheHitRate: roundTo1(drilldownStats.cacheHitRate || 0),
      conversations: dConvs.map(mapConv)
    };
  }

  return JSON.stringify(payload, null, 2);
}

/** 触发浏览器零依赖本地文件下载 */
function triggerBrowserDownload(content, filename, mimeType = 'text/plain;charset=utf-8') {
  if (
    typeof document === 'undefined' ||
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }
  let objectUrl = '';
  try {
    const blob = new Blob([content], { type: mimeType });
    objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.setAttribute('href', objectUrl);
    a.setAttribute('download', filename);
    a.style.display = 'none';
    document.body.appendChild(a);
    if (typeof a.click === 'function') {
      a.click();
    }
    a.remove();
    if (typeof URL.revokeObjectURL === 'function') {
      setTimeout(() => {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {}
      }, 1000);
    }
    return true;
  } catch {
    if (objectUrl && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {}
    }
    return false;
  }
}

module.exports = {
  CSV_UTF8_BOM,
  escapeCsvCell,
  createAccountPrivacyMapper,
  buildExportFilename,
  buildSummaryCsvReport,
  buildSummaryJsonReport,
  triggerBrowserDownload
};
