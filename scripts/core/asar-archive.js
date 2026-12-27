/**
 * Antigravity Harness Stats - 标准 Chromium Pickle ASAR 内存级读写与 SHA256 Integrity 重算引擎
 */

'use strict';

const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { ofs, MARKER_START, ASAR_BLOCK_SIZE } = require('./constants-and-paths');

const ELECTRON_FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'ascii');
const ELECTRON_FUSE_V1_INDEX = Object.freeze({
  RunAsNode: 0,
  EnableCookieEncryption: 1,
  EnableNodeOptionsEnvironmentVariable: 2,
  EnableNodeCliInspectArguments: 3,
  EnableEmbeddedAsarIntegrityValidation: 4,
  OnlyLoadAppFromAsar: 5,
  LoadBrowserProcessSpecificV8Snapshot: 6,
  GrantFileProtocolExtraPrivileges: 7
});

function computeAsarIntegrity(buf, blockSize = ASAR_BLOCK_SIZE) {
  const effectiveBlockSize =
    Number.isInteger(blockSize) && blockSize > 0 ? blockSize : ASAR_BLOCK_SIZE;
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const blocks = [];
  for (let i = 0; i < buf.length; i += effectiveBlockSize) {
    const slice = buf.subarray(i, Math.min(i + effectiveBlockSize, buf.length));
    blocks.push(crypto.createHash('sha256').update(slice).digest('hex'));
  }
  if (blocks.length === 0) {
    blocks.push(crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
  }
  return {
    algorithm: 'SHA256',
    hash,
    blockSize: effectiveBlockSize,
    blocks
  };
}

function parseAsarBuffer(asarBuf) {
  if (!asarBuf || asarBuf.length < 16) {
    throw new Error('无效的 ASAR 归档头（长度不足 16 字节）');
  }
  const headerPayloadSize = asarBuf.readUInt32LE(4);
  const jsonLen = asarBuf.readUInt32LE(12);
  const dataOffset = 8 + headerPayloadSize;
  const headerEnd = 16 + jsonLen;
  if (headerEnd > asarBuf.length || dataOffset > asarBuf.length) {
    throw new Error('ASAR 归档头偏移越界');
  }
  const header = JSON.parse(asarBuf.subarray(16, headerEnd).toString('utf8'));
  return { header, dataOffset };
}

function getAsarNode(header, relPath) {
  const parts = relPath.split('/').filter(Boolean);
  let cur = header;
  for (const p of parts) {
    if (!cur || !cur.files || !Object.prototype.hasOwnProperty.call(cur.files, p)) {
      return null;
    }
    cur = cur.files[p];
  }
  return cur;
}

function readAsarEntryText(asarBuf, parsed, relPath) {
  const entry = getAsarNode(parsed.header, relPath);
  if (!entry || entry.files || entry.unpacked || typeof entry.link === 'string') return null;
  if (
    entry.offset === undefined ||
    entry.offset === null ||
    entry.offset === '' ||
    entry.size === undefined ||
    entry.size === null ||
    entry.size === ''
  ) {
    return null;
  }
  const offsetNum = Number(entry.offset);
  const sizeNum = Number(entry.size);
  if (!Number.isSafeInteger(offsetNum) || !Number.isSafeInteger(sizeNum) || offsetNum < 0 || sizeNum < 0) {
    return null;
  }
  const start = parsed.dataOffset + offsetNum;
  const end = start + sizeNum;
  if (end > asarBuf.length) return null;
  return asarBuf.subarray(start, end).toString('utf8');
}

function readExactFromFdSync(fsApi, fd, length, position) {
  if (length === 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const bytesRead = fsApi.readSync(fd, buf, offset, length - offset, position + offset);
    if (bytesRead <= 0) {
      throw new Error('ASAR 归档定向读取提前遇到 EOF');
    }
    offset += bytesRead;
  }
  return buf;
}

function readAsarEntryTextFromFd(fsApi, fd, fileSize, header, dataOffset, relPath) {
  const entry = getAsarNode(header, relPath);
  if (!entry || entry.files || entry.unpacked || typeof entry.link === 'string') return null;
  if (
    entry.offset === undefined ||
    entry.offset === null ||
    entry.offset === '' ||
    entry.size === undefined ||
    entry.size === null ||
    entry.size === ''
  ) {
    return null;
  }
  const offsetNum = Number(entry.offset);
  const sizeNum = Number(entry.size);
  if (!Number.isSafeInteger(offsetNum) || !Number.isSafeInteger(sizeNum) || offsetNum < 0 || sizeNum < 0) {
    return null;
  }
  const start = dataOffset + offsetNum;
  const end = start + sizeNum;
  if (end > fileSize) return null;
  if (sizeNum === 0) return '';
  return readExactFromFdSync(fsApi, fd, sizeNum, start).toString('utf8');
}

/**
 * 轻量 ASAR 归档只读体检：仅按偏移读取 Pickle JSON 头部并定向 fs.readSync 读取
 * package.json / dist/preload.js / dist/main.js / dist/utils.js 四个小文件，
 * 避免对 ~90MB app.asar 执行整包 readFileSync，降低 90%+ 磁盘 IO 与内存峰值。
 */
function inspectAsarHeaderOnly(asarPath, options = {}) {
  const fsApi = options._fs || ofs;
  if (!asarPath || !fsApi.existsSync(asarPath)) {
    return { exists: false };
  }

  let fd = null;
  try {
    fd = fsApi.openSync(asarPath, 'r');
    const stat = typeof fsApi.fstatSync === 'function' ? fsApi.fstatSync(fd) : fsApi.statSync(asarPath);
    const fileSize = Number(stat?.size) || 0;
    if (fileSize < 16) {
      throw new Error('无效的 ASAR 归档头（长度不足 16 字节）');
    }

    const prefixBuf = readExactFromFdSync(fsApi, fd, 16, 0);
    const headerPayloadSize = prefixBuf.readUInt32LE(4);
    const jsonLen = prefixBuf.readUInt32LE(12);
    const dataOffset = 8 + headerPayloadSize;
    const headerEnd = 16 + jsonLen;
    if (headerEnd > fileSize || dataOffset > fileSize || dataOffset < headerEnd) {
      throw new Error('ASAR 归档头偏移越界');
    }

    const headerJsonBuf = readExactFromFdSync(fsApi, fd, jsonLen, 16);
    const header = JSON.parse(headerJsonBuf.toString('utf8'));

    let version = null;
    try {
      const pkgStr = readAsarEntryTextFromFd(fsApi, fd, fileSize, header, dataOffset, 'package.json');
      if (pkgStr) version = JSON.parse(pkgStr).version || null;
    } catch {}

    const preloadStr =
      readAsarEntryTextFromFd(fsApi, fd, fileSize, header, dataOffset, 'dist/preload.js') || '';
    const mainStr =
      readAsarEntryTextFromFd(fsApi, fd, fileSize, header, dataOffset, 'dist/main.js') || '';
    const utilsStr =
      readAsarEntryTextFromFd(fsApi, fd, fileSize, header, dataOffset, 'dist/utils.js') || '';
    const mtimeMs = Math.floor(stat.mtimeMs || 0);

    return {
      exists: true,
      size: fileSize,
      mtimeMs,
      fingerprint: `${fileSize}|${mtimeMs}`,
      version,
      hasHarnessPreload: preloadStr.includes(MARKER_START),
      hasHarnessMain: mainStr.includes(MARKER_START),
      hasHarnessUtils: utilsStr.includes(MARKER_START),
      hasHarness: preloadStr.includes(MARKER_START) && mainStr.includes(MARKER_START),
      hasZhPatch:
        preloadStr.includes('Antigravity \u4e2d\u6587\u6c49\u5316\u8865\u4e01') ||
        mainStr.includes('__agyMainHookInstalled')
    };
  } finally {
    if (fd !== null) {
      try {
        fsApi.closeSync(fd);
      } catch {}
    }
  }
}

function inspectAsarFile(asarPath, options = {}) {
  return inspectAsarHeaderOnly(asarPath, options);
}

/**
 * 内存级构建新 ASAR Buffer（仅重算修改文件的 SHA256 integrity，其余文件零拷贝切片）
 */
function buildModifiedAsarBuffer(sourceBuf, parsedSource, modifiedTextMap) {
  const chunks = [];
  let currentOffset = 0;

  function cloneNode(node, prefix = '', parentUnpacked = false) {
    const nodeUnpacked = Boolean(node.unpacked || parentUnpacked);
    const newFiles = {};
    for (const [name, entry] of Object.entries(node.files || {})) {
      const relPath = prefix ? `${prefix}/${name}` : name;
      if (entry.files) {
        newFiles[name] = cloneNode(entry, relPath, nodeUnpacked);
      } else if (typeof entry.link === 'string') {
        // 完整保留符号链接节点，不分配 offset/size
        newFiles[name] = { ...entry };
      } else if (entry.unpacked || (nodeUnpacked && entry.offset === undefined)) {
        newFiles[name] = { ...entry, unpacked: true };
      } else {
        let fileBuf;
        let integrity = entry.integrity;
        if (modifiedTextMap.has(relPath)) {
          fileBuf = Buffer.from(modifiedTextMap.get(relPath), 'utf8');
          if (integrity) {
            const origBlockSize =
              Number.isInteger(integrity.blockSize) && integrity.blockSize > 0
                ? integrity.blockSize
                : ASAR_BLOCK_SIZE;
            integrity = computeAsarIntegrity(fileBuf, origBlockSize);
          }
        } else {
          const s = parsedSource.dataOffset + Number(entry.offset);
          const e = s + Number(entry.size);
          fileBuf = sourceBuf.subarray(s, e);
        }
        const nextEntry = {
          ...entry,
          size: fileBuf.length,
          offset: String(currentOffset)
        };
        if (integrity) {
          nextEntry.integrity = integrity;
        }
        newFiles[name] = nextEntry;
        chunks.push(fileBuf);
        currentOffset += fileBuf.length;
      }
    }
    // 完整保留目录节点自身元数据（如 unpacked: true 等）
    const clonedDir = { ...node, files: newFiles };
    if (node.unpacked) clonedDir.unpacked = true;
    return clonedDir;
  }

  const newTree = cloneNode(parsedSource.header);
  const headerJsonBuf = Buffer.from(JSON.stringify(newTree), 'utf8');
  const jsonLen = headerJsonBuf.length;
  const alignedJsonLen = Math.ceil(jsonLen / 4) * 4;
  const stringPickleSize = 4 + alignedJsonLen;
  const headerPayloadSize = 4 + stringPickleSize;
  const totalHeaderBytes = 8 + headerPayloadSize;

  const headerPrefixBuf = Buffer.alloc(totalHeaderBytes, 0);
  headerPrefixBuf.writeUInt32LE(4, 0);
  headerPrefixBuf.writeUInt32LE(headerPayloadSize, 4);
  headerPrefixBuf.writeUInt32LE(stringPickleSize, 8);
  headerPrefixBuf.writeUInt32LE(jsonLen, 12);
  headerJsonBuf.copy(headerPrefixBuf, 16);

  return Buffer.concat([headerPrefixBuf, ...chunks]);
}

/**
 * 清理同目录中已不再被运行进程锁定的历史 app.asar.old* / app.asar.tmp* 残留文件
 */
function cleanupStaleAsarSideFiles(asarPath) {
  let removed = 0;
  try {
    const dir = path.dirname(asarPath);
    const base = path.basename(asarPath);
    if (!ofs.existsSync(dir)) return 0;
    const oldPrefix = `${base}.old`;
    const tmpPrefix = `${base}.tmp.`;
    for (const name of ofs.readdirSync(dir)) {
      if (name === oldPrefix || name.startsWith(`${oldPrefix}.`) || name.startsWith(tmpPrefix)) {
        try {
          ofs.unlinkSync(path.join(dir, name));
          removed++;
        } catch {
          // 仍被运行进程持有句柄的文件忽略，留待重启后自动清理
        }
      }
    }
  } catch {}
  return removed;
}

/**
 * Windows 运行态文件锁避让原子写入 app.asar：
 * 1. 先清理历史已解锁的 .old* / .tmp* 残留；
 * 2. 完整写入同目录唯一临时文件 app.asar.tmp.<pid>.<ts>，杜绝写半截截断损坏；
 * 3. 使用带唯一后缀的 app.asar.old.<pid>.<ts> 避让旧句柄，彻底解决运行期连续两次写入的锁冲突；
 * 4. 原子 rename 替换到位，失败自动无损回滚。
 */
function writeAsarWithLockEvasion(asarPath, newAsarBuf) {
  cleanupStaleAsarSideFiles(asarPath);

  const uniqueTag = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  const tmpPath = `${asarPath}.tmp.${uniqueTag}`;
  const oldPath = `${asarPath}.old.${uniqueTag}`;
  let renamedOld = false;

  try {
    ofs.writeFileSync(tmpPath, newAsarBuf);

    if (ofs.existsSync(asarPath)) {
      try {
        ofs.renameSync(asarPath, oldPath);
        renamedOld = true;
      } catch {
        // 若原文件未能重命名（非典型只读/锁情况），降级为直接覆盖写入
      }
    }

    if (renamedOld || !ofs.existsSync(asarPath)) {
      ofs.renameSync(tmpPath, asarPath);
    } else {
      ofs.writeFileSync(asarPath, newAsarBuf);
      try {
        ofs.unlinkSync(tmpPath);
      } catch {}
    }

    if (renamedOld) {
      try {
        ofs.unlinkSync(oldPath);
      } catch {
        // 仍被运行进程引用，留待下次重启/写入时由 cleanupStaleAsarSideFiles 自动回收
      }
    }
  } catch (err) {
    try {
      if (ofs.existsSync(tmpPath)) ofs.unlinkSync(tmpPath);
    } catch {}
    if (renamedOld && ofs.existsSync(oldPath) && !ofs.existsSync(asarPath)) {
      try {
        ofs.renameSync(oldPath, asarPath);
      } catch {}
    }
    throw err;
  }
}

function decodeFuseStateByte(byteVal) {
  if (byteVal === 0x31) return true; // '1' ENABLE
  if (byteVal === 0x30) return false; // '0' DISABLE
  if (byteVal === 0x72) return 'removed'; // 'r' REMOVED
  return null;
}

/**
 * 从二进制切片中解析 Electron Fuses (FuseVersion.V1) 配置状态
 */
function parseElectronFusesFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < ELECTRON_FUSE_SENTINEL.length + 3) {
    return { found: false, reason: 'buffer_too_small' };
  }
  let searchFrom = 0;
  while (searchFrom < buf.length) {
    const idx = buf.indexOf(ELECTRON_FUSE_SENTINEL, searchFrom);
    if (idx === -1) break;
    const versionIdx = idx + ELECTRON_FUSE_SENTINEL.length;
    const lengthIdx = versionIdx + 1;
    if (lengthIdx >= buf.length) break;
    const version = buf[versionIdx];
    const wireLen = buf[lengthIdx];
    const wireStart = lengthIdx + 1;
    if (version === 1 && wireLen >= 5 && wireLen <= 64 && wireStart + wireLen <= buf.length) {
      let validWire = true;
      const rawStates = [];
      for (let i = 0; i < wireLen; i++) {
        const decoded = decodeFuseStateByte(buf[wireStart + i]);
        if (decoded === null) {
          validWire = false;
          break;
        }
        rawStates.push(decoded);
      }
      if (validWire) {
        const runAsNode = rawStates[ELECTRON_FUSE_V1_INDEX.RunAsNode];
        const enableEmbeddedAsarIntegrityValidation =
          rawStates[ELECTRON_FUSE_V1_INDEX.EnableEmbeddedAsarIntegrityValidation];
        const onlyLoadAppFromAsar =
          wireLen > ELECTRON_FUSE_V1_INDEX.OnlyLoadAppFromAsar
            ? rawStates[ELECTRON_FUSE_V1_INDEX.OnlyLoadAppFromAsar]
            : null;
        return {
          found: true,
          version,
          length: wireLen,
          runAsNode,
          enableEmbeddedAsarIntegrityValidation,
          onlyLoadAppFromAsar,
          rawStates
        };
      }
    }
    searchFrom = idx + 1;
  }
  return { found: false, reason: 'sentinel_not_found' };
}

