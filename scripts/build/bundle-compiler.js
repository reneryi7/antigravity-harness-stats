/**
 * Antigravity Harness Stats 前端零依赖模块编译器
 * 将 src/frontend/** (CommonJS 模块) 与 src/frontend/styles/*.css
 * 拓扑分析、循环依赖检测并注入 package.json 唯一版本号，编译为单文件 IIFE：src/harness-stats.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');
const FRONTEND_DIR = path.join(WORKSPACE_ROOT, 'src', 'frontend');
const ENTRY_FILE = path.join(FRONTEND_DIR, 'bootstrap.js');
const STYLES_BUNDLE_REL = 'styles/bundle.js';
const CSS_ORDER = require(path.join(FRONTEND_DIR, 'styles', 'css-order'));
const OUTPUT_FILE = path.join(WORKSPACE_ROOT, 'src', 'harness-stats.js');
const PKG_FILE = path.join(WORKSPACE_ROOT, 'package.json');

function toModuleId(absPath) {
  return path.relative(FRONTEND_DIR, absPath).replace(/\\/g, '/');
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'else',
  'do'
]);

const CONDITION_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

function isIdentStart(ch) {
  return (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    ch === '_' ||
    ch === '$'
  );
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

/** 解码 JS 单引号/双引号字符串字面量（完整处理转义字符与换行续行） */
function decodeJsStringLiteral(code, openQuoteIdx) {
  const q = code[openQuoteIdx];
  if (q !== "'" && q !== '"') return null;
  const n = code.length;
  let k = openQuoteIdx + 1;
  let out = '';

  while (k < n) {
    const c = code[k];
    if (c === q) {
      return { value: out, endIdx: k };
    }
    if (c === '\n' || c === '\r') {
      return null;
    }
    if (c === '\\') {
      k++;
      if (k >= n) return null;
      const esc = code[k];
      if (esc === '\r') {
        k += code[k + 1] === '\n' ? 2 : 1;
        continue;
      }
      if (esc === '\n') {
        k++;
        continue;
      }
      if (esc === 'n') {
        out += '\n';
        k++;
      } else if (esc === 'r') {
        out += '\r';
        k++;
      } else if (esc === 't') {
        out += '\t';
        k++;
      } else if (esc === 'b') {
        out += '\b';
        k++;
      } else if (esc === 'f') {
        out += '\f';
        k++;
      } else if (esc === 'v') {
        out += '\v';
        k++;
      } else if (esc === '0' && !(code[k + 1] >= '0' && code[k + 1] <= '9')) {
        out += '\0';
        k++;
      } else if (esc === 'x') {
        const hex = code.slice(k + 1, k + 3);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
        out += String.fromCharCode(parseInt(hex, 16));
        k += 3;
      } else if (esc === 'u') {
        if (code[k + 1] === '{') {
          const closeBrace = code.indexOf('}', k + 2);
          if (closeBrace === -1) return null;
          const hex = code.slice(k + 2, closeBrace);
          if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
          const cp = parseInt(hex, 16);
          if (cp > 0x10ffff) return null;
          out += String.fromCodePoint(cp);
          k = closeBrace + 1;
        } else {
          const hex = code.slice(k + 1, k + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
          out += String.fromCharCode(parseInt(hex, 16));
          k += 5;
        }
      } else {
        out += esc;
        k++;
      }
      continue;
    }
    out += c;
    k++;
  }
  return null;
}

/** 跳过空白与单行/块注释，返回下一个有效代码字符下标 */
function skipWhitespaceAndComments(code, idx) {
  const n = code.length;
  let i = idx;
  while (i < n) {
    const ch = code[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      i += 2;
      while (i < n && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      i += 2;
      while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i = i < n ? i + 2 : n;
      continue;
    }
    break;
  }
  return i;
}

/** 查找与 code[openParenIdx] === '(' 匹配的闭合 ')'（完整跳过内部注释、字符串、嵌套模板表达式与正则字面量） */
function findMatchingParen(code, openParenIdx) {
  const n = code.length;
  let i = openParenIdx + 1;
  let depth = 1;
  let state = 'code';
  let inRegexCharClass = false;
  let canStartRegex = true;
  let prevTokenKind = 'punct';
  let prevWord = '';
  const templateBraceDepths = [];
  const innerParenIsCond = [];

  while (i < n) {
    const ch = code[i];
    const next = i + 1 < n ? code[i + 1] : '';

    if (state === 'line_comment') {
      if (ch === '\n') state = 'code';
      i++;
      continue;
    }
    if (state === 'block_comment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (state === 'squote' || state === 'dquote') {
      const q = state === 'squote' ? "'" : '"';
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === q) {
        state = 'code';
        canStartRegex = false;
        prevTokenKind = 'value';
        prevWord = '';
      }
      i++;
      continue;
    }
    if (state === 'template') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        state = 'code';
        canStartRegex = false;
        prevTokenKind = 'value';
        prevWord = '';
        i++;
        continue;
      }
      if (ch === '$' && next === '{') {
        templateBraceDepths.push(1);
        state = 'code';
        canStartRegex = true;
        prevTokenKind = 'punct';
        prevWord = '';
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (state === 'regex') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '\n' || ch === '\r') {
        state = 'code';
        inRegexCharClass = false;
        canStartRegex = true;
        i++;
        continue;
      }
      if (ch === '[' && !inRegexCharClass) {
        inRegexCharClass = true;
        i++;
        continue;
      }
      if (ch === ']' && inRegexCharClass) {
        inRegexCharClass = false;
        i++;
        continue;
      }
      if (ch === '/' && !inRegexCharClass) {
        i++;
        while (i < n && /[A-Za-z]/.test(code[i])) i++;
        state = 'code';
        canStartRegex = false;
        prevTokenKind = 'value';
        prevWord = '';
        continue;
      }
      i++;
      continue;
    }

    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      state = 'line_comment';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      state = 'block_comment';
      i += 2;
      continue;
    }
    if (ch === '/') {
      if (canStartRegex) {
        state = 'regex';
        inRegexCharClass = false;
        i++;
        continue;
      }
      canStartRegex = true;
      prevTokenKind = 'punct';
      prevWord = '';
      i += next === '=' ? 2 : 1;
      continue;
    }
    if (ch === "'") {
      state = 'squote';
      i++;
      continue;
    }
    if (ch === '"') {
      state = 'dquote';
      i++;
      continue;
    }
    if (ch === '`') {
      state = 'template';
      i++;
      continue;
    }
    if (templateBraceDepths.length > 0) {
      if (ch === '{') {
        templateBraceDepths[templateBraceDepths.length - 1]++;
      } else if (ch === '}') {
        templateBraceDepths[templateBraceDepths.length - 1]--;
        if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          templateBraceDepths.pop();
          state = 'template';
          i++;
          continue;
        }
      }
    }
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < n && isIdentPart(code[end])) end++;
      const word = code.slice(i, end);
      const isPropName = prevTokenKind === 'dot';
      i = end;
      if (isPropName) {
        canStartRegex = false;
        prevTokenKind = 'ident';
        prevWord = '';
      } else {
        canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word);
        prevTokenKind =
          REGEX_PRECEDING_KEYWORDS.has(word) || CONDITION_PAREN_KEYWORDS.has(word)
            ? 'keyword'
            : 'ident';
        prevWord = word;
      }
      continue;
    }
    if ((ch >= '0' && ch <= '9') || (ch === '.' && next >= '0' && next <= '9')) {
      let end = i + 1;
      while (end < n && /[0-9a-fA-FxXoObBn._eE]/.test(code[end])) {
        if ((code[end] === 'e' || code[end] === 'E') && (code[end + 1] === '+' || code[end + 1] === '-')) {
          end += 2;
          continue;
        }
        end++;
      }
      i = end;
      canStartRegex = false;
      prevTokenKind = 'value';
      prevWord = '';
      continue;
    }
    if (ch === '.' && code[i + 1] === '.' && code[i + 2] === '.') {
      canStartRegex = true;
      prevTokenKind = 'punct';
      prevWord = '';
      i += 3;
      continue;
    }
    if (ch === '.') {
      canStartRegex = false;
      prevTokenKind = 'dot';
      prevWord = '';
      i++;
      continue;
    }
    if (ch === '(') {
      depth++;
      innerParenIsCond.push(prevTokenKind === 'keyword' && CONDITION_PAREN_KEYWORDS.has(prevWord));
      canStartRegex = true;
      prevTokenKind = 'punct';
      prevWord = '';
      i++;
      continue;
    }
    if (ch === ')') {
      depth--;
      if (depth === 0) return i;
      const wasCond = innerParenIsCond.length > 0 ? innerParenIsCond.pop() : false;
      canStartRegex = wasCond;
      prevTokenKind = 'value';
      prevWord = '';
      i++;
      continue;
    }
    if (ch === ']') {
      canStartRegex = false;
      prevTokenKind = 'value';
      prevWord = '';
      i++;
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      canStartRegex = false;
      prevTokenKind = 'punct';
      prevWord = '';
      i += 2;
      continue;
    }
    canStartRegex = true;
    prevTokenKind = 'punct';
    prevWord = '';
    i++;
  }
  return -1;
}

