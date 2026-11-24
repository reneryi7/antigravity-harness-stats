'use strict';

/** 紧凑格式化 Token 数量（例如 12.4M, 214K, 950） */
function formatCompactTokens(num, decimals = 1) {
  const n = Number(num) || 0;
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) {
    const v = (n / 1000).toFixed(decimals);
    return (decimals > 0 && v.endsWith('.0') ? v.slice(0, -2) : v) + 'K';
  }
  const v = (n / 1_000_000).toFixed(decimals);
  return v + 'M';
}

// 全局复用的高性能格式化器与有界解析缓存（避免长会话中重复初始化 Intl 与重复 Date.parse）
const INTL_NUM_FMT =
  typeof Intl !== 'undefined' && typeof Intl.NumberFormat === 'function'
    ? new Intl.NumberFormat('en-US')
    : null;
const isoMsCache = new Map();
const zhTimeStrCache = new Map();

/** 快速解析 ISO 时间戳为毫秒数（带上限缓存） */
function fastParseIsoMs(isoStr) {
  if (!isoStr || typeof isoStr !== 'string') return NaN;
  let ms = isoMsCache.get(isoStr);
  if (ms !== undefined) return ms;
  ms = Date.parse(isoStr);
  if (isoMsCache.size > 5000) isoMsCache.clear();
  isoMsCache.set(isoStr, ms);
  return ms;
}

/** 千分位精确格式化整数（例如 12,378,108） */
function formatExactNumber(num) {
  const n = Math.round(Number(num) || 0);
  if (n >= 0 && n < 1000) return String(n);
  return INTL_NUM_FMT ? INTL_NUM_FMT.format(n) : n.toLocaleString('en-US');
}

/** 解析 protobuf Duration 字符串（如 "15.097085700s"）为秒数 */
function parseProtoDurationSec(durStr) {
  if (!durStr) return 0;
  if (typeof durStr === 'number') return durStr;
  const s = String(durStr).trim();
  if (s.endsWith('s')) {
    const val = parseFloat(s.slice(0, -1));
    return Number.isFinite(val) ? Math.max(0, val) : 0;
  }
  return 0;
}

/** 格式化秒数为中文易读时长（如 "4分48秒", "28.9秒", "1秒"） */
function formatDurationZh(sec, keepDecimalUnderMinute = false) {
  const s = Number(sec) || 0;
  if (s <= 0) return '0秒';
  if (s < 1) return s.toFixed(1) + '秒';
  if (s < 60) {
    if (keepDecimalUnderMinute) {
      const v = s.toFixed(1);
      return (v.endsWith('.0') ? v.slice(0, -2) : v) + '秒';
    }
    return Math.round(s) + '秒';
  }
  const mins = Math.floor(s / 60);
  const remSec = Math.round(s % 60);
  if (mins < 60) {
    return remSec > 0 ? `${mins}分${remSec}秒` : `${mins}分`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}小时${remMins}分`;
}

/** 格式化紧凑秒数用于步骤列表（如 "0.8s", "15.1s", "1m12s"） */
function formatStepSecCompact(sec) {
  const s = Number(sec) || 0;
  if (s <= 0) return '0.0s';
  if (s < 10) return s.toFixed(2) + 's';
  if (s < 60) return s.toFixed(1) + 's';
  const mins = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  return rem > 0 ? `${mins}m${rem}s` : `${mins}m`;
}

/** 格式化 ISO 时间戳为 "M月D日 HH:mm"（带缓存） */
function formatTimestampZh(isoStr) {
  if (!isoStr) return '';
  let cached = zhTimeStrCache.get(isoStr);
  if (cached !== undefined) return cached;
  const ms = fastParseIsoMs(isoStr);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  cached = `${month}月${day}日 ${hh}:${mm}`;
  if (zhTimeStrCache.size > 3000) zhTimeStrCache.clear();
  zhTimeStrCache.set(isoStr, cached);
  return cached;
}

/** 规范化 API Provider 显示名 */
function formatProviderName(apiProvider) {
  if (!apiProvider) return 'google-gemini';
  const raw = String(apiProvider).replace(/^API_PROVIDER_/, '').toLowerCase();
  if (raw.includes('google') || raw.includes('gemini') || raw.includes('vertex')) {
    return 'google-gemini';
  }
  if (raw.includes('anthropic') || raw.includes('claude')) {
    return 'anthropic';
  }
  return raw.replace(/_/g, '-');
}

/** HTML 属性安全转义 */
function escapeHtmlAttr(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** 将时间戳格式化为本地 YYYY-MM-DD */
function formatDateYmd(tsMs) {
  const d = new Date(tsMs);
  if (isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 将时间戳格式化为 datetime-local 输入值 YYYY-MM-DDTHH:mm */
function formatDateTimeLocalInput(tsMs) {
  const d = new Date(tsMs);
  if (isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}-${m}-${day}T${hh}:${mm}`;
}

