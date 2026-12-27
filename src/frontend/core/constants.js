'use strict';

/* global __AGY_HS_BUILD_VERSION__ */
const EXT_VERSION =
  typeof __AGY_HS_BUILD_VERSION__ === 'string' && __AGY_HS_BUILD_VERSION__
    ? __AGY_HS_BUILD_VERSION__
    : '1.8.0';

const GLOBAL_CACHE_STORAGE_KEY = 'agy_hs_global_usage_index_v3';
const DB_STAT_CACHE_STORAGE_KEY = 'agy_hs_db_stat_cache_v1';
const USER_SETTINGS_STORAGE_KEY = 'agy_hs_user_settings_v1';
const SHARED_QUOTA_STORAGE_KEY = 'agy_hs_shared_quota_v1';
const ACCOUNT_USAGE_STORAGE_KEY = 'agy_hs_account_usage_v2';
/** 时间序列索引与账号账本聚合桶宽（15 分钟，兼顾存储紧凑与 5h/24h 边界精度） */
const QUARTER_HOUR_MS = 15 * 60 * 1000;

const STYLE_ID = 'agy-harness-stats-styles';
const BOTTOM_BAR_ID = 'agy-harness-bottom-bar';
const BOTTOM_BAR_CLASS = 'agy-hs-bottom-bar';
const BOTTOM_BAR_HOST_CLASS = 'agy-hs-bottom-bar-host';
const POPOVER_ID = 'agy-harness-popover';
const TOP_BTN_ID = 'agy-hs-global-summary-btn';
const SUMMARY_BACKDROP_ID = 'agy-hs-summary-backdrop';
const SUMMARY_MODAL_ID = 'agy-hs-summary-modal';
const TREND_TOOLTIP_ID = 'agy-hs-trend-tooltip';

/** 内存中最多保留完整原始 steps 数组的会话数量（LRU 超限自动释放大数组防内存膨胀） */
const MAX_FULL_SESSION_CACHES = 8;
/** 多分屏并行同步的最大并发会话数 */
const MAX_CONCURRENT_CASCADE_SYNCS = 3;

/** 纯本地自定义费用估算默认单价（单位：USD / 1M tokens；仅作本地参考，不代表官方账单） */
const MIN_COST_RATE_PER_MILLION = 0;
const MAX_COST_RATE_PER_MILLION = 1000;
const DEFAULT_COST_RATES = Object.freeze({
  uncachedInput: 1.25,
  cacheRead: 0.125,
  cacheWrite: 1.5,
  output: 10
});

/** 默认用户可配置项（面向所有开源用户开箱即用，不含任何个人本地耦合） */
const DEFAULT_USER_SETTINGS = Object.freeze({
  defaultSummaryPreset: '24h', // '24h' | '7d' | '30d'
  quotaWarnThreshold: 20,      // 10 | 15 | 20 | 30 (%)
  showTopSummaryBtn: true,     // 顶栏「用量汇总」入口按钮
  showQuotaPill: true,         // 底栏第 1 胶囊：实时账号额度 (5h / 周额度)
  showQuotaOnNewChat: true,    // 空白新建对话页是否保留实时账号额度胶囊
  showSessionPill: true,       // 底栏第 2 胶囊：会话统计
  showTokenPill: true,         // 底栏第 3 胶囊：Token 用量
  showContextPill: true,       // 底栏第 4 胶囊：上下文已用
  showContextTokensInPill: false, // 上下文胶囊附带简写 Token 用量（如 24.5% · 125.4K）
  showTurnBadges: true,        // 每轮 AI 回复底部用量与时间徽标
  maskAccountIdentity: false,  // 隐私保护模式（适配 v2.38 录屏/投屏，隐藏账号名称与邮箱）
  enableCostEstimate: false,   // 可选纯本地自定义单价费用估算（默认关闭，不干扰原界面）
  costRates: DEFAULT_COST_RATES
});

module.exports = {
  EXT_VERSION,
  GLOBAL_CACHE_STORAGE_KEY,
  DB_STAT_CACHE_STORAGE_KEY,
  USER_SETTINGS_STORAGE_KEY,
  SHARED_QUOTA_STORAGE_KEY,
  ACCOUNT_USAGE_STORAGE_KEY,
  QUARTER_HOUR_MS,
  STYLE_ID,
  BOTTOM_BAR_ID,
  BOTTOM_BAR_CLASS,
  BOTTOM_BAR_HOST_CLASS,
  POPOVER_ID,
  TOP_BTN_ID,
  SUMMARY_BACKDROP_ID,
  SUMMARY_MODAL_ID,
  TREND_TOOLTIP_ID,
  MAX_FULL_SESSION_CACHES,
  MAX_CONCURRENT_CASCADE_SYNCS,
  MIN_COST_RATE_PER_MILLION,
  MAX_COST_RATE_PER_MILLION,
  DEFAULT_COST_RATES,
  DEFAULT_USER_SETTINGS
};
