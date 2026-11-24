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
const CSS_ORDER = [
  'base.css',
  'popover.css',
  'top-button.css',
  'summary-modal.css',
  'summary-charts.css',
  'settings-panel.css'
];
const OUTPUT_FILE = path.join(WORKSPACE_ROOT, 'src', 'harness-stats.js');
const PKG_FILE = path.join(WORKSPACE_ROOT, 'package.json');

function toModuleId(absPath) {
  return path.relative(FRONTEND_DIR, absPath).replace(/\\/g, '/');
}

/** 轻量 JS 词法提取：忽略注释与字符串，准确收集静态 require('...') 目标 */
function extractStaticRequires(code, filePath) {
  const requires = [];
  let i = 0;
  const n = code.length;
  let state = 'code';
  const templateBraceDepths = [];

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
      if (ch === quote) state = 'code';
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
        i++;
        continue;
      }
      if (ch === '$' && next === '{') {
        templateBraceDepths.push(1);
        state = 'code';
        i += 2;
        continue;
      }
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

    if (ch === 'r' && code.startsWith('require', i)) {
      const prev = i > 0 ? code[i - 1] : '';
      const afterIdx = i + 7;
      if (!/[A-Za-z0-9_$.]/.test(prev)) {
        let j = afterIdx;
        while (j < n && /\s/.test(code[j])) j++;
        if (code[j] === '(') {
          j++;
          while (j < n && /\s/.test(code[j])) j++;
          const q = code[j];
          if (q === "'" || q === '"') {
            let k = j + 1;
            let spec = '';
            while (k < n && code[k] !== q) {
              if (code[k] === '\\') {
                k += 2;
                continue;
              }
              spec += code[k++];
            }
            if (code[k] === q) {
              let m = k + 1;
              while (m < n && /\s/.test(code[m])) m++;
              if (code[m] === ')') {
                requires.push(spec);
                i = m + 1;
                continue;
              }
            }
          } else {
            throw new Error(`检测到不支持的动态 require(...) 调用: ${toModuleId(filePath)} (offset ${i})`);
          }
        }
      }
    }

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

function compileStylesModule() {
  const stylesDir = path.join(FRONTEND_DIR, 'styles');
  const cssChunks = CSS_ORDER.map((name) => {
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

function buildBundle({ silent = false, dryRun = false } = {}) {
  const pkg = JSON.parse(fs.readFileSync(PKG_FILE, 'utf8'));
  const version = pkg.version;

  const startMs = Date.now();
  const modules = collectDependencyGraph(ENTRY_FILE);
  const bundleCode = generateBundleText(version, modules);

  // 语法预校验（编译 IIFE 为 vm.Script，零执行副作用）
  new vm.Script(bundleCode, { filename: OUTPUT_FILE });

  if (!dryRun) {
    fs.writeFileSync(OUTPUT_FILE, bundleCode, 'utf8');
  }
  const elapsedMs = Date.now() - startMs;
  const sizeKb = (Buffer.byteLength(bundleCode, 'utf8') / 1024).toFixed(1);

  if (!silent) {
    console.log(
      `[build-bundle] 已编译 ${modules.size} 个模块 -> ${path.relative(WORKSPACE_ROOT, OUTPUT_FILE)} (v${version}, ${sizeKb} KB, ${elapsedMs}ms)`
    );
  }

  return {
    outputPath: OUTPUT_FILE,
    moduleCount: modules.size,
    bytes: Buffer.byteLength(bundleCode, 'utf8'),
    version
  };
}

if (require.main === module) {
  try {
    buildBundle({ silent: false, dryRun: process.argv.includes('--dry-run') });
  } catch (err) {
    console.error('[build-bundle] 构建失败:', err);
    process.exit(1);
  }
}

module.exports = {
  buildBundle,
  collectDependencyGraph,
  extractStaticRequires
};
