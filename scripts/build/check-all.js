/**
 * Antigravity Harness Stats - 统一工程质量检查入口 (`npm run check`)
 *   1. 前端产物字节级一致性校验 (bundle-compiler --check)
 *   2. 全仓库 JS 语法静态校验 (node --check)
 *   3. 全量单元测试与回归测试 (node --test tests/*.test.js)
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { buildBundle } = require('./bundle-compiler');

const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');

function collectJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'release') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(full, out);
    } else if (entry.isFile() && /\.(?:c|m)?js$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function runCheck() {
  const startMs = Date.now();

  // 1. 产物字节级一致性校验
  console.log('[check] 1/3 校验前端单文件产物字节一致性 (src/harness-stats.js)...');
  buildBundle({ silent: false, check: true });

  // 2. 全仓库 JS 语法校验
  console.log('[check] 2/3 执行全仓库 JS 语法检查 (node --check)...');
  const jsFiles = [
    ...collectJsFiles(path.join(WORKSPACE_ROOT, 'scripts')),
    ...collectJsFiles(path.join(WORKSPACE_ROOT, 'src')),
    ...collectJsFiles(path.join(WORKSPACE_ROOT, 'tests'))
  ].sort();

  const syntaxErrors = [];
  for (const file of jsFiles) {
    const res = spawnSync(process.execPath, ['--check', file], {
      encoding: 'utf8',
      windowsHide: true
    });
    if (res.status !== 0) {
      syntaxErrors.push({
        file: path.relative(WORKSPACE_ROOT, file),
        stderr: (res.stderr || res.stdout || '').trim()
      });
    }
  }
  if (syntaxErrors.length > 0) {
    for (const item of syntaxErrors) {
      console.error(`[check] 语法错误: ${item.file}\n${item.stderr}`);
    }
    throw new Error(`全仓 JS 语法检查失败 (${syntaxErrors.length} 个文件存在语法错误)`);
  }
  console.log(`[check] 全仓 JS 语法检查通过 (${jsFiles.length} 个文件)`);

  // 3. 全量测试套件（跨平台显式展开测试文件列表，兼容 Windows cmd/PowerShell 与 Linux/macOS）
  console.log('[check] 3/3 运行全量测试套件 (node --test)...');
  const testsDir = path.join(WORKSPACE_ROOT, 'tests');
  const testFiles = fs
    .readdirSync(testsDir)
    .filter((name) => name.endsWith('.test.js'))
    .sort()
    .map((name) => path.join(testsDir, name));

  const testRes = spawnSync(process.execPath, ['--test', ...testFiles], {
    cwd: WORKSPACE_ROOT,
    stdio: 'inherit'
  });
  if (testRes.status !== 0) {
    throw new Error(`测试套件运行失败 (exit=${testRes.status ?? 'signal'})`);
  }

  console.log(`[check] 全部工程防线检查通过 (${Date.now() - startMs}ms)`);
}

if (require.main === module) {
  try {
    runCheck();
  } catch (err) {
    console.error('[check] 失败:', err.message || err);
    process.exit(1);
  }
}

module.exports = {
  collectJsFiles,
  runCheck
};
