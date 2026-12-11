'use strict';

const { USER_SETTINGS_STORAGE_KEY, DEFAULT_USER_SETTINGS } = require('./constants');

const VALID_PRESETS = new Set(['24h', '7d', '30d']);
let currentSettings = null;
const changeListeners = new Set();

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
    maskAccountIdentity: boolOrDefault('maskAccountIdentity')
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
  const merged = sanitizeSettings({ ...prev, ...(partial || {}) });
  currentSettings = merged;
  if (persist) {
    writeToLocalStorage(merged);
  }
  notifyListeners(merged, prev);
  return merged;
}

function resetSettings() {
  return updateSettings({ ...DEFAULT_USER_SETTINGS }, { persist: true });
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
  sanitizeSettings,
  getSettings,
  updateSettings,
  resetSettings,
  reloadSettingsFromStorage,
  onSettingsChange,
  clearSettingsListeners
};