function resolveElectronFuseBinaryPath(agPathsOrBinaryPath, options = {}) {
  const fsApi = options._fs || ofs;
  const platform = options.platform || process.platform;
  if (typeof agPathsOrBinaryPath === 'string') return agPathsOrBinaryPath;
  if (!agPathsOrBinaryPath || typeof agPathsOrBinaryPath !== 'object') return '';
  if (platform === 'darwin' && agPathsOrBinaryPath.installDir) {
    const macCands = [
      path.join(
        agPathsOrBinaryPath.installDir,
        'Frameworks',
        'Electron Framework.framework',
        'Versions',
        'A',
        'Electron Framework'
      ),
      path.join(
        agPathsOrBinaryPath.installDir,
        'Frameworks',
        'Electron Framework.framework',
        'Electron Framework'
      )
    ];
    for (const c of macCands) {
      if (fsApi.existsSync(c)) return c;
    }
  }
  return agPathsOrBinaryPath.agExePath || '';
}

/**
 * 流式分块探测 Electron Fuses（低内存占用，不将 ~200MB 可执行文件整块读入堆内存）
 */
function inspectElectronFuses(agPathsOrBinaryPath, options = {}) {
  const fsApi = options._fs || ofs;
  const binaryPath = resolveElectronFuseBinaryPath(agPathsOrBinaryPath, options);
  if (!binaryPath || !fsApi.existsSync(binaryPath)) {
    return { found: false, binaryPath, reason: 'binary_not_found', warnings: [] };
  }

  const CHUNK_SIZE = 4 * 1024 * 1024;
  const OVERLAP = 128;
  const readBuf = Buffer.allocUnsafe(CHUNK_SIZE);
  let tail = Buffer.alloc(0);
  let fd = null;
  let parsed = { found: false, reason: 'sentinel_not_found' };

  try {
    fd = fsApi.openSync(binaryPath, 'r');
    while (true) {
      const bytesRead = fsApi.readSync(fd, readBuf, 0, CHUNK_SIZE, null);
      if (bytesRead <= 0) break;
      const slice = readBuf.subarray(0, bytesRead);
      const windowBuf = tail.length > 0 ? Buffer.concat([tail, slice]) : slice;
      const res = parseElectronFusesFromBuffer(windowBuf);
      if (res.found) {
        parsed = res;
        break;
      }
      tail =
        windowBuf.length > OVERLAP
          ? Buffer.from(windowBuf.subarray(windowBuf.length - OVERLAP))
          : Buffer.from(windowBuf);
    }
  } catch (err) {
    return {
      found: false,
      binaryPath,
      reason: err?.code || err?.message || 'read_error',
      warnings: []
    };
  } finally {
    if (fd !== null) {
      try {
        fsApi.closeSync(fd);
      } catch {}
    }
  }

  const warnings = [];
  if (parsed.found) {
    if (parsed.enableEmbeddedAsarIntegrityValidation === true) {
      warnings.push(
        '检测到当前客户端启用了 Electron Fuses EnableEmbeddedAsarIntegrityValidation，修改 app.asar 后官方完整性校验可能阻止应用启动！'
      );
    }
    if (parsed.runAsNode === false || parsed.runAsNode === 'removed') {
      warnings.push(
        '检测到当前客户端禁用了 Electron Fuses RunAsNode (ELECTRON_RUN_AS_NODE=1)，无独立 Node.js 环境下无法复用主程序执行脚本，建议安装 Node.js。'
      );
    }
  }

  return {
    ...parsed,
    binaryPath,
    warnings
  };
}