/**
 * 完整 JS 词法状态机提取静态 require('...')：
 * - 完整处理注释、单/双引号字符串与转义字符、模板字面量、正则字面量（含字符类 [...]）
 * - 准确区分属性访问 (obj.require)、函数/类/对象方法定义 ({ require(a) {} } / async require() {}) 与真实 require() 调用
 */
function extractStaticRequires(code, filePath) {
  const requires = [];
  let i = 0;
  const n = code.length;
  let state = 'code';
  let inRegexCharClass = false;
  let canStartRegex = true;
  let prevTokenKind = 'punct'; // 'punct' | 'dot' | 'keyword' | 'ident' | 'value'
  let prevWord = '';
  const templateBraceDepths = [];
  const parenStack = []; // boolean: 是否为 if/while/for/with 条件括号

  while (i < n) {
    const ch = code[i];
    const next = i + 1 < n ? code[i + 1] : '';

    if (state === 'line_comment') {
      if (ch === '\n') state = 'code';
      i++;
      continue;
    }
    if (state === 'block_comment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (state === 'squote' || state === 'dquote') {
      const quote = state === 'squote' ? "'" : '"';
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) {
        state = 'code';
        canStartRegex = false;
        prevTokenKind = 'value';
        prevWord = '';
      }
      i++;
      continue;
    }
    if (state === 'template') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        state = 'code';
        canStartRegex = false;
        prevTokenKind = 'value';
        prevWord = '';
        i++;
        continue;
      }
      if (ch === '$' && next === '{') {
        templateBraceDepths.push(1);
        state = 'code';
        canStartRegex = true;
        prevTokenKind = 'punct';
        prevWord = '';
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (state === 'regex') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '\n' || ch === '\r') {
        state = 'code';
        inRegexCharClass = false;
        canStartRegex = true;
        i++;
        continue;
      }
      if (ch === '[' && !inRegexCharClass) {
        inRegexCharClass = true;
        i++;
        continue;
      }
      if (ch === ']' && inRegexCharClass) {
        inRegexCharClass = false;
        i++;
        continue;
      }
      if (ch === '/' && !inRegexCharClass) {
        i++;
        while (i < n && /[A-Za-z]/.test(code[i])) i++;
        state = 'code';
        canStartRegex = false;
        prevTokenKind = 'value';
        prevWord = '';
        continue;
      }
      i++;
      continue;
    }

    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      state = 'line_comment';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      state = 'block_comment';
      i += 2;
      continue;
    }
    if (ch === '/') {
      if (canStartRegex) {
        state = 'regex';
        inRegexCharClass = false;
        i++;
        continue;
      }
      canStartRegex = true;
      prevTokenKind = 'punct';
      prevWord = '';
      i += next === '=' ? 2 : 1;
      continue;
    }
    if (ch === "'") {
      state = 'squote';
      i++;
      continue;
    }
    if (ch === '"') {
      state = 'dquote';
      i++;
      continue;
    }
    if (ch === '`') {
      state = 'template';
      i++;
      continue;
    }

    if (templateBraceDepths.length > 0) {
      if (ch === '{') {
        templateBraceDepths[templateBraceDepths.length - 1]++;
      } else if (ch === '}') {
        templateBraceDepths[templateBraceDepths.length - 1]--;
        if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          templateBraceDepths.pop();
          state = 'template';
          i++;
          continue;
        }
      }
    }

    // 数字字面量
    if ((ch >= '0' && ch <= '9') || (ch === '.' && next >= '0' && next <= '9')) {
      let end = i + 1;
      while (end < n && /[0-9a-fA-FxXoObBn._eE]/.test(code[end])) {
        if ((code[end] === 'e' || code[end] === 'E') && (code[end + 1] === '+' || code[end + 1] === '-')) {
          end += 2;
          continue;
        }
        end++;
      }
      i = end;
      canStartRegex = false;
      prevTokenKind = 'value';
      prevWord = '';
      continue;
    }

    // 标识符 / 关键字 / require(...)
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < n && isIdentPart(code[end])) end++;
      const word = code.slice(i, end);
      const isPropName = prevTokenKind === 'dot';

      if (word === 'require' && !isPropName) {
        const openParenIdx = skipWhitespaceAndComments(code, end);
        if (code[openParenIdx] === '(') {
          const closeParenIdx = findMatchingParen(code, openParenIdx);
          const afterParenIdx =
            closeParenIdx !== -1 ? skipWhitespaceAndComments(code, closeParenIdx + 1) : -1;

          // 函数/类/对象/生成器方法定义如 function require(z) {} / { require(a = /)/) {} } / async require(b) {}：
          // 闭合括号后紧跟 '{' 时必为定义而非 require() 调用，跳过名称并继续扫描参数默认值与方法体内部！
          if (afterParenIdx !== -1 && code[afterParenIdx] === '{') {
            i = end;
            canStartRegex = false;
            prevTokenKind = 'ident';
            prevWord = word;
            continue;
          }

          const argStartIdx = skipWhitespaceAndComments(code, openParenIdx + 1);
          const q = code[argStartIdx];

          if (q === "'" || q === '"') {
            const decoded = decodeJsStringLiteral(code, argStartIdx);
            if (decoded && closeParenIdx !== -1) {
              const afterStrIdx = skipWhitespaceAndComments(code, decoded.endIdx + 1);
              if (afterStrIdx === closeParenIdx) {
                requires.push(decoded.value);
                i = closeParenIdx + 1;
                canStartRegex = false;
                prevTokenKind = 'value';
                prevWord = '';
                continue;
              }
            }
          }

          throw new Error(`检测到不支持的动态 require(...) 调用: ${toModuleId(filePath)} (offset ${i})`);
        }
      }

      i = end;
      if (isPropName) {
        canStartRegex = false;
        prevTokenKind = 'ident';
        prevWord = '';
      } else {
        canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word);
        prevTokenKind =
          REGEX_PRECEDING_KEYWORDS.has(word) || CONDITION_PAREN_KEYWORDS.has(word)
            ? 'keyword'
            : 'ident';
        prevWord = word;
      }
      continue;
    }

    // 标点与运算符
    if (ch === '.' && code[i + 1] === '.' && code[i + 2] === '.') {
      canStartRegex = true;
      prevTokenKind = 'punct';
      prevWord = '';
      i += 3;
      continue;
    }
    if (ch === '.') {
      canStartRegex = false;
      prevTokenKind = 'dot';
      prevWord = '';
      i++;
      continue;
    }
    if (ch === '(') {
      parenStack.push(prevTokenKind === 'keyword' && CONDITION_PAREN_KEYWORDS.has(prevWord));
      canStartRegex = true;
      prevTokenKind = 'punct';
      prevWord = '';
      i++;
      continue;
    }
    if (ch === ')') {
      const wasCondition = parenStack.length > 0 ? parenStack.pop() : false;
      canStartRegex = wasCondition;
      prevTokenKind = 'value';
      prevWord = '';
      i++;
      continue;
    }
    if (ch === ']') {
      canStartRegex = false;
      prevTokenKind = 'value';
      prevWord = '';
      i++;
      continue;
    }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      canStartRegex = false;
      prevTokenKind = 'punct';
      prevWord = '';
      i += 2;
      continue;
    }

    canStartRegex = true;
    prevTokenKind = 'punct';
    prevWord = '';
    i++;
  }

  return requires;
}

