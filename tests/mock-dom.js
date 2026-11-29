'use strict';

/**
 * 极简零依赖 DOM / Window / Storage 测试环境模拟，用于验证前端多面板发现与 UI 隔离逻辑
 */

function parseSimpleSelector(part) {
  const s = part.trim();
  if (!s) return null;
  const spec = { tag: null, id: null, classes: [], attrs: [] };
  let rest = s;

  // 提取属性选择器 [k="v"] / [k*="v"] / [k]
  rest = rest.replace(/\[([^\]]+)\]/g, (_, inner) => {
    const m = inner.match(/^([a-zA-Z0-9_-]+)(?:(\*?=)"([^"]*)")?$/);
    if (m) {
      spec.attrs.push({ name: m[1], op: m[2] || null, value: m[3] ?? null });
    }
    return '';
  });

  // 提取 #id
  rest = rest.replace(/#([a-zA-Z0-9_.-]+)/g, (_, idVal) => {
    spec.id = idVal.replace(/\\/g, '');
    return '';
  });

  // 提取 .class
  rest = rest.replace(/\.([a-zA-Z0-9_-]+)/g, (_, cls) => {
    spec.classes.push(cls);
    return '';
  });

  rest = rest.trim();
  if (rest && rest !== '*') {
    spec.tag = rest.toUpperCase();
  }
  return spec;
}

function matchesSimple(el, spec) {
  if (!el || el.nodeType !== 1 || !spec) return false;
  if (spec.tag && el.tagName !== spec.tag) return false;
  if (spec.id && el.id !== spec.id) return false;
  for (const cls of spec.classes) {
    if (!el.classList.contains(cls)) return false;
  }
  for (const attr of spec.attrs) {
    const actual = el.getAttribute(attr.name);
    if (actual === null) return false;
    if (attr.op === '=' && actual !== attr.value) return false;
    if (attr.op === '*=' && !actual.includes(attr.value)) return false;
  }
  return true;
}

function matchesSingleChain(el, selector) {
  const tokens = selector.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const lastSpec = parseSimpleSelector(tokens[tokens.length - 1]);
  if (!matchesSimple(el, lastSpec)) return false;
  if (tokens.length === 1) return true;

  let cur = el.parentElement;
  for (let i = tokens.length - 2; i >= 0; i--) {
    const needSpec = parseSimpleSelector(tokens[i]);
    let matched = false;
    while (cur) {
      if (matchesSimple(cur, needSpec)) {
        matched = true;
        cur = cur.parentElement;
        break;
      }
      cur = cur.parentElement;
    }
    if (!matched) return false;
  }
  return true;
}

function matchesSelectorList(el, selectorList) {
  const parts = String(selectorList || '').split(',');
  for (const part of parts) {
    if (part.trim() && matchesSingleChain(el, part)) return true;
  }
  return false;
}

class MockClassList {
  constructor(el) {
    this._el = el;
    this._set = new Set();
  }
  _syncFromString(str) {
    this._set = new Set(String(str || '').split(/\s+/).filter(Boolean));
  }
  add(...names) {
    names.forEach((n) => n && this._set.add(n));
  }
  remove(...names) {
    names.forEach((n) => this._set.delete(n));
  }
  toggle(name, force) {
    if (force === undefined) {
      if (this._set.has(name)) {
        this._set.delete(name);
        return false;
      }
      this._set.add(name);
      return true;
    }
    if (force) {
      this._set.add(name);
      return true;
    }
    this._set.delete(name);
    return false;
  }
  contains(name) {
    return this._set.has(name);
  }
  toString() {
    return [...this._set].join(' ');
  }
}

function camelToDataAttr(prop) {
  return 'data-' + prop.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
}

class MockElement {
  constructor(tagName = 'div', ownerDoc = null) {
    this.nodeType = 1;
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDoc;
    this.parentElement = null;
    this.children = [];
    this.style = {};
    this._attrs = new Map();
    this._listeners = new Map();
    this._innerHTML = '';
    this._textContent = '';
    this._hsMockVisible = true;
    this.classList = new MockClassList(this);
    this.dataset = new Proxy(
      {},
      {
        get: (_t, prop) => {
          if (typeof prop !== 'string') return undefined;
          const v = this.getAttribute(camelToDataAttr(prop));
          return v === null ? undefined : v;
        },
        set: (_t, prop, value) => {
          this.setAttribute(camelToDataAttr(String(prop)), String(value));
          return true;
        },
        deleteProperty: (_t, prop) => {
          this.removeAttribute(camelToDataAttr(String(prop)));
          return true;
        }
      }
    );
  }

  get id() {
    return this._attrs.get('id') || '';
  }
  set id(v) {
    if (v) this._attrs.set('id', String(v));
    else this._attrs.delete('id');
  }

  get className() {
    return this.classList.toString();
  }
  set className(v) {
    this.classList._syncFromString(v);
  }

  get isConnected() {
    if (!this.ownerDocument) return false;
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument.documentElement || cur === this.ownerDocument.body) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  get firstElementChild() {
    return this.children[0] || null;
  }
  get lastElementChild() {
    return this.children[this.children.length - 1] || null;
  }
  get nextElementSibling() {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentElement.children.length
      ? this.parentElement.children[idx + 1]
      : null;
  }

  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(v) {
    this._innerHTML = String(v ?? '');
    if (this.children.length > 0 && v === '') {
      this.children.forEach((c) => (c.parentElement = null));
      this.children = [];
    }
  }