/**
 * macOS 代码签名状态探测：修改 app.asar 会破坏 Apple 代码签名封条，提前给出友好告警与重签提示
 */
function inspectMacCodeSigningStatus(agPaths, options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== 'darwin') {
    return { applicable: false, platform };
  }
  const spawnSyncFn = options._spawnSync || spawnSync;
  const installDir = agPaths?.installDir || '';
  const appBundlePath = /\/Contents\/?$/i.test(installDir) ? path.dirname(installDir) : installDir;
  if (!appBundlePath) {
    return { applicable: true, appBundlePath: '', signed: false, adhoc: false, signatureValid: false, warning: '' };
  }

  const infoRes = spawnSyncFn('codesign', ['-dvv', appBundlePath], {
    encoding: 'utf8',
    timeout: 4000
  });
  const detailText = `${infoRes?.stderr || ''}\n${infoRes?.stdout || ''}`;
  const notSigned = /code object is not signed at all/i.test(detailText);
  const signed = infoRes?.status === 0 && !notSigned;
  const adhoc = /Signature=adhoc/i.test(detailText);
  const authMatch = detailText.match(/^Authority=(.+)$/m);
  const idMatch = detailText.match(/^Identifier=(.+)$/m);
  const authority = authMatch ? authMatch[1].trim() : '';
  const identifier = idMatch ? idMatch[1].trim() : '';

  const verifyRes = spawnSyncFn('codesign', ['--verify', appBundlePath], {
    encoding: 'utf8',
    timeout: 4000
  });
  const signatureValid = verifyRes?.status === 0;

  let warning = '';
  if (signed && !adhoc) {
    warning = `检测到 macOS 应用已进行正式代码签名 (${authority || 'Signed'})；修改 app.asar 可能破坏代码签名封条导致启动拦截，如无法启动可执行: codesign --force --deep --sign - "${appBundlePath}"`;
  } else if (!signatureValid && signed) {
    warning = `检测到 macOS 应用代码签名校验未通过；如启动被系统拦截，可执行临时重签: codesign --force --deep --sign - "${appBundlePath}"`;
  }

  return {
    applicable: true,
    appBundlePath,
    signed,
    adhoc,
    signatureValid,
    authority,
    identifier,
    warning
  };
}

module.exports = {
  ELECTRON_FUSE_SENTINEL,
  ELECTRON_FUSE_V1_INDEX,
  computeAsarIntegrity,
  parseAsarBuffer,
  getAsarNode,
  readAsarEntryText,
  inspectAsarHeaderOnly,
  inspectAsarFile,
  buildModifiedAsarBuffer,
  cleanupStaleAsarSideFiles,
  writeAsarWithLockEvasion,
  parseElectronFusesFromBuffer,
  resolveElectronFuseBinaryPath,
  inspectElectronFuses,
  inspectMacCodeSigningStatus
};
