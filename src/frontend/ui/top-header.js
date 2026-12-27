'use strict';

const { TOP_BTN_ID } = require('../core/constants');
const { appState, runtimeHooks } = require('../core/state');
const { getSettings } = require('../core/settings-store');
const { ICONS } = require('../core/icons');
const { applyColorSchemeToRoot } = require('./theme-sync');

let lastTopBtnEl = null;
let lastTopBtnCheckAt = 0;
let lastTopBtnGeomSig = '';

/** 判断元素是否实际可见且可交互 */
function isVisibleDomRect(el) {
  if (!el || !el.isConnected) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const cs = getComputedStyle(el);
  if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none') {
    return false;
  }
  const opacity = parseFloat(cs.opacity);
  if (Number.isFinite(opacity) && opacity <= 0.01) {
    return false;
  }
  const hoverRevealHost = el.closest('[data-reveal-on-hover]');
  if (hoverRevealHost && hoverRevealHost !== el) {
    const hcs = getComputedStyle(hoverRevealHost);
    const hop = parseFloat(hcs.opacity);
    if (hcs.pointerEvents === 'none' || (Number.isFinite(hop) && hop <= 0.01)) {
      return false;
    }
  }
  return true;
}

function pickTopRightVisibleElement(selectors) {
  const candidates = [];
  document.querySelectorAll(selectors).forEach((el) => {
    if (!isVisibleDomRect(el)) return;
    const rect = el.getBoundingClientRect();
    candidates.push({ el, top: Math.round(rect.top), right: rect.right });
  });
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.top - b.top || b.right - a.right);
  return candidates[0].el;
}

function hasVisibleTitleMenuBar() {
  return !!pickTopRightVisibleElement('[data-testid="title-menu-bar"]');
}

function isNativeBridgeMissing() {
  return typeof window.electronNative === 'undefined' && !hasVisibleTitleMenuBar();
}

function findRightFloatingCluster() {
  const auxBtn = pickTopRightVisibleElement(
    '[data-testid="toggle-aux-sidebar"], [data-testid="toggle-maximize-pane"]'
  );
  if (!auxBtn) return null;
  const strip = auxBtn.parentElement;
  const outer = strip?.closest('.absolute.right-0') || strip?.parentElement || null;
  return { auxBtn, strip, outer };
}

function getWcoRightOverlapInset() {
  if (hasVisibleTitleMenuBar()) return 0;
  const wco = navigator.windowControlsOverlay;
  if (!wco || !wco.visible || typeof wco.getTitlebarAreaRect !== 'function') {
    return 0;
  }
  try {
    const area = wco.getTitlebarAreaRect();
    if (area && area.height > 0 && area.top < 35 && area.right > 0 && area.right < window.innerWidth) {
      return Math.max(0, Math.ceil(window.innerWidth - area.right)) + 4;
    }
  } catch {}
  return 0;
}

function clearStaleWcoClearedMarks(keepSet) {
  document.querySelectorAll('[data-agy-hs-wco-cleared]').forEach((el) => {
    if (keepSet && keepSet.has(el)) return;
    el.removeAttribute('data-agy-hs-wco-cleared');
    if (el.dataset.agyHsPrevPr !== undefined) {
      el.style.paddingRight = el.dataset.agyHsPrevPr;
      delete el.dataset.agyHsPrevPr;
    } else {
      el.style.paddingRight = '';
    }
  });
}

