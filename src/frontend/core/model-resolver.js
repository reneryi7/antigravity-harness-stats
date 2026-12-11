'use strict';

const modelParseCache = new Map();

/** 判断模型标识是否为有意义的真实型号（排除空值与内部枚举占位符） */
function isRealModelId(val) {
  if (!val || typeof val !== 'string') return false;
  const s = val.trim();
  return s.length > 0 && !s.startsWith('MODEL_PLACEHOLDER');
}

/** 规范化思考等级名称（如 "HIGH" -> "High", "medium" -> "Medium"） */
function formatThinkingLevel(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  const knownMap = {
    none: 'None',
    off: 'Off',
    minimal: 'Minimal',
    low: 'Low',
    medium: 'Medium',
    med: 'Medium',
    high: 'High',
    max: 'Max',
    xhigh: 'XHigh',
    extra_high: 'XHigh',
    'extra-high': 'XHigh',
    'extra high': 'XHigh',
    thinking: 'Thinking'
  };
  if (knownMap[lower]) return knownMap[lower];
  if (/^[a-z0-9_-]+$/i.test(trimmed)) {
    return trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();
  }
  return trimmed;
}

/**
 * 从显示名称或内部枚举中提取思考等级，并剥离冗余的显示外壳（如 "Gemini 4 Argon (High)"）
 */
function parseModelDisplayAndEffort(displayName, rawEnum, explicitEffort) {
  const cacheKey = `${displayName || ''}|${rawEnum || ''}|${explicitEffort || ''}`;
  const hit = modelParseCache.get(cacheKey);
  if (hit) return hit;

  let thinkingLevel = formatThinkingLevel(explicitEffort);
  let baseLabel = '';

  if (displayName && !String(displayName).startsWith('MODEL_PLACEHOLDER')) {
    const parenMatch = String(displayName).trim().match(/^(.*?)\s*\(([^()]+)\)\s*$/);
    if (parenMatch) {
      baseLabel = parenMatch[1].trim();
      if (!thinkingLevel) {
        thinkingLevel = formatThinkingLevel(parenMatch[2]);
      }
    } else {
      baseLabel = String(displayName).trim();
    }
  }

  if (rawEnum && typeof rawEnum === 'string' && !rawEnum.startsWith('MODEL_PLACEHOLDER')) {
    const cleaned = rawEnum.replace(/^MODEL_/, '');
    const enumEffortMatch = cleaned.match(
      /^(.*?)_(NONE|OFF|MINIMAL|LOW|MEDIUM|HIGH|EXTRA_HIGH|XHIGH|MAX|THINKING)$/i
    );
    if (enumEffortMatch) {
      if (!thinkingLevel) {
        thinkingLevel = formatThinkingLevel(enumEffortMatch[2]);
      }
      if (!baseLabel) {
        baseLabel = enumEffortMatch[1].toLowerCase().replace(/^(openai|anthropic|google)_/i, '').replace(/_/g, '-');
      }
    } else if (!baseLabel) {
      baseLabel = cleaned.toLowerCase().replace(/^(openai|anthropic|google)_/i, '').replace(/_/g, '-');
    }
  }

  const res = { baseLabel, thinkingLevel };
  if (modelParseCache.size > 500) modelParseCache.clear();
  modelParseCache.set(cacheKey, res);
  return res;
}

/**
 * 解析单次调用的官方具体型号 (exactModel) 与思考等级 (thinkingLevel)
 * 优先采用后端实际返回的 responseModel（如 gemini-4-argon-c / gemini-4-argon-trial / gemini-3.8-flash-n），
 * 彻底去除冗余的 "Gemini 4 Argon (High)" 等 UI 展示外壳。
 */
function resolveExactModelInfo({
  responseModel,
  modelDisplayName,
  rawModel,
  explicitEffort,
  enumFallback,
  latestFallbackModel
}) {
  const parsed = parseModelDisplayAndEffort(modelDisplayName, rawModel, explicitEffort);
  const thinkingLevel = parsed.thinkingLevel || enumFallback?.thinkingLevel || '';

  let exactModel = '';
  if (isRealModelId(responseModel)) {
    exactModel = responseModel.trim();
  } else if (enumFallback?.exactModel) {
    exactModel = enumFallback.exactModel;
  } else if (isRealModelId(rawModel)) {
    exactModel = parsed.baseLabel
      ? parsed.baseLabel.toLowerCase().replace(/\s+/g, '-')
      : rawModel.trim().toLowerCase().replace(/^model_/, '').replace(/_/g, '-');
  } else if (parsed.baseLabel) {
    exactModel = parsed.baseLabel.toLowerCase().replace(/\s+/g, '-');
  } else if (isRealModelId(latestFallbackModel)) {
    exactModel = latestFallbackModel;
  } else {
    exactModel = 'gemini';
  }

  return {
    exactModel,
    thinkingLevel
  };
}

/** 规范化可读模型名（将内部占位符映射为真实官方型号） */
function normalizeModelLabel(modelDisplayName, responseModel, rawModel, fallbackDisplay) {
  if (isRealModelId(responseModel)) {
    return responseModel.trim();
  }
  if (isRealModelId(modelDisplayName)) {
    return modelDisplayName.trim();
  }
  if (isRealModelId(fallbackDisplay)) {
    return fallbackDisplay.trim();
  }
  if (isRealModelId(rawModel)) {
    return rawModel.trim();
  }
  return responseModel || modelDisplayName || fallbackDisplay || rawModel || 'gemini';
}

module.exports = {
  isRealModelId,
  formatThinkingLevel,
  parseModelDisplayAndEffort,
  resolveExactModelInfo,
  normalizeModelLabel
};