function resolveModulePath(fromAbsFile, spec) {
  if (!spec.startsWith('./') && !spec.startsWith('../')) {
    throw new Error(`前端浏览器模块禁止依赖非相对路径 "${spec}" (来源: ${toModuleId(fromAbsFile)})`);
  }
  const baseAbs = path.resolve(path.dirname(fromAbsFile), spec);
  const candidates = [baseAbs, `${baseAbs}.js`, path.join(baseAbs, 'index.js')];
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      const normFront = path.resolve(FRONTEND_DIR) + path.sep;
      const normCand = path.resolve(cand);
      if (!normCand.startsWith(normFront)) {
        throw new Error(`模块引用越界 src/frontend: ${spec} (来源: ${toModuleId(fromAbsFile)})`);
      }
      return normCand;
    }
  }
  throw new Error(`无法解析模块 "${spec}" (来源: ${toModuleId(fromAbsFile)})`);
}

function compileStylesModule(stylesDir = path.join(FRONTEND_DIR, 'styles'), cssOrder = CSS_ORDER) {
  const diskCssFiles = fs
    .readdirSync(stylesDir)
    .filter((name) => name.toLowerCase().endsWith('.css'))
    .sort();
  const orderSet = new Set(cssOrder);
  const omittedCssFiles = diskCssFiles.filter((name) => !orderSet.has(name));
  if (omittedCssFiles.length > 0) {
    throw new Error(
      `检测到未纳入 CSS_ORDER 打包清单的样式文件: ${omittedCssFiles.join(', ')} (${stylesDir})`
    );
  }

  const cssChunks = cssOrder.map((name) => {
    const filePath = path.join(stylesDir, name);
    if (!fs.existsSync(filePath)) {
      throw new Error(`样式文件缺失: ${filePath}`);
    }
    const content = fs.readFileSync(filePath, 'utf8').trim();
    if (!content) {
      throw new Error(`样式文件为空: ${filePath}`);
    }
    return `/* --- ${name} --- */\n${content}`;
  });
  const combinedCss = cssChunks.join('\n\n');
  return `'use strict';\nmodule.exports = ${JSON.stringify(combinedCss)};\n`;
}

