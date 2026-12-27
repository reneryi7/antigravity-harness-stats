'use strict';

/** 按指定小数位做安全四舍五入（消除 -0 与浮点微误差） */
function roundToDecimals(num, decimals = 1) {
  const n = Number(num);
  if (!Number.isFinite(n)) return 0;
  const factor = Math.pow(10, Math.max(0, decimals));
  const scaled = n * factor;
  const rounded = Math.round(scaled + (scaled >= 0 ? Number.EPSILON : -Number.EPSILON)) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** 精确四舍五入到一位小数 */
function roundTo1(num) {
  return roundToDecimals(num, 1);
}

/** 格式化数值并强制保留一位小数（例如 81 -> "81.0"） */
function formatFixed1(num, signed = false) {
  const r = roundTo1(num);
  const prefix = signed && r > 0 ? '+' : '';
  return `${prefix}${r.toFixed(1)}`;
}

/** 统一百分比格式化：精确到一位小数并强制保留尾随 .0（例如 "100.0%", "81.0%", "0.0%"） */
function formatPercent1(num, options = {}) {
  const { clamp = true, emptyText = null, signed = false } = options;
  if (num === null || num === undefined || num === '' || !Number.isFinite(Number(num))) {
    return emptyText !== null ? emptyText : '0.0%';
  }
  let v = Number(num);
  if (clamp) {
    v = Math.max(0, Math.min(100, v));
  }
  return `${formatFixed1(v, signed)}%`;
}

/** 统一输出速率格式化：精确并强制保留一位小数（例如 "213.0 tok/s"） */
function formatTps1(num, options = {}) {
  const { emptyText = '0.0 tok/s' } = options;
  const n = Number(num);
  if (!Number.isFinite(n) || n <= 0) return emptyText;
  return `${formatFixed1(n)} tok/s`;
}

/** 紧凑格式化 Token 数量（K/M/B 统一强制保留一位小数含 .0，自动处理 999.95 进位，< 1000 保留精确整数） */
function formatCompactTokens(num, decimals = 1, options = {}) {
  const n = Number(num);
  if (!Number.isFinite(n) || n === 0) return '0';
  const d = Number.isInteger(decimals) && decimals >= 0 ? decimals : 1;
  const sign = n < 0 ? '-' : options.signed && n > 0 ? '+' : '';
  const abs = Math.abs(n);
  if (abs < 1000) return `${sign}${Math.round(abs)}`;
  if (abs < 1_000_000) {
    const kv = roundToDecimals(abs / 1000, d);
    if (kv >= 1000) {
      return `${sign}${(1).toFixed(d)}M`;
    }
    return `${sign}${kv.toFixed(d)}K`;
  }
  if (abs < 1_000_000_000) {
    const mv = roundToDecimals(abs / 1_000_000, d);
    if (mv >= 1000) {
      return `${sign}${(1).toFixed(d)}B`;
    }
    return `${sign}${mv.toFixed(d)}M`;
  }
  const bv = roundToDecimals(abs / 1_000_000_000, d);
  return `${sign}${bv.toFixed(d)}B`;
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

/** 格式化秒数为中文易读时长（强制保留一位小数并消除 60.0 秒/分进位溢出） */
function formatDurationZh(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const totalTenths = Math.round(s * 10);
  if (totalTenths <= 0) return '0.0秒';
  if (totalTenths < 600) {
    return `${(totalTenths / 10).toFixed(1)}秒`;
  }
  const totalMins = Math.floor(totalTenths / 600);
  const remSec = (totalTenths % 600) / 10;
  if (totalMins < 60) {
    return `${totalMins}分${remSec.toFixed(1)}秒`;
  }
  const totalDeciMins = Math.round((totalTenths / 600) * 10);
  const hours = Math.floor(totalDeciMins / 600);
  const remMins = (totalDeciMins % 600) / 10;
  return `${hours}小时${remMins.toFixed(1)}分`;
}

/** 格式化紧凑秒数用于步骤列表（统一保留一位小数，如 "0.8s", "15.1s", "1m12.0s"） */
function formatStepSecCompact(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const totalTenths = Math.round(s * 10);
  if (totalTenths <= 0) return '0.0s';
  if (totalTenths < 600) return `${(totalTenths / 10).toFixed(1)}s`;
  const mins = Math.floor(totalTenths / 600);
  const rem = (totalTenths % 600) / 10;
  return `${mins}m${rem.toFixed(1)}s`;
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
    .replace(/'/g, '&#39;')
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

/** 格式化秒数为紧凑延迟时间（统一保留一位小数，如 "2.3s", "14.2s", "1m18.0s"） */
function formatLatencySec(sec) {
  const s = Math.max(0, Number(sec) || 0);
  if (s <= 0) return '-';
  const totalTenths = Math.round(s * 10);
  if (totalTenths < 600) return `${(totalTenths / 10).toFixed(1)}s`;
  const mins = Math.floor(totalTenths / 600);
  const rem = (totalTenths % 600) / 10;
  return `${mins}m${rem.toFixed(1)}s`;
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

/** 将标准 R-7 线性插值分位数应用到已排序数值数组 (p in [0, 1]) */
function calcPercentile(sortedArr, p) {
  if (!sortedArr || sortedArr.length === 0) return 0;
  if (sortedArr.length === 1) return sortedArr[0];
  const clampedP = Math.max(0, Math.min(1, Number(p) || 0));
  const pos = (sortedArr.length - 1) * clampedP;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sortedArr[lo];
  const weight = pos - lo;
  return sortedArr[lo] + (sortedArr[hi] - sortedArr[lo]) * weight;
}

/** 格式化美元估算金额（< $0.01 保留 4 位小数防归零，其余保留 2 位小数） */
function formatUsdCost(usd) {
  const n = Number(usd);
  if (!Number.isFinite(n) || n <= 0) return '$0.00';
  if (n < 0.01) {
    return `$${roundToDecimals(n, 4).toFixed(4)}`;
  }
  const rounded = roundToDecimals(n, 2);
  if (rounded >= 1000) {
    const intPart = formatExactNumber(Math.floor(rounded));
    const fracPart = rounded.toFixed(2).slice(-3);
    return `$${intPart}${fracPart}`;
  }
  return `$${rounded.toFixed(2)}`;
}

/** 格式化字节大小为 B / KB / MB（统一保留一位小数） */
function formatByteSize(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${roundTo1(n / 1024).toFixed(1)} KB`;
  return `${roundToDecimals(n / (1024 * 1024), 2).toFixed(2)} MB`;
}

module.exports = {
  roundToDecimals,
  roundTo1,
  formatFixed1,
  formatPercent1,
  formatTps1,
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
  calcPercentile,
  formatUsdCost,
  formatByteSize
};
