/**
 * 任务敏感字段的加密落盘：AES-256-GCM。
 *
 * 主密钥优先读 XFMP_SECRET_KEY（64 位 hex，便于容器用 secret 注入），
 * 否则在 dataDir/master.key 生成并以 0600 落盘。密钥丢失时密文无法解密，
 * 调用方需捕获异常并降级（例如丢弃该任务的秘密、让任务失败提示重试）。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';

const ALGO = 'aes-256-gcm';
const IV_LEN = 12;
const TAG_LEN = 16;
const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;

function masterKeyPath() {
  return path.join(config.dataDir, 'master.key');
}

let cachedKey = null;

export function getMasterKey() {
  if (cachedKey) return cachedKey;

  const envKey = process.env.XFMP_SECRET_KEY;
  if (envKey && HEX_KEY_RE.test(envKey.trim())) {
    cachedKey = Buffer.from(envKey.trim(), 'hex');
    return cachedKey;
  }

  const file = masterKeyPath();
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (HEX_KEY_RE.test(raw)) {
      cachedKey = Buffer.from(raw, 'hex');
      return cachedKey;
    }
  }

  const key = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, key.toString('hex'), { mode: 0o600 });
  cachedKey = key;
  return cachedKey;
}

/** 加密任意字符串，返回 base64(iv + authTag + ciphertext) */
export function encryptSecret(plaintext) {
  const key = getMasterKey();
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv(ALGO, key, iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

/** 解密；密文被篡改或密钥不匹配时抛出 */
export function decryptSecret(payload) {
  const key = getMasterKey();
  const buf = Buffer.from(String(payload), 'base64');
  if (buf.length < IV_LEN + TAG_LEN) throw new Error('密文过短');
  const iv = buf.subarray(0, IV_LEN);
  const tag = buf.subarray(IV_LEN, IV_LEN + TAG_LEN);
  const enc = buf.subarray(IV_LEN + TAG_LEN);
  const decipher = crypto.createDecipheriv(ALGO, key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}