/** 将时间戳格式化为简洁中文月日时分 "MM-DD HH:mm" */
function formatRangeTimeCompact(tsMs) {
  const d = new Date(tsMs);
  if (isNaN(d.getTime())) return '';
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${m}-${day} ${hh}:${mm}`;
}

/** 格式化毫秒或秒数为紧凑精确时间（如 "2.34s", "14.2s", "1m18s"） */
function formatLatencySec(sec) {
  const s = Number(sec) || 0;
  if (s <= 0) return '-';
  if (s < 10) return s.toFixed(2) + 's';
  if (s < 60) return s.toFixed(1) + 's';
  const mins = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  return rem > 0 ? `${mins}m${rem}s` : `${mins}m`;
}

/** 格式化配额重置倒计时 */
function formatCountdownZh(resetIso, nowMs = Date.now()) {
  if (!resetIso) return '';
  const targetMs = fastParseIsoMs(resetIso);
  if (!Number.isFinite(targetMs)) return '';
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return '即将重置';
  const totalSec = Math.floor(diffMs / 1000);
  if (totalSec < 60) return `${Math.max(1, totalSec)}秒后重置`;
  const totalMins = Math.floor(totalSec / 60);
  const days = Math.floor(totalMins / (60 * 24));
  const hours = Math.floor((totalMins % (60 * 24)) / 60);
  const mins = totalMins % 60;
  if (days > 0) return `${days}天${hours}小时后重置`;
  if (hours > 0) return `${hours}小时${mins}分后重置`;
  return `${mins}分钟后重置`;
}

/** 格式化配额重置的具体本地时刻（如 "21:30"、"明日 01:15" 或 "11-28 09:00"） */
function formatResetClockZh(resetIso, nowMs = Date.now()) {
  if (!resetIso) return '';
  const targetMs = fastParseIsoMs(resetIso);
  if (!Number.isFinite(targetMs) || targetMs <= nowMs) return '';
  const targetDate = new Date(targetMs);
  const nowDate = new Date(nowMs);
  const hh = String(targetDate.getHours()).padStart(2, '0');
  const mm = String(targetDate.getMinutes()).padStart(2, '0');

  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const targetDayStart = new Date(
    targetDate.getFullYear(),
    targetDate.getMonth(),
    targetDate.getDate()
  ).getTime();
  const dayDiff = Math.round((targetDayStart - todayStart) / 86400000);

  if (dayDiff === 0) return `${hh}:${mm}`;
  if (dayDiff === 1) return `明日 ${hh}:${mm}`;
  const m = String(targetDate.getMonth() + 1).padStart(2, '0');
  const d = String(targetDate.getDate()).padStart(2, '0');
  return `${m}-${d} ${hh}:${mm}`;
}

/** 组合格式化重置倒计时与钟点（如 "2小时14分后重置 · 21:30"） */
function formatResetFullZh(resetIso, nowMs = Date.now()) {
  const cd = formatCountdownZh(resetIso, nowMs);
  if (!cd) return '';
  const clk = formatResetClockZh(resetIso, nowMs);
  return clk ? `${cd} · ${clk}` : cd;
}

/** 将分位数计算应用到已排序数值数组 (p in [0, 1]) */
function calcPercentile(sortedArr, p) {
  if (!sortedArr || sortedArr.length === 0) return 0;
  if (sortedArr.length === 1) return sortedArr[0];
  const idx = Math.min(sortedArr.length - 1, Math.max(0, Math.floor((sortedArr.length - 1) * p)));
  return sortedArr[idx];
}

module.exports = {
  formatCompactTokens,
  fastParseIsoMs,
  formatExactNumber,
  parseProtoDurationSec,
  formatDurationZh,
  formatStepSecCompact,
  formatTimestampZh,
  formatProviderName,
  escapeHtmlAttr,
  formatDateYmd,
  formatDateTimeLocalInput,
  formatRangeTimeCompact,
  formatLatencySec,
  formatCountdownZh,
  formatResetClockZh,
  formatResetFullZh,
  calcPercentile
};
