'use strict';

const {
  appState,
  runtimeHooks,
  recordObservedCascadeId
} = require('../core/state');
const { callLsRpc, detectCascadeIdFromUrl } = require('./rpc-client');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_EXTRACT_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const URL_CONV_RE = /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

const SUBAGENT_ID_KEYS = [
  'subagentConversationId',
  'childConversationId',
  'subagentCascadeId',
  'workerConversationId'
];
const PRIMARY_ID_KEYS = [
  'cascadeId',
  'conversationId',
  'trajectoryId',
  'activeCascadeId',
  'activeConversationId',
  'currentCascadeId',
  'currentConversationId',
  'sessionId'
];
const NESTED_OBJ_KEYS = [
  'pane',
  'tab',
  'conversation',
  'cascade',
  'trajectory',
  'subagent',
  'session',
  'item',
  'data',
  'metadata',
  'context',
  'params',
  'routeParams',
  'model',
  'view',
  'panel'
];
const IGNORED_ID_KEYS = new Set([
  'parentConversationId',
  'parentCascadeId',
  'rootConversationId',
  'rootCascadeId',
  'sourceConversationId',
  'originConversationId',
  'workspaceId',
  'userId',
  'executionId',
  'messageId',
  'stepId',
  'requestId',
  'clientId',
  'instanceId',
  'organizationId',
  'accountId',
  'paneId',
  'panelId',
  'tabId',
  'groupId',
  'nodeId'
]);

const OVERLAY_IGNORE_SELECTOR =
  '[role="dialog"], [role="alertdialog"], #agy-hs-summary-backdrop, #agy-harness-popover, [data-testid="settings-sidebar"]';
const SIDEBAR_IGNORE_SELECTOR =
  'aside, nav, [role="navigation"], [role="complementary"], [data-testid*="sidebar"]';
const NEW_CHAT_TITLES = new Set([
  '新建对话',
  '新对话',
  'new conversation',
  'new chat',
  'home',
  'welcome'
]);
const NON_CURRENT_ID_PREFIX_RE =
  /^(?:parent|root|source|origin|last|prev|previous|hovered|focused|pinned|selected|draft|default|fallback|initial|recent|archived|deleted|target|next)/i;

let cachedFiberKeyName = null;
let cachedPropsKeyName = null;
let nextPaneKeySeq = 1;
const paneKeyMap = new WeakMap();

function isValidUuid(val) {
  return typeof val === 'string' && UUID_RE.test(val.trim());
}

function normalizeUuid(val) {
  return isValidUuid(val) ? val.trim() : null;
}

/** 轻量可见性判断（兼容真实浏览器布局与无布局测试 DOM） */
function isElementVisible(el) {
  if (!el || !el.isConnected) return false;
  if (el.closest?.(OVERLAY_IGNORE_SELECTOR)) return false;
  if (el.closest?.('[aria-hidden="true"], [inert]')) return false;
  if (el._hsMockHidden) return false;
  if (typeof el.getBoundingClientRect === 'function') {
    try {
      const rect = el.getBoundingClientRect();
      if (rect && (rect.width <= 0 || rect.height <= 0)) {
        if (!el._hsMockVisible) return false;
      }
    } catch {}
  }
  if (typeof getComputedStyle === 'function') {
    try {
      const cs = getComputedStyle(el);
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.contentVisibility === 'hidden')) {
        return false;
      }
    } catch {}
  }
  return true;
}

/** 获取 DOM 节点挂载的 React Fiber 与 Props（动态键名缓存，零重复 Object.keys 开销） */
function getReactFiberAndProps(el) {
  if (!el || typeof el !== 'object') return { fiber: null, props: null };
  let fiber = cachedFiberKeyName ? el[cachedFiberKeyName] || null : null;
  let props = cachedPropsKeyName ? el[cachedPropsKeyName] || null : null;

  if (!fiber) {
    const keys = Object.keys(el);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!fiber && (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'))) {
        cachedFiberKeyName = k;
        fiber = el[k];
      } else if (!props && (k.startsWith('__reactProps$') || k.startsWith('__reactEventHandlers$'))) {
        cachedPropsKeyName = k;
        props = el[k];
      }
      if (fiber && props) break;
    }
  }
  return { fiber: fiber || null, props: props || fiber?.memoizedProps || null };
}

