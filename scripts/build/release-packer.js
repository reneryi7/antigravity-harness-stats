/**
 * Antigravity Harness Stats - 纯净白名单 Release 打包与敏感信息防泄露自检器
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { buildBundle } = require('./bundle-compiler');

const root = path.resolve(__dirname, '..', '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version;
const releaseDir = path.join(root, 'release');
const stageDir = path.join(releaseDir, 'antigravity-harness-stats');

// 0. 编译生成最新单文件浏览器产物 src/harness-stats.js
buildBundle({ silent: false });

if (fs.existsSync(stageDir)) {
  fs.rmSync(stageDir, { recursive: true, force: true });
}
fs.mkdirSync(stageDir, { recursive: true });

// 1. 严格白名单拷贝顶层文件
const topAllowList = [
  'package.json',
  'README.md',
  'LICENSE',
  '.gitignore',
  '.gitattributes',
  '一键安装.bat',
  '一键卸载.bat',
  '一键体检与修复.bat'
];

for (const file of topAllowList) {
  const src = path.join(root, file);
  const dst = path.join(stageDir, file);
  if (fs.existsSync(src)) {
    if (file.endsWith('.bat')) {
      const raw = fs.readFileSync(src, 'utf8').replace(/^\uFEFF/, '').replace(/\r?\n/g, '\r\n');
      fs.writeFileSync(dst, raw, 'ascii');
    } else {
      fs.copyFileSync(src, dst);
    }
  }
}

const FORBIDDEN_FILE_RE = /\.(log|asar|backup|zip|lock|pid)$/i;
const FORBIDDEN_NAME_SET = new Set([
  'junction_target.txt',
  'source_dir.txt',
  'patched_state.txt',
  'guardian_state.txt',
  'patched_fingerprint.txt',
  'verified_cdp.txt',
  'ag_install_dir.txt',
  'live_main_hook.json',
  'daemon_config.json',
  'relaunch_guard.json',
  '.DS_Store',
  'Thumbs.db'
]);

function copyDirWhitelisted(srcDir, destDir) {
  if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
  for (const item of fs.readdirSync(srcDir)) {
    if (FORBIDDEN_NAME_SET.has(item) || FORBIDDEN_FILE_RE.test(item)) {
      continue;
    }
    const srcPath = path.join(srcDir, item);
    const destPath = path.join(destDir, item);
    const stat = fs.statSync(srcPath);
    if (stat.isDirectory()) {
      copyDirWhitelisted(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

for (const sub of ['scripts', 'src']) {
  const srcSub = path.join(root, sub);
  if (fs.existsSync(srcSub)) {
    copyDirWhitelisted(srcSub, path.join(stageDir, sub));
  }
}

// 2. 发布包脱敏与纯净度自动审计断言（通用模式检测任何硬编码的本地用户绝对路径）
const HARDCODED_USER_PATH_RE = /[A-Z]:\\Users\\[A-Za-z0-9_.-]+\\/i;

function auditStageDirectory(dir) {
  for (const item of fs.readdirSync(dir)) {
    const full = path.join(dir, item);
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      auditStageDirectory(full);
    } else if (/\.(js|json|md|bat|css|txt)$/i.test(item)) {
      const content = fs.readFileSync(full, 'utf8');
      if (HARDCODED_USER_PATH_RE.test(content)) {
        throw new Error(`打包安全拦截：检测到硬编码的个人本地路径残留于 ${path.relative(stageDir, full)}`);
      }
    }
  }
}

auditStageDirectory(stageDir);

// 3. 打包为 UTF-8 文件名兼容的 ZIP 归档并清理临时暂存目录
const zipName = `antigravity-harness-stats-v${version}.zip`;
const zipPath = path.join(releaseDir, zipName);
if (fs.existsSync(zipPath)) {
  fs.unlinkSync(zipPath);
}

try {
  execSync(
    `powershell -NoProfile -Command "Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${stageDir.replace(/'/g, "''")}', '${zipPath.replace(/'/g, "''")}', [System.IO.Compression.CompressionLevel]::Optimal, $true, [System.Text.Encoding]::UTF8)"`,
    { stdio: 'inherit' }
  );
} catch {
  execSync(`tar.exe -a -c -f "${zipPath}" -C "${releaseDir}" antigravity-harness-stats`, {
    stdio: 'inherit'
  });
}

// 清理展开的临时 stage 目录，仅保留干净的 zip 包
fs.rmSync(stageDir, { recursive: true, force: true });

const size = fs.statSync(zipPath).size;
console.log(`[Release Pack] 纯净版打包与脱敏审计通过: release/${zipName} (${(size / 1024).toFixed(1)} KB)`);
