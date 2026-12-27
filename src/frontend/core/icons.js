'use strict';

/**
 * SVG 图标定义（DeepSeek Harness 视觉风格 + 实时额度胶囊 + 全局汇总与设置图标）
 */
const ICONS = {
  // 闪电/能量环图标（底栏最左侧：实时账号额度胶囊）
  quotaBolt: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" class="agy-hs-icon"><path d="M8.8 1.8L3.6 8.6h3.9l-.7 5.6 5.6-6.8H8.5l.3-5.6z"/></svg>`,
  // 仪表盘图标（会话统计）
  gauge: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" class="agy-hs-icon"><path d="M2.5 10.5a6 6 0 1 1 11 0"/><path d="M8 8l2.5-2.5"/><circle cx="8" cy="8" r="1" fill="currentColor" stroke="none"/></svg>`,
  // 数据库/硬币叠层图标（Token 用量）
  database: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" class="agy-hs-icon"><ellipse cx="8" cy="3.8" rx="5" ry="2"/><path d="M3 3.8v4.2c0 1.1 2.24 2 5 2s5-.9 5-2V3.8"/><path d="M3 8v4.2c0 1.1 2.24 2 5 2s5-.9 5-2V8"/></svg>`,
  // 高级显示切换图标（明细展开/收起图标）
  advanced: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" class="agy-hs-adv-icon"><path d="M2.5 4.5h7"/><path d="M2.5 8h5"/><path d="M2.5 11.5h5"/><path d="M11 6.5l2 2 2-2"/><path d="M13 4v4.5"/></svg>`,
  // 顶部全局使用汇总柱状图图标
  chart: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" class="agy-hs-top-icon"><rect x="2" y="9" width="2.6" height="5" rx="0.8"/><rect x="6.7" y="5.5" width="2.6" height="8.5" rx="0.8"/><rect x="11.4" y="2.2" width="2.6" height="11.8" rx="0.8"/></svg>`,
  // 设置齿轮图标（汇总弹窗内切换扩展设置视图）
  settings: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="2.2"/><path d="M13.2 9a1.1 1.1 0 0 0 .22 1.2l.04.04a1.33 1.33 0 1 1-1.88 1.88l-.04-.04a1.1 1.1 0 0 0-1.2-.22 1.1 1.1 0 0 0-.67 1.01V13a1.33 1.33 0 1 1-2.66 0v-.06a1.1 1.1 0 0 0-.72-1.01 1.1 1.1 0 0 0-1.2.22l-.04.04a1.33 1.33 0 1 1-1.88-1.88l.04-.04a1.1 1.1 0 0 0 .22-1.2 1.1 1.1 0 0 0-1.01-.67H2.5a1.33 1.33 0 1 1 0-2.66h.06a1.1 1.1 0 0 0 1.01-.72 1.1 1.1 0 0 0-.22-1.2l-.04-.04a1.33 1.33 0 1 1 1.88-1.88l.04.04a1.1 1.1 0 0 0 1.2.22h.05A1.1 1.1 0 0 0 7.15 2.1V2a1.33 1.33 0 1 1 2.66 0v.06a1.1 1.1 0 0 0 .67 1.01 1.1 1.1 0 0 0 1.2-.22l.04-.04a1.33 1.33 0 1 1 1.88 1.88l-.04.04a1.1 1.1 0 0 0-.22 1.2v.05a1.1 1.1 0 0 0 1.01.67h.15a1.33 1.33 0 1 1 0 2.66h-.06a1.1 1.1 0 0 0-1.01.67z"/></svg>`,
  // 关闭弹窗图标
  close: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>`,
  // 刷新图标
  refresh: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 1 1-1.45-3.72"/><path d="M13.5 2.5v2.7h-2.7"/></svg>`,
  // 复制图标
  copy: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M3.5 10.5H3a1.5 1.5 0 0 1-1.5-1.5V3A1.5 1.5 0 0 1 3 1.5h6a1.5 1.5 0 0 1 1.5 1.5v.5"/></svg>`,
  // 勾选图标
  check: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 8.4l3.1 3.1 6.5-6.8"/></svg>`,
  // 日历/热力图图标
  calendar: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="12" height="11" rx="2"/><path d="M2 6.5h12"/><path d="M5.5 1.8v2.4M10.5 1.8v2.4"/></svg>`,
  // 配额时钟图标
  quota: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" class="agy-hs-icon"><circle cx="8" cy="8" r="5.8"/><path d="M8 4.6v3.6l2.5 1.5"/></svg>`,
  // 子代理/协同图标
  subagent: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="3.5" r="1.8"/><circle cx="3.5" cy="12" r="1.8"/><circle cx="12.5" cy="12" r="1.8"/><path d="M8 5.3v2.5M8 7.8l-3.6 2.7M8 7.8l3.6 2.7"/></svg>`,
  // 下载/导出图标
  download: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2v7.6"/><path d="M5.2 7.2L8 10l2.8-2.8"/><path d="M2.5 11.2v1.3a1.2 1.2 0 0 0 1.2 1.2h8.6a1.2 1.2 0 0 0 1.2-1.2v-1.3"/></svg>`,
  // 跳转会话图标
  jump: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 3.5H4a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 4 13.5h7a1.5 1.5 0 0 0 1.5-1.5V9.5"/><path d="M9.5 2.5h4v4"/><path d="M13.5 2.5L7.5 8.5"/></svg>`,
  // 运行健康自检脉搏图标
  activity: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.8 8.5h2.6l1.7-4.5 3 8 1.9-4.5h3.2"/></svg>`,
  // 环形进度图标（上下文使用与额度指示）
  ring(fraction) {
    const clamped = Math.max(0, Math.min(1, Number(fraction) || 0));
    const r = 5.6;
    const c = (2 * Math.PI * r).toFixed(2);
    const offset = (2 * Math.PI * r * (1 - clamped)).toFixed(2);
    return `<svg viewBox="0 0 16 16" class="agy-hs-icon agy-hs-ring"><circle cx="8" cy="8" r="${r}" fill="none" stroke="currentColor" stroke-width="1.8" class="agy-hs-ring-track"/><circle cx="8" cy="8" r="${r}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${offset}" class="agy-hs-ring-fill"/></svg>`;
  }
};

module.exports = { ICONS };