/** 在对象及其最多 2 层普通嵌套对象中安全提取会话 UUID 与子代理特征 */
function inspectObjectForCascadeInfo(obj, depth = 0, seen = null) {
  if (!obj || typeof obj !== 'object' || depth > 2) return null;
  // 跳过 DOM 节点、数组、React Element
  if (obj.nodeType || Array.isArray(obj) || obj.$$typeof) return null;

  const visited = seen || new Set();
  if (visited.has(obj)) return null;
  visited.add(obj);

  let foundId = null;
  let isSubagent = Boolean(
    obj.isSubagent === true ||
      obj.subagentSpec ||
      isValidUuid(obj.parentConversationId) ||
      isValidUuid(obj.parentCascadeId) ||
      obj.paneType === 'subagent' ||
      obj.viewType === 'subagent' ||
      obj.kind === 'subagent'
  );
  let subagentRole =
    (typeof obj.subagentSpec?.role === 'string' && obj.subagentSpec.role) ||
    (typeof obj.subagentRole === 'string' && obj.subagentRole) ||
    '';

  // 优先级 1：子代理专属字段
  for (let i = 0; i < SUBAGENT_ID_KEYS.length; i++) {
    const uid = normalizeUuid(obj[SUBAGENT_ID_KEYS[i]]);
    if (uid) {
      return { cascadeId: uid, isSubagent: true, subagentRole };
    }
  }

  // 优先级 2：主会话 / 对话显式字段
  for (let i = 0; i < PRIMARY_ID_KEYS.length; i++) {
    const uid = normalizeUuid(obj[PRIMARY_ID_KEYS[i]]);
    if (uid) {
      foundId = uid;
      break;
    }
  }

  // 优先级 3：对象自身包含模糊命名键（严格排除 parent*/workspaceId/executionId 等黑名单）
  if (!foundId) {
    let keys;
    try {
      keys = Object.keys(obj);
    } catch {
      keys = [];
    }
    const maxScan = Math.min(keys.length, 40);
    for (let i = 0; i < maxScan; i++) {
      const k = keys[i];
      if (IGNORED_ID_KEYS.has(k)) continue;
      const val = obj[k];
      if (typeof val === 'string') {
        if (NON_CURRENT_ID_PREFIX_RE.test(k)) continue;
        if (/(?:cascade|conversation|trajectory).*id$/i.test(k)) {
          const uid = normalizeUuid(val);
          if (uid) {
            foundId = uid;
            break;
          }
        } else if (k === 'id' && depth > 0 && isValidUuid(val)) {
          // 嵌套在 conversation / cascade / pane / tab / subagent 对象内的 id 需经过已知会话校验或显式上下文确认
          if (
            appState.knownConversationIds.has(val.trim()) ||
            obj.cascadeId !== undefined ||
            obj.conversationId !== undefined ||
            obj.turns !== undefined ||
            obj.steps !== undefined ||
            obj.subagentSpec !== undefined ||
            obj.parentConversationId !== undefined ||
            obj.type === 'conversation' ||
            obj.type === 'cascade' ||
            obj.type === 'subagent'
          ) {
            foundId = val.trim();
            break;
          }
        }
      }
    }
  }

  if (foundId) {
    return { cascadeId: foundId, isSubagent, subagentRole };
  }

  // 向下检查常见嵌套对象（如 props.pane / props.tab / props.conversation / props.subagent）
  if (depth < 2) {
    for (let i = 0; i < NESTED_OBJ_KEYS.length; i++) {
      const subObj = obj[NESTED_OBJ_KEYS[i]];
      if (subObj && typeof subObj === 'object' && !subObj.nodeType && !subObj.$$typeof) {
        const subRes = inspectObjectForCascadeInfo(subObj, depth + 1, visited);
        if (subRes?.cascadeId) {
          return {
            cascadeId: subRes.cascadeId,
            isSubagent: isSubagent || subRes.isSubagent,
            subagentRole: subagentRole || subRes.subagentRole
          };
        }
        if (subRes?.isSubagent) {
          isSubagent = true;
          if (!subagentRole && subRes.subagentRole) subagentRole = subRes.subagentRole;
        }
      }
    }
  }

  return isSubagent ? { cascadeId: null, isSubagent: true, subagentRole } : null;
}

/**
 * 在严格限定于 boundaryRootEl 边界内的 React Fiber 树中向上溯源当前面板绑定的 cascadeId
 * 绝不跨出分屏边界读取外层容器或其他分屏的会话 ID！
 */
function extractCascadeInfoFromFiber(startEl, boundaryRootEl, options = {}) {
  if (!startEl) return null;
  const allowLooseHookUuid = options.allowLooseHookUuid !== false;
  const { fiber: initialFiber, props: hostProps } = getReactFiberAndProps(startEl);

  let detectedSubagent = false;
  let detectedRole = '';

  if (hostProps) {
    const direct = inspectObjectForCascadeInfo(hostProps, 0);
    if (direct?.cascadeId) return direct;
    if (direct?.isSubagent) {
      detectedSubagent = true;
      detectedRole = direct.subagentRole || '';
    }
  }

  let fiber = initialFiber;
  let steps = 0;
  const MAX_FIBER_WALK = 48;

  while (fiber && steps < MAX_FIBER_WALK) {
    steps++;
    const sn = fiber.stateNode;
    // 严格边界熔断：一旦 Fiber 对应的宿主 DOM 节点已位于 boundaryRootEl 之外（父级外壳），立即停止！
    if (
      sn &&
      sn.nodeType === 1 &&
      boundaryRootEl &&
      sn !== boundaryRootEl &&
      !boundaryRootEl.contains(sn)
    ) {
      break;
    }

    const mp = fiber.memoizedProps;
    if (mp && typeof mp === 'object') {
      const res = inspectObjectForCascadeInfo(mp, 0);
      if (res?.isSubagent) {
        detectedSubagent = true;
        if (!detectedRole && res.subagentRole) detectedRole = res.subagentRole;
      }
      if (res?.cascadeId) {
        return {
          cascadeId: res.cascadeId,
          isSubagent: detectedSubagent || res.isSubagent,
          subagentRole: detectedRole || res.subagentRole
        };
      }
    }

    // 轻量检查当前组件 memoizedState Hook 链（仅匹配显式对象属性或已观测过的真实会话 ID）
    if (typeof fiber.type === 'function' || (typeof fiber.type === 'object' && fiber.type !== null)) {
      let hook = fiber.memoizedState;
      let hookSteps = 0;
      while (hook && hookSteps < 10) {
        hookSteps++;
        const hv = hook.memoizedState;
        if (
          allowLooseHookUuid &&
          steps <= 24 &&
          typeof hv === 'string' &&
          isValidUuid(hv) &&
          appState.knownConversationIds.has(hv.trim())
        ) {
          return {
            cascadeId: hv.trim(),
            isSubagent: detectedSubagent,
            subagentRole: detectedRole
          };
        }
        if (hv && typeof hv === 'object' && !hv.nodeType && !Array.isArray(hv) && !hv.$$typeof) {
          const hRes = inspectObjectForCascadeInfo(hv, 1);
          if (hRes?.cascadeId) {
            return {
              cascadeId: hRes.cascadeId,
              isSubagent: detectedSubagent || hRes.isSubagent,
              subagentRole: detectedRole || hRes.subagentRole
            };
          }
        }
        hook = hook.next;
      }
    }

    fiber = fiber.return;
  }

  return detectedSubagent ? { cascadeId: null, isSubagent: true, subagentRole: detectedRole } : null;
}

