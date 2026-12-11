'use strict';

const {
  roundTo1,
  formatPercent1,
  fastParseIsoMs,
  formatCountdownZh,
  formatResetClockZh,
  formatResetFullZh
} = require('../core/formatters');
const { getSettings } = require('../core/settings-store');

/** 从 GetCascadeModelConfigData 响应中提取各模型声明的最大上下文窗口上限 */
function extractModelContextLimits(modelCfgResp) {
  const limits = {};
  const clientConfigs = modelCfgResp?.clientModelConfigs;
  if (!Array.isArray(clientConfigs)) return limits;
  for (const cfg of clientConfigs) {
    if (!cfg || typeof cfg !== 'object') continue;
    const rawLimit =
      cfg.maxContextTokens ??
      cfg.contextWindowSize ??
      cfg.contextWindowTokens ??
      cfg.maxInputTokens ??
      cfg.capabilities?.maxContextTokens ??
      cfg.modelOrAlias?.maxContextTokens ??
      cfg.maxTokens;
    const limit = Number(rawLimit);
    if (!Number.isFinite(limit) || limit < 8000) continue;
    const roundedLimit = Math.round(limit);
    const keys = [
      cfg.modelOrAlias?.model,
      cfg.modelOrAlias?.alias,
      cfg.modelId,
      cfg.label,
      typeof cfg.label === 'string' ? cfg.label.replace(/\s*\([^()]+\)\s*$/, '').trim() : ''
    ];
    for (const rawKey of keys) {
      if (!rawKey || typeof rawKey !== 'string') continue;
      const norm = rawKey.trim().toLowerCase();
      if (!norm) continue;
      limits[norm] = roundedLimit;
      limits[norm.replace(/\s+/g, '-')] = roundedLimit;
    }
  }
  return limits;
}

/** 提取单个 QuotaSummaryBucket 或扁平配额项的指标 */
function extractQuotaBucketItem(b, fallbackLabel = '') {
  if (!b || typeof b !== 'object') return null;
  const disabled = !!b.disabled;
  const rawFrac = b.remainingFraction ?? b.quotaInfo?.remainingFraction;
  const hasFrac =
    rawFrac !== undefined && rawFrac !== null && rawFrac !== '' && Number.isFinite(Number(rawFrac));
  const rawAmt = b.remainingAmount ?? b.quotaInfo?.remainingAmount;
  const hasAmt = rawAmt !== undefined && rawAmt !== null && rawAmt !== '';
  const resetTime = b.resetTime || b.quotaInfo?.resetTime || '';
  const windowLabel = b.window || b.refreshWindowLabel || '';

  if (!hasFrac && !hasAmt && !disabled && !resetTime) return null;

  const frac = disabled ? 0 : hasFrac ? Math.max(0, Math.min(1, Number(rawFrac))) : 1;
  return {
    id: b.bucketId || b.id || '',
    displayName: b.displayName || b.label || b.name || fallbackLabel || b.bucketId || '模型配额',
    description: b.description || '',
    window: windowLabel,
    remainingFraction: frac,
    hasExplicitFraction: hasFrac || disabled,
    remainingAmount: hasAmt ? String(rawAmt) : '',
    disabled,
    resetTime
  };
}

/**
 * 归一化官方配额数据：
 * 完整解析 RetrieveUserQuotaSummaryResponse 的 groups[].buckets[]、顶层 buckets[]、modelAvailabilities，
 * 并兼容合并 GetCascadeModelConfigData 中 clientModelConfigs[].quotaInfo 的实时模型级配额
 */
