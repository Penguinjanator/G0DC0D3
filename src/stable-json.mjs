import { createHash } from 'node:crypto';

// Shared value primitives must not depend on the tool broker or execution layer.
export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const stableJson = value => {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
  return JSON.stringify(value);
};
