/**
 * Antigravity Harness Stats - 纯净白名单 Release 打包与敏感信息防泄露自检器
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { buildBundle } = require('./bundle-compiler');

const root = path.resolve(__dirname, '..', '..');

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

/**
 * 通用本地个人绝对路径检测正则：
 * - Windows: C:\Users\<用户名>\、C:/Users/<用户名>/ 及无尾斜杠字符串字面量（支持空格、中文及 Unicode 用户名）
 * - macOS:   /Users/<用户名>/ 及引号内/file://(localhost)/ 形式（支持空格与中文用户名）
 * - Linux:   /home/<用户名>/ 及引号内/file://(localhost)/ 形式（支持空格与中文用户名）
 * 自动排除 <placeholder> / %USERNAME% / $USER、普通 https://example.com/home/... URL 与无引号自然语言行内斜杠误报
 */
const HARDCODED_USER_PATH_RE =
  /(?:[A-Z]:[\\/]+Users[\\/]+[^\s.\\/\r\n"'`:*?<>|[\]{}()$%,;，。；：、（）【】][^\\/\r\n"'`:*?<>|[\]{}()$%,;，。；：、（）【】]{0,47}?(?=[\\/]|["'`\r\n]|$)|file:\/\/(?:localhost)?\/(?:Users|home)\/[^\s.\\/\r\n"'`:*?<>|[\]{}()$%,;，。；：、（）【】][^\\/\r\n"'`:*?<>|[\]{}()$%,;，。；：、（）【】]{0,47}?(?=\/|["'`\r\n]|$)|(["'`])\/(?:Users|home)\/[^\s.\\/\r\n"'`:*?<>|[\]{}()$%,;，。；：、（）【】][^\\/\r\n"'`:*?<>|[\]{}()$%,;，。；：、（）【】]{0,47}?(?:\/|\1)|(?:^|[\s(=:,[<])\/(?:Users|home)\/[^\s.\\/\r\n"'`:*?<>|[\]{}()$%,;，。；：、（）【】]{1,48}\/)/iu;

function hasHardcodedUserPath(content) {
  if (typeof content !== 'string' || !content) return false;
  return HARDCODED_USER_PATH_RE.test(content);
}

function findHardcodedUserPaths(content) {
  if (typeof content !== 'string' || !content) return [];
  const globalRe = new RegExp(HARDCODED_USER_PATH_RE.source, 'giu');
  const matches = [];
  let m;
  while ((m = globalRe.exec(content)) !== null) {
    matches.push(m[0].trim());
  }
  return matches;
}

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

function auditStageDirectory(dir, baseDir = dir) {
  for (const item of fs.readdirSync(dir)) {
    const full = path.join(dir, item);
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      auditStageDirectory(full, baseDir);
    } else if (/\.(js|json|md|bat|css|txt)$/i.test(item)) {
      const content = fs.readFileSync(full, 'utf8');
      if (hasHardcodedUserPath(content)) {
        throw new Error(
          `打包安全拦截：检测到硬编码的个人本地路径残留于 ${path.relative(baseDir, full)}`
        );
      }
    }
  }
}

function packRelease() {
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

  for (const sub of ['scripts', 'src']) {
    const srcSub = path.join(root, sub);
    if (fs.existsSync(srcSub)) {
      copyDirWhitelisted(srcSub, path.join(stageDir, sub));
    }
  }

  // 2. 发布包脱敏与纯净度自动审计断言
  auditStageDirectory(stageDir, stageDir);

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
  console.log(
    `[Release Pack] 纯净版打包与脱敏审计通过: release/${zipName} (${(size / 1024).toFixed(1)} KB)`
  );
  return { zipPath, size, version };
}

if (require.main === module) {
  packRelease();
}

module.exports = {
  HARDCODED_USER_PATH_RE,
  hasHardcodedUserPath,
  findHardcodedUserPaths,
  auditStageDirectory,
  packRelease
};
