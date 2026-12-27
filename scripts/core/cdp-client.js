/**
 * Antigravity Harness Stats - 零外部依赖原生 RFC 6455 WebSocket + CDP 实时热注入客户端
 */

'use strict';

const net = require('net');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { ofs, ROAMING_APPDATA } = require('./constants-and-paths');
const { loadZhFrontendInjectScript } = require('./zh-patch-sync');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAGMENT_BYTES = 64 * 1024 * 1024;

function computeWsAcceptKey(secKey) {
  return crypto
    .createHash('sha1')
    .update(String(secKey || '') + WS_GUID, 'ascii')
    .digest('base64');
}

/** 严格校验 RFC 6455 HTTP 101 Switching Protocols 握手响应头与 Sec-WebSocket-Accept */
function validateWsHandshakeResponse(headerStr, secKey) {
  if (typeof headerStr !== 'string' || !headerStr) {
    return { ok: false, error: 'ws_handshake_empty' };
  }
  const lines = headerStr.split(/\r?\n/);
  const statusLine = (lines[0] || '').trim();
  if (!/^HTTP\/1\.1\s+101(?:\s|$)/i.test(statusLine)) {
    return { ok: false, error: 'ws_handshake_status_not_101' };
  }
  const headers = Object.create(null);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    headers[name] = headers[name] ? `${headers[name]}, ${val}` : val;
  }
  const upgradeVal = String(headers['upgrade'] || '').toLowerCase();
  const hasWsUpgrade = upgradeVal
    .split(',')
    .some((tok) => tok.trim() === 'websocket');
  if (!hasWsUpgrade) {
    return { ok: false, error: 'ws_handshake_missing_upgrade' };
  }
  const connVal = String(headers['connection'] || '').toLowerCase();
  const hasConnUpgrade = connVal
    .split(',')
    .some((tok) => tok.trim() === 'upgrade');
  if (!hasConnUpgrade) {
    return { ok: false, error: 'ws_handshake_missing_connection_upgrade' };
  }
  const acceptVal = String(headers['sec-websocket-accept'] || '').trim();
  const expectedAccept = computeWsAcceptKey(secKey);
  if (!acceptVal || acceptVal !== expectedAccept) {
    return { ok: false, error: 'ws_handshake_invalid_accept' };
  }
  return { ok: true };
}

function encodeWsClientFrame(opcode, payloadInput) {
  const payload = Buffer.isBuffer(payloadInput)
    ? payloadInput
    : Buffer.from(String(payloadInput || ''), 'utf8');
  const len = payload.length;
  const maskKey = crypto.randomBytes(4);
  let headerLen = 2;
  if (len >= 126 && len <= 65535) headerLen += 2;
  else if (len > 65535) headerLen += 8;

  const frame = Buffer.alloc(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f); // FIN + opcode
  let offset = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 65535) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }
  maskKey.copy(frame, offset);
  offset += 4;
  for (let i = 0; i < len; i++) {
    frame[offset + i] = payload[i] ^ maskKey[i & 3];
  }
  return frame;
}

