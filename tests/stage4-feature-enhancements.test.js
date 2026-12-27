'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { createMockEnvironment } = require('./mock-dom');
const {
  EXT_VERSION,
  QUARTER_HOUR_MS,
  GLOBAL_CACHE_STORAGE_KEY,
  DB_STAT_CACHE_STORAGE_KEY,
  USER_SETTINGS_STORAGE_KEY,
  SHARED_QUOTA_STORAGE_KEY,
  ACCOUNT_USAGE_STORAGE_KEY,
  DEFAULT_COST_RATES,
  DEFAULT_USER_SETTINGS,
  TREND_TOOLTIP_ID
} = require('../src/frontend/core/constants');
const {
  sanitizeCostRate,
  sanitizeCostRates,
  calculateLocalEstimatedCost,
  sanitizeSettings,
  getSettings,
  updateSettings,
  resetSettings,
  reloadSettingsFromStorage
} = require('../src/frontend/core/settings-store');
const {
  formatUsdCost,
  formatByteSize,
  formatDateYmd
} = require('../src/frontend/core/formatters');
const {
  callLsRpc,
  getRpcTelemetrySnapshot,
  resetRpcTelemetry
} = require('../src/frontend/services/rpc-client');
const {
  aggregateGlobalStatsForRange,
  clearGlobalIndexCache
} = require('../src/frontend/engines/global-usage');
const {
  CSV_UTF8_BOM,
  escapeCsvCell,
  buildSummaryCsvReport,
  buildSummaryJsonReport,
  triggerBrowserDownload
} = require('../src/frontend/ui/summary-modal/exporter');
const {
  measureExtensionLocalStorageUsage,
  collectHealthDiagnosticsSnapshot,
  buildHealthDiagnosticSummary,
  renderHealthCardInnerHtml
} = require('../src/frontend/ui/summary-modal/health-diagnostics');
const {
  renderTrendPanelHtml,
  renderTrendTooltipHtml,
  renderHeatmapPanelHtml,
  renderDrilldownPanelHtml,
  renderCostEstimateBannerHtml,
  renderModelsPanelHtml,
  renderInsightsPanelHtml
} = require('../src/frontend/ui/summary-modal/panels');
const { renderSettingsViewHtml } = require('../src/frontend/ui/summary-modal/settings-view');
const {
  SUMMARY_MODAL_ID,
  openSummaryModal,
  closeSummaryModal,
  renderSummaryModalContent,
  syncSettingsViewInPlace,
  updateHealthCardInPlace,
  showTrendTooltipForBar,
  hideTrendTooltipImmediate,
  navigateToConversation,
  copyConversationInfo,
  exportSummaryData,
  copyHealthDiagnosticsSummary,
  onSummaryKeyDown
} = require('../src/frontend/ui/summary-modal/modal');
const { disposeSummaryModalTimers } = require('../src/frontend/ui/summary-modal/state-and-sync');
const { resetPersistedJunctionMemory } = require('../scripts/core/junction-manager');
const {
  checkBundleConsistency,
  runResetJunctionAction,
  runDoctor
} = require('../scripts/cli/doctor');
const { CSS_ORDER, buildBundle } = require('../scripts/build/bundle-compiler');

const UUID_A = 'aaaa1111-1111-4111-8111-111111111111';
const UUID_B = 'bbbb2222-2222-4222-8222-222222222222';
const UUID_C = 'cccc3333-3333-4333-8333-333333333333';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function attachFocusTracking(doc, el) {
  el.focus = () => {
    doc.activeElement = el;
  };
  return el;
}

function mockGlobalNavigatorClipboard(writeTextFn) {
  const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      clipboard: {
        writeText: writeTextFn
      }
    }
  });
  return () => {
    if (origDesc) {
      Object.defineProperty(globalThis, 'navigator', origDesc);
    } else {
      delete globalThis.navigator;
    }
  };
}

/** 构造 15 分钟桶元组（与 aggregator/indexer 格式严格一致） */
function makeBucket(tsMs, opts = {}) {
  const epoch = Math.floor(tsMs / QUARTER_HOUR_MS);
  return [
    epoch,
    opts.model || 'gemini-3-pro',
    opts.thinkingLevel || 'High',
    opts.provider || 'google-gemini',
    opts.calls ?? 2,
    opts.uncachedIn ?? 1000,
    opts.cacheRead ?? 4000,
    opts.cacheWrite ?? 500,
    opts.output ?? 800,
    opts.thinking ?? 200,
    opts.ttftSumMs ?? 1200,
    opts.ttftCount ?? 2,
    opts.streamDurMs ?? 4000,
    opts.streamOutTok ?? 800,
    opts.modelDurMs ?? 5200,
    opts.samples ?? [500, 700],
    opts.failedCalls ?? 0
  ];
}