/**
 * 从单个 .scroll-mt-4 轮次 DOM 节点向上轻扫 Fiber，提取精确轮次匹配提示（executionId / turnIndex）
 */
function extractTurnMatchHintFromFiber(turnEl) {
  if (!turnEl) return null;
  const { fiber: initialFiber } = getReactFiberAndProps(turnEl);
  let fiber = initialFiber;
  let steps = 0;

  while (fiber && steps < 10) {
    steps++;
    const mp = fiber.memoizedProps;
    if (mp && typeof mp === 'object') {
      const execId =
        typeof mp.executionId === 'string' && mp.executionId
          ? mp.executionId
          : typeof mp.turn?.executionId === 'string'
            ? mp.turn.executionId
            : '';
      const rawIdx =
        typeof mp.turnIndex === 'number'
          ? mp.turnIndex
          : typeof mp.turnIdx === 'number'
            ? mp.turnIdx
            : typeof mp.turn?.turnIndex === 'number'
              ? mp.turn.turnIndex
              : null;
      if (execId || (rawIdx !== null && Number.isInteger(rawIdx) && rawIdx >= 0)) {
        return { executionId: execId || '', turnIndex: rawIdx };
      }
    }
    fiber = fiber.return;
  }
  return null;
}

/** 判断节点是否位于当前面板之外的侧边栏或浮层中 */
function isForeignSidebarOrOverlay(node, anchorSidebarEl) {
  if (!node || node.nodeType !== 1) return true;
  if (node.closest?.(OVERLAY_IGNORE_SELECTOR)) return true;
  const sidebarEl = node.closest?.(SIDEBAR_IGNORE_SELECTOR) || null;
  if (sidebarEl && sidebarEl !== anchorSidebarEl) return true;
  return false;
}

/** 在指定面板 DOM 范围内扫描显式 data-* 属性或 /c/<uuid> 链接（严格跳过侧边栏与不可见保活节点） */
function extractCascadeIdFromPaneDom(pane) {
  const anchorNode = pane.inputBoxEl || pane.turnEls?.[0] || pane.headerEl || null;
  const anchorSidebarEl = anchorNode?.closest?.(SIDEBAR_IGNORE_SELECTOR) || null;
  const candidates = [pane.turnEls?.[0], pane.inputBoxEl, pane.headerEl, pane.rootEl].filter(Boolean);
  const attrNames = ['data-cascade-id', 'data-conversation-id', 'data-trajectory-id', 'data-subagent-conversation-id'];

  for (const node of candidates) {
    let cur = node;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 12) {
      if (isForeignSidebarOrOverlay(cur, anchorSidebarEl)) break;
      for (let i = 0; i < attrNames.length; i++) {
        const val = cur.getAttribute?.(attrNames[i]);
        const uid = normalizeUuid(val);
        if (uid) {
          return {
            cascadeId: uid,
            isSubagent: attrNames[i] === 'data-subagent-conversation-id'
          };
        }
      }
      if (cur === pane.rootEl) break;
      cur = cur.parentElement;
      depth++;
    }
  }

  // 检查面板头部或主体内是否存在显式指向会话的可见节点（严格排除侧边栏会话列表与隐藏节点）
  if (pane.rootEl?.querySelectorAll) {
    const taggedList = pane.rootEl.querySelectorAll(
      '[data-cascade-id], [data-conversation-id], [data-trajectory-id], [data-subagent-conversation-id]'
    );
    for (let tIdx = 0; tIdx < taggedList.length; tIdx++) {
      const tagged = taggedList[tIdx];
      if (!isElementVisible(tagged) || isForeignSidebarOrOverlay(tagged, anchorSidebarEl)) continue;
      for (let i = 0; i < attrNames.length; i++) {
        const uid = normalizeUuid(tagged.getAttribute?.(attrNames[i]));
        if (uid) {
          return {
            cascadeId: uid,
            isSubagent: attrNames[i] === 'data-subagent-conversation-id'
          };
        }
      }
    }
    const headerLink = pane.headerEl?.querySelector?.('a[href*="/c/"]');
    if (headerLink && isElementVisible(headerLink) && !isForeignSidebarOrOverlay(headerLink, anchorSidebarEl)) {
      const m = String(headerLink.getAttribute('href') || '').match(URL_CONV_RE);
      if (m && m[1]) return { cascadeId: m[1], isSubagent: false };
    }
  }

  return null;
}

/** 去除嵌套重复的 DOM 候选（保留最内层或去重自身） */
function dedupeNestedElements(els) {
  const arr = Array.from(els || []).filter((el) => isElementVisible(el));
  if (arr.length <= 1) return arr;
  return arr.filter((el, idx) => !arr.some((other, oIdx) => oIdx !== idx && el.contains(other)));
}

/**
 * 收集文档中全部可见的对话输入框（兼容主对话、拖入分屏及禁用/只读态子代理输入框）
 */
function collectVisibleInputBoxes() {
  if (typeof document === 'undefined') return [];
  const found = [];
  const seen = new Set();

  const pushUnique = (el) => {
    if (!el || seen.has(el) || !isElementVisible(el)) return;
    seen.add(el);
    found.push(el);
  };

  document.querySelectorAll('[data-testid="agent-input-box"]').forEach(pushUnique);

  const sideInput = document.getElementById('antigravity.agentSidePanelInputBox');
  if (sideInput?.parentElement && !sideInput.closest?.('[data-testid="agent-input-box"]')) {
    pushUnique(sideInput.parentElement);
  }

  return dedupeNestedElements(found);
}

/** 在指定无 [data-testid="agent-input-box"] 的面板内尝试探测备用/禁用态输入框容器 */
function findFallbackInputBoxInPane(rootEl) {
  if (!rootEl || !rootEl.querySelector) return null;
  const direct = rootEl.querySelector('[data-testid="agent-input-box"]');
  if (direct && isElementVisible(direct)) return direct;

  const alt = rootEl.querySelector(
    '[data-testid="subagent-input-box"], [data-testid="chat-input-box"], [data-testid="composer-container"]'
  );
  if (alt && isElementVisible(alt)) return alt;

  return null;
}

