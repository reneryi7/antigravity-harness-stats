'use strict';

const {
  formatCompactTokens,
  formatExactNumber,
  formatPercent1,
  formatTps1,
  formatStepSecCompact,
  escapeHtmlAttr
} = require('../../core/formatters');

const STEP_ROW_PITCH = 28; // 24px height + 4px margin-bottom
const VIRTUAL_STEP_THRESHOLD = 36;

/** 渲染单条模型请求步骤行 HTML（悬停 tooltip 附带缓存率、TPS、思考 Token 与当步上下文） */
function renderSingleStepRowHtml(item) {
  const parts = [
    item.modelName,
    `第 ${item.turnNumber} 轮 (${item.stepRangeLabel})`,
    `输出 ${formatExactNumber(item.outputTokens)} tok`
  ];
  if (item.thinkingTokens > 0) {
    parts.push(`含思考 ${formatExactNumber(item.thinkingTokens)} tok`);
  }
  if (item.contextTokens > 0) {
    parts.push(`上下文 ${formatCompactTokens(item.contextTokens, 1)}`);
    parts.push(`缓存 ${formatPercent1(item.cacheHitRate)}`);
  }
  if (item.tps > 0) {
    parts.push(`速度 ${formatTps1(item.tps)}`);
  }
  const titleStr = parts.join(' · ');
  return `<div class="agy-hs-step-item" title="${escapeHtmlAttr(titleStr)}"><span class="agy-hs-step-idx"><strong>#${item.reqIndex}</strong><span class="agy-hs-step-badge">R${item.turnNumber}·${item.stepRangeLabel}</span></span><span class="agy-hs-step-ttft">${item.ttftSec > 0 ? formatStepSecCompact(item.ttftSec) : '-'}</span><span class="agy-hs-step-dur">${formatStepSecCompact(item.totalDurSec)}</span></div>`;
}

/** 更新虚拟滚动步骤列表当前可视窗口切片（始终仅挂载 ~20 个 DOM 节点） */
function updateVirtualStepListSlice(listEl, forceSlice = false) {
  const reqSteps = listEl?._vSteps;
  if (!listEl || !Array.isArray(reqSteps) || reqSteps.length === 0) return;

  const totalLen = reqSteps.length;
  const totalHeight = Math.max(0, totalLen * STEP_ROW_PITCH - 4);
  let track = listEl.querySelector('.agy-hs-vscroll-track');
  let sliceEl = listEl.querySelector('.agy-hs-vscroll-slice');
  if (!track || !sliceEl) {
    listEl.innerHTML = `<div class="agy-hs-vscroll-track" style="height:${totalHeight}px;position:relative;overflow:hidden;"><div class="agy-hs-vscroll-slice" style="position:absolute;left:0;right:0;top:0;will-change:transform;"></div></div>`;
    track = listEl.firstElementChild;
    sliceEl = track?.firstElementChild;
    forceSlice = true;
  } else if (listEl._lastTotalLen !== totalLen) {
    track.style.height = `${totalHeight}px`;
    forceSlice = true;
  }

  const scrollTop = Math.max(0, listEl.scrollTop || 0);
  const startIdx = Math.max(0, Math.floor(scrollTop / STEP_ROW_PITCH) - 5);
  const endIdx = Math.min(totalLen, startIdx + 20);

  if (
    !forceSlice &&
    listEl._lastStartIdx === startIdx &&
    listEl._lastEndIdx === endIdx &&
    listEl._lastTotalLen === totalLen
  ) {
    return;
  }

  listEl._lastStartIdx = startIdx;
  listEl._lastEndIdx = endIdx;
  listEl._lastTotalLen = totalLen;

  sliceEl.style.transform = `translateY(${startIdx * STEP_ROW_PITCH}px)`;
  let rowsHtml = '';
  for (let i = startIdx; i < endIdx; i++) {
    rowsHtml += renderSingleStepRowHtml(reqSteps[i]);
  }
  sliceEl.innerHTML = rowsHtml;
}

/** 按需挂载或增量更新会话统计「高级显示」步骤列表（自动切换常规渲染与虚拟滚动） */
function mountOrUpdateSessionStepList(listEl, reqSteps = [], scrollToBottom = false) {
  if (!listEl) return;
  if (reqSteps.length === 0) {
    listEl._vSteps = null;
    listEl.innerHTML = `<div style="color:var(--muted-foreground,#8b949e);font-size:11.5px;text-align:center;padding:8px 0;">暂无模型请求步骤记录</div>`;
    return;
  }

  if (reqSteps.length <= VIRTUAL_STEP_THRESHOLD) {
    listEl._vSteps = null;
    const last = reqSteps[reqSteps.length - 1];
    const plainSig = `${reqSteps.length}:${last?.reqIndex || 0}:${last?.ttftSec || 0}:${last?.totalDurSec || 0}:${last?.outputTokens || 0}:${last?.totalTokens || 0}`;
    if (listEl._lastPlainSig !== plainSig || listEl.querySelector('.agy-hs-vscroll-track')) {
      listEl.innerHTML = reqSteps.map(renderSingleStepRowHtml).join('');
      listEl._lastPlainSig = plainSig;
    }
    if (scrollToBottom && !listEl._userScrolled) {
      listEl.scrollTop = listEl.scrollHeight;
    }
    return;
  }
  listEl._lastPlainSig = '';

  // 超过阈值时启用 O(1) 原位虚拟滚动
  listEl._vSteps = reqSteps;
  if (!listEl._vScrollBound) {
    listEl._vScrollBound = true;
    let scrollRaf = null;
    listEl.addEventListener(
      'scroll',
      () => {
        if (scrollRaf) return;
        scrollRaf = requestAnimationFrame(() => {
          scrollRaf = null;
          if (!listEl.isConnected) return;
          updateVirtualStepListSlice(listEl, false);
        });
      },
      { passive: true }
    );
  }

  const totalHeight = Math.max(0, reqSteps.length * STEP_ROW_PITCH - 4);
  updateVirtualStepListSlice(listEl, true);
  if (scrollToBottom && !listEl._userScrolled) {
    listEl.scrollTop = totalHeight;
    updateVirtualStepListSlice(listEl, true);
  }
}

module.exports = {
  STEP_ROW_PITCH,
  VIRTUAL_STEP_THRESHOLD,
  renderSingleStepRowHtml,
  updateVirtualStepListSlice,
  mountOrUpdateSessionStepList
};
