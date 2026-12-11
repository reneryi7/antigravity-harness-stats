'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMockEnvironment, attachFiber } = require('./mock-dom');

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const UUID_SUB = '33333333-3333-4333-8333-333333333333';

test('退出会话进入新建会话界面：不残留历史 activeCascadeId，严格判定为 new-chat', () => {
  const { document } = createMockEnvironment('http://localhost:8908/');
  const { appState } = require('../src/frontend/core/state');
  const {
    discoverActivePanes,
    resetResolverInternalCaches
  } = require('../src/frontend/services/pane-resolver');

  resetResolverInternalCaches();
  // 模拟之前停留在会话 A，现已退回空白新建页
  appState.activeCascadeId = UUID_A;
  appState.visibleCascadeIds.clear();

  const homeWrap = document.createElement('div');
  const inputBox = document.createElement('div');
  inputBox.setAttribute('data-testid', 'agent-input-box');
  homeWrap.appendChild(inputBox);
  document.body.appendChild(homeWrap);

  const panes = discoverActivePanes();
  assert.equal(panes.length, 1);
  assert.equal(panes[0].paneKind, 'new-chat');
  assert.equal(panes[0].cascadeId, null);
});

test('多分屏并排对话：双分屏边界完全隔离，各自解析自身 Fiber cascadeId 不串台', () => {
  const { document } = createMockEnvironment(`http://localhost:8908/c/${UUID_A}`);
  const {
    discoverActivePanes,
    resetResolverInternalCaches
  } = require('../src/frontend/services/pane-resolver');

  resetResolverInternalCaches();

  const splitShell = document.createElement('div');
  const shellFiber = attachFiber(splitShell, { activeCascadeId: UUID_A }, null, splitShell);

  // 左分屏：会话 A
  const paneLeft = document.createElement('div');
  const hdrLeft = document.createElement('div');
  hdrLeft.setAttribute('data-main-content-header', 'true');
  hdrLeft.textContent = 'BreezeMusic / /plan 遍历项目结构';
  const turnLeft = document.createElement('div');
  turnLeft.className = 'scroll-mt-4';
  const inputLeft = document.createElement('div');
  inputLeft.setAttribute('data-testid', 'agent-input-box');
  paneLeft.appendChild(hdrLeft);
  paneLeft.appendChild(turnLeft);
  paneLeft.appendChild(inputLeft);

  const paneLeftFiber = attachFiber(paneLeft, { cascadeId: UUID_A }, shellFiber, paneLeft);
  attachFiber(turnLeft, { turnIndex: 0 }, paneLeftFiber, turnLeft);
  attachFiber(inputLeft, {}, paneLeftFiber, inputLeft);

  // 右分屏：拖入会话 B
  const paneRight = document.createElement('div');
  const hdrRight = document.createElement('div');
  hdrRight.setAttribute('data-main-content-header', 'true');
  hdrRight.textContent = 'BreezeMusic / Fix Lyrics Shaking Bug';
  const turnRight = document.createElement('div');
  turnRight.className = 'scroll-mt-4';
  const inputRight = document.createElement('div');
  inputRight.setAttribute('data-testid', 'agent-input-box');
  paneRight.appendChild(hdrRight);
  paneRight.appendChild(turnRight);
  paneRight.appendChild(inputRight);

  const paneRightFiber = attachFiber(paneRight, { pane: { conversationId: UUID_B } }, shellFiber, paneRight);
  attachFiber(turnRight, { turnIndex: 0 }, paneRightFiber, turnRight);
  attachFiber(inputRight, {}, paneRightFiber, inputRight);

  splitShell.appendChild(paneLeft);
  splitShell.appendChild(paneRight);
  document.body.appendChild(splitShell);

  const panes = discoverActivePanes();
  assert.equal(panes.length, 2);
  assert.equal(panes[0].cascadeId, UUID_A);
  assert.equal(panes[0].turnEls.length, 1);
  assert.equal(panes[0].turnEls[0], turnLeft);

  assert.equal(panes[1].cascadeId, UUID_B);
  assert.equal(panes[1].resolutionSource, 'fiber');
  assert.equal(panes[1].turnEls.length, 1);
  assert.equal(panes[1].turnEls[0], turnRight);
});

test('子代理执行界面：严格屏蔽 parentConversationId，准确归属子代理 ID 且识别为 subagent', () => {
  const { document } = createMockEnvironment(`http://localhost:8908/c/${UUID_A}`);
  const {
    discoverActivePanes,
    resetResolverInternalCaches
  } = require('../src/frontend/services/pane-resolver');

  resetResolverInternalCaches();

  const splitShell = document.createElement('div');
  const paneMain = document.createElement('div');
  const inputMain = document.createElement('div');
  inputMain.setAttribute('data-testid', 'agent-input-box');
  paneMain.appendChild(inputMain);
  attachFiber(inputMain, { cascadeId: UUID_A }, null, inputMain);

  const paneSub = document.createElement('div');
  const turnSub = document.createElement('div');
  turnSub.className = 'scroll-mt-4';
  const inputSub = document.createElement('div');
  inputSub.setAttribute('data-testid', 'agent-input-box');
  inputSub.setAttribute('aria-disabled', 'true');
  paneSub.appendChild(turnSub);
  paneSub.appendChild(inputSub);

  // Fiber 中同时存在 parentConversationId（主会话）与 conversationId（子代理自身）
  const subCompFiber = attachFiber(
    null,
    {
      parentConversationId: UUID_A,
      conversationId: UUID_SUB,
      subagentSpec: { role: 'Codebase Researcher' }
    },
    null,
    null
  );
  attachFiber(turnSub, {}, subCompFiber, turnSub);
  attachFiber(inputSub, {}, subCompFiber, inputSub);

  splitShell.appendChild(paneMain);
  splitShell.appendChild(paneSub);
  document.body.appendChild(splitShell);

  const panes = discoverActivePanes();
  assert.equal(panes.length, 2);
  assert.equal(panes[1].cascadeId, UUID_SUB);
  assert.equal(panes[1].paneKind, 'subagent');
  assert.equal(panes[1].isSubagent, true);
  assert.equal(panes[1].inputBoxEl, inputSub);
});

