'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMockEnvironment } = require('./mock-dom');

const UUID_A = '1111aaaa-1111-4111-8111-111111111111';
const UUID_B = '2222bbbb-2222-4222-8222-222222222222';
const UUID_SUB = '3333cccc-3333-4333-8333-333333333333';

function makeStats(totalTokens, turnsCount, stepsCount, ctxPct, completedAt) {
  return {
    turnsCount,
    stepsCount,
    modelDurationSec: 12,
    toolDurationSec: 3,
    avgTtftSec: 1.2,
    avgTps: 135,
    uncachedInputTokens: Math.round(totalTokens * 0.3),
    cacheReadTokens: Math.round(totalTokens * 0.6),
    cacheCreationTokens: 0,
    outputTokens: Math.round(totalTokens * 0.1),
    totalThinkingTokens: Math.round(totalTokens * 0.04),
    totalTokens,
    cacheHitRate: 66.7,
    usedContextTokens: Math.round(256000 * (ctxPct / 100)),
    maxContextTokens: 256000,
    contextUsedPercent: ctxPct,
    systemPromptTokens: 16000,
    toolDefTokens: 6000,
    conversationTokens: Math.max(0, Math.round(256000 * (ctxPct / 100)) - 22000),
    compactionCount: 0,
    latestProvider: 'google-gemini',
    latestResponseModel: 'gemini-4-neon',
    modelBreakdown: [],
    requestSteps: [{ reqIndex: 1 }],
    turns: [
      {
        turnIndex: 0,
        executionId: `exec-${totalTokens}`,
        createdAt: completedAt,
        completedAt,
        stepCount: stepsCount,
        modelStepCount: 3,
        uncachedInputTokens: Math.round(totalTokens * 0.3),
        cacheReadTokens: Math.round(totalTokens * 0.6),
        cacheCreationTokens: 0,
        outputTokens: Math.round(totalTokens * 0.1),
        thinkingTokens: Math.round(totalTokens * 0.04),
        totalTokens,
        cacheHitRate: 66.7,
        modelDurationSec: 12,
        providerName: 'google-gemini',
        responseModel: 'gemini-4-neon',
        modelVariants: ['gemini-4-neon']
      }
    ]
  };
}

