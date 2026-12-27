'use strict';

const {
  EXT_VERSION,
  GLOBAL_CACHE_STORAGE_KEY,
  DB_STAT_CACHE_STORAGE_KEY,
  USER_SETTINGS_STORAGE_KEY,
  SHARED_QUOTA_STORAGE_KEY,
  ACCOUNT_USAGE_STORAGE_KEY,
  SUMMARY_MODAL_ID
} = require('../../core/constants');
const { appState } = require('../../core/state');
const { getSettings } = require('../../core/settings-store');
const {
  formatPercent1,
  formatByteSize,
  roundTo1,
  escapeHtmlAttr
} = require('../../core/formatters');
const { ICONS } = require('../../core/icons');
const { getRpcTelemetrySnapshot } = require('../../services/rpc-client');
const { loadGlobalIndexCache } = require('../../engines/global-usage');
const { detectHostColorScheme } = require('../theme-sync');
const { isNativeBridgeMissing } = require('../top-header');

/** Chromium 单源 localStorage 常见估算配额基准（5 MiB） */
const ESTIMATED_LOCAL_STORAGE_QUOTA_BYTES = 5 * 1024 * 1024;

const KNOWN_STORAGE_ITEMS = [
  { key: GLOBAL_CACHE_STORAGE_KEY, label: '全局索引缓存' },
  { key: DB_STAT_CACHE_STORAGE_KEY, label: '文件 Stat 缓存' },
  { key: ACCOUNT_USAGE_STORAGE_KEY, label: '账号用量账本' },
  { key: SHARED_QUOTA_STORAGE_KEY, label: '实时配额共享' },
  { key: USER_SETTINGS_STORAGE_KEY, label: '扩展用户设置' }
];

