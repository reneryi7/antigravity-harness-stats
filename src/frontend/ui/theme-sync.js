'use strict';

const {
  BOTTOM_BAR_HOST_CLASS,
  POPOVER_ID,
  TOP_BTN_ID,
  SUMMARY_BACKDROP_ID,
  SUMMARY_MODAL_ID,
  TREND_TOOLTIP_ID
} = require('../core/constants');
const { appState } = require('../core/state');

let themeMediaQuery = null;
let themeMediaHandler = null;
let themeAttrObserver = null;
let themeSyncRaf = null;
const OPAQUE_BG_ALPHA_THRESHOLD = 0.2;

/**
 * 解析 CSS 颜色字符串返回相对感知亮度 [0, 1]；透明或不可解析返回 null
 * 支持 rgb/rgba (逗号与现代空格语法)、#hex、color(srgb|display-p3 ...)、hsl/hsla、Shadcn 裸 HSL 三元组、oklch/oklab 与 white/black
 */
function parseCssColorLuminance(rawColor) {
  if (!rawColor || typeof rawColor !== 'string') return null;
  const s = rawColor.trim().toLowerCase();
  if (!s || s === 'transparent' || s === 'none' || s === 'initial' || s === 'inherit') {
    return null;
  }
  if (s === 'white') return 1;
  if (s === 'black') return 0;

  // rgb(...) / rgba(...)
  const rgbMatch = s.match(
    /^rgba?\(\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/
  );
  if (rgbMatch) {
    const parseCh = (tok) =>
      tok.endsWith('%') ? (parseFloat(tok) / 100) * 255 : parseFloat(tok);
    const r = parseCh(rgbMatch[1]);
    const g = parseCh(rgbMatch[2]);
    const b = parseCh(rgbMatch[3]);
    let alpha = 1;
    if (rgbMatch[4] !== undefined) {
      alpha = rgbMatch[4].endsWith('%') ? parseFloat(rgbMatch[4]) / 100 : parseFloat(rgbMatch[4]);
    }
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || alpha < OPAQUE_BG_ALPHA_THRESHOLD) {
      return null;
    }
    return Math.max(0, Math.min(1, (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255));
  }

  // CSS Color 4 color(srgb r g b [/ a]) / color(display-p3 r g b [/ a])
  const colorFnMatch = s.match(
    /^color\(\s*(?:srgb|srgb-linear|display-p3|a98-rgb|prophoto-rgb|rec2020)\s+([0-9.]+%?)\s+([0-9.]+%?)\s+([0-9.]+%?)(?:\s*\/\s*([0-9.]+%?))?\s*\)$/
  );
  if (colorFnMatch) {
    const parseUnit = (tok) =>
      tok.endsWith('%') ? parseFloat(tok) / 100 : parseFloat(tok);
    const r = parseUnit(colorFnMatch[1]);
    const g = parseUnit(colorFnMatch[2]);
    const b = parseUnit(colorFnMatch[3]);
    let alpha = 1;
    if (colorFnMatch[4] !== undefined) {
      alpha = colorFnMatch[4].endsWith('%') ? parseFloat(colorFnMatch[4]) / 100 : parseFloat(colorFnMatch[4]);
    }
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || alpha < OPAQUE_BG_ALPHA_THRESHOLD) {
      return null;
    }
    return Math.max(0, Math.min(1, 0.2126 * r + 0.7152 * g + 0.0722 * b));
  }

  // #rgb / #rgba / #rrggbb / #rrggbbaa
  const hexMatch = s.match(/^#([0-9a-f]{3,8})$/);
  if (hexMatch) {
    const hex = hexMatch[1];
    let r;
    let g;
    let b;
    let a = 255;
    if (hex.length === 3 || hex.length === 4) {
      r = parseInt(hex[0] + hex[0], 16);
      g = parseInt(hex[1] + hex[1], 16);
      b = parseInt(hex[2] + hex[2], 16);
      if (hex.length === 4) a = parseInt(hex[3] + hex[3], 16);
    } else if (hex.length === 6 || hex.length === 8) {
      r = parseInt(hex.slice(0, 2), 16);
      g = parseInt(hex.slice(2, 4), 16);
      b = parseInt(hex.slice(4, 6), 16);
      if (hex.length === 8) a = parseInt(hex.slice(6, 8), 16);
    } else {
      return null;
    }
    if (a / 255 < OPAQUE_BG_ALPHA_THRESHOLD) return null;
    return Math.max(0, Math.min(1, (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255));
  }

  // oklch(L C H [/ a]) / oklab(L a b [/ a])
  const okMatch = s.match(/^ok(?:lch|lab)\(\s*([0-9.]+%?)(?:\s+[^/]+)?(?:\s*\/\s*([0-9.]+%?))?\s*\)$/);
  if (okMatch) {
    const lRaw = okMatch[1];
    const lum = lRaw.endsWith('%') ? parseFloat(lRaw) / 100 : parseFloat(lRaw);
    let alpha = 1;
    if (okMatch[2] !== undefined) {
      alpha = okMatch[2].endsWith('%') ? parseFloat(okMatch[2]) / 100 : parseFloat(okMatch[2]);
    }
    if (!Number.isFinite(lum) || alpha < OPAQUE_BG_ALPHA_THRESHOLD) return null;
    return Math.max(0, Math.min(1, lum));
  }

  // hsl(...) / hsla(...) 或 Shadcn 裸 HSL 三元组 ("222.2 84% 4.9%")
  const hslMatch =
    s.match(/^hsla?\(\s*[0-9.]+(?:deg|rad|turn)?\s*[,\s]\s*[0-9.]+%\s*[,\s]\s*([0-9.]+)%(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/) ||
    s.match(/^[0-9.]+\s+[0-9.]+%\s+([0-9.]+)%$/);
  if (hslMatch) {
    const lum = parseFloat(hslMatch[1]) / 100;
    let alpha = 1;
    if (hslMatch[2] !== undefined) {
      alpha = hslMatch[2].endsWith('%') ? parseFloat(hslMatch[2]) / 100 : parseFloat(hslMatch[2]);
    }
    if (!Number.isFinite(lum) || alpha < OPAQUE_BG_ALPHA_THRESHOLD) return null;
    return Math.max(0, Math.min(1, lum));
  }

  return null;
}

const DARK_THEME_CLASSES = new Set(['dark', 'vs-dark', 'hc-black', 'theme-dark', 'dark-theme']);
const LIGHT_THEME_CLASSES = new Set(['light', 'vs', 'hc-light', 'theme-light', 'light-theme']);

function detectThemeTokenFromElement(el) {
  if (!el) return null;
  const attrs = [
    el.getAttribute?.('data-theme'),
    el.getAttribute?.('data-color-scheme'),
    el.getAttribute?.('data-mode')
  ];
  for (const val of attrs) {
    if (!val) continue;
    const low = String(val).trim().toLowerCase();
    if (low === 'dark' || low === 'hc-black' || /(?:^|[-_\s])dark(?:$|[-_\s])/.test(low)) return 'dark';
    if (low === 'light' || low === 'hc-light' || /(?:^|[-_\s])light(?:$|[-_\s])/.test(low)) return 'light';
  }
  // 严格按空白切分完整类名匹配，彻底杜绝 Tailwind 工具类 (如 dark:bg-zinc-900 / font-light) 误判主题
  const rawClass = typeof el.className === 'string' ? el.className : '';
  if (rawClass) {
    const tokens = rawClass.toLowerCase().split(/\s+/);
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) continue;
      if (DARK_THEME_CLASSES.has(tok)) return 'dark';
      if (LIGHT_THEME_CLASSES.has(tok)) return 'light';
    }
  }
  return null;
}

/**
 * 综合宿主实际背景明暗、CSS 变量 --background / --vscode-editor-background、主题类/属性与 prefers-color-scheme 探测当前主题 ('light' | 'dark')
 * 彻底根治宿主未设 color-scheme 时 light-dark() 退化为浅色导致深色模式对比度倒挂的问题
 */
function detectHostColorScheme() {
  if (typeof document === 'undefined') return 'dark';

  const getCs = typeof getComputedStyle === 'function' ? getComputedStyle : null;
  if (getCs) {
    const appRoot =
      (typeof document.getElementById === 'function' && document.getElementById('root')) ||
      document.body?.firstElementChild ||
      null;
    const bgTargets = [document.body, document.documentElement, appRoot];
    for (let i = 0; i < bgTargets.length; i++) {
      const el = bgTargets[i];
      if (!el) continue;
      try {
        const cs = getCs(el);
        const bgLum = parseCssColorLuminance(cs?.backgroundColor);
        if (bgLum !== null) {
          return bgLum < 0.5 ? 'dark' : 'light';
        }
        if (typeof cs?.getPropertyValue === 'function') {
          const cssVarBg =
            cs.getPropertyValue('--background')?.trim() ||
            cs.getPropertyValue('--vscode-editor-background')?.trim() ||
            '';
          const varLum = parseCssColorLuminance(cssVarBg);
          if (varLum !== null) {
            return varLum < 0.5 ? 'dark' : 'light';
          }
        }
      } catch {}
    }
  }

  const fromRootAttr =
    detectThemeTokenFromElement(document.documentElement) ||
    detectThemeTokenFromElement(document.body);
  if (fromRootAttr) return fromRootAttr;

  if (getCs) {
    for (const el of [document.documentElement, document.body]) {
      if (!el) continue;
      try {
        const scheme = String(getCs(el)?.colorScheme || '').trim().toLowerCase();
        if (scheme === 'dark' || scheme === 'only dark') return 'dark';
        if (scheme === 'light' || scheme === 'only light') return 'light';
      } catch {}
    }
  }

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
      if (window.matchMedia('(prefers-color-scheme: light)').matches) return 'light';
    } catch {}
  }

  return 'dark';
}

