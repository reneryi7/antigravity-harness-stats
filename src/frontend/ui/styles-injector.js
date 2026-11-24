'use strict';

const { STYLE_ID } = require('../core/constants');
const CSS_TEXT = require('../styles/bundle');

/**
 * 注入 Harness Stats 全局样式表（幂等）
 */
function injectStyles() {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS_TEXT;
  (document.head || document.documentElement).appendChild(style);
}

module.exports = {
  STYLE_ID,
  injectStyles
};
