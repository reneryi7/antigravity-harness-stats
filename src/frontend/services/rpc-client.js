'use strict';

const { appState } = require('../core/state');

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

/** 调用官方同源 RPC 接口 */
async function callLsRpc(method, body) {
  const fetchFn = appState.originalFetch || (typeof window !== 'undefined' ? window.fetch : null);
  if (typeof fetchFn !== 'function') {
    throw new Error(`RPC ${method} 不可用：缺少 fetch 实现`);
  }
  const csrf = getCsrfToken();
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
  return res.json();
}

module.exports = {
  getCsrfToken,
  detectCascadeIdFromUrl,
  callLsRpc
};
