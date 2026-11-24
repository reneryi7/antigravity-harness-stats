/**
 * 开发/单测期样式聚合回退加载器（生产构建时由 scripts/build/bundle-compiler.js 直接内联纯 CSS 文本）
 */

'use strict';

const fs = require('fs');
const path = require('path');

const CSS_FILES = [
  'base.css',
  'popover.css',
  'top-button.css',
  'summary-modal.css',
  'summary-charts.css',
  'settings-panel.css'
];

module.exports = CSS_FILES.map((file) => {
  try {
    return fs.readFileSync(path.join(__dirname, file), 'utf8');
  } catch {
    return '';
  }
}).join('\n');