  get textContent() {
    if (this.children.length === 0) {
      return this._textContent || this._innerHTML.replace(/<[^>]+>/g, '');
    }
    return this._textContent + this.children.map((c) => c.textContent).join(' ');
  }
  set textContent(v) {
    this._textContent = String(v ?? '');
    this._innerHTML = '';
    this.children.forEach((c) => (c.parentElement = null));
    this.children = [];
  }

  setAttribute(name, value) {
    const k = String(name);
    const v = String(value);
    if (k === 'class') this.className = v;
    else this._attrs.set(k, v);
  }
  getAttribute(name) {
    const k = String(name);
    if (k === 'class') return this.className || null;
    return this._attrs.has(k) ? this._attrs.get(k) : null;
  }
  hasAttribute(name) {
    return this.getAttribute(name) !== null;
  }
  removeAttribute(name) {
    this._attrs.delete(String(name));
  }

  appendChild(child) {
    if (!child) return child;
    if (child.parentElement) child.remove();
    child.parentElement = this;
    child.ownerDocument = this.ownerDocument;
    this.children.push(child);
    return child;
  }
  insertBefore(child, refNode) {
    if (!refNode) return this.appendChild(child);
    if (child.parentElement) child.remove();
    child.parentElement = this;
    child.ownerDocument = this.ownerDocument;
    const idx = this.children.indexOf(refNode);
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return child;
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  matches(sel) {
    return matchesSelectorList(this, sel);
  }

  closest(sel) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(sel) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (ch.matches(sel)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }

  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }

  getBoundingClientRect() {
    if (this._mockRect) return this._mockRect;
    if (this.style.display === 'none' || this._hsMockHidden) {
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
    return { left: 10, top: 10, right: 610, bottom: 50, width: 600, height: 40 };
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn);
  }
  dispatchEvent(evt) {
    const set = this._listeners.get(evt.type);
    if (!set) return;
    for (const fn of set) fn(evt);
  }
}

function createMockEnvironment(initialUrl = 'http://localhost:8908/') {
  const storageMap = new Map();
  const localStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(String(k), String(v)),
    removeItem: (k) => storageMap.delete(String(k)),
    clear: () => storageMap.clear()
  };

  let curUrl = new URL(initialUrl);
  const location = {
    get href() {
      return curUrl.href;
    },
    get pathname() {
      return curUrl.pathname;
    },
    get search() {
      return curUrl.search;
    },
    get protocol() {
      return curUrl.protocol;
    },
    setHref(next) {
      curUrl = new URL(next, curUrl.origin);
    }
  };

  const doc = {
    visibilityState: 'visible',
    readyState: 'complete',
    title: 'Antigravity',
    _listeners: new Map(),
    createElement(tag) {
      return new MockElement(tag, doc);
    },
    querySelector(sel) {
      return doc.documentElement.querySelector(sel);
    },
    querySelectorAll(sel) {
      return doc.documentElement.querySelectorAll(sel);
    },
    getElementById(id) {
      const walk = (n) => {
        for (const ch of n.children) {
          if (ch.id === id) return ch;
          const sub = walk(ch);
          if (sub) return sub;
        }
        return null;
      };
      return walk(doc.documentElement);
    },
    addEventListener(type, fn) {
      if (!doc._listeners.has(type)) doc._listeners.set(type, new Set());
      doc._listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      doc._listeners.get(type)?.delete(fn);
    }
  };
  doc.documentElement = new MockElement('html', doc);
  doc.head = new MockElement('head', doc);
  doc.body = new MockElement('body', doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const winListeners = new Map();
  const history = {
    pushState(_state, _title, url) {
      if (url) location.setHref(url);
    },
    replaceState(_state, _title, url) {
      if (url) location.setHref(url);
    }
  };

  const win = {
    document: doc,
    location,
    history,
    localStorage,
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(evt) {
      const set = winListeners.get(evt.type);
      if (!set) return;
      for (const fn of set) fn(evt);
    }
  };
  win.parent = win;

  globalThis.window = win;
  globalThis.document = doc;
  globalThis.location = location;
  globalThis.localStorage = localStorage;
  globalThis.getComputedStyle = (el) => ({
    display: el?.style?.display || 'block',
    visibility: el?.style?.visibility || 'visible',
    opacity: '1',
    pointerEvents: 'auto',
    paddingBottom: '16px'
  });
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

  return { window: win, document: doc, location, localStorage, history };
}

function attachFiber(el, memoizedProps, returnFiber = null, stateNode = el) {
  const fiber = {
    type: typeof stateNode === 'object' && stateNode?.nodeType === 1 ? stateNode.tagName.toLowerCase() : function Comp() {},
    stateNode,
    memoizedProps: memoizedProps || {},
    memoizedState: null,
    return: returnFiber
  };
  if (el) el.__reactFiber$mock = fiber;
  return fiber;
}

module.exports = {
  MockElement,
  createMockEnvironment,
  attachFiber
};