/** 判断节点是否包含某集合中除 excluded 之外的任意元素 */
function containsAnyOther(container, list, excluded) {
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (item === excluded) continue;
    if (container.contains(item)) return true;
  }
  return false;
}

/** 统计 container 内部包含集合中多少个元素 */
function countContained(container, list) {
  let count = 0;
  for (let i = 0; i < list.length; i++) {
    if (container.contains(list[i])) count++;
  }
  return count;
}

/**
 * 最小非碰撞祖先算法：从锚点向上攀升，严格停在进入其他分屏容器之前，
 * 保证每个分屏获得互不相交的独占 DOM 边界 rootEl。
 */
function climbToExclusivePaneRoot(anchorEl, allInputBoxes, allHeaders, claimedRoots) {
  const anchorInSidebar = Boolean(anchorEl?.closest?.(SIDEBAR_IGNORE_SELECTOR));
  let cur = anchorEl;
  while (cur && cur.parentElement) {
    const parent = cur.parentElement;
    if (parent === document.body || parent === document.documentElement) {
      break;
    }
    // 主内容区面板绝不越过 <main> 或吞并包含侧边栏（会话历史列表）的外层布局壳
    if (!anchorInSidebar) {
      if (cur.matches?.('main, [role="main"]')) {
        break;
      }
      if (parent.matches?.(SIDEBAR_IGNORE_SELECTOR)) {
        break;
      }
      const parentSidebars = parent.querySelectorAll?.(SIDEBAR_IGNORE_SELECTOR) || [];
      let introducesForeignSidebar = false;
      for (let i = 0; i < parentSidebars.length; i++) {
        const sb = parentSidebars[i];
        if (isElementVisible(sb) && !cur.contains(sb)) {
          introducesForeignSidebar = true;
          break;
        }
      }
      if (introducesForeignSidebar) {
        break;
      }
    }
    // 若父节点已囊括其他输入框，说明 parent 是多分屏容器，停在 cur
    if (containsAnyOther(parent, allInputBoxes, anchorEl)) {
      break;
    }
    // 若父节点包含 >= 2 个面板头部，说明 parent 是多分屏容器，停在 cur
    if (countContained(parent, allHeaders) > 1) {
      break;
    }
    // 若父节点包含其他已被认领的面板根，停在 cur
    if (claimedRoots.some((r) => parent.contains(r) && !cur.contains(r))) {
      break;
    }
    // 若当前锚点是空白新建页的输入框（自身无头部与轮次），避免吞并相邻分屏（带头部和消息轮次）的容器
    if (
      allInputBoxes.includes(anchorEl) &&
      allHeaders.length > 0 &&
      countContained(cur, allHeaders) === 0 &&
      countContained(parent, allHeaders) === 1
    ) {
      const siblingHeader = allHeaders.find((h) => parent.contains(h));
      const parentHasTurns = !!parent.querySelector?.('.scroll-mt-4');
      const curHasTurns = !!cur.querySelector?.('.scroll-mt-4');
      if (siblingHeader && parentHasTurns && !curHasTurns && !cur.contains(siblingHeader)) {
        // 检查 siblingHeader 所在的同级分支是否同时包含消息列表（即另一个独立分屏）
        const directChildren = Array.from(parent.children || []);
        const curBranch = directChildren.find((ch) => ch === cur || ch.contains(cur));
        const hdrBranch = directChildren.find((ch) => ch === siblingHeader || ch.contains(siblingHeader));
        if (curBranch && hdrBranch && curBranch !== hdrBranch && hdrBranch.querySelector?.('.scroll-mt-4')) {
          break;
        }
      }
    }

    cur = parent;
  }
  return cur;
}

/** 递归收集头部节点中的非按钮纯文本（兼容真实 DOM 与无 childNodes 的 MockElement） */
function collectNonButtonText(node) {
  if (!node) return '';
  if (node.nodeType === 3) return String(node.nodeValue || '');
  if (node.nodeType !== 1) return '';
  if (
    node.tagName === 'BUTTON' ||
    node.tagName === 'SVG' ||
    node.tagName === 'SCRIPT' ||
    node.tagName === 'STYLE' ||
    node.id === 'agy-hs-global-summary-btn' ||
    node.getAttribute?.('role') === 'button'
  ) {
    return '';
  }
  if (node.childNodes && typeof node.childNodes.length === 'number') {
    let acc = '';
    for (let i = 0; i < node.childNodes.length; i++) {
      acc += ' ' + collectNonButtonText(node.childNodes[i]);
    }
    return acc;
  }
  const own = typeof node._textContent === 'string' ? node._textContent : '';
  const kids = Array.isArray(node.children) ? node.children : [];
  if (kids.length === 0) {
    return own || String(node.textContent || '');
  }
  return own + ' ' + kids.map(collectNonButtonText).join(' ');
}