function collectDependencyGraph(entryAbsFile) {
  const modules = new Map();
  const visitState = new Map();
  const stack = [];

  function dfs(absFile) {
    const st = visitState.get(absFile) || 0;
    if (st === 1) {
      const cycleStart = stack.indexOf(absFile);
      const cycleIds = stack.slice(cycleStart).concat(absFile).map(toModuleId);
      throw new Error(`检测到前端模块循环依赖: ${cycleIds.join(' -> ')}`);
    }
    if (st === 2) return;

    visitState.set(absFile, 1);
    stack.push(absFile);

    const modId = toModuleId(absFile);
    let source;
    if (modId === STYLES_BUNDLE_REL) {
      source = compileStylesModule();
    } else {
      source = fs.readFileSync(absFile, 'utf8');
      const deps = extractStaticRequires(source, absFile);
      for (const spec of deps) {
        const depAbs = resolveModulePath(absFile, spec);
        dfs(depAbs);
      }
    }

    modules.set(modId, source);
    stack.pop();
    visitState.set(absFile, 2);
  }

  dfs(path.resolve(entryAbsFile));
  return modules;
}

function generateBundleText(version, modules) {
  const entryId = toModuleId(ENTRY_FILE);
  const headerBanner = `/**
 * Antigravity Harness Stats Extension v${version}
 * [AUTO-GENERATED BY scripts/build/bundle-compiler.js - DO NOT EDIT DIRECTLY]
 * 模块化源码目录: src/frontend/{core,services,engines,styles,ui,bootstrap.js}
 *
 * DeepSeek Harness 风格四联状态胶囊栏（含实时 Gemini 5h 额度）、每轮用量监控、24h 秒开汇总看板与可视化设置扩展
 * 数据源：100% 官方 LanguageServerService Connect/gRPC 接口
 */`;

  const moduleEntries = [];
  for (const [modId, code] of modules.entries()) {
    const trimmed = code.replace(/\r\n/g, '\n');
    const body = trimmed.endsWith('\n') ? trimmed : `${trimmed}\n`;
    moduleEntries.push(
      `    ${JSON.stringify(modId)}: function (require, module, exports) {\n${body}    }`
    );
  }

  return `${headerBanner}

(() => {
  'use strict';

  const __AGY_HS_BUILD_VERSION__ = ${JSON.stringify(version)};
  const EXT_VERSION = __AGY_HS_BUILD_VERSION__;

  // 仅在 Antigravity 主界面窗口运行
  if (window.parent !== window || !location.protocol.startsWith('http')) {
    return;
  }

  // 多通道幂等保护
  if (
    window.__AGY_HARNESS_STATS__ &&
    window.__AGY_HARNESS_STATS__.version === EXT_VERSION &&
    !window.__AGY_HARNESS_STATS_FORCE_RELOAD__ &&
    typeof window.__AGY_HARNESS_STATS_CLEANUP__ === 'function'
  ) {
    try {
      window.__AGY_HARNESS_STATS__.refresh(false);
    } catch {}
    return;
  }
  if (window.__AGY_HARNESS_STATS_FORCE_RELOAD__) {
    try {
      delete window.__AGY_HARNESS_STATS_FORCE_RELOAD__;
    } catch {
      window.__AGY_HARNESS_STATS_FORCE_RELOAD__ = false;
    }
  }

  // 热更新前无损清理旧实例，释放事件与定时器并还原原生 fetch
  if (typeof window.__AGY_HARNESS_STATS_CLEANUP__ === 'function') {
    try {
      window.__AGY_HARNESS_STATS_CLEANUP__();
    } catch (e) {
      console.warn('[HarnessStats] Cleanup previous instance error:', e);
    }
  }

  const __modules = {
${moduleEntries.join(',\n')}
  };

  const __cache = Object.create(null);

  function __resolveModuleId(fromId, request) {
    const baseParts = fromId ? fromId.split('/').slice(0, -1) : [];
    const reqParts = String(request).split('/');
    for (let i = 0; i < reqParts.length; i++) {
      const seg = reqParts[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (baseParts.length > 0) baseParts.pop();
      } else {
        baseParts.push(seg);
      }
    }
    const joined = baseParts.join('/');
    if (Object.prototype.hasOwnProperty.call(__modules, joined)) return joined;
    if (Object.prototype.hasOwnProperty.call(__modules, joined + '.js')) return joined + '.js';
    if (Object.prototype.hasOwnProperty.call(__modules, joined + '/index.js')) return joined + '/index.js';
    throw new Error('[HarnessStats] Module not found: ' + request + ' (from ' + fromId + ')');
  }

  function __require(fromId, request) {
    const resolvedId = __resolveModuleId(fromId, request);
    if (Object.prototype.hasOwnProperty.call(__cache, resolvedId)) {
      return __cache[resolvedId].exports;
    }
    const mod = { id: resolvedId, exports: {} };
    __cache[resolvedId] = mod;
    const localRequire = (spec) => __require(resolvedId, spec);
    __modules[resolvedId](localRequire, mod, mod.exports);
    return mod.exports;
  }

  const entryExports = __require('', ${JSON.stringify('./' + entryId)});
  if (entryExports && typeof entryExports.bootstrap === 'function') {
    entryExports.bootstrap();
  }
})();
`;
}