function syncWindowControlsOverlayClearance(rightCluster) {
  const inset = getWcoRightOverlapInset();
  if (inset <= 0) {
    clearStaleWcoClearedMarks(null);
    return 0;
  }

  const activeCleared = new Set();
  if (rightCluster?.outer && isVisibleDomRect(rightCluster.outer)) {
    const outer = rightCluster.outer;
    if (outer.getAttribute('data-agy-hs-wco-cleared') !== String(inset)) {
      if (!outer.hasAttribute('data-agy-hs-wco-cleared')) {
        outer.dataset.agyHsPrevPr = outer.style.paddingRight || '';
      }
      outer.style.paddingRight = `${inset}px`;
      outer.setAttribute('data-agy-hs-wco-cleared', String(inset));
    }
    activeCleared.add(outer);
  }

  const toolbar = pickTopRightVisibleElement('[data-testid="pane-titlebar-toolbar"]');
  if (toolbar) {
    const toolbarRect = toolbar.getBoundingClientRect();
    const strip = toolbar.querySelector('.flex.items-center') || toolbar;
    const stripRect = strip.getBoundingClientRect();
    const rightClusterStripLeft = rightCluster?.strip
      ? rightCluster.strip.getBoundingClientRect().left
      : window.innerWidth;
    const safeRightLimit = Math.min(window.innerWidth - inset, rightClusterStripLeft - 6);
    if (toolbarRect.right > safeRightLimit && stripRect.right > safeRightLimit + 2) {
      const neededPr = Math.max(8, Math.ceil(toolbarRect.right - safeRightLimit) + 4);
      if (!toolbar.hasAttribute('data-agy-hs-wco-cleared')) {
        toolbar.dataset.agyHsPrevPr = toolbar.style.paddingRight || '';
      }
      toolbar.style.paddingRight = `${neededPr}px`;
      toolbar.setAttribute('data-agy-hs-wco-cleared', String(neededPr));
      activeCleared.add(toolbar);
    }
  }

  clearStaleWcoClearedMarks(activeCleared);
  return inset;
}

function findTopHeaderMountTarget(rightCluster) {
  const moreBtn = pickTopRightVisibleElement('[data-testid="titlebar-more-actions"]');
  if (moreBtn && moreBtn.parentElement && isVisibleDomRect(moreBtn.parentElement)) {
    const toolbar = moreBtn.closest('[data-testid="pane-titlebar-toolbar"]');
    return {
      mode: 'before-more',
      parent: moreBtn.parentElement,
      anchor: moreBtn,
      container:
        toolbar?.closest('[data-main-content-header="true"]') ||
        toolbar?.parentElement ||
        moreBtn.parentElement
    };
  }

  const toolbar = pickTopRightVisibleElement('[data-testid="pane-titlebar-toolbar"]');
  if (toolbar) {
    const strip = toolbar.querySelector('.flex.items-center') || toolbar;
    const firstAction = strip.querySelector(
      '[data-testid="open-in-cider"], [data-testid^="open-editor"], [data-testid="toggle-overview-panel"], [data-testid="toggle-bottom-terminal-panel"]'
    );
    return {
      mode: 'toolbar',
      parent: strip,
      anchor: firstAction || strip.firstElementChild || null,
      container: toolbar.closest('[data-main-content-header="true"]') || toolbar.parentElement || toolbar
    };
  }

  if (rightCluster?.strip && isVisibleDomRect(rightCluster.strip)) {
    const anchor =
      rightCluster.strip.querySelector('[data-testid="toggle-maximize-pane"]') ||
      rightCluster.strip.querySelector('[data-testid="toggle-aux-sidebar"]') ||
      null;
    return {
      mode: 'right-cluster',
      parent: rightCluster.strip,
      anchor,
      container: rightCluster.outer || rightCluster.strip
    };
  }

  const header = pickTopRightVisibleElement('[data-main-content-header="true"]');
  if (header) {
    return { mode: 'header-fallback', parent: header, anchor: null, container: header };
  }
  return null;
}

