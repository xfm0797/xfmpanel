/**
 * 敏感字段脱敏：任务 DTO / 落库清洗 与 日志脱敏共用。
 *
 * 任一层级的 key 命中 SECRET_KEYS 即视为敏感。两套策略：
 *  - scrubSecrets：直接移除敏感字段（对外 DTO、落库前清洗，避免字段存在本身泄露）
 *  - maskSecrets：保留 key、把值替换为 ***（日志脱敏，保留结构便于排查）
 *  - maskStringSecrets：遮蔽字符串里 key=value / key: value 形式的密钥值（日志消息防御）
 */

export const SECRET_KEYS = new Set([
  'certPem', 'keyPem', 'chainPem', 'privateKey',
  'password', 'credentials', 'secret', 'token',
]);

/** 深拷贝并移除敏感字段（用于对外 DTO 与结果落库前清洗） */
export function scrubSecrets(value) {
  if (Array.isArray(value)) return value.map(scrubSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEYS.has(k)) continue;
      out[k] = scrubSecrets(v);
    }
    return out;
  }
  return value;
}

/** 深拷贝并把敏感字段的值替换为掩码（保留 key，便于日志保留结构） */
export function maskSecrets(value) {
  if (Array.isArray(value)) return value.map(maskSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEYS.has(k) ? '***' : maskSecrets(v);
    }
    return out;
  }
  return value;
}

// 匹配 message 中 key=value / key: value（含可选引号）形式的密钥值
const STRING_KEY_RE = /\b(password|passwd|pwd|secret|token|api[_-]?key|credentials)\b(\s*[:=]\s*)(["']?)([^\s,;"'&]+)\3/gi;

/** 遮蔽消息字符串里的密钥值，例如 "password=hunter2" → "password=***" */
export function maskStringSecrets(message) {
  if (typeof message !== 'string') return message;
  return message.replace(STRING_KEY_RE, (_m, key, sep, q) => `${key}${sep}${q}***${q}`);
}