test('双分屏场景：左右两栏均独立挂载底栏（方案 A 四联）且每轮徽标 Token 严格隔离不串台', () => {
  const { document } = createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');
  const { mountOrUpdateBottomBars, removeAllBottomBars } = require('../src/frontend/ui/bottom-bar');
  const { mountOrUpdateTurnBadgesForPanes, removeAllTurnBadges } = require('../src/frontend/ui/turn-badges');

  appState.isDisposed = false;
  appState.globalQuotaCache.data = {
    groups: [
      { id: 'g5h', displayName: 'Gemini 5h', window: '5h', remainingFraction: 0.91 },
      { id: 'gwk', displayName: 'Weekly', window: '7d', remainingFraction: 0.96 }
    ],
    fetchedAt: Date.now()
  };

  const statsA = makeStats(861000, 1, 52, 33, '2026-11-26T09:24:00.000Z');
  const statsB = makeStats(120000, 2, 14, 15, '2026-11-26T10:05:00.000Z');
  appState.sessionCaches.set(UUID_A, { computed: statsA });
  appState.sessionCaches.set(UUID_B, { computed: statsB });

  const makePaneDom = () => {
    const root = document.createElement('div');
    const turn = document.createElement('div');
    turn.className = 'scroll-mt-4';
    turn.setAttribute('data-turn-content', 'latest');
    const tb = document.createElement('div');
    tb.setAttribute('data-testid', 'cascade-system-message-toolbar');
    const inner = document.createElement('div');
    tb.appendChild(inner);
    turn.appendChild(tb);
    const input = document.createElement('div');
    input.setAttribute('data-testid', 'agent-input-box');
    root.appendChild(turn);
    root.appendChild(input);
    document.body.appendChild(root);
    return { root, turn, input };
  };

  const domA = makePaneDom();
  const domB = makePaneDom();

  const panes = [
    {
      paneKey: 'pane-1',
      rootEl: domA.root,
      inputBoxEl: domA.input,
      turnEls: [domA.turn],
      standaloneToolbars: [],
      cascadeId: UUID_A,
      paneKind: 'conversation',
      isSubagent: false
    },
    {
      paneKey: 'pane-2',
      rootEl: domB.root,
      inputBoxEl: domB.input,
      turnEls: [domB.turn],
      standaloneToolbars: [],
      cascadeId: UUID_B,
      paneKind: 'conversation',
      isSubagent: false
    }
  ];

  mountOrUpdateBottomBars(panes);
  mountOrUpdateTurnBadgesForPanes(panes);

  const bars = document.querySelectorAll('.agy-hs-bottom-bar');
  assert.equal(bars.length, 2, '两个分屏均应挂载底部胶囊栏');

  // 验证左栏与右栏底栏各自显示独立数据（强制保留一位小数）且绑定对应 cascadeId
  assert.ok(domA.input.textContent.includes('5h 91.0% · 周 96.0%'));
  assert.ok(domA.input.textContent.includes('135.0 tok/s'));
  assert.ok(domA.input.textContent.includes('861.0K tok'));
  assert.ok(domA.input.textContent.includes('33.0%'));
  assert.ok(domB.input.textContent.includes('120.0K tok'));
  assert.equal(bars[0].dataset.hsCascadeId, UUID_A);
  assert.equal(bars[1].dataset.hsCascadeId, UUID_B);

  // 验证两栏底栏的 4 个胶囊均显示（方案 A）
  assert.equal(bars[0].children[0].style.display, 'inline-flex');
  assert.equal(bars[1].children[0].style.display, 'inline-flex');

  // 验证每轮徽标各自显示自己的 861.0K vs 120.0K，彻底不再串台
  const badgeA = domA.turn.querySelector('.agy-hs-turn-pill');
  const badgeB = domB.turn.querySelector('.agy-hs-turn-pill');
  assert.ok(badgeA && badgeA.innerHTML.includes('861.0K tok'));
  assert.ok(badgeB && badgeB.innerHTML.includes('120.0K tok'));
  assert.equal(badgeA._hsCascadeId, UUID_A);
  assert.equal(badgeB._hsCascadeId, UUID_B);

  // 模拟退回新建会话界面：只保留额度胶囊，彻底隐藏前一个会话统计并清除残留徽标
  mountOrUpdateBottomBars([
    {
      paneKey: 'pane-1',
      rootEl: domA.root,
      inputBoxEl: domA.input,
      turnEls: [],
      standaloneToolbars: [],
      cascadeId: null,
      paneKind: 'new-chat',
      isSubagent: false
    }
  ]);
  mountOrUpdateTurnBadgesForPanes([
    {
      paneKey: 'pane-1',
      rootEl: domA.root,
      turnEls: [],
      standaloneToolbars: [],
      cascadeId: null,
      paneKind: 'new-chat'
    }
  ]);

  const barsAfter = document.querySelectorAll('.agy-hs-bottom-bar');
  assert.equal(barsAfter.length, 1);
  assert.equal(barsAfter[0].children[0].style.display, 'inline-flex', '新建页保留额度胶囊');
  assert.equal(barsAfter[0].children[1].style.display, 'none', '新建页隐藏会话统计胶囊');
  assert.equal(barsAfter[0].children[2].style.display, 'none', '新建页隐藏 Token 胶囊');
  assert.equal(barsAfter[0].children[3].style.display, 'none', '新建页隐藏上下文胶囊');
  assert.equal(document.querySelectorAll('.agy-hs-turn-group').length, 0, '旧徽标应完全清除');

  // 验证关闭 showQuotaOnNewChat 后，空白新建页连同额度胶囊一起完全隐藏
  const { updateSettings, resetSettings } = require('../src/frontend/core/settings-store');
  updateSettings({ showQuotaOnNewChat: false }, { persist: false });
  mountOrUpdateBottomBars([
    {
      paneKey: 'pane-1',
      rootEl: domA.root,
      inputBoxEl: domA.input,
      turnEls: [],
      standaloneToolbars: [],
      cascadeId: null,
      paneKind: 'new-chat',
      isSubagent: false
    }
  ]);
  const hostHidden = domA.input.querySelector('.agy-hs-bottom-bar-host');
  assert.equal(hostHidden.style.display, 'none', '关闭 showQuotaOnNewChat 后新建页应彻底隐藏底栏');

  // 验证 showContextTokensInPill 开启后在上下文胶囊追加简写用量
  updateSettings({ showQuotaOnNewChat: true, showContextTokensInPill: true }, { persist: false });
  mountOrUpdateBottomBars([panes[0]]);
  assert.ok(domA.input.querySelector('.agy-hs-bottom-bar').children[3].textContent.includes('33.0% · 84.5K'));
  resetSettings();

  removeAllBottomBars();
  removeAllTurnBadges();
});