// ---------------------------------------------------------------------------
// 1. 趋势柱状图自定义悬浮/聚焦明细 Tooltip + 自适应定位 + Escape 优先关闭 + 点击下钻
// ---------------------------------------------------------------------------
test('趋势柱状图：悬浮与键盘聚焦明细 Tooltip、顶部翻转自适应定位、Escape 优先关闭与点击下钻/取消', () => {
  const { window, document } = createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');

  appState.isDisposed = false;
  appState.sessionCaches.clear();
  appState.visibleCascadeIds.clear();
  clearGlobalIndexCache();
  resetSettings();

  const now = Date.now();
  const baseHourMs = Math.floor(now / 3600000) * 3600000;
  const h1Ms = baseHourMs - 2 * 3600000 + 5 * 60000;
  const h2Ms = baseHourMs - 1 * 3600000 + 5 * 60000;

  appState.globalIndexCache = {
    v: 3,
    convs: {
      [UUID_A]: {
        m: h1Ms,
        s: 100,
        c: h1Ms,
        t: '架构重构讨论',
        w: 'proj-alpha',
        sub: 0,
        acct: 'alice@example.com',
        syncedAt: now,
        b: [makeBucket(h1Ms, { calls: 3, uncachedIn: 2000, cacheRead: 8000, cacheWrite: 500, output: 1200 })]
      },
      [UUID_B]: {
        m: h2Ms,
        s: 120,
        c: h2Ms,
        t: '子代理日志排查',
        w: 'proj-beta',
        sub: 1,
        acct: 'alice@example.com',
        syncedAt: now,
        b: [makeBucket(h2Ms, { calls: 1, uncachedIn: 500, cacheRead: 1500, cacheWrite: 0, output: 400 })]
      }
    }
  };

  appState.summaryState.open = false;
  appState.summaryState.preset = '24h';
  appState.summaryState.drilldown = null;
  appState.summaryState.accountFilterId = '';
  appState.summaryState.workspaceFilter = '';
  openSummaryModal('dashboard');

  const modal = document.getElementById(SUMMARY_MODAL_ID);
  assert.ok(modal, '应创建汇总模态窗');

  const buckets = appState.summaryState.trendBucketsCache;
  assert.ok(buckets.length >= 2, '24h 视图应缓存逐小时趋势桶');
  const h1Idx = buckets.findIndex((b) => b.totalTokens === 11700);
  const h2Idx = buckets.findIndex((b) => b.totalTokens === 2400);
  assert.ok(h1Idx >= 0 && h2Idx >= 0, '趋势桶应准确聚合两个不同小时的 Token 与明细');
  assert.equal(buckets[h1Idx].sessionsCount, 1);
  assert.equal(buckets[h1Idx].uncachedInputTokens, 2000);
  assert.equal(buckets[h1Idx].cacheReadTokens, 8000);
  assert.equal(buckets[h1Idx].outputTokens, 1200);

  // 渲染出的趋势图 HTML 使用原生可聚焦 button 且含下钻数据属性、不含干扰原生 title
  assert.match(modal.innerHTML, /<button type="button" class="agy-hs-chart-col/);
  assert.match(modal.innerHTML, new RegExp(`data-hs-trend-idx="${h1Idx}"`));

  // 1a. 构造真实 DOM 柱子测试悬浮 + 顶部空间不足自动翻至下方 + 水平视口防溢出
  const bar1 = attachFocusTracking(document, document.createElement('button'));
  bar1.setAttribute('data-hs-trend-idx', String(h1Idx));
  bar1.setAttribute('data-hs-drill-kind', 'hour');
  bar1.setAttribute('data-hs-drill-key', String(buckets[h1Idx].hourEpoch));
  bar1.setAttribute('data-hs-drill-start', String(buckets[h1Idx].startMs));
  bar1.setAttribute('data-hs-drill-end', String(buckets[h1Idx].endMs));
  bar1.setAttribute('data-hs-drill-label', buckets[h1Idx].fullLabel);
  // 靠近左上角 -> 顶部放不下应翻转至 bottom，水平应向右钳位至 >= 10px
  bar1._mockRect = { left: 4, top: 20, right: 24, bottom: 112, width: 20, height: 92 };
  modal.appendChild(bar1);

  window.innerWidth = 800;
  window.innerHeight = 600;
  modal.dispatchEvent({ type: 'mouseover', target: bar1 });

  const tip = document.getElementById(TREND_TOOLTIP_ID);
  assert.ok(tip, '应创建趋势明细 Tooltip 节点');
  assert.equal(tip.style.display, 'block');
  assert.equal(tip.getAttribute('role'), 'tooltip');
  assert.equal(tip.getAttribute('data-placement'), 'bottom', '顶部空间不足时 Tooltip 应自动翻转至柱子下方');
  assert.ok(parseInt(tip.style.left, 10) >= 10, '贴近左边界时 Tooltip 应钳位不溢出左视口');
  assert.equal(bar1.getAttribute('aria-describedby'), TREND_TOOLTIP_ID);
  assert.ok(tip.innerHTML.includes('11,700'), 'Tooltip 应展示精确 Token 总量');
  assert.ok(tip.innerHTML.includes('3 次'), 'Tooltip 应展示调用次数');
  assert.ok(tip.innerHTML.includes('76.2%'), 'Tooltip 应展示缓存命中率');

  // 1b. Escape 键在 Tooltip 打开时应优先关闭 Tooltip，不直接关闭汇总模态窗（WCAG 1.4.13）
  onSummaryKeyDown({
    key: 'Escape',
    preventDefault() {},
    stopPropagation() {}
  });
  assert.equal(appState.summaryState.trendTooltipOpen, false, '首次 Escape 应关闭 Tooltip');
  assert.equal(tip.style.display, 'none');
  assert.equal(appState.summaryState.open, true, '首次 Escape 不应关闭外层汇总模态窗');

  // 1c. 键盘聚焦 (focusin) 同样展示 Tooltip，且下方空间充裕时置于 top
  bar1._mockRect = { left: 360, top: 320, right: 380, bottom: 412, width: 20, height: 92 };
  modal.dispatchEvent({ type: 'focusin', target: bar1 });
  assert.equal(appState.summaryState.trendTooltipOpen, true);
  assert.equal(tip.getAttribute('data-placement'), 'top', '顶部空间充足时 Tooltip 应位于柱子上方');

  // focusout 移出趋势柱时自动关闭 Tooltip
  const otherEl = document.createElement('button');
  modal.dispatchEvent({ type: 'focusout', target: bar1, relatedTarget: otherEl });
  assert.equal(appState.summaryState.trendTooltipOpen, false);

  // 1d. 点击趋势柱子下钻：仅展示该小时会话明细并清晰高亮下钻态
  modal.dispatchEvent({ type: 'click', target: bar1 });
  assert.ok(appState.summaryState.drilldown, '点击趋势柱应进入下钻态');
  assert.equal(appState.summaryState.drilldown.kind, 'hour');
  assert.equal(appState.summaryState.drilldown.key, String(buckets[h1Idx].hourEpoch));
  assert.ok(modal.innerHTML.includes('agy-hs-drilldown-panel'), '下钻后应渲染下钻会话明细面板');
  assert.ok(modal.innerHTML.includes('架构重构讨论'), '下钻明细应包含该时段会话');
  assert.ok(modal.innerHTML.includes('is-drilled'), '当前下钻趋势柱应高亮 is-drilled');

  // 检查 renderDrilldownPanelHtml 精准隔离另一小时的会话
  const drillStats = aggregateGlobalStatsForRange(
    appState.summaryState.drilldown.startMs,
    appState.summaryState.drilldown.endMs
  );
  assert.equal(drillStats.conversations.length, 1);
  assert.equal(drillStats.conversations[0].id, UUID_A);

  // 1e. 再次点击同一趋势柱应切换取消下钻
  modal.dispatchEvent({ type: 'click', target: bar1 });
  assert.equal(appState.summaryState.drilldown, null, '再次点击同柱应取消下钻');
  assert.equal(modal.innerHTML.includes('agy-hs-drilldown-panel'), false);

  // 1f. 再次下钻并通过一键清除按钮 [data-hs-clear-drilldown] 清除
  modal.dispatchEvent({ type: 'click', target: bar1 });
  assert.ok(appState.summaryState.drilldown);
  const clearBtn = document.createElement('button');
  clearBtn.setAttribute('data-hs-clear-drilldown', '1');
  modal.appendChild(clearBtn);
  modal.dispatchEvent({ type: 'click', target: clearBtn });
  assert.equal(appState.summaryState.drilldown, null, '点击清除下钻按钮应立即退出下钻态');

  closeSummaryModal();
  disposeSummaryModalTimers();
});

// ---------------------------------------------------------------------------
// 2. 热力图日期格点击下钻与再次点击取消（悬停仅预览不改下钻）
// ---------------------------------------------------------------------------
test('热力图日期下钻：悬停仅就地预览不触发下钻，点击下钻当日会话明细，再次点击同日取消', () => {
  const { document } = createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');

  appState.isDisposed = false;
  appState.sessionCaches.clear();
  clearGlobalIndexCache();
  resetSettings();

  const todayNoon = new Date();
  todayNoon.setHours(12, 0, 0, 0);
  const day1Ms = todayNoon.getTime() - 2 * 86400000;
  const day2Ms = todayNoon.getTime() - 1 * 86400000;
  const day1Key = formatDateYmd(day1Ms);
  const day2Key = formatDateYmd(day2Ms);

  appState.globalIndexCache = {
    v: 3,
    convs: {
      [UUID_A]: {
        m: day1Ms,
        s: 100,
        c: day1Ms,
        t: '前天任务A',
        w: 'ws-1',
        sub: 0,
        acct: 'acct-1',
        syncedAt: Date.now(),
        b: [makeBucket(day1Ms, { calls: 2, uncachedIn: 1000, cacheRead: 3000, cacheWrite: 0, output: 500 })]
      },
      [UUID_B]: {
        m: day2Ms,
        s: 100,
        c: day2Ms,
        t: '昨天任务B',
        w: 'ws-2',
        sub: 0,
        acct: 'acct-1',
        syncedAt: Date.now(),
        b: [makeBucket(day2Ms, { calls: 4, uncachedIn: 3000, cacheRead: 6000, cacheWrite: 0, output: 1000 })]
      }
    }
  };

  appState.summaryState.open = false;
  appState.summaryState.drilldown = null;
  openSummaryModal('dashboard');
  appState.summaryState.preset = '30d';
  renderSummaryModalContent();

  const modal = document.getElementById(SUMMARY_MODAL_ID);
  assert.ok(modal.innerHTML.includes(`data-hs-day-key="${day1Key}"`));

  const dayCell1 = document.createElement('button');
  dayCell1.setAttribute('data-hs-day-key', day1Key);
  const inspector = document.createElement('div');
  inspector.id = 'agy-hs-hm-inspector';
  modal.appendChild(dayCell1);
  modal.appendChild(inspector);

  // 悬停热力图日期格仅更新 selectedDayKey，不得进入下钻
  modal.dispatchEvent({ type: 'mouseover', target: dayCell1 });
  assert.equal(appState.summaryState.selectedDayKey, day1Key);
  assert.equal(appState.summaryState.drilldown, null, 'mouseover 热力图日期格不得自动触发下钻');

  // 点击热力图日期格进入当日下钻
  modal.dispatchEvent({ type: 'click', target: dayCell1 });
  assert.ok(appState.summaryState.drilldown);
  assert.equal(appState.summaryState.drilldown.kind, 'day');
  assert.equal(appState.summaryState.drilldown.key, day1Key);
  assert.equal(appState.summaryState.drilldown.source, 'heatmap');
  assert.ok(modal.innerHTML.includes('agy-hs-drilldown-panel'));
  assert.ok(modal.innerHTML.includes('前天任务A'));

  // 核实下钻聚合边界严格只包含 day1 的会话
  const drillDay1Stats = aggregateGlobalStatsForRange(
    appState.summaryState.drilldown.startMs,
    appState.summaryState.drilldown.endMs
  );
  assert.deepEqual(
    drillDay1Stats.conversations.map((c) => c.id),
    [UUID_A]
  );

  // 点击另一日期格应直接切换至 day2 下钻
  const dayCell2 = document.createElement('button');
  dayCell2.setAttribute('data-hs-day-key', day2Key);
  modal.appendChild(dayCell2);
  modal.dispatchEvent({ type: 'click', target: dayCell2 });
  assert.equal(appState.summaryState.drilldown.key, day2Key);
  assert.ok(modal.innerHTML.includes('昨天任务B'));

  // 再次点击同日格子取消下钻
  modal.dispatchEvent({ type: 'click', target: dayCell2 });
  assert.equal(appState.summaryState.drilldown, null, '再次点击同一热力图日期格应取消下钻');

  // 边界：超过 45 天的紧凑热力图方块也必须使用原生 <button> 支持键盘聚焦与下钻
  const longStart = todayNoon.getTime() - 60 * 86400000;
  const longStats = aggregateGlobalStatsForRange(longStart, Date.now());
  const compactHmHtml = renderHeatmapPanelHtml(longStats, { drilldown: null });
  assert.match(compactHmHtml, /<button type="button" class="agy-hs-hm-sq/);

  closeSummaryModal();
  disposeSummaryModalTimers();
});

// ---------------------------------------------------------------------------
// 3. 高消耗会话 Top 榜一键复制 ID/标题 + 安全路由/URL 跳转并关闭弹窗
// ---------------------------------------------------------------------------
test('高消耗会话 Top 榜：一键复制 ID/标题含状态反馈，安全路由跳转校验 UUID 防开放重定向并关闭弹窗', async () => {
  const { window, document, location } = createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');

  appState.isDisposed = false;
  appState.summaryState.open = false;
  resetSettings();

  let copiedPayload = '';
  const restoreNav = mockGlobalNavigatorClipboard((txt) => {
    copiedPayload = txt;
    return Promise.resolve();
  });

  try {
    openSummaryModal('dashboard');
    const modal = document.getElementById(SUMMARY_MODAL_ID);
    const copyBtn = document.createElement('button');
    copyBtn.setAttribute('data-hs-copy-conv-id', UUID_A);
    copyBtn.setAttribute('data-hs-copy-conv-title', '核心优化会话');
    modal.appendChild(copyBtn);

    // 3a. 点击复制会话 ID 与标题
    modal.dispatchEvent({ type: 'click', target: copyBtn });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(copiedPayload, `核心优化会话 (${UUID_A})`);
    assert.equal(copyBtn.classList.contains('is-copied'), true, '复制后按钮应切为已复制高亮反馈');
    assert.equal(appState.summaryState.rowCopyConvId, UUID_A);
    assert.ok(appState.summaryState.rowCopyTimer, '复制反馈恢复定时器必须纳管');

    // 3b. 非法 ID / 路径穿越 / 协议注入严禁导航，且不关闭弹窗
    for (const badId of ['', 'not-a-uuid', '../admin', 'javascript:alert(1)', '//evil.com/c/' + UUID_A]) {
      const badRes = navigateToConversation(badId);
      assert.equal(badRes.ok, false, `非法会话 ID 必须拒绝: ${badId}`);
      assert.equal(appState.summaryState.open, true, '拒绝非法跳转时不得误关闭汇总弹窗');
    }

    // 3c. 恶意跨源或协议相对侧边栏链接不得被误点击；合法同源 pushState 正常切换并触发 popstate
    const maliciousLink = document.createElement('a');
    maliciousLink.setAttribute('href', `//evil.com/c/${UUID_A}`);
    let maliciousClicked = false;
    maliciousLink.click = () => {
      maliciousClicked = true;
    };
    document.body.appendChild(maliciousLink);

    let popstateCount = 0;
    window.addEventListener('popstate', () => {
      popstateCount += 1;
    });

    const navRes = navigateToConversation(UUID_A);
    assert.equal(maliciousClicked, false, '严禁点击协议相对跨源恶意链接');
    assert.equal(navRes.ok, true);
    assert.equal(navRes.method, 'pushState');
    assert.equal(navRes.targetUrl, `/c/${UUID_A}`);
    assert.equal(location.pathname, `/c/${UUID_A}`);
    assert.equal(popstateCount, 1, 'pushState 后应派发 popstate 唤醒 SPA 路由');
    assert.equal(appState.summaryState.open, false, '跳转会话后应自动关闭汇总弹窗');

    // 3d. query 参数路由模式 (?cascadeId=...) 应保留当前路径并更新参数
    location.setHref(`http://localhost:8908/workspace?cascadeId=${UUID_A}&tab=chat`);
    openSummaryModal('dashboard');
    const queryNavRes = navigateToConversation(UUID_B);
    assert.equal(queryNavRes.ok, true);
    assert.equal(queryNavRes.method, 'pushState');
    assert.ok(location.search.includes(`cascadeId=${UUID_B}`));
    assert.ok(location.search.includes('tab=chat'));
    assert.equal(appState.summaryState.open, false);

    // 3e. 同源侧边栏原生 <a> 链接存在时优先点击该原生路由链接
    const safeLink = document.createElement('a');
    safeLink.setAttribute('href', `/c/${UUID_C}`);
    let safeLinkClicked = false;
    safeLink.click = () => {
      safeLinkClicked = true;
    };
    document.body.appendChild(safeLink);
    openSummaryModal('dashboard');
    const domLinkRes = navigateToConversation(UUID_C);
    assert.equal(domLinkRes.ok, true);
    assert.equal(domLinkRes.method, 'dom-link');
    assert.equal(safeLinkClicked, true);
    assert.equal(appState.summaryState.open, false);
  } finally {
    restoreNav();
    disposeSummaryModalTimers();
  }
});

// ---------------------------------------------------------------------------
// 4. CSV / JSON 导出：UTF-8 BOM、RFC 4180 转义、防公式注入 =+-@、完整明细与隐私脱敏
// ---------------------------------------------------------------------------
test('CSV 与 JSON 导出：UTF-8 BOM、RFC 4180、OWASP 公式注入中和、全量会话不截断与隐私脱敏', () => {
  const { document } = createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');

  // 4a. escapeCsvCell 单元边界：公式触发字符 + 全角 + 前导空白 + RFC 4180 特殊符号 + 数值列
  assert.equal(escapeCsvCell('=SUM(A1:A10)'), "'=SUM(A1:A10)");
  assert.equal(escapeCsvCell('+1+1'), "'+1+1");
  assert.equal(escapeCsvCell('-2+3'), "'-2+3");
  assert.equal(escapeCsvCell('@HYPERLINK("http://evil")'), `"'@HYPERLINK(""http://evil"")"`);
  assert.equal(escapeCsvCell('\t=CMD()'), `'\t=CMD()`);
  assert.equal(escapeCsvCell('  =1+1'), "'  =1+1");
  assert.equal(escapeCsvCell('＝1+1'), "'＝1+1");
  assert.equal(escapeCsvCell('＋2'), "'＋2");
  assert.equal(escapeCsvCell('－3'), "'－3");
  assert.equal(escapeCsvCell('＠SUM'), "'＠SUM");
  assert.equal(escapeCsvCell('a, "b"\nc'), '"a, ""b""\nc"');
  assert.equal(escapeCsvCell(12345), '12345', '数值列不应被前置单引号破坏');
  assert.equal(escapeCsvCell(null), '');

  // 4b. 构造包含 10 个会话（验证不被 topConversations=8 截断）与含公式注入标题/敏感邮箱的数据集
  const now = Date.now();
  const baseMs = Math.floor(now / 3600000) * 3600000 - 3600000;
  const convs = {};
  for (let i = 0; i < 10; i++) {
    const cid = `0000000${i}-1111-4111-8111-111111111111`;
    const title =
      i === 0
        ? '=HYPERLINK("https://evil.test","click"), "quote"\nline2'
        : i === 1
          ? '+cmd|calc'
          : i === 2
            ? '-2+3'
            : i === 3
              ? '@SUM(A1)'
              : `常规会话 ${i}`;
    convs[cid] = {
      m: baseMs + i * 60000,
      s: 100,
      c: baseMs,
      t: title,
      w: i === 0 ? '=evil_ws' : 'safe-ws',
      sub: i % 3 === 0 ? 1 : 0,
      acct: i % 2 === 0 ? 'secret.alice@corp.internal' : 'bob.private@corp.internal',
      syncedAt: now,
      b: [makeBucket(baseMs + 60000, { calls: 1, uncachedIn: 1000 * (10 - i), cacheRead: 2000, cacheWrite: 100, output: 500 })]
    };
  }
  appState.sessionCaches.clear();
  appState.globalIndexCache = { v: 3, convs };
  const bounds = {
    preset: '24h',
    presetLabel: '最近 24h',
    startMs: baseMs - 3600000,
    endMs: now,
    spanDays: 1
  };
  const stats = aggregateGlobalStatsForRange(bounds.startMs, bounds.endMs);
  assert.equal(stats.conversations.length, 10, 'aggregator 应返回全量 10 个会话供导出');
  assert.equal(stats.topConversations.length, 8, 'topConversations 向下兼容保留 Top 8');

  // 开启隐私保护 + 开启本地费用估算导出 CSV
  const csvMasked = buildSummaryCsvReport(stats, bounds, {
    maskAccountIdentity: true,
    accountFilterId: 'secret.alice@corp.internal',
    workspaceFilter: '',
    enableCostEstimate: true,
    costRates: { uncachedInput: 2, cacheRead: 0.2, cacheWrite: 1, output: 8 },
    useHourly: true
  });
  assert.equal(csvMasked.charCodeAt(0), 0xfeff, 'CSV 必须以 UTF-8 BOM (0xFEFF) 开头防 Excel 中文乱码');
  assert.ok(csvMasked.includes('\r\n'), 'CSV 必须采用 RFC 4180 CRLF 行分隔');
  assert.ok(
    csvMasked.includes(`"'=HYPERLINK(""https://evil.test"",""click""), ""quote""\nline2"`),
    '含公式触发符、逗号、双引号与换行的标题必须同时完成公式中和与 RFC 4180 转义'
  );
  assert.ok(csvMasked.includes("'+cmd|calc"), '+ 前缀公式必须中和');
  assert.ok(csvMasked.includes("'-2+3"), '- 前缀公式必须中和');
  assert.ok(csvMasked.includes("'@SUM(A1)"), '@ 前缀公式必须中和');
  assert.ok(csvMasked.includes("'=evil_ws"), '工作区名公式前缀必须中和');
  assert.equal(csvMasked.includes('secret.alice@corp.internal'), false, '开启隐私模式时 CSV 严禁泄露真实邮箱');
  assert.equal(csvMasked.includes('bob.private@corp.internal'), false, '开启隐私模式时 CSV 严禁泄露其他账号邮箱');
  assert.ok(csvMasked.includes('账号 1'), '隐私模式应使用确定性匿名别名');
  assert.ok(csvMasked.includes('本地估算费用(USD)'), '开启费用估算时 CSV 应附带本地估算列');

  // 开启隐私保护导出 JSON
  const jsonMaskedText = buildSummaryJsonReport(stats, bounds, {
    maskAccountIdentity: true,
    accountFilterId: 'secret.alice@corp.internal',
    enableCostEstimate: true,
    costRates: { uncachedInput: 2, cacheRead: 0.2, cacheWrite: 1, output: 8 },
    useHourly: true
  });
  assert.equal(jsonMaskedText.includes('secret.alice@corp.internal'), false, 'JSON 隐私模式下严禁泄露原始账号邮箱');
  assert.equal(jsonMaskedText.includes('bob.private@corp.internal'), false);
  const parsedMasked = JSON.parse(jsonMaskedText);
  assert.equal(parsedMasked.privacyMasked, true);
  assert.equal(parsedMasked.conversations.length, 10, 'JSON 必须导出全部 10 条会话明细');
  assert.equal(parsedMasked.trend.granularity, 'hourly');
  assert.ok(parsedMasked.trend.series.length > 0);
  assert.equal(parsedMasked.costEstimate.enabled, true);
  assert.ok(parsedMasked.costEstimate.totalUsd > 0);
  assert.equal(parsedMasked.filters.account, '账号 1');

  // 关闭隐私保护且关闭费用估算导出 JSON
  const parsedPlain = JSON.parse(
    buildSummaryJsonReport(stats, bounds, {
      maskAccountIdentity: false,
      enableCostEstimate: false
    })
  );
  assert.equal(parsedPlain.privacyMasked, false);
  assert.equal(parsedPlain.costEstimate.enabled, false);
  assert.ok(parsedPlain.conversations.some((c) => c.account === 'secret.alice@corp.internal'));

  // 验证浏览器下载触发器（mock Blob / URL / anchor.click）
  const origCreateObj = URL.createObjectURL;
  const origRevokeObj = URL.revokeObjectURL;
  let createdBlob = null;
  let clickedHref = '';
  let clickedDownload = '';
  URL.createObjectURL = (blob) => {
    createdBlob = blob;
    return 'blob:mock-export-1';
  };
  URL.revokeObjectURL = () => {};
  const origCreateEl = document.createElement.bind(document);
  document.createElement = (tag) => {
    const el = origCreateEl(tag);
    if (String(tag).toLowerCase() === 'a') {
      el.click = () => {
        clickedHref = el.getAttribute('href') || '';
        clickedDownload = el.getAttribute('download') || '';
      };
    }
    return el;
  };
  try {
    const dlOk = triggerBrowserDownload(csvMasked, 'test-export.csv', 'text/csv;charset=utf-8');
    assert.equal(dlOk, true);
    assert.ok(createdBlob);
    assert.equal(clickedHref, 'blob:mock-export-1');
    assert.equal(clickedDownload, 'test-export.csv');

    // 通过 exportSummaryData 端到端校验
    appState.summaryState.preset = '24h';
    const exportRes = exportSummaryData('json');
    assert.equal(exportRes.ok, true);
    assert.match(exportRes.filename, /^antigravity-usage-24h-.*\.json$/);
    assert.equal(JSON.parse(exportRes.content).conversations.length, 10);
  } finally {
    URL.createObjectURL = origCreateObj;
    URL.revokeObjectURL = origRevokeObj;
    document.createElement = origCreateEl;
    disposeSummaryModalTimers();
  }
});

// ---------------------------------------------------------------------------
// 5. 纯本地自定义单价费用估算：默认关闭、边界校验、看板显隐与设置页就地更新不丢焦点
// ---------------------------------------------------------------------------
test('纯本地自定义单价费用估算：默认关闭零干扰、边界校验严格、开启后展示估算且设置页编辑不丢焦点', () => {
  const { document, localStorage } = createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');

  appState.isDisposed = false;
  resetSettings();

  // 5a. 默认值与边界校验
  assert.equal(DEFAULT_USER_SETTINGS.enableCostEstimate, false, '费用估算必须默认关闭');
  assert.equal(getSettings().enableCostEstimate, false);
  assert.deepEqual(getSettings().costRates, { ...DEFAULT_COST_RATES });

  assert.equal(sanitizeCostRate(0, 1.25), 0, '显式 0 单价必须保留而非回退默认');
  assert.equal(sanitizeCostRate('0', 1.25), 0);
  assert.equal(sanitizeCostRate(-12, 1.25), 0, '负数必须钳位至 0');
  assert.equal(sanitizeCostRate(99999, 1.25), 1000, '超出上限必须钳位至 1000');
  assert.equal(sanitizeCostRate('NaN', 1.25), 1.25, 'NaN 必须回退默认值');
  assert.equal(sanitizeCostRate('', 1.25), 1.25, '空串必须回退默认值');
  assert.equal(sanitizeCostRate(true, 1.25), 1.25, '布尔值必须回退默认值');
  assert.equal(sanitizeCostRate(0.12546, 1.25), 0.1255, '最多保留 4 位小数');

  const sanitizedObj = sanitizeSettings({
    enableCostEstimate: true,
    costRates: { uncachedInput: -5, cacheRead: 0, cacheWrite: 'bad', output: 2500 }
  });
  assert.equal(sanitizedObj.enableCostEstimate, true);
  assert.deepEqual(sanitizedObj.costRates, {
    uncachedInput: 0,
    cacheRead: 0,
    cacheWrite: DEFAULT_COST_RATES.cacheWrite,
    output: 1000
  });

  // 部分更新 costRates 必须保留其余 3 项，且正确持久化至 localStorage
  updateSettings({ enableCostEstimate: true, costRates: { output: 15.5 } });
  const reloaded = reloadSettingsFromStorage();
  assert.equal(reloaded.enableCostEstimate, true);
  assert.equal(reloaded.costRates.output, 15.5);
  assert.equal(reloaded.costRates.uncachedInput, DEFAULT_COST_RATES.uncachedInput);
  assert.ok(localStorage.getItem(USER_SETTINGS_STORAGE_KEY).includes('15.5'));

  // 5b. 精确计算校验
  const calc = calculateLocalEstimatedCost(
    {
      uncachedInputTokens: 500_000, // 0.5M * $2 = $1.00
      cacheReadTokens: 2_000_000,   // 2.0M * $0.1 = $0.20
      cacheCreationTokens: 1_000_000, // 1.0M * $1.5 = $1.50
      outputTokens: 250_000         // 0.25M * $12 = $3.00
    },
    { uncachedInput: 2, cacheRead: 0.1, cacheWrite: 1.5, output: 12 }
  );
  assert.ok(Math.abs(calc.totalUsd - 5.7) < 1e-9);
  assert.equal(formatUsdCost(calc.totalUsd), '$5.70');
  assert.equal(formatUsdCost(0.0025), '$0.0025');
  assert.equal(formatUsdCost(0), '$0.00');

  // 5c. 默认关闭时，看板 KPI 与模型分布严禁出现任何本地估算 UI
  resetSettings();
  const sampleStats = {
    totalTokens: 1_000_000,
    uncachedInputTokens: 200_000,
    cacheReadTokens: 600_000,
    cacheCreationTokens: 100_000,
    outputTokens: 100_000,
    thinkingOutputTokens: 20_000,
    modelBreakdown: [
      {
        exactModel: 'gemini-3-pro',
        provider: 'google-gemini',
        thinkingLevel: 'High',
        calls: 5,
        failedCalls: 0,
        totalTokens: 1_000_000,
        uncachedInputTokens: 200_000,
        cacheReadTokens: 600_000,
        cacheCreationTokens: 100_000,
        outputTokens: 100_000,
        thinkingTokens: 20_000,
        sharePercent: 100,
        cacheHitRate: 66.7,
        avgTtftSec: 1.2,
        avgTps: 80,
        avgReqDurSec: 3.0
      }
    ]
  };
  assert.equal(renderCostEstimateBannerHtml(sampleStats, getSettings()), '');
  const modelsOffHtml = renderModelsPanelHtml(sampleStats, { enableCostEstimate: false });
  assert.equal(modelsOffHtml.includes('本地估算'), false, '关闭费用估算时模型卡片不得渲染估算文案');

  // 开启后，KPI 横幅与模型分布均展示清晰标注的「本地估算」
  updateSettings({ enableCostEstimate: true, costRates: { uncachedInput: 2, cacheRead: 0.2, cacheWrite: 1, output: 10 } });
  const bannerOnHtml = renderCostEstimateBannerHtml(sampleStats, getSettings());
  assert.ok(bannerOnHtml.includes('本地估算费用'));
  assert.ok(bannerOnHtml.includes('纯本地自定义单价'));
  assert.ok(bannerOnHtml.includes('$1.62'), '0.2*2 + 0.6*0.2 + 0.1*1 + 0.1*10 = $1.62');
  const modelsOnHtml = renderModelsPanelHtml(sampleStats, {
    enableCostEstimate: true,
    costRates: getSettings().costRates
  });
  assert.ok(modelsOnHtml.includes('本地估算'));
  assert.ok(modelsOnHtml.includes('$1.62'));

  // 5d. 设置页开关与单价表单：就地更新 DOM 绝不重建 modal.innerHTML，完整保留键盘焦点
  resetSettings();
  appState.summaryState.open = false;
  openSummaryModal('settings');
  const modal = document.getElementById(SUMMARY_MODAL_ID);

  const wrap = document.createElement('div');
  wrap.className = 'agy-hs-settings-wrap';
  const swCost = attachFocusTracking(document, document.createElement('button'));
  swCost.setAttribute('data-hs-setting-toggle', 'enableCostEstimate');
  swCost.setAttribute('aria-checked', 'false');
  const costForm = document.createElement('div');
  costForm.setAttribute('data-hs-cost-form', '1');
  costForm.setAttribute('hidden', '');
  costForm.hidden = true;
  const outputInput = attachFocusTracking(document, document.createElement('input'));
  outputInput.setAttribute('data-hs-cost-rate', 'output');
  outputInput.value = '10';
  costForm.appendChild(outputInput);
  wrap.appendChild(swCost);
  wrap.appendChild(costForm);
  modal.appendChild(wrap);

  const snapshotHtml = modal.innerHTML;
  swCost.focus();
  modal.dispatchEvent({ type: 'click', target: swCost });
  assert.equal(getSettings().enableCostEstimate, true);
  assert.equal(syncSettingsViewInPlace(), true);
  renderSummaryModalContent();
  assert.equal(modal.innerHTML, snapshotHtml, '切换费用估算开关必须就地更新，不得重建 modal.innerHTML');
  assert.equal(costForm.hidden, false, '开启后单价表单应就地显露');
  assert.equal(document.activeElement, swCost, '切换后必须保留开关按钮焦点');

  // 聚焦输入框键入新单价，触发 input / change 事件后必须保留焦点并持久化
  outputInput.focus();
  outputInput.value = '12.5';
  modal.dispatchEvent({ type: 'input', target: outputInput });
  assert.equal(getSettings().costRates.output, 12.5);
  assert.equal(document.activeElement, outputInput, '输入单价期间必须严格保留输入框焦点');

  // 输入非法超界值触发 change -> 自动钳位回写 1000
  outputInput.value = '99999';
  modal.dispatchEvent({ type: 'change', target: outputInput });
  assert.equal(getSettings().costRates.output, 1000);
  assert.equal(outputInput.value, '1000');

  closeSummaryModal();
  disposeSummaryModalTimers();
  resetSettings();
});

// ---------------------------------------------------------------------------
// 6. doctor.js --check-bundle 与 --reset-junction 安全与一致性校验
// ---------------------------------------------------------------------------
test('doctor --check-bundle：校验工作区源码/产物/已部署脚本双段字节一致性与 CLI 退出码', async () => {
  const tmpDir = makeTempDir('agy-hs-stage4-doctor-bundle-');
  try {
    const wsDir = path.join(tmpDir, 'workspace');
    const deployResDir = path.join(tmpDir, 'install', 'resources');
    fs.mkdirSync(path.join(wsDir, 'src', 'frontend'), { recursive: true });
    fs.mkdirSync(deployResDir, { recursive: true });

    fs.writeFileSync(path.join(wsDir, 'src', 'frontend', 'bootstrap.js'), '// mock entry\n', 'utf8');
    const bundlePath = path.join(wsDir, 'src', 'harness-stats.js');
    const deployPath = path.join(deployResDir, 'harness-stats.js');
    fs.writeFileSync(bundlePath, '// compiled bundle v1.7.0\n', 'utf8');
    fs.writeFileSync(deployPath, '// compiled bundle v1.7.0\n', 'utf8');

    const mockAgPaths = { deployScriptPath: deployPath };
    const okBuildFn = () => ({ moduleCount: 37, bytes: 26, version: '1.7.0', matched: true });

    // 6a. 源码一致 + 部署一致 -> ok: true
    const resAllOk = checkBundleConsistency({
      workspaceRoot: wsDir,
      agPaths: mockAgPaths,
      buildBundleFn: okBuildFn
    });
    assert.equal(resAllOk.ok, true);
    assert.equal(resAllOk.sourceVsBundle.status, 'matched');
    assert.equal(resAllOk.bundleVsDeploy.status, 'matched');

    // 6b. 已部署脚本字节不一致 -> ok: false (mismatch)
    fs.writeFileSync(deployPath, '// stale deployed bundle v1.6.0\n', 'utf8');
    const resDeployMismatch = checkBundleConsistency({
      workspaceRoot: wsDir,
      agPaths: mockAgPaths,
      buildBundleFn: okBuildFn
    });
    assert.equal(resDeployMismatch.ok, false);
    assert.equal(resDeployMismatch.sourceVsBundle.status, 'matched');
    assert.equal(resDeployMismatch.bundleVsDeploy.status, 'mismatch');
    assert.notEqual(
      resDeployMismatch.bundleVsDeploy.bundleSha256,
      resDeployMismatch.bundleVsDeploy.deploySha256
    );

    // 6c. 已部署脚本缺失 -> ok: false (deploy_missing)
    fs.unlinkSync(deployPath);
    const resDeployMissing = checkBundleConsistency({
      workspaceRoot: wsDir,
      agPaths: mockAgPaths,
      buildBundleFn: okBuildFn
    });
    assert.equal(resDeployMissing.ok, false);
    assert.equal(resDeployMissing.bundleVsDeploy.status, 'deploy_missing');

    // 6d. 工作区源码与产物不一致 -> ok: false (sourceVsBundle mismatch)
    fs.writeFileSync(deployPath, '// compiled bundle v1.7.0\n', 'utf8');
    const resSrcMismatch = checkBundleConsistency({
      workspaceRoot: wsDir,
      agPaths: mockAgPaths,
      buildBundleFn: () => {
        throw new Error('产物一致性校验失败: bytes mismatch');
      }
    });
    assert.equal(resSrcMismatch.ok, false);
    assert.equal(resSrcMismatch.sourceVsBundle.status, 'mismatch');

    // 6e. 纯发布包环境（无 src/frontend）跳过源码段，仍校验已部署一致性
    fs.rmSync(path.join(wsDir, 'src', 'frontend'), { recursive: true, force: true });
    const resNoSrc = checkBundleConsistency({
      workspaceRoot: wsDir,
      agPaths: mockAgPaths,
      buildBundleFn: () => {
        throw new Error('should not call buildBundle when src/frontend absent');
      }
    });
    assert.equal(resNoSrc.ok, true);
    assert.equal(resNoSrc.sourceVsBundle.status, 'no_source');
    assert.equal(resNoSrc.bundleVsDeploy.status, 'matched');

    // 6f. 通过 runDoctor(['--check-bundle']) 输出清晰报告结论
    const logs = [];
    const doctorRes = await runDoctor(['--check-bundle'], {
      workspaceRoot: wsDir,
      agPaths: mockAgPaths,
      buildBundleFn: okBuildFn,
      logFn: (m) => logs.push(String(m))
    });
    assert.equal(doctorRes.ok, true);
    assert.ok(logs.join('\n').includes('100% 字节一致'));

    // 6g. CLI 子进程验证真实仓库在部署指向临时匹配目录时退出码为 0，失配时为 1
    const realBundle = path.join(__dirname, '..', 'src', 'harness-stats.js');
    const realDeployDir = path.join(tmpDir, 'cli-install', 'resources');
    fs.mkdirSync(realDeployDir, { recursive: true });
    fs.copyFileSync(realBundle, path.join(realDeployDir, 'harness-stats.js'));
    fs.writeFileSync(path.join(realDeployDir, 'app.asar'), 'stub', 'utf8');

    const cliOk = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'cli', 'doctor.js'), '--check-bundle'], {
      env: { ...process.env, ANTIGRAVITY_INSTALL_DIR: path.join(tmpDir, 'cli-install') },
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(cliOk.status, 0, `匹配场景 CLI 应返回 0，stderr=${cliOk.stderr}`);
    assert.ok(cliOk.stdout.includes('100% 字节一致'));

    fs.writeFileSync(path.join(realDeployDir, 'harness-stats.js'), '// outdated', 'utf8');
    const cliFail = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'cli', 'doctor.js'), '--check-bundle'], {
      env: { ...process.env, ANTIGRAVITY_INSTALL_DIR: path.join(tmpDir, 'cli-install') },
      encoding: 'utf8',
      windowsHide: true
    });
    assert.equal(cliFail.status, 1, '已部署脚本失配时 CLI 必须返回退出码 1');
    assert.ok(cliFail.stdout.includes('字节不一致'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('doctor --reset-junction：安全清除 junction_target.txt，严禁破坏用户安装目录、真实联接与伴随目录', async () => {
  const tmpDir = makeTempDir('agy-hs-stage4-reset-junction-');
  try {
    const harnessDataDir = path.join(tmpDir, 'AntigravityHarnessStats');
    const zhPatchDataDir = path.join(tmpDir, 'AntigravityChinesePatch');
    const userRealInstallDir = path.join(tmpDir, 'CustomDrive', 'Antigravity');
    const userMarkerFile = path.join(userRealInstallDir, 'Antigravity.exe');
    fs.mkdirSync(harnessDataDir, { recursive: true });
    fs.mkdirSync(zhPatchDataDir, { recursive: true });
    fs.mkdirSync(userRealInstallDir, { recursive: true });
    fs.writeFileSync(userMarkerFile, 'real-binary', 'utf8');

    const harnessJunctionFile = path.join(harnessDataDir, 'junction_target.txt');
    const zhJunctionFile = path.join(zhPatchDataDir, 'junction_target.txt');
    fs.writeFileSync(harnessJunctionFile, `${userRealInstallDir}\r\n`, 'utf8');
    fs.writeFileSync(zhJunctionFile, userRealInstallDir, 'utf8');

    const mockLinks = [
      {
        label: '程序主目录 (Local\\Programs\\Antigravity)',
        path: path.join(tmpDir, 'Local', 'Programs', 'Antigravity'),
        exists: true,
        isLink: true,
        target: userRealInstallDir,
        targetExists: true
      }
    ];

    // 7a. 正常清除扩展自身的 junction_target.txt
    const logs = [];
    const doctorRes = await runDoctor(['--reset-junction'], {
      harnessDataDir,
      zhPatchDataDir,
      platform: 'win32',
      inspectAllCrossDriveLinks: () => mockLinks,
      logFn: (m) => logs.push(String(m))
    });
    assert.equal(doctorRes.ok, true);
    assert.equal(doctorRes.resetResult.removed, true);
    assert.equal(doctorRes.resetResult.previousTarget, userRealInstallDir);
    assert.equal(fs.existsSync(harnessJunctionFile), false, '扩展持久化的 junction_target.txt 应已安全移除');
    assert.equal(fs.existsSync(userMarkerFile), true, '严禁删除或修改用户的真实安装目录');
    assert.equal(fs.existsSync(zhJunctionFile), true, '严禁越权删除伴随汉化补丁的 junction_target.txt');
    assert.equal(doctorRes.resetResult.companionFileExists, true);
    assert.ok(logs.join('\n').includes('真实系统联接保留完好'));

    // 7b. 幂等再次执行：文件已不存在时应安全返回 ok: true, removed: false
    const secondRes = resetPersistedJunctionMemory({
      harnessDataDir,
      zhPatchDataDir,
      platform: 'win32',
      inspectAllCrossDriveLinks: () => mockLinks
    });
    assert.equal(secondRes.ok, true);
    assert.equal(secondRes.removed, false);

    // 7c. 安全护栏：若 junction_target.txt 被意外替换成目录，必须拒绝删除并报错
    fs.mkdirSync(harnessJunctionFile);
    const unsafeRes = resetPersistedJunctionMemory({
      harnessDataDir,
      zhPatchDataDir,
      platform: 'win32',
      inspectAllCrossDriveLinks: () => mockLinks
    });
    assert.equal(unsafeRes.ok, false);
    assert.equal(unsafeRes.reason, 'unsafe_non_regular_file');
    assert.equal(fs.existsSync(harnessJunctionFile), true, '目录类型绝不得被误删');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. RPC 轻量遥测 + 前端设置页「运行健康自检卡片」+ 一键刷新与隐私脱敏摘要复制
// ---------------------------------------------------------------------------
test('RPC 遥测与健康自检卡片：记录延迟/成功率/错误数、测量 localStorage 分项占用、就地刷新与隐私脱敏摘要', async () => {
  const { window, document, localStorage } = createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');

  appState.isDisposed = false;
  resetSettings();
  resetRpcTelemetry();

  // 8a. RPC 成功/失败延迟与成功率遥测 + 40 样本滑动窗口上限
  let callSeq = 0;
  appState.originalFetch = async () => {
    callSeq += 1;
    if (callSeq === 2) {
      return { ok: false, status: 503, json: async () => ({}) };
    }
    if (callSeq === 4) {
      throw new Error('network timeout for user@secret.dev');
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  await callLsRpc('GetUserStatus', {});
  await assert.rejects(() => callLsRpc('RetrieveUserQuotaSummary', {}), /HTTP 503/);
  await callLsRpc('GetCascadeTrajectorySteps', {});
  await assert.rejects(() => callLsRpc('GetCascadeModelConfigData', {}), /network timeout/);

  const snapRpc = getRpcTelemetrySnapshot();
  assert.equal(snapRpc.totalCount, 4);
  assert.equal(snapRpc.successCount, 2);
  assert.equal(snapRpc.errorCount, 2);
  assert.equal(snapRpc.successRate, 50);
  assert.equal(snapRpc.lastStatus, 'error');
  assert.equal(snapRpc.lastMethod, 'GetCascadeModelConfigData');
  assert.ok(snapRpc.avgLatencyMs !== null && snapRpc.avgLatencyMs >= 0);
  assert.ok(snapRpc.lastLatencyMs !== null && snapRpc.lastLatencyMs >= 0);

  // 连续 45 次成功调用验证滑动样本窗口有界 (<= 40)
  appState.originalFetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
  for (let i = 0; i < 45; i++) {
    await callLsRpc('Ping', {});
  }
  const snapBounded = getRpcTelemetrySnapshot();
  assert.equal(snapBounded.sampleCount, 40, 'RPC 延迟样本窗口必须有界 <= 40');
  assert.equal(snapBounded.totalCount, 49);

  // 8b. localStorage 扩展键总占用与分项统计
  localStorage.clear();
  localStorage.setItem(GLOBAL_CACHE_STORAGE_KEY, JSON.stringify({ v: 3, convs: { [UUID_A]: { b: [] } } }));
  localStorage.setItem(DB_STAT_CACHE_STORAGE_KEY, JSON.stringify({ [UUID_A]: { m: 1, s: 2 } }));
  localStorage.setItem(ACCOUNT_USAGE_STORAGE_KEY, JSON.stringify({ v: 2, accounts: {} }));
  localStorage.setItem(SHARED_QUOTA_STORAGE_KEY, JSON.stringify({ groups: [] }));
  localStorage.setItem(USER_SETTINGS_STORAGE_KEY, JSON.stringify(getSettings()));

  const storageUsage = measureExtensionLocalStorageUsage();
  assert.ok(storageUsage.totalBytes > 100);
  assert.equal(storageUsage.items.length, 5);
  assert.ok(storageUsage.quotaRatioPct > 0 && storageUsage.quotaRatioPct < 100);
  assert.match(formatByteSize(storageUsage.totalBytes), /(?:B|KB|MB)$/);

  // 8c. 健康自检快照采集：版本、主题同步 (light/dark)、活跃分屏与内存缓存会话拆分
  globalThis.getComputedStyle = () => ({
    backgroundColor: '#ffffff',
    colorScheme: 'light',
    getPropertyValue: () => ''
  });
  appState.activePanes = [
    { cascadeId: UUID_A, paneKind: 'conversation', isSubagent: false },
    { cascadeId: UUID_B, paneKind: 'subagent', isSubagent: true }
  ];
  appState.visibleCascadeIds = new Set([UUID_A, UUID_B]);
  appState.sessionCaches.clear();
  appState.sessionCaches.set(UUID_A, { cascadeId: UUID_A, steps: [{}], evictedRaw: false });
  appState.sessionCaches.set(UUID_B, { cascadeId: UUID_B, steps: [], evictedRaw: true });
  appState.activeAccountId = 'alice@corp.example';
  appState.activeAccountInfo = { displayName: 'Alice <alice@corp.example>' };

  const healthSnap = collectHealthDiagnosticsSnapshot();
  assert.equal(healthSnap.extVersion, EXT_VERSION);
  assert.equal(healthSnap.theme.detected, 'light');
  assert.equal(healthSnap.runtime.activePanesCount, 2);
  assert.equal(healthSnap.runtime.subagentPanesCount, 1);
  assert.equal(healthSnap.runtime.memoryCacheCount, 2);
  assert.equal(healthSnap.runtime.fullRawCachesCount, 1);
  assert.equal(healthSnap.runtime.evictedCachesCount, 1);

  // 8d. 诊断摘要严格遵守 maskAccountIdentity 隐私脱敏（并剥离任何误入的邮箱与用户目录）
  const snapWithSensitiveErr = {
    ...healthSnap,
    rpc: { ...healthSnap.rpc, lastError: 'fail for alice@corp.example at /Users/alice/secret' }
  };
  const maskedSummary = buildHealthDiagnosticSummary(snapWithSensitiveErr, { maskAccountIdentity: true });
  assert.equal(maskedSummary.includes('alice@corp.example'), false, '隐私模式诊断摘要严禁泄露邮箱');
  assert.equal(maskedSummary.includes('/Users/alice'), false, '诊断摘要严禁泄露用户本地路径');
  assert.ok(maskedSummary.includes('已隐藏（隐私保护模式已开启）'));
  assert.ok(maskedSummary.includes(`v${EXT_VERSION}`));
  assert.ok(maskedSummary.includes('localStorage 扩展占用'));

  const unmaskedSummary = buildHealthDiagnosticSummary(healthSnap, { maskAccountIdentity: false });
  assert.ok(unmaskedSummary.includes('Alice <alice@corp.example>'));

  // 8e. 设置页渲染健康卡片 + 一键刷新就地更新不重建整页 + 复制诊断摘要
  const settingsHtml = renderSettingsViewHtml();
  assert.ok(settingsHtml.includes('data-hs-health-card="1"'));
  assert.ok(settingsHtml.includes('运行健康自检'));
  assert.ok(settingsHtml.includes('data-hs-action="refresh-health"'));
  assert.ok(settingsHtml.includes('data-hs-action="copy-health"'));

  appState.summaryState.open = false;
  openSummaryModal('settings');
  const modal = document.getElementById(SUMMARY_MODAL_ID);
  const wrap = document.createElement('div');
  wrap.className = 'agy-hs-settings-wrap';
  const healthCard = document.createElement('section');
  healthCard.setAttribute('data-hs-health-card', '1');
  const refreshBtn = attachFocusTracking(document, document.createElement('button'));
  refreshBtn.setAttribute('data-hs-action', 'refresh-health');
  healthCard.appendChild(refreshBtn);
  wrap.appendChild(healthCard);
  modal.appendChild(wrap);

  const prevModalHtml = modal.innerHTML;
  refreshBtn.focus();
  modal.dispatchEvent({ type: 'click', target: refreshBtn });
  assert.equal(modal.innerHTML, prevModalHtml, '刷新健康自检卡片必须就地更新，不得重建 modal.innerHTML');
  assert.ok(healthCard.innerHTML.includes('localStorage 扩展键分项占用'));

  let copiedDiag = '';
  const restoreNav = mockGlobalNavigatorClipboard((txt) => {
    copiedDiag = txt;
    return Promise.resolve();
  });
  try {
    updateSettings({ maskAccountIdentity: true });
    copyHealthDiagnosticsSummary();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(copiedDiag.includes('alice@corp.example'), false, '复制诊断摘要必须遵循当前隐私模式');
    assert.ok(copiedDiag.includes('健康自检摘要'));
  } finally {
    restoreNav();
    closeSummaryModal();
    disposeSummaryModalTimers();
    resetSettings();
    resetRpcTelemetry();
  }
});

// ---------------------------------------------------------------------------
// 8. 阶段 4 样式双主题、无障碍与单文件产物一致性检查
// ---------------------------------------------------------------------------
test('阶段 4 双主题、无障碍焦点规范与产物一致性回归校验', () => {
  const stylesDir = path.join(__dirname, '..', 'src', 'frontend', 'styles');
  for (const cssFile of CSS_ORDER) {
    const css = fs.readFileSync(path.join(stylesDir, cssFile), 'utf8');
    assert.equal(/outline\s*:\s*none/i.test(css), false, `${cssFile} 不得包含裸 outline: none`);
  }

  const baseCss = fs.readFileSync(path.join(stylesDir, 'base.css'), 'utf8');
  assert.match(baseCss, /#agy-hs-trend-tooltip/);
  assert.match(baseCss, /--agy-hs-tip-bg/);

  const chartsCss = fs.readFileSync(path.join(stylesDir, 'summary-charts.css'), 'utf8');
  assert.match(chartsCss, /\.agy-hs-chart-col:focus-visible/);
  assert.match(chartsCss, /\.agy-hs-conv-act-btn:focus-visible/);
  assert.match(chartsCss, /\.agy-hs-trend-tooltip\[data-placement="bottom"\]/);

  const settingsCss = fs.readFileSync(path.join(stylesDir, 'settings-panel.css'), 'utf8');
  assert.match(settingsCss, /\.agy-hs-num-input:focus-visible/);
  assert.match(settingsCss, /\.agy-hs-health-btn:focus-visible/);

  const bundleCheck = buildBundle({ check: true, silent: true });
  assert.equal(bundleCheck.matched, true);
});

// ---------------------------------------------------------------------------
// 9. 阶段 4 对抗审校回归：CSV 下钻对齐、JSON dailySeries 估算、并发导出独立定时器、无关 focusout 防误关与空格路径脱敏
// ---------------------------------------------------------------------------
test('阶段 4 审校回归：CSV 下钻分段与 JSON dailySeries 估算对齐、并发 CSV/JSON 按钮独立计时、无关元素 focusout 不误关 Tooltip 与空格路径脱敏', () => {
  const { document } = createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');
  const { sanitizeDiagnosticText } = require('../src/frontend/ui/summary-modal/health-diagnostics');

  // 9a. 含空格与中文的 Windows / POSIX 用户目录必须完整脱敏
  assert.equal(
    sanitizeDiagnosticText('ENOENT C:\\Users\\John Doe\\AppData\\Roaming\\foo.json and /Users/张三 01/docs/a.txt', true),
    'ENOENT <USER_HOME>\\AppData\\Roaming\\foo.json and <USER_HOME>/docs/a.txt'
  );

  // 9b. CSV 下钻分段 & JSON dailySeries 本地估算对齐
  const now = Date.now();
  const baseMs = Math.floor(now / 3600000) * 3600000 - 3600000;
  appState.sessionCaches.clear();
  appState.globalIndexCache = {
    v: 3,
    convs: {
      [UUID_A]: {
        m: baseMs + 60000,
        s: 100,
        c: baseMs,
        t: '下钻命中会话',
        w: 'ws-drill',
        sub: 0,
        acct: 'drill@secret.example',
        syncedAt: now,
        b: [makeBucket(baseMs + 60000, { calls: 2, uncachedIn: 100000, cacheRead: 200000, cacheWrite: 0, output: 50000 })]
      }
    }
  };
  const bounds = { preset: '24h', presetLabel: '最近 24h', startMs: baseMs - 3600000, endMs: now, spanDays: 1 };
  const stats = aggregateGlobalStatsForRange(bounds.startMs, bounds.endMs);
  const drill = { kind: 'hour', key: String(Math.floor(baseMs / 3600000)), label: '2026-12-27 16:00', startMs: baseMs, endMs: baseMs + 3600000 };
  const drillStats = aggregateGlobalStatsForRange(drill.startMs, drill.endMs);

  const csvWithDrill = buildSummaryCsvReport(stats, bounds, {
    maskAccountIdentity: true,
    enableCostEstimate: true,
    costRates: { uncachedInput: 2, cacheRead: 0.2, cacheWrite: 1, output: 10 },
    drilldown: drill,
    drilldownStats: drillStats
  });
  assert.ok(csvWithDrill.includes('# 下钻时段会话明细 (2026-12-27 16:00)'), 'CSV 在下钻态应附带下钻时段会话明细小节');
  assert.ok(csvWithDrill.includes('下钻命中会话'));
  assert.equal(csvWithDrill.includes('drill@secret.example'), false);

  const jsonWithCost = JSON.parse(
    buildSummaryJsonReport(stats, bounds, {
      enableCostEstimate: true,
      costRates: { uncachedInput: 2, cacheRead: 0.2, cacheWrite: 1, output: 10 }
    })
  );
  assert.ok(jsonWithCost.dailySeries.length > 0);
  assert.equal(typeof jsonWithCost.dailySeries[0].localEstimatedCostUsd, 'number', 'JSON dailySeries 开启费用估算时应包含 localEstimatedCostUsd');

  // 9c. 连续点击 CSV 与 JSON 导出按钮：双定时器独立，互不取消
  const origCreateObj = URL.createObjectURL;
  const origRevokeObj = URL.revokeObjectURL;
  URL.createObjectURL = () => 'blob:mock-dual';
  URL.revokeObjectURL = () => {};
  try {
    appState.isDisposed = false;
    appState.summaryState.open = false;
    openSummaryModal('dashboard');
    const modal = document.getElementById(SUMMARY_MODAL_ID);
    const csvBtn = document.createElement('button');
    csvBtn.setAttribute('data-hs-action', 'export-csv');
    const jsonBtn = document.createElement('button');
    jsonBtn.setAttribute('data-hs-action', 'export-json');
    modal.appendChild(csvBtn);
    modal.appendChild(jsonBtn);

    const rCsv = exportSummaryData('csv');
    const rJson = exportSummaryData('json');
    assert.equal(rCsv.ok, true);
    assert.equal(rJson.ok, true);
    assert.ok(appState.summaryState.exportFeedbackTimers.csv, 'CSV 反馈定时器应独立保留');
    assert.ok(appState.summaryState.exportFeedbackTimers.json, 'JSON 反馈定时器应独立保留');
    assert.notEqual(
      appState.summaryState.exportFeedbackTimers.csv,
      appState.summaryState.exportFeedbackTimers.json,
      '连续导出 CSV 与 JSON 不得互相覆盖清除定时器'
    );

    // 9d. 悬停趋势柱打开 Tooltip 后，无关按钮触发 focusout 不得误关 Tooltip
    const barBtn = document.createElement('button');
    barBtn.setAttribute('data-hs-trend-idx', '0');
    barBtn.setAttribute('data-hs-drill-kind', 'hour');
    barBtn.setAttribute('data-hs-drill-key', drill.key);
    barBtn.setAttribute('data-hs-drill-label', drill.label);
    const unrelatedBtn = document.createElement('button');
    modal.appendChild(barBtn);
    modal.appendChild(unrelatedBtn);

    modal.dispatchEvent({ type: 'mouseover', target: barBtn });
    assert.equal(appState.summaryState.trendTooltipOpen, true);
    modal.dispatchEvent({ type: 'focusout', target: unrelatedBtn, relatedTarget: document.body });
    assert.equal(appState.summaryState.trendTooltipOpen, true, '无关元素失焦不得误关当前悬停中的趋势 Tooltip');

    // 趋势柱本身失焦到无关元素时应正常关闭 Tooltip
    modal.dispatchEvent({ type: 'focusout', target: barBtn, relatedTarget: unrelatedBtn });
    assert.equal(appState.summaryState.trendTooltipOpen, false);
  } finally {
    URL.createObjectURL = origCreateObj;
    URL.revokeObjectURL = origRevokeObj;
    closeSummaryModal();
    disposeSummaryModalTimers();
  }
});