function normalizeOfficialQuotaGroups(quotaResp, modelCfgResp) {
  const rawResp = quotaResp?.response || quotaResp || {};
  const rawGroups = Array.isArray(rawResp.groups) ? rawResp.groups : [];
  const rawTopBuckets = Array.isArray(rawResp.buckets) ? rawResp.buckets : [];
  const normalized = [];
  const seenKeys = new Set();

  const pushUniqueItem = (item) => {
    if (!item) return;
    const dedupKey = `${item.id || item.displayName}::${item.window || ''}::${item.resetTime || ''}`;
    if (seenKeys.has(dedupKey)) return;
    seenKeys.add(dedupKey);
    normalized.push(item);
  };

  // 1. 解析官方 groups -> buckets 双层结构（兼容单层结构）
  for (const g of rawGroups) {
    if (!g || typeof g !== 'object') continue;
    const groupName = g.displayName || g.label || g.name || g.id || '';
    const groupBuckets = Array.isArray(g.buckets) ? g.buckets : [];

    if (groupBuckets.length > 0) {
      const parsedBuckets = groupBuckets
        .map((b) => extractQuotaBucketItem(b, groupName))
        .filter(Boolean);

      if (parsedBuckets.length === 1) {
        const single = parsedBuckets[0];
        const finalName =
          groupName && single.displayName && groupName !== single.displayName
            ? `${groupName} (${single.displayName})`
            : groupName || single.displayName || '模型配额组';
        pushUniqueItem({
          ...single,
          displayName: finalName,
          description: g.description || single.description || ''
        });
      } else if (parsedBuckets.length > 1) {
        const distinctNames = new Set(parsedBuckets.map((b) => `${b.displayName}|${b.window}`));
        if (distinctNames.size > 1) {
          for (const b of parsedBuckets) {
            const title =
              groupName && b.displayName && !b.displayName.includes(groupName)
                ? `${groupName} · ${b.displayName}`
                : b.displayName || groupName || '模型配额组';
            pushUniqueItem({
              ...b,
              displayName: title,
              description: b.description || g.description || ''
            });
          }
        } else {
          // 同名同窗口多桶聚合：取剩余比例最低的瓶颈桶
          let minItem = parsedBuckets[0];
          for (let i = 1; i < parsedBuckets.length; i++) {
            if (parsedBuckets[i].remainingFraction < minItem.remainingFraction) {
              minItem = parsedBuckets[i];
            }
          }
          pushUniqueItem({
            ...minItem,
            displayName: groupName || minItem.displayName || '模型配额组',
            description: g.description || minItem.description || ''
          });
        }
      }
    } else {
      const directItem = extractQuotaBucketItem(g, groupName);
      if (directItem) {
        pushUniqueItem(directItem);
      }
    }
  }

  // 2. 解析顶层 buckets
  for (const b of rawTopBuckets) {
    const item = extractQuotaBucketItem(b, '');
    if (item) pushUniqueItem(item);
  }

  // 3. 从 GetCascadeModelConfigData.clientModelConfigs 补充独立模型级配额（供高级显示分析各桶已用比例）
  const clientConfigs = modelCfgResp?.clientModelConfigs;
  if (Array.isArray(clientConfigs) && clientConfigs.length > 0) {
    const modelGroupMap = new Map();
    for (const cfg of clientConfigs) {
      const qi = cfg?.quotaInfo;
      if (!qi) continue;
      const item = extractQuotaBucketItem(
        {
          id: cfg.modelOrAlias?.model || cfg.modelId || '',
          displayName: cfg.label || cfg.modelId || '',
          remainingFraction: qi.remainingFraction,
          resetTime: qi.resetTime,
          disabled: cfg.disabled
        },
        cfg.label || '模型配额'
      );
      if (!item) continue;
      const baseName = String(item.displayName).replace(/\s*\([^()]+\)\s*$/, '').trim();
      if (normalized.some((n) => n.displayName.includes(baseName) || baseName.includes(n.displayName))) {
        continue;
      }
      const mKey = `${baseName}::${Math.round(item.remainingFraction * 1000)}::${item.resetTime || ''}`;
      if (!modelGroupMap.has(mKey)) {
        modelGroupMap.set(mKey, {
          ...item,
          displayName: baseName || item.displayName,
          fromModelConfig: true
        });
      }
    }
    for (const mItem of modelGroupMap.values()) {
      pushUniqueItem(mItem);
    }
  }

  return normalized;
}