/** 为单个扩展注入根节点同步显式 color-scheme 与 data-agy-hs-theme 属性 */
function applyColorSchemeToRoot(el, scheme = detectHostColorScheme()) {
  if (!el || el.nodeType !== 1) return scheme;
  const resolved = scheme === 'light' ? 'light' : 'dark';
  if (el.getAttribute?.('data-agy-hs-theme') !== resolved) {
    el.setAttribute('data-agy-hs-theme', resolved);
  }
  if (el.style && el.style.colorScheme !== resolved) {
    el.style.colorScheme = resolved;
  }
  return resolved;
}

/** 同步所有已挂载扩展根节点（底栏、每轮徽标、顶栏按钮、Popover、汇总模态窗）的 color-scheme */
function syncAllInjectedRootColorSchemes(explicitScheme = null) {
  if (typeof document === 'undefined') return 'dark';
  const scheme =
    explicitScheme === 'light' || explicitScheme === 'dark'
      ? explicitScheme
      : detectHostColorScheme();

  const selectors = [
    `.${BOTTOM_BAR_HOST_CLASS}`,
    '.agy-hs-turn-group',
    '.agy-hs-fallback-toolbar',
    `#${TOP_BTN_ID}`,
    `#${POPOVER_ID}`,
    `#${SUMMARY_BACKDROP_ID}`,
    `#${SUMMARY_MODAL_ID}`,
    `#${TREND_TOOLTIP_ID}`
  ];
  for (let i = 0; i < selectors.length; i++) {
    const nodes = document.querySelectorAll(selectors[i]);
    for (let j = 0; j < nodes.length; j++) {
      applyColorSchemeToRoot(nodes[j], scheme);
    }
  }
  return scheme;
}

