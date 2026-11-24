/**
 * Antigravity Harness Stats - 全场景自动恢复与更新同步服务门面及 CLI 入口
 */

'use strict';

const daemon = require('./daemon/index');

if (require.main === module) {
  const isOfflineUpdate = process.argv.includes('--offline-update');
  const isVerifyLive = process.argv.includes('--verify-live');
  const isOnce = process.argv.includes('--once') || isOfflineUpdate || isVerifyLive;

  if (isOnce) {
    daemon
      .executeHealOnce({ allowLiveHotInject: !isOfflineUpdate, verifyLiveOnly: isVerifyLive })
      .then(() => process.exit(0))
      .catch((err) => {
        daemon.appendLog(`自愈执行异常: ${err.message}`);
        process.exit(1);
      });
  } else {
    daemon.appendLog('常驻守护进程启动');
    daemon.executeHealOnce({ allowLiveHotInject: true }).catch(() => {});
  }
}

module.exports = daemon;
