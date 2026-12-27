'use strict';

const {
  USER_SETTINGS_STORAGE_KEY,
  MIN_COST_RATE_PER_MILLION,
  MAX_COST_RATE_PER_MILLION,
  DEFAULT_COST_RATES,
  DEFAULT_USER_SETTINGS
} = require('./constants');

const VALID_PRESETS = new Set(['24h', '7d', '30d']);
let currentSettings = null;
const changeListeners = new Set();

function sanitizeCostRate(rawVal, fallback) {
  if (
    rawVal === '' ||
    rawVal === null ||
    rawVal === undefined ||
    typeof rawVal === 'boolean'
  ) {
    return fallback;
  }
  const n = Number(rawVal);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(MIN_COST_RATE_PER_MILLION, Math.min(MAX_COST_RATE_PER_MILLION, n));
  const rounded = Math.round(clamped * 10000) / 10000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function sanitizeCostRates(rawRates) {
  const src = rawRates && typeof rawRates === 'object' ? rawRates : {};
  return {
    uncachedInput: sanitizeCostRate(src.uncachedInput, DEFAULT_COST_RATES.uncachedInput),
    cacheRead: sanitizeCostRate(src.cacheRead, DEFAULT_COST_RATES.cacheRead),
    cacheWrite: sanitizeCostRate(src.cacheWrite, DEFAULT_COST_RATES.cacheWrite),
    output: sanitizeCostRate(src.output, DEFAULT_COST_RATES.output)
  };
}

/**
 * 纯本地自定义单价费用估算（单位：USD / 1M tokens）
 * 返回四项分拆与合计，全本地纯函数计算，零网络请求。
 */
function calculateLocalEstimatedCost(usage, rawRates = DEFAULT_COST_RATES) {
  const rates = sanitizeCostRates(rawRates);
  const u = usage && typeof usage === 'object' ? usage : {};
  const uncachedIn = Math.max(0, Number(u.uncachedInputTokens) || 0);
  const cacheRead = Math.max(0, Number(u.cacheReadTokens) || 0);
  const cacheWrite = Math.max(0, Number(u.cacheCreationTokens) || 0);
  const output = Math.max(0, Number(u.outputTokens) || 0);

  const uncachedInputUsd = (uncachedIn / 1_000_000) * rates.uncachedInput;
  const cacheReadUsd = (cacheRead / 1_000_000) * rates.cacheRead;
  const cacheWriteUsd = (cacheWrite / 1_000_000) * rates.cacheWrite;
  const outputUsd = (output / 1_000_000) * rates.output;
  const totalUsd = uncachedInputUsd + cacheReadUsd + cacheWriteUsd + outputUsd;

  return {
    totalUsd,
    uncachedInputUsd,
    cacheReadUsd,
    cacheWriteUsd,
    outputUsd,
    rates
  };
}

function sanitizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const preset = VALID_PRESETS.has(src.defaultSummaryPreset)
    ? src.defaultSummaryPreset
    : DEFAULT_USER_SETTINGS.defaultSummaryPreset;
  const rawThreshold = Number(src.quotaWarnThreshold);
  const quotaWarnThreshold = Number.isFinite(rawThreshold)
    ? Math.max(5, Math.min(50, Math.round(rawThreshold)))
    : DEFAULT_USER_SETTINGS.quotaWarnThreshold;

  const boolOrDefault = (key) =>
    typeof src[key] === 'boolean' ? src[key] : DEFAULT_USER_SETTINGS[key];

  return {
    defaultSummaryPreset: preset,
    quotaWarnThreshold,
    showTopSummaryBtn: boolOrDefault('showTopSummaryBtn'),
    showQuotaPill: boolOrDefault('showQuotaPill'),
    showQuotaOnNewChat: boolOrDefault('showQuotaOnNewChat'),
    showSessionPill: boolOrDefault('showSessionPill'),
    showTokenPill: boolOrDefault('showTokenPill'),
    showContextPill: boolOrDefault('showContextPill'),
    showContextTokensInPill: boolOrDefault('showContextTokensInPill'),
    showTurnBadges: boolOrDefault('showTurnBadges'),
    maskAccountIdentity: boolOrDefault('maskAccountIdentity'),
    enableCostEstimate: boolOrDefault('enableCostEstimate'),
    costRates: sanitizeCostRates(src.costRates)
  };
}

function readFromLocalStorage() {
  try {
    if (typeof localStorage === 'undefined') return sanitizeSettings(null);
    const raw = localStorage.getItem(USER_SETTINGS_STORAGE_KEY);
    if (!raw) return sanitizeSettings(null);
    return sanitizeSettings(JSON.parse(raw));
  } catch {
    return sanitizeSettings(null);
  }
}

function writeToLocalStorage(settings) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(USER_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
    }
  } catch {}
}

function getSettings() {
  if (!currentSettings) {
    currentSettings = readFromLocalStorage();
  }
  return currentSettings;
}

function notifyListeners(next, prev) {
  for (const fn of changeListeners) {
    try {
      fn(next, prev);
    } catch {}
  }
}

function updateSettings(partial, options = {}) {
  const { persist = true } = options;
  const prev = getSettings();
  const patch = partial && typeof partial === 'object' ? partial : {};
  const nextCostRates =
    patch.costRates && typeof patch.costRates === 'object'
      ? { ...prev.costRates, ...patch.costRates }
      : prev.costRates;
  const merged = sanitizeSettings({
    ...prev,
    ...patch,
    costRates: nextCostRates
  });
  currentSettings = merged;
  if (persist) {
    writeToLocalStorage(merged);
  }
  notifyListeners(merged, prev);
  return merged;
}

function resetSettings() {
  return updateSettings(
    {
      ...DEFAULT_USER_SETTINGS,
      costRates: { ...DEFAULT_COST_RATES }
    },
    { persist: true }
  );
}

function reloadSettingsFromStorage() {
  const prev = currentSettings || sanitizeSettings(null);
  const loaded = readFromLocalStorage();
  currentSettings = loaded;
  notifyListeners(loaded, prev);
  return loaded;
}

function onSettingsChange(fn) {
  if (typeof fn !== 'function') return () => {};
  changeListeners.add(fn);
  return () => {
    changeListeners.delete(fn);
  };
}

function clearSettingsListeners() {
  changeListeners.clear();
}

module.exports = {
  sanitizeCostRate,
  sanitizeCostRates,
  calculateLocalEstimatedCost,
  sanitizeSettings,
  getSettings,
  updateSettings,
  resetSettings,
  reloadSettingsFromStorage,
  onSettingsChange,
  clearSettingsListeners
};