/** 监听系统 prefers-color-scheme 变化与宿主根元素主题类/样式切换，实时保持同步 */
function initThemeSyncListener() {
  disposeThemeSyncListener();
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      themeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
      themeMediaHandler = () => {
        if (!appState.isDisposed) syncAllInjectedRootColorSchemes();
      };
      if (typeof themeMediaQuery.addEventListener === 'function') {
        themeMediaQuery.addEventListener('change', themeMediaHandler);
      } else if (typeof themeMediaQuery.addListener === 'function') {
        themeMediaQuery.addListener(themeMediaHandler);
      }
    } catch {
      themeMediaQuery = null;
      themeMediaHandler = null;
    }
  }

  if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
    try {
      const scheduleThemeSync = () => {
        if (appState.isDisposed || appState.isUpdatingDom || themeSyncRaf !== null) return;
        if (typeof requestAnimationFrame === 'function') {
          themeSyncRaf = requestAnimationFrame(() => {
            themeSyncRaf = null;
            if (!appState.isDisposed && !appState.isUpdatingDom) {
              syncAllInjectedRootColorSchemes();
            }
          });
        } else {
          syncAllInjectedRootColorSchemes();
        }
      };
      themeAttrObserver = new MutationObserver(scheduleThemeSync);
      const attrOpts = {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme', 'data-mode']
      };
      if (document.documentElement) themeAttrObserver.observe(document.documentElement, attrOpts);
      if (document.body) themeAttrObserver.observe(document.body, attrOpts);
    } catch {
      themeAttrObserver = null;
    }
  }
}

function disposeThemeSyncListener() {
  if (themeSyncRaf !== null) {
    try {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(themeSyncRaf);
    } catch {}
    themeSyncRaf = null;
  }
  if (themeMediaQuery && themeMediaHandler) {
    try {
      if (typeof themeMediaQuery.removeEventListener === 'function') {
        themeMediaQuery.removeEventListener('change', themeMediaHandler);
      } else if (typeof themeMediaQuery.removeListener === 'function') {
        themeMediaQuery.removeListener(themeMediaHandler);
      }
    } catch {}
  }
  themeMediaQuery = null;
  themeMediaHandler = null;

  if (themeAttrObserver) {
    try {
      themeAttrObserver.disconnect();
    } catch {}
    themeAttrObserver = null;
  }
}

module.exports = {
  parseCssColorLuminance,
  detectHostColorScheme,
  applyColorSchemeToRoot,
  syncAllInjectedRootColorSchemes,
  initThemeSyncListener,
  disposeThemeSyncListener
};