function buildBundle({ silent = false, dryRun = false, check = false } = {}) {
  const pkg = JSON.parse(fs.readFileSync(PKG_FILE, 'utf8'));
  const version = pkg.version;

  const startMs = Date.now();
  const modules = collectDependencyGraph(ENTRY_FILE);
  const bundleCode = generateBundleText(version, modules);
  const expectedBuf = Buffer.from(bundleCode, 'utf8');

  // 语法预校验（编译 IIFE 为 vm.Script，零执行副作用）
  new vm.Script(bundleCode, { filename: OUTPUT_FILE });

  if (check) {
    if (!fs.existsSync(OUTPUT_FILE)) {
      throw new Error(
        `产物一致性校验失败: 缺少 ${path.relative(WORKSPACE_ROOT, OUTPUT_FILE)}，请先运行 npm run build`
      );
    }
    const actualBuf = fs.readFileSync(OUTPUT_FILE);
    if (!actualBuf.equals(expectedBuf)) {
      throw new Error(
        `产物一致性校验失败: ${path.relative(WORKSPACE_ROOT, OUTPUT_FILE)} 与 src/frontend 源码不一致 (expected=${expectedBuf.length}B, actual=${actualBuf.length}B)，请运行 npm run build 重新编译`
      );
    }
    const elapsedMs = Date.now() - startMs;
    if (!silent) {
      console.log(
        `[build-bundle] 产物一致性校验通过 (${modules.size} 模块, v${version}, ${(expectedBuf.length / 1024).toFixed(1)} KB, ${elapsedMs}ms)`
      );
    }
    return {
      outputPath: OUTPUT_FILE,
      moduleCount: modules.size,
      bytes: expectedBuf.length,
      version,
      matched: true
    };
  }

  if (!dryRun) {
    fs.writeFileSync(OUTPUT_FILE, expectedBuf);
  }
  const elapsedMs = Date.now() - startMs;
  const sizeKb = (expectedBuf.length / 1024).toFixed(1);

  if (!silent) {
    console.log(
      `[build-bundle] 已编译 ${modules.size} 个模块 -> ${path.relative(WORKSPACE_ROOT, OUTPUT_FILE)} (v${version}, ${sizeKb} KB, ${elapsedMs}ms)`
    );
  }

  return {
    outputPath: OUTPUT_FILE,
    moduleCount: modules.size,
    bytes: expectedBuf.length,
    version
  };
}

if (require.main === module) {
  try {
    buildBundle({
      silent: false,
      dryRun: process.argv.includes('--dry-run'),
      check: process.argv.includes('--check')
    });
  } catch (err) {
    console.error('[build-bundle] 构建失败:', err.message || err);
    process.exit(1);
  }
}

module.exports = {
  CSS_ORDER,
  buildBundle,
  compileStylesModule,
  collectDependencyGraph,
  decodeJsStringLiteral,
  extractStaticRequires
};
