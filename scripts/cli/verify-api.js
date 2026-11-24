/**
 * Antigravity Harness Stats - 官方 LanguageServerService RPC 接口连通性验证脚本
 */

'use strict';

const http = require('http');

const lsAddr = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:8908';
const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || '';
const convId = process.env.ANTIGRAVITY_CONVERSATION_ID || '';

function callRpc(method, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      `http://${lsAddr}/exa.language_server_pb.LanguageServerService/${method}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'x-codeium-csrf-token': csrf } : {})
        }
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            return reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
          }
          resolve(JSON.parse(data));
        });
      }
    );
    req.on('error', reject);
    req.write(JSON.stringify(body));
    req.end();
  });
}

async function verify() {
  console.log('=== 验证官方 LanguageServerService RPC 接口 ===');
  console.log('LS Address:', lsAddr);

  const quotaResp = await callRpc('RetrieveUserQuotaSummary', { forceRefresh: false }).catch(
    () => null
  );
  if (quotaResp) {
    const groups = quotaResp?.response?.groups || quotaResp?.groups || [];
    console.log(`成功获取实时配额分组数: ${groups.length}`);
  }

  if (!convId) {
    console.log('未指定 ANTIGRAVITY_CONVERSATION_ID，跳过单会话步骤校验。');
    return;
  }

  const [stepsResp, gmResp] = await Promise.all([
    callRpc('GetCascadeTrajectorySteps', { cascadeId: convId, stepOffset: 0 }),
    callRpc('GetCascadeTrajectoryGeneratorMetadata', {
      cascadeId: convId,
      generatorMetadataOffset: 0
    })
  ]);

  const steps = stepsResp.steps || [];
  const gmList = gmResp.generatorMetadata || [];
  console.log(`成功获取 Steps 数量: ${steps.length}, GeneratorMetadata 数量: ${gmList.length}`);
}

verify().catch((e) => {
  console.error('验证失败:', e.message);
  process.exit(1);
});