function sendCdpCommandsOverRawWs(wsUrl, commands, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {}
      resolve(val);
    };

    let parsedUrl;
    try {
      parsedUrl = new URL(wsUrl);
    } catch {
      return resolve({ ok: false, error: 'invalid_ws_url' });
    }

    const host = parsedUrl.hostname || '127.0.0.1';
    const port = parseInt(parsedUrl.port || '80', 10);
    const reqPath = (parsedUrl.pathname || '/') + (parsedUrl.search || '');
    const secKey = crypto.randomBytes(16).toString('base64');

    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs);

    let upgraded = false;
    let rxBuf = Buffer.alloc(0);
    let fragOpcode = null;
    let fragChunks = [];
    let fragBytes = 0;
    const pendingIds = new Set(commands.map((c) => c.id));
    const responses = new Map();

    function handleTextMessage(text) {
      try {
        const msg = JSON.parse(text);
        if (msg && msg.id !== undefined && pendingIds.has(msg.id)) {
          responses.set(msg.id, msg);
          pendingIds.delete(msg.id);
          if (pendingIds.size === 0) {
            finish({ ok: true, responses });
            return true;
          }
        }
      } catch {}
      return false;
    }

    function parseIncomingFrames() {
      while (rxBuf.length >= 2) {
        const fin = (rxBuf[0] & 0x80) !== 0;
        const opcode = rxBuf[0] & 0x0f;
        const isMasked = (rxBuf[1] & 0x80) !== 0;
        let payloadLen = rxBuf[1] & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (rxBuf.length < 4) return;
          payloadLen = rxBuf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (rxBuf.length < 10) return;
          const bigLen = rxBuf.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_WS_FRAGMENT_BYTES)) {
            finish({ ok: false, error: 'ws_frame_too_large' });
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        const maskBytes = isMasked ? 4 : 0;
        if (rxBuf.length < offset + maskBytes + payloadLen) return;

        let payload = rxBuf.subarray(offset + maskBytes, offset + maskBytes + payloadLen);
        if (isMasked) {
          const m = rxBuf.subarray(offset, offset + 4);
          payload = Buffer.from(payload);
          for (let i = 0; i < payload.length; i++) payload[i] ^= m[i & 3];
        }
        rxBuf = rxBuf.subarray(offset + maskBytes + payloadLen);

        // RFC 6455 §5.5：控制帧（Close/Ping/Pong）可穿插在分片消息中间，不得破坏分片重组状态
        if (opcode === 0x08) {
          try {
            socket.write(encodeWsClientFrame(0x08, Buffer.alloc(0)));
          } catch {}
          finish({ ok: pendingIds.size === 0, responses });
          return;
        }
        if (opcode === 0x09) {
          // RFC 6455 §5.5.2/§5.5.3：收到 Ping 必须立即回复携带相同载荷（控制帧上限 125 字节）的 Pong 帧
          try {
            socket.write(encodeWsClientFrame(0x0a, Buffer.from(payload.subarray(0, 125))));
          } catch {}
          continue;
        }
        if (opcode === 0x0a) {
          continue;
        }

        // RFC 6455 §5.4：支持单帧与多帧分片消息重组 (FIN=0 -> opcode=0x00 ... FIN=1)
        if (opcode === 0x01 || opcode === 0x02) {
          if (fin) {
            fragOpcode = null;
            fragChunks = [];
            fragBytes = 0;
            if (opcode === 0x01) {
              if (handleTextMessage(payload.toString('utf8'))) return;
            }
          } else {
            fragOpcode = opcode;
            fragChunks = [Buffer.from(payload)];
            fragBytes = payload.length;
          }
        } else if (opcode === 0x00) {
          if (fragOpcode === null) continue;
          if (fragBytes + payload.length > MAX_WS_FRAGMENT_BYTES) {
            finish({ ok: false, error: 'ws_fragment_overflow' });
            return;
          }
          fragChunks.push(Buffer.from(payload));
          fragBytes += payload.length;
          if (fin) {
            const assembled = Buffer.concat(fragChunks, fragBytes);
            const doneOpcode = fragOpcode;
            fragOpcode = null;
            fragChunks = [];
            fragBytes = 0;
            if (doneOpcode === 0x01) {
              if (handleTextMessage(assembled.toString('utf8'))) return;
            }
          }
        }
      }
    }

    socket.on('connect', () => {
      const handshake = [
        `GET ${reqPath} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${secKey}`,
        'Sec-WebSocket-Version: 13',
        '',
        ''
      ].join('\r\n');
      socket.write(handshake);
    });

    socket.on('data', (chunk) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      if (!upgraded) {
        const sep = rxBuf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const headerStr = rxBuf.subarray(0, sep).toString('utf8');
        rxBuf = rxBuf.subarray(sep + 4);
        const hsCheck = validateWsHandshakeResponse(headerStr, secKey);
        if (!hsCheck.ok) {
          finish({ ok: false, error: hsCheck.error || 'ws_handshake_rejected' });
          return;
        }
        upgraded = true;
        if (pendingIds.size === 0) {
          finish({ ok: true, responses });
          return;
        }
        for (const cmd of commands) {
          socket.write(encodeWsClientFrame(0x01, JSON.stringify(cmd)));
        }
      }
      if (upgraded && rxBuf.length > 0) {
        parseIncomingFrames();
      }
    });

    socket.on('error', (err) => finish({ ok: false, error: err.message }));
    socket.on('end', () => finish({ ok: pendingIds.size === 0, responses }));
  });
}