test('Fiber 不可用时标题交叉匹配兜底：拖入右分屏匹配正确 ID 且不复制左分屏 URL', () => {
  const { document } = createMockEnvironment(`http://localhost:8908/c/${UUID_A}`);
  const { appState } = require('../src/frontend/core/state');
  const {
    discoverActivePanes,
    resetResolverInternalCaches
  } = require('../src/frontend/services/pane-resolver');

  resetResolverInternalCaches();
  appState.conversationTitleIndex = {
    entries: [
      { id: UUID_A, title: '/plan 遍历项目结构', modTimeMs: Date.now() },
      { id: UUID_B, title: 'Fix Lyrics Shaking Bug', modTimeMs: Date.now() - 1000 }
    ],
    fetchedAt: Date.now(),
    inFlight: null
  };

  const shell = document.createElement('div');
  const p1 = document.createElement('div');
  const h1 = document.createElement('div');
  h1.setAttribute('data-main-content-header', 'true');
  h1.textContent = 'BreezeMusic / /plan 遍历项目结构';
  const i1 = document.createElement('div');
  i1.setAttribute('data-testid', 'agent-input-box');
  p1.appendChild(h1);
  p1.appendChild(i1);

  const p2 = document.createElement('div');
  const h2 = document.createElement('div');
  h2.setAttribute('data-main-content-header', 'true');
  h2.textContent = 'BreezeMusic / Fix Lyrics Shaking Bug';
  const i2 = document.createElement('div');
  i2.setAttribute('data-testid', 'agent-input-box');
  p2.appendChild(h2);
  p2.appendChild(i2);

  shell.appendChild(p1);
  shell.appendChild(p2);
  document.body.appendChild(shell);

  const panes = discoverActivePanes();
  assert.equal(panes.length, 2);
  assert.equal(panes[0].cascadeId, UUID_A);
  assert.equal(panes[1].cascadeId, UUID_B);
  assert.equal(panes[1].resolutionSource, 'title');
});

test('SPA 导航监听：捕获 history.pushState 退出会话，卸载时精确还原原生方法', () => {
  const { window, history } = createMockEnvironment(`http://localhost:8908/c/${UUID_A}`);
  const { installSpaNavigationMonitor } = require('../src/frontend/services/pane-resolver');

  const origPush = history.pushState;
  const events = [];
  const dispose = installSpaNavigationMonitor((ev) => events.push(ev));

  window.history.pushState({}, '', '/');
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, 'pushState');
  assert.equal(window.location.pathname, '/');

  dispose();
  assert.equal(window.history.pushState, origPush);
});

test('新建对话页含侧边栏历史会话与顶层 Fiber/Hook 残留 UUID：严格判定为 new-chat 不误绑', () => {
  const { document } = createMockEnvironment('http://localhost:8908/');
  const { appState, recordObservedCascadeId } = require('../src/frontend/core/state');
  const {
    discoverActivePanes,
    resetResolverInternalCaches
  } = require('../src/frontend/services/pane-resolver');

  resetResolverInternalCaches();
  recordObservedCascadeId(UUID_A);
  recordObservedCascadeId(UUID_B);
  appState.activeCascadeId = UUID_A;

  const appShell = document.createElement('div');
  const shellFiber = attachFiber(appShell, { lastConversationId: UUID_A, selectedCascadeId: UUID_B }, null, appShell);
  shellFiber.memoizedState = { memoizedState: UUID_A, next: null };

  const sidebar = document.createElement('aside');
  const sideItem = document.createElement('div');
  sideItem.setAttribute('data-conversation-id', UUID_A);
  const sideLink = document.createElement('a');
  sideLink.setAttribute('href', `/c/${UUID_A}`);
  sidebar.appendChild(sideItem);
  sidebar.appendChild(sideLink);

  const main = document.createElement('main');
  const emptyHeader = document.createElement('div');
  emptyHeader.setAttribute('data-main-content-header', 'true');
  const summaryBtn = document.createElement('button');
  summaryBtn.id = 'agy-hs-global-summary-btn';
  summaryBtn.textContent = '用量汇总';
  const placeholderTitle = document.createElement('span');
  placeholderTitle.textContent = '新建对话';
  emptyHeader.appendChild(placeholderTitle);
  emptyHeader.appendChild(summaryBtn);

  // 模拟隐藏保活的旧对话节点（aria-hidden="true"）
  const hiddenWrap = document.createElement('div');
  hiddenWrap.setAttribute('aria-hidden', 'true');
  const hiddenTurn = document.createElement('div');
  hiddenTurn.className = 'scroll-mt-4';
  hiddenWrap.appendChild(hiddenTurn);

  const inputBox = document.createElement('div');
  inputBox.setAttribute('data-testid', 'agent-input-box');
  attachFiber(inputBox, {}, shellFiber, inputBox);

  main.appendChild(emptyHeader);
  main.appendChild(hiddenWrap);
  main.appendChild(inputBox);
  appShell.appendChild(sidebar);
  appShell.appendChild(main);
  document.body.appendChild(appShell);

  const panes = discoverActivePanes();
  assert.equal(panes.length, 1);
  assert.equal(panes[0].paneKind, 'new-chat');
  assert.equal(panes[0].cascadeId, null);
  assert.equal(panes[0].resolutionSource, 'new-chat-guard');
});
