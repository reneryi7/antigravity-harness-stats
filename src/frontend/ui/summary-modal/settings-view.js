'use strict';

const {
  EXT_VERSION,
  MIN_COST_RATE_PER_MILLION,
  MAX_COST_RATE_PER_MILLION
} = require('../../core/constants');
const { appState } = require('../../core/state');
const { getSettings } = require('../../core/settings-store');
const { loadGlobalIndexCache } = require('../../engines/global-usage');
const { escapeHtmlAttr } = require('../../core/formatters');
const {
  collectHealthDiagnosticsSnapshot,
  renderHealthCardInnerHtml
} = require('./health-diagnostics');

function renderSwitchItemHtml(key, title, desc, checked) {
  const safeKey = escapeHtmlAttr(key);
  const labelId = `agy-hs-set-lbl-${safeKey}`;
  return `
    <div class="agy-hs-set-row">
      <div class="agy-hs-set-info">
        <span id="${labelId}" class="agy-hs-set-name">${escapeHtmlAttr(title)}</span>
        <span class="agy-hs-set-desc">${escapeHtmlAttr(desc)}</span>
      </div>
      <button type="button" role="switch" aria-checked="${checked ? 'true' : 'false'}" aria-labelledby="${labelId}" class="agy-hs-switch ${checked ? 'on' : ''}" data-hs-setting-toggle="${safeKey}"></button>
    </div>
  `;
}

function renderCostRateFieldHtml(rateKey, labelText, value) {
  const safeKey = escapeHtmlAttr(rateKey);
  const inputId = `agy-hs-cost-rate-${safeKey}`;
  return `
    <div class="agy-hs-cost-field">
      <label class="agy-hs-cost-field-lbl" for="${inputId}">${escapeHtmlAttr(labelText)}</label>
      <div class="agy-hs-cost-input-wrap">
        <span class="agy-hs-cost-unit-prefix" aria-hidden="true">$</span>
        <input
          id="${inputId}"
          type="number"
          class="agy-hs-num-input"
          min="${MIN_COST_RATE_PER_MILLION}"
          max="${MAX_COST_RATE_PER_MILLION}"
          step="0.001"
          inputmode="decimal"
          data-hs-cost-rate="${safeKey}"
          aria-describedby="agy-hs-cost-rate-hint"
          value="${escapeHtmlAttr(String(value))}"
        />
        <span class="agy-hs-cost-unit-suffix" aria-hidden="true">/1M</span>
      </div>
    </div>
  `;
}

/**
 * 渲染软件内可视化「⚙️ 扩展设置」视图（含纯本地费用估算单价表单与运行健康自检卡片）
 */