function getDevToolsPortSignature() {
  const devToolsPortFile = path.join(ROAMING_APPDATA, 'Antigravity', 'DevToolsActivePort');
  if (!ofs.existsSync(devToolsPortFile)) return null;
  try {
    return ofs.readFileSync(devToolsPortFile, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

function getActiveDevToolsPort() {
  const sig = getDevToolsPortSignature();
  if (!sig) return null;
  const lines = sig.split(/\r?\n/);
  if (lines[0] && /^\d+$/.test(lines[0].trim())) {
    return parseInt(lines[0].trim(), 10);
  }
  return null;
}

function fetchCdpTargets(port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    if (!port) return resolve([]);
    const req = http.get(`http://127.0.0.1:${port}/json`, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          resolve(Array.isArray(parsed) ? parsed : []);
        } catch {
          resolve([]);
        }
      });
    });
    req.on('error', () => resolve([]));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve([]);
    });
  });
}

async function inspectLiveWindowsState() {
  const port = getActiveDevToolsPort();
  if (!port) return { port: null, pages: [] };
  const targets = await fetchCdpTargets(port);
  const pages = targets.filter(
    (t) =>
      t.type === 'page' &&
      t.webSocketDebuggerUrl &&
      /^https?:\/\/(127\.0\.0\.1|localhost)(?::\d+)?(?:\/|\?|#|$)/i.test(t.url || '')
  );
  const results = [];
  for (const p of pages) {
    const wsRes = await sendCdpCommandsOverRawWs(
      p.webSocketDebuggerUrl,
      [
        {
          id: 1,
          method: 'Runtime.evaluate',
          params: {
            expression: `JSON.stringify({
              title: document.title,
              version: window.__AGY_HARNESS_STATS__?.version || null,
              hasBottomBar: !!document.querySelector('.agy-hs-bottom-bar, #agy-harness-bottom-bar'),
              bottomBarsCount: document.querySelectorAll('.agy-hs-bottom-bar, #agy-harness-bottom-bar').length,
              panesCount: window.__AGY_HARNESS_STATS__?.getPanes?.()?.length || 0,
              turnPills: document.querySelectorAll('.agy-hs-turn-group').length,
              hasTopSummaryBtn: !!document.getElementById('agy-hs-global-summary-btn'),
              hasElectronNative: typeof window.electronNative !== 'undefined',
              hasTitleMenuBar: !!document.querySelector('[data-testid="title-menu-bar"]'),
              hasPaneToolbar: !!document.querySelector('[data-testid="pane-titlebar-toolbar"]'),
              hasAuxSidebarBtn: !!document.querySelector('[data-testid="toggle-aux-sidebar"]'),
              wcoVisible: !!navigator.windowControlsOverlay?.visible,
              hasZhFrontend: typeof window.__agyTranslateString === 'function'
            })`,
            returnByValue: true
          }
        }
      ],
      2500
    );
    let parsed = null;
    try {
      const rawVal = wsRes.responses?.get(1)?.result?.result?.value;
      if (rawVal) parsed = JSON.parse(rawVal);
    } catch {}
    results.push({
      url: p.url,
      reachable: wsRes.ok,
      ...(parsed || {
        version: null,
        hasBottomBar: false,
        turnPills: 0,
        hasTopSummaryBtn: false,
        hasElectronNative: false,
        hasTitleMenuBar: false,
        hasPaneToolbar: false,
        hasAuxSidebarBtn: false,
        wcoVisible: false,
        hasZhFrontend: false
      })
    });
  }
  return { port, pages: results };
}

/**
 * 实时连接当前运行中的 Antigravity CDP 端口，对所有已打开的主界面窗口：
 *   1. (可选) 若安装了汉化补丁且页面尚未汉化，自动热注入前端中文翻译引擎
 *   2. 热注入 Harness Stats 扩展脚本 (Runtime.evaluate)；短连接断开即失效的 Page.addScriptToEvaluateOnNewDocument 已移除（跨刷新持久化由 ASAR 三通道静态引导接管）
 *   3. 回读页面加载状态与 electronNative 桥接状态，辅助诊断 ASAR 缓存失配
 */
async function hotInjectRunningWindows(extSourceCode, options = {}) {
  const { forceReload = false, alsoInjectZhIfMissing = true } = options;
  const port = getActiveDevToolsPort();
  if (!port) {
    return { reachable: false, port: null, injected: 0, totalPages: 0, missingElectronNativeCount: 0, pages: [] };
  }

  const targets = await fetchCdpTargets(port);
  const pages = targets.filter(
    (t) =>
      t.type === 'page' &&
      t.webSocketDebuggerUrl &&
      /^https?:\/\/(127\.0\.0\.1|localhost)(?::\d+)?(?:\/|\?|#|$)/i.test(t.url || '')
  );
  if (pages.length === 0) {
    return {
      reachable: targets.length > 0,
      port,
      injected: 0,
      totalPages: 0,
      missingElectronNativeCount: 0,
      pages: []
    };
  }

  const zhScript = alsoInjectZhIfMissing ? loadZhFrontendInjectScript() : null;
  const evalExpression = [
    zhScript
      ? `try { if (typeof window.__agyTranslateString !== 'function') { (function(){ ${zhScript}\n })(); } } catch (e) {}`
      : '',
    forceReload ? `window.__AGY_HARNESS_STATS_FORCE_RELOAD__ = true;` : '',
    extSourceCode
  ]
    .filter(Boolean)
    .join('\n');

  let injectedCount = 0;
  let missingElectronNativeCount = 0;
  const pageDiagnostics = [];

  for (const page of pages) {
    const cmds = [
      {
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression: evalExpression, returnByValue: true }
      },
      {
        id: 2,
        method: 'Runtime.evaluate',
        params: {
          expression: `JSON.stringify({
            loaded: !!window.__AGY_HARNESS_STATS__,
            version: window.__AGY_HARNESS_STATS__?.version || null,
            hasElectronNative: typeof window.electronNative !== 'undefined',
            hasTitleMenuBar: !!document.querySelector('[data-testid="title-menu-bar"]'),
            hasTopSummaryBtn: !!document.getElementById('agy-hs-global-summary-btn')
          })`,
          returnByValue: true
        }
      }
    ];
    const res = await sendCdpCommandsOverRawWs(page.webSocketDebuggerUrl, cmds, 5000);
    let diag = null;
    try {
      const raw = res.responses?.get(2)?.result?.result?.value;
      if (raw) diag = JSON.parse(raw);
    } catch {}
    if (res.ok && (!diag || diag.loaded)) {
      injectedCount++;
    }
    if (diag && !diag.hasElectronNative) {
      missingElectronNativeCount++;
    }
    pageDiagnostics.push({ url: page.url, ok: res.ok, ...(diag || {}) });
  }

  return {
    reachable: true,
    port,
    injected: injectedCount,
    totalPages: pages.length,
    missingElectronNativeCount,
    pages: pageDiagnostics
  };
}

/**
 * 卸载时实时清理所有活动窗口中的扩展 UI
 */
async function hotCleanupRunningWindows() {
  const port = getActiveDevToolsPort();
  if (!port) return { cleaned: 0 };
  const targets = await fetchCdpTargets(port);
  const pages = targets.filter(
    (t) =>
      t.type === 'page' &&
      t.webSocketDebuggerUrl &&
      /^https?:\/\/(127\.0\.0\.1|localhost)(?::\d+)?(?:\/|\?|#|$)/i.test(t.url || '')
  );

  let cleaned = 0;
  for (const page of pages) {
    const res = await sendCdpCommandsOverRawWs(
      page.webSocketDebuggerUrl,
      [
        {
          id: 1,
          method: 'Runtime.evaluate',
          params: {
            expression: `if (typeof window.__AGY_HARNESS_STATS_CLEANUP__ === 'function') window.__AGY_HARNESS_STATS_CLEANUP__(); document.getElementById('agy-harness-stats-mainworld-loader')?.remove();`,
            returnByValue: true
          }
        }
      ],
      3000
    );
    if (res.ok) cleaned++;
  }
  return { cleaned, port };
}

module.exports = {
  WS_GUID,
  computeWsAcceptKey,
  validateWsHandshakeResponse,
  encodeWsClientFrame,
  getDevToolsPortSignature,
  getActiveDevToolsPort,
  fetchCdpTargets,
  inspectLiveWindowsState,
  sendCdpCommandsOverRawWs,
  hotInjectRunningWindows,
  hotCleanupRunningWindows
};