function pickWorstStatusLevel(levels = []) {
  if (levels.includes('danger')) return 'danger';
  if (levels.includes('warn')) return 'warn';
  return 'normal';
}

function pickPrimaryWindowBucket(candidates) {
  if (!candidates || candidates.length === 0) return null;
  let best = candidates[0];
  let bestScore = -Infinity;
  for (const item of candidates) {
    let score = 0;
    // 优先核心主桶（非 Flash/Lite/图像辅助桶，优先官方 summary 桶而非 modelConfig 补齐桶）
    if (!item.fromModelConfig) score += 45;
    if (item.isGemini) score += 25;
    if (!item.isFlashSub) score += 35;
    if (item.isExplicitWindow) score += 20;
    // 同优先级下展示最紧缺（剩余比例更低）的瓶颈桶
    score += (1 - item.remainingFraction) * 20;
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

/**
 * 计算底栏「实时账号额度」胶囊与重做后浮窗的标准视图模型：
 * - 主视图仅提炼展示「5 小时滚动额度 (5h)」与「每周总额度 (周)」，不再直接平铺各模型额度；
 * - 同时完整保留全部归一化桶明细（含 usedPercent）供「高级显示」抽屉按需展开分析。
 */
function resolveQuotaViewModel(quotaData, options = {}) {
  const nowMs = options.nowMs || Date.now();
  const settings = options.settings || getSettings();
  const warnThreshold = Number(settings?.quotaWarnThreshold) || 20;

  if (!quotaData || !Array.isArray(quotaData.groups)) {
    return {
      loaded: false,
      hasGroups: false,
      pillText: '5h --.-%',
      pillFraction: 1,
      statusLevel: 'normal',
      bucket5h: null,
      bucketWeekly: null,
      primaryGroup: null,
      groups: [],
      fetchedAt: 0
    };
  }

  const rawGroups = quotaData.groups;
  if (rawGroups.length === 0) {
    return {
      loaded: true,
      hasGroups: false,
      pillText: '5h 100.0%',
      pillFraction: 1,
      statusLevel: 'normal',
      bucket5h: null,
      bucketWeekly: null,
      primaryGroup: null,
      groups: [],
      fetchedAt: quotaData.fetchedAt || 0
    };
  }

  const enriched = rawGroups.map((g, idx) => {
    const rawFrac = Number(g.remainingFraction);
    const frac = g.disabled
      ? 0
      : Number.isFinite(rawFrac)
        ? Math.max(0, Math.min(1, rawFrac))
        : 1;
    const pct = roundTo1(frac * 100);
    const usedPct = roundTo1(Math.max(0, Math.min(100, 100 - pct)));
    const textAll = `${g.id || ''} ${g.displayName || ''} ${g.window || ''} ${g.description || ''}`.toLowerCase();
    const winHaystack = `${g.window || ''} ${g.displayName || ''} ${g.description || ''}`;

    const isNonGemini = /claude|sonnet|opus|haiku|gpt-|o1-|o3-|anthropic|openai/i.test(textAll);
    const isGemini =
      !isNonGemini &&
      (/gemini|argon|carbon|flash|pro|google/i.test(textAll) || rawGroups.length === 1);

    const resetMs = g.resetTime ? fastParseIsoMs(g.resetTime) : NaN;
    const resetSpanHours = Number.isFinite(resetMs) ? (resetMs - nowMs) / 3600000 : NaN;

    const isExplicitWeekly = /\b(7\s*d(?:ays?)?|seven\s+days?|weekly|week|1\s*w)\b|每周|周度|周额|7\s*天/i.test(winHaystack);
    const isExplicitMonthOrDay = /\b(month|30\s*d|daily|24\s*h)\b|月度|每月/i.test(winHaystack);
    const isExplicit5h = /\b(5\s*h(?:ours?|r)?|five\s+hours?)\b|5\s*小时/i.test(winHaystack);

    const isWeeklyWindow =
      isExplicitWeekly ||
      (!isExplicit5h &&
        !isExplicitMonthOrDay &&
        Number.isFinite(resetSpanHours) &&
        resetSpanHours > 24 &&
        resetSpanHours <= 192);

    const is5hWindow =
      isExplicit5h ||
      (!isWeeklyWindow &&
        !isExplicitMonthOrDay &&
        (Number.isNaN(resetSpanHours) || (resetSpanHours > -0.5 && resetSpanHours <= 6.5)));

    const isFlashSub = /flash|lite/i.test(textAll);
    const isAuxSub = /image|imagen|audio|speech|autocomplete|tab\b|embed/i.test(textAll);

    let statusLevel = 'normal';
    if (g.disabled || pct <= 10) {
      statusLevel = 'danger';
    } else if (pct <= warnThreshold) {
      statusLevel = 'warn';
    }

    const effectiveWindowLabel = isWeeklyWindow
      ? '周度'
      : is5hWindow
        ? '5h'
        : g.window || '';

    return {
      ...g,
      _origIdx: idx,
      remainingFraction: frac,
      remainingPercent: pct,
      usedPercent: usedPct,
      windowLabel: effectiveWindowLabel,
      isGemini,
      is5hWindow,
      isWeeklyWindow,
      isExplicitWindow: isExplicit5h || isExplicitWeekly,
      isFlashSub,
      isAuxSub,
      statusLevel,
      countdownText: formatCountdownZh(g.resetTime, nowMs),
      resetClockText: formatResetClockZh(g.resetTime, nowMs),
      resetFullText: formatResetFullZh(g.resetTime, nowMs)
    };
  });

  const nonAux = enriched.filter((x) => !x.isAuxSub);
  const basePool = nonAux.length > 0 ? nonAux : enriched;

  const bucket5h = pickPrimaryWindowBucket(basePool.filter((x) => x.is5hWindow && !x.isWeeklyWindow));
  const bucketWeekly = pickPrimaryWindowBucket(basePool.filter((x) => x.isWeeklyWindow));
  const primary = bucket5h || bucketWeekly || pickPrimaryWindowBucket(basePool);

  // 底栏简洁文案：仅显示 5h 与周额度，统一强制保留一位小数
  let pillText;
  if (bucket5h && bucketWeekly) {
    pillText = `5h ${formatPercent1(bucket5h.remainingPercent)} · 周 ${formatPercent1(bucketWeekly.remainingPercent)}`;
  } else if (bucket5h) {
    pillText = `5h ${formatPercent1(bucket5h.remainingPercent)}`;
  } else if (bucketWeekly) {
    pillText = `周 ${formatPercent1(bucketWeekly.remainingPercent)}`;
  } else if (primary) {
    pillText = `额度 ${formatPercent1(primary.remainingPercent)}`;
  } else {
    pillText = '5h 100.0%';
  }

  const activeStatuses = [];
  if (bucket5h) activeStatuses.push(bucket5h.statusLevel);
  if (bucketWeekly) activeStatuses.push(bucketWeekly.statusLevel);
  if (activeStatuses.length === 0 && primary) activeStatuses.push(primary.statusLevel);
  const pillStatus = pickWorstStatusLevel(activeStatuses);

  return {
    loaded: true,
    hasGroups: Boolean(bucket5h || bucketWeekly || enriched.length > 0),
    pillText,
    pillFraction: primary ? primary.remainingFraction : 1,
    statusLevel: pillStatus,
    bucket5h,
    bucketWeekly,
    primaryGroup: primary,
    groups: enriched,
    fetchedAt: quotaData.fetchedAt || 0
  };
}

module.exports = {
  extractModelContextLimits,
  extractQuotaBucketItem,
  normalizeOfficialQuotaGroups,
  resolveQuotaViewModel
};