function renderSettingsViewHtml() {
  const s = getSettings();
  const indexedCount = Object.keys(loadGlobalIndexCache().convs || {}).length;
  const hasZhCompanion =
    typeof window !== 'undefined' && typeof window.__agyTranslateString === 'function';
  const healthSnap = collectHealthDiagnosticsSnapshot();

  const presetOptions = [
    { val: '24h', label: '最近 24h' },
    { val: '7d', label: '最近一周' },
    { val: '30d', label: '最近一个月' }
  ];

  const warnOptions = [
    { val: 15, label: '15.0%' },
    { val: 20, label: '20.0%' },
    { val: 30, label: '30.0%' }
  ];

  const rates = s.costRates || {};

  return `
    <div class="agy-hs-settings-wrap">
      <div class="agy-hs-set-grid">
        <section class="agy-hs-set-card">
          <div class="agy-hs-set-card-title">
            <span>统计与实时额度偏好</span>
            <span class="agy-hs-pill-tag">多窗口实时同步</span>
          </div>
          <div class="agy-hs-set-list">
            <div class="agy-hs-set-row">
              <div class="agy-hs-set-info">
                <span class="agy-hs-set-name">汇总面板默认时间范围</span>
                <span class="agy-hs-set-desc">每次启动打开「用量汇总」时默认选中的统计维度</span>
              </div>
              <div class="agy-hs-seg-group">
                ${presetOptions
                  .map(
                    (opt) =>
                      `<button type="button" class="agy-hs-seg-btn ${s.defaultSummaryPreset === opt.val ? 'active' : ''}" aria-pressed="${s.defaultSummaryPreset === opt.val ? 'true' : 'false'}" data-hs-setting-preset="${opt.val}">${opt.label}</button>`
                  )
                  .join('')}
              </div>
            </div>

            <div class="agy-hs-set-row">
              <div class="agy-hs-set-info">
                <span class="agy-hs-set-name">实时额度低余量预警阈值</span>
                <span class="agy-hs-set-desc">5h 或周额度低于该比例变为琥珀色提醒，低于 10.0% 自动升级为红色预警</span>
              </div>
              <div class="agy-hs-seg-group">
                ${warnOptions
                  .map(
                    (opt) =>
                      `<button type="button" class="agy-hs-seg-btn ${s.quotaWarnThreshold === opt.val ? 'active' : ''}" aria-pressed="${s.quotaWarnThreshold === opt.val ? 'true' : 'false'}" data-hs-setting-warn="${opt.val}">${opt.label}</button>`
                  )
                  .join('')}
              </div>
            </div>

            ${renderSwitchItemHtml(
              'maskAccountIdentity',
              '隐私保护模式（隐藏账号名称与邮箱）',
              '适配 Antigravity v2.38 录屏与投屏场景，开启后在配额浮窗、导出报表与诊断摘要中隐藏账号身份',
              s.maskAccountIdentity
            )}

            <div class="agy-hs-set-divider" aria-hidden="true"></div>

            ${renderSwitchItemHtml(
              'enableCostEstimate',
              '开启纯本地费用估算（默认关闭）',
              '仅按下方本地自定义单价 ($/1M tokens) 在看板 KPI 与模型分布中展示本地参考估算，不代表官方账单',
              s.enableCostEstimate
            )}

            <div class="agy-hs-cost-form" data-hs-cost-form="1"${s.enableCostEstimate ? '' : ' hidden'}>
              <p id="agy-hs-cost-rate-hint" class="agy-hs-cost-form-hint">
                纯本地持久化单价（单位 $/1M tokens，有效范围 ${MIN_COST_RATE_PER_MILLION} ~ ${MAX_COST_RATE_PER_MILLION}），修改即时生效且保留焦点
              </p>
              <div class="agy-hs-cost-fields-grid">
                ${renderCostRateFieldHtml('uncachedInput', '未命中输入', rates.uncachedInput)}
                ${renderCostRateFieldHtml('cacheRead', '缓存读取', rates.cacheRead)}
                ${renderCostRateFieldHtml('cacheWrite', '缓存写入', rates.cacheWrite)}
                ${renderCostRateFieldHtml('output', '输出 Token', rates.output)}
              </div>
            </div>
          </div>
        </section>

        <section class="agy-hs-set-card">
          <div class="agy-hs-set-card-title">
            <span>界面组件独立显隐控制</span>
            <span class="agy-hs-pill-tag">点击即时生效</span>
          </div>
          <div class="agy-hs-set-list">
            ${renderSwitchItemHtml(
              'showQuotaPill',
              '底部第 1 胶囊：账号额度 (5h / 周)',
              '在会话统计左侧简洁展示 5h 与周剩余额度，悬停浮窗支持高级显示查看 5h/本周 Token 消耗与各配额桶明细',
              s.showQuotaPill
            )}
            ${renderSwitchItemHtml(
              'showQuotaOnNewChat',
              '新建对话页保留账号额度胶囊',
              '关闭后空白新建对话界面将完全隐藏底栏；会话统计、Token 与上下文胶囊在新建页始终隐藏',
              s.showQuotaOnNewChat
            )}
            ${renderSwitchItemHtml(
              'showSessionPill',
              '底部第 2 胶囊：会话统计',
              '显示当前对话轮数、推理步数、流式 TPS、每步请求耗时与工具耗时 Top',
              s.showSessionPill
            )}
            ${renderSwitchItemHtml(
              'showTokenPill',
              '底部第 3 胶囊：Token 用量',
              '显示当前会话累计 Token、缓存命中率及各具体模型规格与性能拆分',
              s.showTokenPill
            )}
            ${renderSwitchItemHtml(
              'showContextPill',
              '底部第 4 胶囊：上下文已用',
              '优先基于服务端真实计数 (输入 + 输出) 展示上下文占用、剩余空间与 /compact 压缩感知',
              s.showContextPill
            )}
            ${renderSwitchItemHtml(
              'showContextTokensInPill',
              '上下文胶囊附带简写用量',
              '在底栏百分比右侧同时显示当前上下文 Token 简写（如 24.5% · 125.4K）',
              s.showContextTokensInPill
            )}
            ${renderSwitchItemHtml(
              'showTurnBadges',
              '每轮回复底部用量与时间徽标',
              '在每轮 AI 回复工具栏展示本轮累计消耗 Token 与完成时刻',
              s.showTurnBadges
            )}
            ${renderSwitchItemHtml(
              'showTopSummaryBtn',
              '顶栏「用量汇总」入口按钮',
              '隐藏后仍可随时按快捷键 Alt + Shift + S 打开汇总与本设置面板',
              s.showTopSummaryBtn
            )}
          </div>
        </section>
      </div>

      <section class="agy-hs-set-card agy-hs-health-card" data-hs-health-card="1" aria-label="扩展运行健康自检">
        ${renderHealthCardInnerHtml(healthSnap, {
          copySuccess: appState.summaryState.healthCopySuccess,
          maskAccountIdentity: s.maskAccountIdentity
        })}
      </section>

      <div class="agy-hs-set-footer">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
          <span class="agy-hs-pill-tag">扩展版本 <strong>v${escapeHtmlAttr(EXT_VERSION)}</strong></span>
          <span class="agy-hs-pill-tag">本地索引缓存 <strong data-hs-indexed-count="1">${indexedCount}</strong> 个会话</span>
          <span class="agy-hs-pill-tag">${hasZhCompanion ? '✓ 已与本地中文汉化补丁无损协同' : '独立原生运行模式'}</span>
        </div>
        <div class="agy-hs-set-actions">
          <button type="button" class="agy-hs-set-btn" data-hs-action="clear-cache">重建统计缓存</button>
          <button type="button" class="agy-hs-set-btn" data-hs-action="reset-settings">恢复默认设置</button>
        </div>
      </div>
    </div>
  `;
}

module.exports = {
  renderSettingsViewHtml
};
