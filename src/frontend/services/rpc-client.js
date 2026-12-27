'use strict';

const { appState } = require('../core/state');
const { calcPercentile, roundTo1 } = require('../core/formatters');

const MAX_RPC_TELEMETRY_SAMPLES = 40;

const rpcTelemetryState = {
  totalCount: 0,
  successCount: 0,
  errorCount: 0,
  lastLatencyMs: null,
  lastMethod: '',
  lastStatus: 'idle', // 'idle' | 'ok' | 'error'
  lastError: '',
  lastAt: 0,
  recentLatenciesMs: []
};

function getMonoNowMs() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function recordRpcOutcome(method, ok, elapsedMs, errMessage = '') {
  const safeMs = Number.isFinite(elapsedMs) ? Math.max(0, roundTo1(elapsedMs)) : 0;
  rpcTelemetryState.totalCount += 1;
  if (ok) {
    rpcTelemetryState.successCount += 1;
    rpcTelemetryState.lastStatus = 'ok';
    rpcTelemetryState.lastError = '';
  } else {
    rpcTelemetryState.errorCount += 1;
    rpcTelemetryState.lastStatus = 'error';
    rpcTelemetryState.lastError = String(errMessage || 'RPC 请求失败').slice(0, 140);
  }
  rpcTelemetryState.lastLatencyMs = safeMs;
  rpcTelemetryState.lastMethod = String(method || '');
  rpcTelemetryState.lastAt = Date.now();
  rpcTelemetryState.recentLatenciesMs.push(safeMs);
  if (rpcTelemetryState.recentLatenciesMs.length > MAX_RPC_TELEMETRY_SAMPLES) {
    rpcTelemetryState.recentLatenciesMs.shift();
  }
}

/** 读取轻量 RPC 遥测快照（最近耗时、均值、P95、成功率与错误计数） */
function getRpcTelemetrySnapshot() {
  const samples = rpcTelemetryState.recentLatenciesMs;
  let avgLatencyMs = null;
  let p95LatencyMs = null;
  if (samples.length > 0) {
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i];
    avgLatencyMs = roundTo1(sum / samples.length);
    const sorted = [...samples].sort((a, b) => a - b);
    p95LatencyMs = roundTo1(calcPercentile(sorted, 0.95));
  }
  const total = rpcTelemetryState.totalCount;
  const successRate = total > 0 ? roundTo1((rpcTelemetryState.successCount / total) * 100) : null;

  return {
    totalCount: total,
    successCount: rpcTelemetryState.successCount,
    errorCount: rpcTelemetryState.errorCount,
    successRate,
    lastLatencyMs: rpcTelemetryState.lastLatencyMs,
    avgLatencyMs,
    p95LatencyMs,
    sampleCount: samples.length,
    lastMethod: rpcTelemetryState.lastMethod,
    lastStatus: rpcTelemetryState.lastStatus,
    lastError: rpcTelemetryState.lastError,
    lastAt: rpcTelemetryState.lastAt
  };
}

/** 重置 RPC 遥测统计（主要用于热重载与单测隔离） */
function resetRpcTelemetry() {
  rpcTelemetryState.totalCount = 0;
  rpcTelemetryState.successCount = 0;
  rpcTelemetryState.errorCount = 0;
  rpcTelemetryState.lastLatencyMs = null;
  rpcTelemetryState.lastMethod = '';
  rpcTelemetryState.lastStatus = 'idle';
  rpcTelemetryState.lastError = '';
  rpcTelemetryState.lastAt = 0;
  rpcTelemetryState.recentLatenciesMs = [];
}

function getCsrfToken() {
  return (typeof window !== 'undefined' && window.__APP_CONFIG__?.csrfToken) || '';
}

/** 从当前 URL 或 DOM 中探测当前会话 ID */
function detectCascadeIdFromUrl() {
  if (typeof location === 'undefined') return null;
  const m = location.pathname.match(/\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  if (m) return m[1];
  const params = new URLSearchParams(location.search);
  const cid = params.get('cascadeId') || params.get('conversationId');
  if (cid && /^[0-9a-f-]{36}$/i.test(cid)) return cid;
  return null;
}

/** 调用官方同源 RPC 接口（自动记录轻量耗时与成功率遥测） */
async function callLsRpc(method, body) {
  const startMs = getMonoNowMs();
  const fetchFn = appState.originalFetch || (typeof window !== 'undefined' ? window.fetch : null);
  if (typeof fetchFn !== 'function') {
    const err = new Error(`RPC ${method} 不可用：缺少 fetch 实现`);
    recordRpcOutcome(method, false, getMonoNowMs() - startMs, err.message);
    throw err;
  }
  const csrf = getCsrfToken();
  try {
    const res = await fetchFn.call(
      typeof window !== 'undefined' ? window : globalThis,
      `/exa.language_server_pb.LanguageServerService/${method}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'x-codeium-csrf-token': csrf } : {})
        },
        body: JSON.stringify(body)
      }
    );
    if (!res.ok) {
      throw new Error(`RPC ${method} HTTP ${res.status}`);
    }
    const data = await res.json();
    recordRpcOutcome(method, true, getMonoNowMs() - startMs);
    return data;
  } catch (err) {
    recordRpcOutcome(method, false, getMonoNowMs() - startMs, err?.message || String(err));
    throw err;
  }
}

module.exports = {
  getCsrfToken,
  detectCascadeIdFromUrl,
  callLsRpc,
  getRpcTelemetrySnapshot,
  resetRpcTelemetry
};
