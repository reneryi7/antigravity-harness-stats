/**
 * Antigravity Harness Stats - 标准 Chromium Pickle ASAR 内存级读写与 SHA256 Integrity 重算引擎
 */

'use strict';

const crypto = require('crypto');
const { ofs, MARKER_START, ASAR_BLOCK_SIZE } = require('./constants-and-paths');

function computeAsarIntegrity(buf) {
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  const blocks = [];
  for (let i = 0; i < buf.length; i += ASAR_BLOCK_SIZE) {
    const slice = buf.subarray(i, Math.min(i + ASAR_BLOCK_SIZE, buf.length));
    blocks.push(crypto.createHash('sha256').update(slice).digest('hex'));
  }
  if (blocks.length === 0) {
    blocks.push(crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'));
  }
  return {
    algorithm: 'SHA256',
    hash,
    blockSize: ASAR_BLOCK_SIZE,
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
  if (!entry || entry.files || entry.unpacked) return null;
  const start = parsed.dataOffset + Number(entry.offset);
  const end = start + Number(entry.size);
  return asarBuf.subarray(start, end).toString('utf8');
}

function inspectAsarFile(asarPath) {
  if (!ofs.existsSync(asarPath)) {
    return { exists: false };
  }
  const buf = ofs.readFileSync(asarPath);
  const parsed = parseAsarBuffer(buf);
  let version = null;
  try {
    const pkgStr = readAsarEntryText(buf, parsed, 'package.json');
    if (pkgStr) version = JSON.parse(pkgStr).version || null;
  } catch {}

  const preloadStr = readAsarEntryText(buf, parsed, 'dist/preload.js') || '';
  const mainStr = readAsarEntryText(buf, parsed, 'dist/main.js') || '';
  const utilsStr = readAsarEntryText(buf, parsed, 'dist/utils.js') || '';

  return {
    exists: true,
    size: buf.length,
    version,
    hasHarnessPreload: preloadStr.includes(MARKER_START),
    hasHarnessMain: mainStr.includes(MARKER_START),
    hasHarnessUtils: utilsStr.includes(MARKER_START),
    hasHarness: preloadStr.includes(MARKER_START) && mainStr.includes(MARKER_START),
    hasZhPatch:
      preloadStr.includes('Antigravity \u4e2d\u6587\u6c49\u5316\u8865\u4e01') ||
      mainStr.includes('__agyMainHookInstalled')
  };
}

/**
 * 内存级构建新 ASAR Buffer（仅重算修改文件的 SHA256 integrity，其余文件零拷贝切片）
 */
function buildModifiedAsarBuffer(sourceBuf, parsedSource, modifiedTextMap) {
  const chunks = [];
  let currentOffset = 0;

  function cloneNode(node, prefix = '') {
    const newFiles = {};
    for (const [name, entry] of Object.entries(node.files || {})) {
      const relPath = prefix ? `${prefix}/${name}` : name;
      if (entry.files) {
        newFiles[name] = cloneNode(entry, relPath);
      } else if (entry.unpacked) {
        newFiles[name] = { ...entry, unpacked: true };
      } else {
        let fileBuf;
        let integrity = entry.integrity;
        if (modifiedTextMap.has(relPath)) {
          fileBuf = Buffer.from(modifiedTextMap.get(relPath), 'utf8');
          if (integrity) {
            integrity = computeAsarIntegrity(fileBuf);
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
    return { files: newFiles };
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
 * Windows 运行态文件锁避让写入 app.asar
 */
function writeAsarWithLockEvasion(asarPath, newAsarBuf) {
  let renamedOld = false;
  const oldPath = `${asarPath}.old`;
  if (ofs.existsSync(asarPath)) {
    try {
      if (ofs.existsSync(oldPath)) {
        ofs.unlinkSync(oldPath);
      }
    } catch {}
    try {
      ofs.renameSync(asarPath, oldPath);
      renamedOld = true;
    } catch {
      // 未被锁定时可直接覆盖写入
    }
  }

  try {
    ofs.writeFileSync(asarPath, newAsarBuf);
    if (renamedOld) {
      try {
        ofs.unlinkSync(oldPath);
      } catch {
        // 仍被运行进程引用，留待下次重启清理
      }
    }
  } catch (err) {
    if (renamedOld && ofs.existsSync(oldPath) && !ofs.existsSync(asarPath)) {
      try {
        ofs.renameSync(oldPath, asarPath);
      } catch {}
    }
    throw err;
  }
}

module.exports = {
  computeAsarIntegrity,
  parseAsarBuffer,
  getAsarNode,
  readAsarEntryText,
  inspectAsarFile,
  buildModifiedAsarBuffer,
  writeAsarWithLockEvasion
};