/** 创建或维护顶栏全局汇总入口按钮（支持在扩展设置中开关，带 3.5s 稳态缓存短路防回流） */
function mountOrUpdateTopSummaryButton(forceGeometry = false) {
  if (appState.isDisposed || !document.body) return;

  if (!getSettings().showTopSummaryBtn) {
    document.querySelectorAll(`#${TOP_BTN_ID}`).forEach((el) => el.remove());
    lastTopBtnEl = null;
    clearStaleWcoClearedMarks(null);
    return;
  }

  const summaryState = appState.summaryState;
  const now = Date.now();
  const toolbarCount = document.querySelectorAll('[data-testid="pane-titlebar-toolbar"]').length;
  const hostContainerWidth = Math.round(
    lastTopBtnEl?.closest?.('[data-main-content-header="true"]')?.getBoundingClientRect?.().width || 0
  );
  const geomSig = `${window.innerWidth}:${toolbarCount}:${hostContainerWidth}`;

  if (
    !forceGeometry &&
    lastTopBtnEl &&
    lastTopBtnEl.isConnected &&
    lastTopBtnEl.parentElement &&
    geomSig === lastTopBtnGeomSig &&
    now - lastTopBtnCheckAt < 3500
  ) {
    lastTopBtnEl.classList.toggle('agy-hs-top-btn-active', !!summaryState.open);
    lastTopBtnEl.setAttribute('aria-expanded', summaryState.open ? 'true' : 'false');
    return;
  }

  lastTopBtnCheckAt = now;
  lastTopBtnGeomSig = geomSig;

  const rightCluster = findRightFloatingCluster();
  const wcoInset = syncWindowControlsOverlayClearance(rightCluster);
  const target = findTopHeaderMountTarget(rightCluster);
  if (!target || !target.parent) return;

  const existingAll = document.querySelectorAll(`#${TOP_BTN_ID}`);
  let btn = existingAll[0] || null;
  if (existingAll.length > 1) {
    for (let i = 1; i < existingAll.length; i++) {
      existingAll[i].remove();
    }
  }

  if (!btn) {
    btn = document.createElement('button');
    btn.id = TOP_BTN_ID;
    btn.type = 'button';
    btn.className = 'agy-hs-top-btn notranslate';
    btn.setAttribute('translate', 'no');
    btn.setAttribute('data-i18n-translated', 'skip');
    btn.setAttribute('data-testid', TOP_BTN_ID);
    btn.innerHTML = `${ICONS.chart}<span class="agy-hs-top-btn-label">用量汇总</span><span class="agy-hs-top-native-dot" aria-hidden="true" style="display:none;"></span>`;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (summaryState.open) {
        runtimeHooks.closeSummaryModal?.();
      } else {
        runtimeHooks.openSummaryModal?.();
      }
    });
  }

  const nativeMissing = isNativeBridgeMissing();
  const dotEl = btn.querySelector('.agy-hs-top-native-dot');
  if (dotEl) {
    dotEl.style.display = nativeMissing ? 'block' : 'none';
  }
  btn.classList.toggle('agy-hs-top-btn-has-warn', nativeMissing);
  btn.title = nativeMissing
    ? '查看全局 AI 用量汇总与扩展设置 (Alt+Shift+S) · 提示：重启一次 Antigravity 可恢复原生顶部菜单栏'
    : '查看全局 AI 用量汇总与扩展设置 (快捷键 Alt+Shift+S)';

  const containerWidth = target.container?.getBoundingClientRect?.().width || 0;
  const isCompact =
    target.mode === 'right-cluster' ||
    window.innerWidth <= 760 ||
    (containerWidth > 0 && containerWidth < 540);
  btn.classList.toggle('agy-hs-top-btn-compact', !!isCompact);
  btn.classList.toggle('agy-hs-top-btn-active', !!summaryState.open);
  btn.setAttribute('aria-expanded', summaryState.open ? 'true' : 'false');
  applyColorSchemeToRoot(btn);

  if (target.mode === 'header-fallback') {
    const rightClusterW = rightCluster?.outer ? Math.ceil(rightCluster.outer.getBoundingClientRect().width) : 44;
    const fallbackMargin = Math.max(rightClusterW + 8, wcoInset > 0 ? wcoInset + 8 : 48);
    btn.style.marginLeft = 'auto';
    btn.style.marginRight = `${fallbackMargin}px`;
  } else {
    btn.style.marginLeft = '';
    btn.style.marginRight = '';
  }

  const expectedNext = target.anchor || null;
  if (btn.parentElement !== target.parent || btn.nextElementSibling !== expectedNext) {
    target.parent.insertBefore(btn, expectedNext);
  }
  lastTopBtnEl = btn;
  const finalContainerWidth = Math.round(
    btn.closest?.('[data-main-content-header="true"]')?.getBoundingClientRect?.().width || 0
  );
  lastTopBtnGeomSig = `${window.innerWidth}:${toolbarCount}:${finalContainerWidth}`;
}

function resetTopButtonCache() {
  lastTopBtnEl = null;
  lastTopBtnCheckAt = 0;
  lastTopBtnGeomSig = '';
}

module.exports = {
  TOP_BTN_ID,
  isVisibleDomRect,
  pickTopRightVisibleElement,
  hasVisibleTitleMenuBar,
  isNativeBridgeMissing,
  findRightFloatingCluster,
  getWcoRightOverlapInset,
  clearStaleWcoClearedMarks,
  syncWindowControlsOverlayClearance,
  findTopHeaderMountTarget,
  mountOrUpdateTopSummaryButton,
  resetTopButtonCache
};
