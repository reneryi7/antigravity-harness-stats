/**
 * Antigravity Harness Stats - 进程探测、目录联接守护与重启策略统一门面导出模块
 *
 * 为保证 100% 向下兼容所有调用方与测试，本文件作为门面聚合导出以下职责清晰的子模块：
 *   - ./process-inspector.js：进程表分类、自锁防护与 Sidecar 孤儿清理
 *   - ./junction-manager.js：100% 纯被动 NTFS 目录联接探测、安全镜像同步与恢复
 *   - ./relaunch-policy.js：运行态信标核验、冷启动平滑重载决策与精准 PID 重启
 */

'use strict';

const processInspector = require('./process-inspector');
const junctionManager = require('./junction-manager');
const relaunchPolicy = require('./relaunch-policy');

module.exports = {
  ...processInspector,
  ...junctionManager,
  ...relaunchPolicy
};