function measureUtf8Bytes(str) {
  if (!str) return 0;
  const s = String(str);
  if (typeof TextEncoder === 'function') {
    try {
      return new TextEncoder().encode(s).length;
    } catch {}
  }
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/** 测量本扩展所有 localStorage 键的总占用、估算配额占比与分项列示 */
function measureExtensionLocalStorageUsage() {
  const items = [];
  const seenKeys = new Set();
  let totalBytes = 0;
  const hasStorage = typeof localStorage !== 'undefined' && localStorage !== null;

  for (let i = 0; i < KNOWN_STORAGE_ITEMS.length; i++) {
    const def = KNOWN_STORAGE_ITEMS[i];
    seenKeys.add(def.key);
    let raw = null;
    if (hasStorage) {
      try {
        raw = localStorage.getItem(def.key);
      } catch {}
    }
    const present = typeof raw === 'string';
    const bytes = present ? measureUtf8Bytes(def.key) + measureUtf8Bytes(raw) : 0;
    totalBytes += bytes;
    items.push({
      key: def.key,
      label: def.label,
      present,
      bytes
    });
  }

  // 兼容扫描任何其他 agy_hs_* 键（若宿主 localStorage 支持 length/key）
  if (hasStorage && typeof localStorage.length === 'number' && typeof localStorage.key === 'function') {
    try {
      const len = localStorage.length;
      for (let i = 0; i < len; i++) {
        const k = localStorage.key(i);
        if (!k || !k.startsWith('agy_hs_') || seenKeys.has(k)) continue;
        seenKeys.add(k);
        const raw = localStorage.getItem(k);
        const bytes = typeof raw === 'string' ? measureUtf8Bytes(k) + measureUtf8Bytes(raw) : 0;
        totalBytes += bytes;
        items.push({
          key: k,
          label: k,
          present: typeof raw === 'string',
          bytes
        });
      }
    } catch {}
  }

  const quotaRatioPct =
    ESTIMATED_LOCAL_STORAGE_QUOTA_BYTES > 0
      ? Math.min(100, (totalBytes / ESTIMATED_LOCAL_STORAGE_QUOTA_BYTES) * 100)
      : 0;

  return {
    totalBytes,
    quotaBytes: ESTIMATED_LOCAL_STORAGE_QUOTA_BYTES,
    quotaRatioPct,
    items: items.sort((a, b) => b.bytes - a.bytes)
  };
}

/** 脱敏错误消息中的个人邮箱或绝对用户目录片段（兼容含空格/中文用户名目录） */
function sanitizeDiagnosticText(text, maskIdentity = false) {
  let out = String(text || '');
  if (!out) return '';
  out = out.replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/:\r\n"'`]+(?=[\\/])/gi, '<USER_HOME>');
  out = out.replace(/[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`]+/gi, '<USER_HOME>');
  out = out.replace(/\/(?:Users|home)\/[^/\r\n"'`]+(?=\/)/g, '<USER_HOME>');
  out = out.replace(/\/(?:Users|home)\/[^/\s"'`]+/g, '<USER_HOME>');
  if (maskIdentity) {
    out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<masked-email>');
  }
  return out;
}

/** 采集前端运行健康自检快照 */
function collectHealthDiagnosticsSnapshot() {
  const hostTheme = detectHostColorScheme();
  const modalEl =
    typeof document !== 'undefined' ? document.getElementById(SUMMARY_MODAL_ID) : null;
  const appliedTheme = modalEl?.getAttribute?.('data-agy-hs-theme') || hostTheme;
  const themeSynced = appliedTheme === hostTheme;

  const rpc = getRpcTelemetrySnapshot();
  const storage = measureExtensionLocalStorageUsage();

  const activePanes = Array.isArray(appState.activePanes) ? appState.activePanes : [];
  let convPanesCount = 0;
  let subagentPanesCount = 0;
  for (let i = 0; i < activePanes.length; i++) {
    if (activePanes[i]?.isSubagent || activePanes[i]?.paneKind === 'subagent') {
      subagentPanesCount += 1;
    } else if (activePanes[i]?.cascadeId) {
      convPanesCount += 1;
    }
  }

  let fullRawCachesCount = 0;
  let evictedCachesCount = 0;
  for (const entry of appState.sessionCaches.values()) {
    if (entry?.evictedRaw) evictedCachesCount += 1;
    else fullRawCachesCount += 1;
  }

  const indexedConvCount = Object.keys(loadGlobalIndexCache().convs || {}).length;
  const hasZhCompanion =
    typeof window !== 'undefined' && typeof window.__agyTranslateString === 'function';
  const nativeBridgeMissing = isNativeBridgeMissing();

  const acctInfo = appState.activeAccountInfo;
  const activeAccountLabel = acctInfo?.displayName || appState.activeAccountId || '';

  return {
    checkedAt: Date.now(),
    extVersion: EXT_VERSION,
    theme: {
      detected: hostTheme,
      applied: appliedTheme,
      synced: themeSynced
    },
    rpc,
    storage,
    runtime: {
      activePanesCount: activePanes.length,
      convPanesCount,
      subagentPanesCount,
      visibleConversationsCount: appState.visibleCascadeIds?.size || 0,
      memoryCacheCount: appState.sessionCaches?.size || 0,
      fullRawCachesCount,
      evictedCachesCount,
      indexedConvCount,
      nativeBridgeOk: !nativeBridgeMissing,
      hasZhCompanion,
      activeAccountLabel
    }
  };
}

/** 生成用于复制/排查的纯文本诊断摘要（严格遵守 maskAccountIdentity 隐私脱敏） */
function buildHealthDiagnosticSummary(snapshot, options = {}) {
  const snap = snapshot || collectHealthDiagnosticsSnapshot();
  const maskIdentity =
    options.maskAccountIdentity !== undefined
      ? !!options.maskAccountIdentity
      : !!getSettings().maskAccountIdentity;

  const rpc = snap.rpc || {};
  const lastLat = rpc.lastLatencyMs !== null && rpc.lastLatencyMs !== undefined ? `${roundTo1(rpc.lastLatencyMs).toFixed(1)} ms` : '-';
  const avgLat = rpc.avgLatencyMs !== null && rpc.avgLatencyMs !== undefined ? `${roundTo1(rpc.avgLatencyMs).toFixed(1)} ms` : '-';
  const successRate = rpc.successRate !== null && rpc.successRate !== undefined ? formatPercent1(rpc.successRate) : '暂无请求';
  const quotaPctStr =
    snap.storage.quotaRatioPct > 0 && snap.storage.quotaRatioPct < 0.1
      ? '<0.1%'
      : formatPercent1(snap.storage.quotaRatioPct);

  const accountLine = !snap.runtime.activeAccountLabel
    ? '未识别/待同步'
    : maskIdentity
      ? '已隐藏（隐私保护模式已开启）'
      : snap.runtime.activeAccountLabel;

  const lines = [
    `# Antigravity Harness Stats 健康自检摘要`,
    `- **扩展版本**: v${snap.extVersion}`,
    `- **检测时间**: ${new Date(snap.checkedAt || Date.now()).toISOString()}`,
    `- **主题同步状态**: ${snap.theme.detected} (${snap.theme.synced ? '已同步' : `已应用=${snap.theme.applied}`})`,
    `- **账号状态**: ${accountLine}`,
    `- **原生桥接 / 汉化协同**: ${snap.runtime.nativeBridgeOk ? '正常' : '需重启恢复原生顶栏'} / ${snap.runtime.hasZhCompanion ? '已与汉化补丁协同' : '独立原生模式'}`,
    `- **RPC 遥测**: 最近 ${lastLat} · 平均 ${avgLat} · 成功率 ${successRate} (共 ${rpc.totalCount || 0} 次 / 错误 ${rpc.errorCount || 0} 次)`,
    ...(rpc.lastError
      ? [`- **最近 RPC 异常**: ${sanitizeDiagnosticText(rpc.lastError, maskIdentity)}`]
      : []),
    `- **活跃分屏与内存缓存**: ${snap.runtime.activePanesCount} 个分屏 (${snap.runtime.visibleConversationsCount} 个可见会话 / ${snap.runtime.subagentPanesCount} 个子代理) · 内存缓存 ${snap.runtime.memoryCacheCount} 个 (完整 ${snap.runtime.fullRawCachesCount} / 轻量 ${snap.runtime.evictedCachesCount}) · 本地索引 ${snap.runtime.indexedConvCount} 个`,
    `- **localStorage 扩展占用**: ${formatByteSize(snap.storage.totalBytes)} / ${formatByteSize(snap.storage.quotaBytes)} (估算占比 ${quotaPctStr})`
  ];

  for (let i = 0; i < (snap.storage.items || []).length; i++) {
    const it = snap.storage.items[i];
    lines.push(`  - ${it.label} (${it.key}): ${it.present ? formatByteSize(it.bytes) : '未写入'}`);
  }

  return lines.join('\n');
}

/** 渲染设置页「运行健康自检卡片」内部 HTML（支持初次渲染与一键刷新就地更新） */
function renderHealthCardInnerHtml(snapshot, options = {}) {
  const snap = snapshot || collectHealthDiagnosticsSnapshot();
  const copySuccess = !!options.copySuccess;
  const maskIdentity =
    options.maskAccountIdentity !== undefined
      ? !!options.maskAccountIdentity
      : !!getSettings().maskAccountIdentity;

  const rpc = snap.rpc || {};
  const hasRpc = (rpc.totalCount || 0) > 0;
  const lastLatText =
    rpc.lastLatencyMs !== null && rpc.lastLatencyMs !== undefined
      ? `${roundTo1(rpc.lastLatencyMs).toFixed(1)} ms`
      : '-';
  const avgLatText =
    rpc.avgLatencyMs !== null && rpc.avgLatencyMs !== undefined
      ? `${roundTo1(rpc.avgLatencyMs).toFixed(1)} ms`
      : '-';
  const rateText =
    rpc.successRate !== null && rpc.successRate !== undefined
      ? formatPercent1(rpc.successRate)
      : '待采样';
  const rpcHealthClass =
    !hasRpc ? 'is-neutral' : (rpc.errorCount || 0) === 0 ? 'is-good' : rpc.successRate >= 90 ? 'is-warn' : 'is-bad';

  const quotaPct = snap.storage.quotaRatioPct || 0;
  const quotaPctText = quotaPct > 0 && quotaPct < 0.1 ? '<0.1%' : formatPercent1(quotaPct);
  const storageBarClass = quotaPct >= 80 ? 'is-bad' : quotaPct >= 50 ? 'is-warn' : 'is-good';

  const themeBadgeText = snap.theme.detected === 'light' ? 'light (浅色)' : 'dark (深色)';
  const storageRowsHtml = (snap.storage.items || [])
    .map((it) => {
      const sharePct =
        snap.storage.totalBytes > 0 ? (it.bytes / snap.storage.totalBytes) * 100 : 0;
      return `
        <div class="agy-hs-health-storage-row">
          <div class="agy-hs-health-storage-label">
            <span>${escapeHtmlAttr(it.label)}</span>
            <code class="agy-hs-health-key">${escapeHtmlAttr(it.key)}</code>
          </div>
          <div class="agy-hs-health-storage-val">
            <strong>${it.present ? formatByteSize(it.bytes) : '0 B'}</strong>
            <span>${it.present && snap.storage.totalBytes > 0 ? formatPercent1(sharePct) : '未写入'}</span>
          </div>
        </div>`;
    })
    .join('');

  const lastErrorHtml =
    rpc.lastError
      ? `<div class="agy-hs-health-err">最近异常 (${escapeHtmlAttr(rpc.lastMethod || 'RPC')}): ${escapeHtmlAttr(sanitizeDiagnosticText(rpc.lastError, maskIdentity))}</div>`
      : '';

  return `
    <div class="agy-hs-set-card-title">
      <span class="agy-hs-health-title">${ICONS.activity}<span>运行健康自检</span></span>
      <div class="agy-hs-health-head-actions">
        <span class="agy-hs-pill-tag">v${escapeHtmlAttr(snap.extVersion)}</span>
        <button type="button" class="agy-hs-set-btn agy-hs-health-btn" data-hs-action="refresh-health" title="立即重新采集运行健康与存储状态">
          ${ICONS.refresh}<span>刷新自检</span>
        </button>
        <button type="button" class="agy-hs-set-btn agy-hs-health-btn" data-hs-action="copy-health" title="${maskIdentity ? '复制诊断摘要（隐私保护模式：自动隐藏账号与邮箱）' : '复制完整诊断摘要用于排查'}">
          ${copySuccess ? ICONS.check : ICONS.copy}<span>${copySuccess ? '已复制摘要' : '复制诊断摘要'}</span>
        </button>
      </div>
    </div>

    <div class="agy-hs-health-metrics">
      <div class="agy-hs-health-tile">
        <span class="agy-hs-health-tile-lbl">扩展版本与主题同步</span>
        <strong class="agy-hs-health-tile-val">v${escapeHtmlAttr(snap.extVersion)} · ${escapeHtmlAttr(themeBadgeText)}</strong>
        <span class="agy-hs-health-tile-sub">${snap.theme.synced ? '✓ color-scheme 已同步' : `⚠ 检测到 ${escapeHtmlAttr(snap.theme.detected)}`} · ${snap.runtime.nativeBridgeOk ? '原生桥接正常' : '需重启恢复顶栏'}</span>
      </div>

      <div class="agy-hs-health-tile">
        <span class="agy-hs-health-tile-lbl">RPC 延迟与成功率</span>
        <strong class="agy-hs-health-tile-val agy-hs-health-status ${rpcHealthClass}">${rateText} · 均 ${avgLatText}</strong>
        <span class="agy-hs-health-tile-sub">最近 ${lastLatText} · 共 ${rpc.totalCount || 0} 次 / 错误 ${rpc.errorCount || 0} 次</span>
      </div>

      <div class="agy-hs-health-tile">
        <span class="agy-hs-health-tile-lbl">活跃分屏与内存缓存</span>
        <strong class="agy-hs-health-tile-val">${snap.runtime.activePanesCount} 分屏 · ${snap.runtime.memoryCacheCount} 内存会话</strong>
        <span class="agy-hs-health-tile-sub">可见 ${snap.runtime.visibleConversationsCount} 会话 (子代理 ${snap.runtime.subagentPanesCount}) · 完整 ${snap.runtime.fullRawCachesCount} / 轻量 ${snap.runtime.evictedCachesCount}</span>
      </div>

      <div class="agy-hs-health-tile">
        <span class="agy-hs-health-tile-lbl">localStorage 扩展占用</span>
        <strong class="agy-hs-health-tile-val">${formatByteSize(snap.storage.totalBytes)} (${quotaPctText})</strong>
        <div class="agy-hs-health-bar" aria-hidden="true">
          <div class="agy-hs-health-bar-fill ${storageBarClass}" style="width:${Math.min(100, Math.max(snap.storage.totalBytes > 0 ? 2 : 0, quotaPct)).toFixed(1)}%"></div>
        </div>
        <span class="agy-hs-health-tile-sub">估算基准 ${formatByteSize(snap.storage.quotaBytes)} · 索引 ${snap.runtime.indexedConvCount} 会话</span>
      </div>
    </div>

    ${lastErrorHtml}

    <div class="agy-hs-health-storage-list">
      <div class="agy-hs-health-storage-head">
        <span>localStorage 扩展键分项占用</span>
        <span>${maskIdentity ? '隐私脱敏已开启（复制摘要自动隐藏账号）' : '本地只读采集'}</span>
      </div>
      ${storageRowsHtml}
    </div>
  `;
}

module.exports = {
  ESTIMATED_LOCAL_STORAGE_QUOTA_BYTES,
  KNOWN_STORAGE_ITEMS,
  measureUtf8Bytes,
  measureExtensionLocalStorageUsage,
  sanitizeDiagnosticText,
  collectHealthDiagnosticsSnapshot,
  buildHealthDiagnosticSummary,
  renderHealthCardInnerHtml
};