/** 提取面板头部用于交叉匹配兜底的规范化标题文本（排除按钮文案与空白新建页占位标题） */
function extractPaneTitleFromHeader(headerEl) {
  if (!headerEl) return '';
  const cloneTexts = [];
  const headingCand =
    headerEl.querySelector?.('[data-testid="conversation-title"], [data-testid="pane-title"], h1, h2, .truncate') ||
    null;
  if (headingCand && !headingCand.closest?.('button, [role="button"]')) {
    const t = collectNonButtonText(headingCand).replace(/用量汇总/g, '').replace(/\s+/g, ' ').trim();
    if (t) cloneTexts.push(t);
  }
  if (cloneTexts.length === 0) {
    const raw = collectNonButtonText(headerEl)
      .replace(/用量汇总/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (raw) {
      // 格式通常为 "WorkspaceName / Conversation Title"
      const parts = raw.split('/').map((s) => s.trim()).filter(Boolean);
      cloneTexts.push(parts.length > 1 ? parts.slice(1).join(' / ') : raw);
    }
  }
  const finalTitle = (cloneTexts[0] || '').trim();
  if (!finalTitle || NEW_CHAT_TITLES.has(finalTitle.toLowerCase())) {
    return '';
  }
  return finalTitle;
}

/** 判断面板当前是否处于模型生成/执行态（兼容多版本停止/加载按钮标识，避免在空闲新建页误判） */
function isPaneGeneratingDom(rootEl, inputBoxEl = null) {
  if (
    rootEl?.querySelector?.(
      '[data-testid="input-cancel-button"], [data-testid="send-button-loading"], [data-testid="stop-generation-button"], [data-testid="cancel-cascade-button"]'
    )
  ) {
    return true;
  }
  const scope = inputBoxEl || rootEl?.querySelector?.('[data-testid="agent-input-box"]');
  if (scope?.querySelectorAll) {
    const btns = scope.querySelectorAll('button');
    for (let i = 0; i < btns.length; i++) {
      const btn = btns[i];
      if (!isElementVisible(btn)) continue;
      const label = `${btn.getAttribute?.('aria-label') || ''} ${btn.getAttribute?.('title') || ''}`.trim();
      if (
        label &&
        /停止生成|停止响应|取消生成|^停止$|^stop(?:\s|$)|stop generating|cancel generation/i.test(label)
      ) {
        return true;
      }
    }
  }
  return false;
}

/** 判断输入框是否处于禁用/只读态（子代理视图特征） */
function isDisabledSubagentComposer(inputBoxEl) {
  if (!inputBoxEl) return false;
  const editable = inputBoxEl.querySelector?.('textarea, [contenteditable]');
  return Boolean(
    inputBoxEl.getAttribute?.('aria-disabled') === 'true' ||
      inputBoxEl.hasAttribute?.('data-disabled') ||
      editable?.disabled === true ||
      editable?.getAttribute?.('contenteditable') === 'false' ||
      editable?.getAttribute?.('aria-disabled') === 'true'
  );
}

function getStablePaneKey(rootEl) {
  if (!rootEl) return `pane-ephemeral-${nextPaneKeySeq++}`;
  let key = paneKeyMap.get(rootEl);
  if (!key) {
    key = `pane-${nextPaneKeySeq++}`;
    paneKeyMap.set(rootEl, key);
  }
  return key;
}

/** 按需低频拉取会话标题索引（仅当 Fiber/DOM 均未拿到 ID 且存在带标题分屏时作为兜底） */
function ensureConversationTitleIndex(force = false) {
  const idx = appState.conversationTitleIndex;
  const now = Date.now();
  if (!force && idx.entries.length > 0 && now - idx.fetchedAt < 20000) {
    return Promise.resolve(idx.entries);
  }
  if (idx.inFlight) return idx.inFlight;

  idx.inFlight = Promise.all([
    callLsRpc('GetAllCascadeTrajectories', {}).catch(() => null),
    callLsRpc('SearchConversations', {
      query: '',
      limit: 80,
      filters: { includeSideQuestions: true }
    }).catch(() => null)
  ])
    .then(([allTraj, searchRes]) => {
      const map = new Map();
      for (const r of searchRes?.results || []) {
        if (!isValidUuid(r?.cascadeId)) continue;
        const cid = r.cascadeId.trim();
        recordObservedCascadeId(cid, now);
        map.set(cid, {
          id: cid,
          title: String(r.title || '').trim(),
          modTimeMs: r.lastModifiedTime ? Date.parse(r.lastModifiedTime) || 0 : 0
        });
      }
      const summaries = allTraj?.trajectorySummaries || {};
      for (const [cidRaw, s] of Object.entries(summaries)) {
        if (!isValidUuid(cidRaw)) continue;
        const cid = cidRaw.trim();
        recordObservedCascadeId(cid, now);
        const prev = map.get(cid) || { id: cid, title: '', modTimeMs: 0 };
        const title = String(s?.annotations?.title || s?.summary || prev.title || '').trim();
        const modMs = s?.lastModifiedTime ? Date.parse(s.lastModifiedTime) || 0 : prev.modTimeMs;
        map.set(cid, { id: cid, title, modTimeMs: Math.max(prev.modTimeMs, modMs) });
      }
      idx.entries = [...map.values()].sort((a, b) => b.modTimeMs - a.modTimeMs);
      idx.fetchedAt = Date.now();
      if (!appState.isDisposed && idx.entries.length > 0) {
        runtimeHooks.onCascadeSyncedRender?.();
      }
      return idx.entries;
    })
    .catch(() => idx.entries)
    .finally(() => {
      idx.inFlight = null;
    });

  return idx.inFlight;
}

/** 标题 + 近期 RPC 活跃度交叉匹配（仅作 Layer 3 兜底） */
function matchCascadeIdByTitle(titleText, excludeIds) {
  const norm = String(titleText || '').trim().toLowerCase();
  if (!norm || norm.length < 2) return null;

  const candidates = [];

  // 1. 优先匹配 conversationMetaCache
  for (const [cid, meta] of appState.conversationMetaCache.entries()) {
    if (excludeIds.has(cid)) continue;
    const t = String(meta?.title || meta?.subagentRole || '').trim().toLowerCase();
    if (t && (t === norm || t.includes(norm) || norm.includes(t))) {
      candidates.push({
        id: cid,
        exact: t === norm,
        recentAt: appState.recentRpcActivity.get(cid) || meta.fetchedAt || 0
      });
    }
  }

  // 2. 匹配 conversationTitleIndex
  for (const item of appState.conversationTitleIndex.entries || []) {
    if (excludeIds.has(item.id)) continue;
    const t = String(item.title || '').trim().toLowerCase();
    if (t && (t === norm || t.includes(norm) || norm.includes(t))) {
      candidates.push({
        id: item.id,
        exact: t === norm,
        recentAt: Math.max(appState.recentRpcActivity.get(item.id) || 0, item.modTimeMs || 0)
      });
    }
  }

  // 3. 匹配持久化全局索引缓存
  const persistedConvs = appState.globalIndexCache?.convs || {};
  for (const [cid, conv] of Object.entries(persistedConvs)) {
    if (excludeIds.has(cid)) continue;
    const t = String(conv?.t || '').trim().toLowerCase();
    if (t && (t === norm || t.includes(norm) || norm.includes(t))) {
      candidates.push({
        id: cid,
        exact: t === norm,
        recentAt: Math.max(appState.recentRpcActivity.get(cid) || 0, conv.m || 0)
      });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => Number(b.exact) - Number(a.exact) || b.recentAt - a.recentAt);
  return candidates[0].id;
}

/** 轻量按需拉取单个会话的官方元数据（确认是否子代理、真实标题与工作区，带去重缓存） */
function fetchPaneMetadataIfNeeded(cascadeId) {
  if (!isValidUuid(cascadeId) || appState.isDisposed) return Promise.resolve(null);
  const existing = appState.conversationMetaCache.get(cascadeId);
  if (existing && Date.now() - existing.fetchedAt < 10 * 60 * 1000) {
    return Promise.resolve(existing);
  }
  const inFlight = appState.conversationMetaInFlight.get(cascadeId);
  if (inFlight) return inFlight;

  const p = callLsRpc('GetConversationMetadata', { conversationId: cascadeId })
    .then((res) => {
      const md = res?.metadata || {};
      const isSubagent = Boolean(md.parentConversationId || md.subagentSpec);
      const subagentRole = md.subagentSpec?.role || md.subagentSpec?.typeName || '';
      const wsObj = md.workspaces?.[0];
      const rawWsUri =
        wsObj?.workspaceFolderAbsoluteUri || md.workspaceUris?.[0] || wsObj?.repository?.computedName || '';
      let workspaceName = '';
      if (rawWsUri) {
        try {
          const decoded = decodeURIComponent(rawWsUri).replace(/\\/g, '/').replace(/\/+$/, '');
          const parts = decoded.split('/').filter(Boolean);
          workspaceName = parts[parts.length - 1] || '';
        } catch {}
      }
      const meta = {
        title: md.title || md.summary || subagentRole || '',
        workspaceName,
        isSubagent,
        subagentRole,
        parentConversationId: md.parentConversationId || '',
        fetchedAt: Date.now()
      };
      appState.conversationMetaCache.set(cascadeId, meta);
      if (appState.conversationMetaCache.size > 300) {
        const oldest = appState.conversationMetaCache.keys().next().value;
        if (oldest && !appState.visibleCascadeIds.has(oldest)) {
          appState.conversationMetaCache.delete(oldest);
        }
      }
      if (!appState.isDisposed && isSubagent) {
        runtimeHooks.onCascadeSyncedRender?.(cascadeId);
      }
      return meta;
    })
    .catch(() => null)
    .finally(() => {
      appState.conversationMetaInFlight.delete(cascadeId);
    });

  appState.conversationMetaInFlight.set(cascadeId, p);
  return p;
}

/**
 * 发现当前窗口内全部独立分屏与子代理面板，并为每个面板精确解析其专属 cascadeId 与类型
 */
function discoverActivePanes() {
  if (typeof document === 'undefined' || !document.body) return [];

  const allInputBoxes = collectVisibleInputBoxes();
  const allHeaders = dedupeNestedElements(document.querySelectorAll('[data-main-content-header="true"]'));
  const allTurnNodes = Array.from(document.querySelectorAll('.scroll-mt-4')).filter((el) =>
    isElementVisible(el)
  );
  const allFallbackToolbars = Array.from(
    document.querySelectorAll('[data-testid="cascade-system-message-toolbar"]')
  ).filter((el) => isElementVisible(el) && !el.closest?.('.scroll-mt-4'));

  const panes = [];
  const claimedHeaders = new Set();
  const claimedRoots = [];
  const claimedTurns = new Set();

  // 1. 以每个可见输入框为锚点建立面板
  for (let i = 0; i < allInputBoxes.length; i++) {
    const inputBoxEl = allInputBoxes[i];
    const rootEl = climbToExclusivePaneRoot(inputBoxEl, allInputBoxes, allHeaders, claimedRoots);
    const headerEl = allHeaders.find((h) => !claimedHeaders.has(h) && rootEl.contains(h)) || null;
    if (headerEl) claimedHeaders.add(headerEl);
    claimedRoots.push(rootEl);

    const turnEls = allTurnNodes.filter((t) => !claimedTurns.has(t) && rootEl.contains(t));
    turnEls.forEach((t) => claimedTurns.add(t));
    const standaloneToolbars = allFallbackToolbars.filter((tb) => rootEl.contains(tb));

    panes.push({
      paneKey: getStablePaneKey(rootEl),
      rootEl,
      inputBoxEl,
      headerEl,
      turnEls,
      standaloneToolbars,
      cascadeId: null,
      paneKind: 'new-chat',
      isSubagent: false,
      resolutionSource: 'none',
      title: extractPaneTitleFromHeader(headerEl),
      isGenerating: false
    });
  }

  // 2. 为未被输入框覆盖的独立头部建立面板（例如无输入框的只读子代理视图）
  for (let i = 0; i < allHeaders.length; i++) {
    const headerEl = allHeaders[i];
    if (claimedHeaders.has(headerEl)) continue;
    const rootEl = climbToExclusivePaneRoot(headerEl, allInputBoxes, allHeaders, claimedRoots);
    claimedHeaders.add(headerEl);
    claimedRoots.push(rootEl);

    const turnEls = allTurnNodes.filter((t) => !claimedTurns.has(t) && rootEl.contains(t));
    turnEls.forEach((t) => claimedTurns.add(t));
    const standaloneToolbars = allFallbackToolbars.filter((tb) => rootEl.contains(tb));
    const fallbackInput = findFallbackInputBoxInPane(rootEl);

    // 跳过既没有输入框也没有任何消息轮次的非对话空白头部（例如设置页或欢迎横幅）
    if (!fallbackInput && turnEls.length === 0 && standaloneToolbars.length === 0) {
      continue;
    }

    panes.push({
      paneKey: getStablePaneKey(rootEl),
      rootEl,
      inputBoxEl: fallbackInput,
      headerEl,
      turnEls,
      standaloneToolbars,
      cascadeId: null,
      paneKind: 'conversation',
      isSubagent: false,
      resolutionSource: 'none',
      title: extractPaneTitleFromHeader(headerEl),
      isGenerating: false
    });
  }

  // 3. 若仍有未归属任何面板的孤立消息轮次（如无顶栏且无输入框的侧滑子代理抽屉），为其分组建面板
  const orphanTurns = allTurnNodes.filter((t) => !claimedTurns.has(t));
  if (orphanTurns.length > 0) {
    const groups = new Map();
    for (const t of orphanTurns) {
      let grpRoot = t.parentElement || t;
      while (
        grpRoot.parentElement &&
        grpRoot.parentElement !== document.body &&
        grpRoot.parentElement !== document.documentElement &&
        !claimedRoots.some((r) => grpRoot.parentElement.contains(r)) &&
        !containsAnyOther(grpRoot.parentElement, allInputBoxes, null) &&
        !containsAnyOther(grpRoot.parentElement, allHeaders, null)
      ) {
        grpRoot = grpRoot.parentElement;
      }
      if (!groups.has(grpRoot)) groups.set(grpRoot, []);
      groups.get(grpRoot).push(t);
    }
    for (const [grpRoot, grpTurns] of groups.entries()) {
      claimedRoots.push(grpRoot);
      panes.push({
        paneKey: getStablePaneKey(grpRoot),
        rootEl: grpRoot,
        inputBoxEl: findFallbackInputBoxInPane(grpRoot),
        headerEl: null,
        turnEls: grpTurns,
        standaloneToolbars: allFallbackToolbars.filter((tb) => grpRoot.contains(tb)),
        cascadeId: null,
        paneKind: 'conversation',
        isSubagent: false,
        resolutionSource: 'none',
        title: '',
        isGenerating: false
      });
    }
  }

  // 4. 为每个面板按 Layer 1 -> Layer 4 精确解析专属 cascadeId
  const urlCid = detectCascadeIdFromUrl();
  if (urlCid) recordObservedCascadeId(urlCid);

  const resolvedIds = new Set();

  for (let i = 0; i < panes.length; i++) {
    const pane = panes[i];
    pane.isGenerating = isPaneGeneratingDom(pane.rootEl, pane.inputBoxEl);

    // 空白新建页前置门禁：既无可见消息轮次/工具栏、也无有效对话标题、非生成态且非禁用态子代理输入框时，
    // 严格判定为 new-chat，绝不向下扫描侧边栏或向上穿越全局 React Fiber 误抓历史会话 ID
    const isDisabledComposer = isDisabledSubagentComposer(pane.inputBoxEl);
    pane.hasConversationAnchor =
      pane.turnEls.length > 0 ||
      pane.standaloneToolbars.length > 0 ||
      pane.isGenerating ||
      Boolean(pane.title) ||
      isDisabledComposer;
    if (!pane.hasConversationAnchor) {
      pane.cascadeId = null;
      pane.paneKind = 'new-chat';
      pane.isSubagent = false;
      pane.resolutionSource = 'new-chat-guard';
      continue;
    }

    // Layer 1: 面板内显式 DOM 属性 / 链接（已排除侧边栏与不可见保活节点）
    const domRes = extractCascadeIdFromPaneDom(pane);
    if (domRes?.cascadeId) {
      pane.cascadeId = domRes.cascadeId;
      pane.isSubagent = pane.isSubagent || domRes.isSubagent;
      pane.resolutionSource = 'dom';
      resolvedIds.add(domRes.cascadeId);
      recordObservedCascadeId(domRes.cascadeId);
      continue;
    }

    // Layer 2: 严格限定于面板边界内的 React Fiber 溯源
    const fiberAnchors = [pane.turnEls[0], pane.inputBoxEl, pane.headerEl].filter(Boolean);
    for (let a = 0; a < fiberAnchors.length; a++) {
      const fRes = extractCascadeInfoFromFiber(fiberAnchors[a], pane.rootEl, {
        allowLooseHookUuid: pane.turnEls.length > 0 || pane.standaloneToolbars.length > 0
      });
      if (fRes?.isSubagent) pane.isSubagent = true;
      if (fRes?.cascadeId) {
        pane.cascadeId = fRes.cascadeId;
        pane.resolutionSource = 'fiber';
        resolvedIds.add(fRes.cascadeId);
        recordObservedCascadeId(fRes.cascadeId);
        break;
      }
    }
  }

  // Layer 3: 对仍未解析、但具有真实对话内容或标题的面板进行标题交叉匹配兜底
  let needTitleIndexRefresh = false;
  for (let i = 0; i < panes.length; i++) {
    const pane = panes[i];
    if (pane.cascadeId) continue;
    const hasConversationSignals =
      pane.turnEls.length > 0 || pane.standaloneToolbars.length > 0 || pane.isGenerating;
    if (!hasConversationSignals && !pane.title) continue;

    if (pane.title) {
      const matched = matchCascadeIdByTitle(pane.title, resolvedIds);
      if (matched) {
        pane.cascadeId = matched;
        pane.resolutionSource = 'title';
        resolvedIds.add(matched);
        continue;
      }
      needTitleIndexRefresh = true;
    }
  }
  if (needTitleIndexRefresh) {
    ensureConversationTitleIndex(false);
  }

  // Layer 4: 受保护的 URL 兜底（绝不将 URL 复制给新建页，也绝不在多分屏下复制给第二个冲突面板）
  if (urlCid && !resolvedIds.has(urlCid)) {
    if (panes.length === 1) {
      const single = panes[0];
      if (!single.cascadeId && single.hasConversationAnchor) {
        single.cascadeId = urlCid;
        single.resolutionSource = 'url';
        resolvedIds.add(urlCid);
      }
    } else if (panes.length > 1) {
      // 多分屏下，仅当恰好存在 1 个带内容/标题但尚未匹配 ID 的主对话面板时，才允许安全归属给它
      const unresolvedConvPanes = panes.filter((p) => !p.cascadeId && p.hasConversationAnchor);
      if (unresolvedConvPanes.length === 1) {
        unresolvedConvPanes[0].cascadeId = urlCid;
        unresolvedConvPanes[0].resolutionSource = 'url-unique';
        resolvedIds.add(urlCid);
      }
    }
  }

  // 5. 最终分类每个面板（new-chat / conversation / subagent）并融合元数据缓存
  for (let i = 0; i < panes.length; i++) {
    const pane = panes[i];
    if (!pane.cascadeId) {
      pane.paneKind = 'new-chat';
      pane.isSubagent = false;
      continue;
    }

    const meta = appState.conversationMetaCache.get(pane.cascadeId);
    const persistedSub = Boolean(appState.globalIndexCache?.convs?.[pane.cascadeId]?.sub);
    if (meta?.isSubagent || persistedSub) {
      pane.isSubagent = true;
    }
    if (!pane.title && meta?.title) {
      pane.title = meta.title;
    }

    // 探测禁用态子代理输入框（子代理界面通常有输入框但处于只读/禁用态）
    if (!pane.isSubagent && pane.inputBoxEl) {
      if (isDisabledSubagentComposer(pane.inputBoxEl) && meta === undefined) {
        fetchPaneMetadataIfNeeded(pane.cascadeId);
      }
    }

    if (!meta && !appState.conversationMetaInFlight.has(pane.cascadeId)) {
      fetchPaneMetadataIfNeeded(pane.cascadeId);
    }

    pane.paneKind = pane.isSubagent ? 'subagent' : 'conversation';
  }

  return panes;
}

/**
 * 安装完整 SPA 路由变化监听（同时覆盖 Navigation API、history.pushState/replaceState、popstate 与 hashchange）
 * 返回无损卸载清理函数，彻底解决退出会话回到新建页面不触发 popstate 的盲区。
 */
function installSpaNavigationMonitor(onNavigate) {
  if (typeof window === 'undefined' || typeof onNavigate !== 'function') {
    return () => {};
  }

  let lastHref = typeof location !== 'undefined' ? location.href : '';
  const notifyIfChanged = (reason) => {
    const nextHref = typeof location !== 'undefined' ? location.href : '';
    if (nextHref !== lastHref || reason === 'popstate' || reason === 'hashchange') {
      const prevHref = lastHref;
      lastHref = nextHref;
      onNavigate({ prevHref, nextHref, reason });
    }
  };

  const onPop = () => notifyIfChanged('popstate');
  const onHash = () => notifyIfChanged('hashchange');
  window.addEventListener('popstate', onPop, { passive: true });
  window.addEventListener('hashchange', onHash, { passive: true });

  // Chromium 原生 Navigation API（支持 pushState / replaceState / 后退 / 前进全捕获）
  let navListenerBound = false;
  const onNavEntryChange = () => notifyIfChanged('navigation');
  try {
    if (window.navigation && typeof window.navigation.addEventListener === 'function') {
      window.navigation.addEventListener('currententrychange', onNavEntryChange);
      navListenerBound = true;
    }
  } catch {}

  // 安全包装 history.pushState / replaceState（兼容未启用 Navigation API 的环境，卸载时精确还原）
  const origPushState = window.history?.pushState;
  const origReplaceState = window.history?.replaceState;
  let wrappedPushState = null;
  let wrappedReplaceState = null;

  if (typeof origPushState === 'function') {
    wrappedPushState = function (...args) {
      const ret = origPushState.apply(this, args);
      notifyIfChanged('pushState');
      return ret;
    };
    try {
      window.history.pushState = wrappedPushState;
    } catch {
      wrappedPushState = null;
    }
  }
  if (typeof origReplaceState === 'function') {
    wrappedReplaceState = function (...args) {
      const ret = origReplaceState.apply(this, args);
      notifyIfChanged('replaceState');
      return ret;
    };
    try {
      window.history.replaceState = wrappedReplaceState;
    } catch {
      wrappedReplaceState = null;
    }
  }

  return () => {
    window.removeEventListener('popstate', onPop);
    window.removeEventListener('hashchange', onHash);
    if (navListenerBound) {
      try {
        window.navigation?.removeEventListener?.('currententrychange', onNavEntryChange);
      } catch {}
    }
    if (wrappedPushState && window.history?.pushState === wrappedPushState) {
      try {
        window.history.pushState = origPushState;
      } catch {}
    }
    if (wrappedReplaceState && window.history?.replaceState === wrappedReplaceState) {
      try {
        window.history.replaceState = origReplaceState;
      } catch {}
    }
  };
}

/** 测试辅助：重置缓存的 Fiber 键名 */
function resetResolverInternalCaches() {
  cachedFiberKeyName = null;
  cachedPropsKeyName = null;
}

module.exports = {
  UUID_RE,
  isValidUuid,
  normalizeUuid,
  isElementVisible,
  getReactFiberAndProps,
  inspectObjectForCascadeInfo,
  extractCascadeInfoFromFiber,
  extractTurnMatchHintFromFiber,
  extractCascadeIdFromPaneDom,
  extractPaneTitleFromHeader,
  isPaneGeneratingDom,
  ensureConversationTitleIndex,
  fetchPaneMetadataIfNeeded,
  discoverActivePanes,
  installSpaNavigationMonitor,
  resetResolverInternalCaches
};