test('子代理执行界面（带禁用输入框）：直接挂载于输入框下方，无多余「子代理」文字标识，与主分屏同屏时仅显示三联统计胶囊', () => {
  const { document } = createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');
  const { mountOrUpdateBottomBars, removeAllBottomBars } = require('../src/frontend/ui/bottom-bar');

  const statsMain = makeStats(500000, 1, 20, 25, '2026-11-26T09:00:00.000Z');
  const statsSub = makeStats(45000, 1, 8, 12, '2026-11-26T09:02:00.000Z');
  appState.sessionCaches.set(UUID_A, { computed: statsMain });
  appState.sessionCaches.set(UUID_SUB, { computed: statsSub });

  const rootMain = document.createElement('div');
  const inputMain = document.createElement('div');
  inputMain.setAttribute('data-testid', 'agent-input-box');
  rootMain.appendChild(inputMain);

  const rootSub = document.createElement('div');
  const inputSub = document.createElement('div');
  inputSub.setAttribute('data-testid', 'agent-input-box');
  inputSub.setAttribute('aria-disabled', 'true');
  rootSub.appendChild(inputSub);

  document.body.appendChild(rootMain);
  document.body.appendChild(rootSub);

  mountOrUpdateBottomBars([
    {
      paneKey: 'p-main',
      rootEl: rootMain,
      inputBoxEl: inputMain,
      cascadeId: UUID_A,
      paneKind: 'conversation',
      isSubagent: false
    },
    {
      paneKey: 'p-sub',
      rootEl: rootSub,
      inputBoxEl: inputSub,
      cascadeId: UUID_SUB,
      paneKind: 'subagent',
      isSubagent: true
    }
  ]);

  const subBar = inputSub.querySelector('.agy-hs-bottom-bar');
  assert.ok(subBar, '子代理输入框下方必须挂载底栏');
  assert.ok(!subBar.textContent.includes('子代理'), '不得添加多余的「子代理」文字标识');
  assert.equal(subBar.children[0].style.display, 'none', '与主分屏同屏时子代理不重复显示全局额度胶囊');
  assert.equal(subBar.children[1].style.display, 'inline-flex', '显示子代理会话统计胶囊');
  assert.equal(subBar.children[2].style.display, 'inline-flex', '显示子代理 Token 胶囊');
  assert.equal(subBar.children[3].style.display, 'inline-flex', '显示子代理上下文胶囊');
  assert.ok(subBar.children[2].innerHTML.includes('45.0K tok'));

  // 单独全屏查看子代理时（无其他常规分屏），保留账号额度胶囊方便查看
  mountOrUpdateBottomBars([
    {
      paneKey: 'p-sub',
      rootEl: rootSub,
      inputBoxEl: inputSub,
      cascadeId: UUID_SUB,
      paneKind: 'subagent',
      isSubagent: true
    }
  ]);
  assert.equal(subBar.children[0].style.display, 'inline-flex', '单独查看子代理时应保留额度胶囊');

  removeAllBottomBars();
});
