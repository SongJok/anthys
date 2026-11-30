import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { ConfigSectionKey, ConfigSectionMap, ConfigSections } from '../db/configSchema.js';
import type { EnterpriseMcpServerConfig } from '../types/mcp-and-sandbox.js';

const SENSITIVE_HEADER_KEY_PATTERN =
  /(?:^|[-_])(authorization|token|secret|api[-_]?key|key|password|passwd|cookie|credential)$/i;

export function isSensitiveHeaderKey(key: string): boolean {
  return SENSITIVE_HEADER_KEY_PATTERN.test(key.trim());
}

const PREFIX = 'enc:v1:';
const IV_BYTES = 12;

export interface SecretCipherOptions {
  masterKey?: string;
  previousKey?: string;
  env?: NodeJS.ProcessEnv;
}

function deriveAesKey(raw: string): Buffer {
  const trimmed = raw.trim();
  // Support 64-char hex or base64 32-byte key directly, otherwise SHA-256 stretch passphrase
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const b64 = Buffer.from(trimmed, 'base64');
  if (b64.length === 32 && trimmed.length >= 43) {
    return b64;
  }
  return createHash('sha256').update(trimmed, 'utf8').digest();
}

export class SecretCipher {
  private readonly primaryKey: Buffer | null;
  private readonly fallbackKey: Buffer | null;

  constructor(options: SecretCipherOptions = {}) {
    const env = options.env ?? process.env;
    const master = (options.masterKey ?? env.ENCRYPTION_MASTER_KEY ?? '').trim();
    const prev = (options.previousKey ?? env.ENCRYPTION_PREVIOUS_KEY ?? '').trim();
    this.primaryKey = master ? deriveAesKey(master) : null;
    this.fallbackKey = prev ? deriveAesKey(prev) : null;
  }

  public get enabled(): boolean {
    return this.primaryKey !== null;
  }

  public encrypt(plaintext: string): string {
    if (!this.primaryKey || !plaintext) return plaintext;
    if (plaintext.startsWith(PREFIX)) return plaintext;
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.primaryKey, iv);
    const encrypted = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return `${PREFIX}${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`;
  }

  public decrypt(value: string): string {
    if (!value || !value.startsWith(PREFIX)) return value;
    const rest = value.slice(PREFIX.length);
    const parts = rest.split(':');
    if (parts.length !== 3) {
      throw new Error('密文格式损坏，无法解密配置密钥');
    }
    const [ivB64, tagB64, dataB64] = parts;
    const iv = Buffer.from(ivB64!, 'base64url');
    const tag = Buffer.from(tagB64!, 'base64url');
    const ciphertext = Buffer.from(dataB64!, 'base64url');
    const candidates = [this.primaryKey, this.fallbackKey].filter(
      (k): k is Buffer => k !== null,
    );
    if (candidates.length === 0) {
      throw new Error('检测到加密配置项，但未设置 ENCRYPTION_MASTER_KEY');
    }
    let lastError: unknown;
    for (const key of candidates) {
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        const out = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        return out.toString('utf8');
      } catch (err) {
        lastError = err;
      }
    }
    throw new Error(
      `配置密钥解密失败（请检查 ENCRYPTION_MASTER_KEY / ENCRYPTION_PREVIOUS_KEY）: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }
}

function transformMcpServers(
  servers: EnterpriseMcpServerConfig[],
  fn: (val: string) => string,
): EnterpriseMcpServerConfig[] {
  return servers.map((server) => {
    if (!server.envOrHeaders) return server;
    const nextHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(server.envOrHeaders)) {
      nextHeaders[k] = isSensitiveHeaderKey(k) ? fn(v) : v;
    }
    return { ...server, envOrHeaders: nextHeaders };
  });
}

export function encryptConfigSection<K extends ConfigSectionKey>(
  key: K,
  value: ConfigSectionMap[K],
  cipher: SecretCipher,
): ConfigSectionMap[K] {
  if (!cipher.enabled) return value;
  if (key === 'dingtalk') {
    const ding = value as ConfigSectionMap['dingtalk'];
    return {
      ...ding,
      clientSecret: cipher.encrypt(ding.clientSecret),
    } as ConfigSectionMap[K];
  }
  if (key === 'llm') {
    const llm = value as ConfigSectionMap['llm'];
    return {
      ...llm,
      apiKey: cipher.encrypt(llm.apiKey),
    } as ConfigSectionMap[K];
  }
  if (key === 'mcpServers') {
    return transformMcpServers(
      value as ConfigSectionMap['mcpServers'],
      (v) => cipher.encrypt(v),
    ) as ConfigSectionMap[K];
  }
  return value;
}

export function decryptConfigSections(
  sections: ConfigSections,
  cipher: SecretCipher,
): ConfigSections {
  const next: ConfigSections = { ...sections };
  if (next.dingtalk) {
    next.dingtalk = {
      ...next.dingtalk,
      clientSecret: cipher.decrypt(next.dingtalk.clientSecret),
    };
  }
  if (next.llm) {
    next.llm = {
      ...next.llm,
      apiKey: cipher.decrypt(next.llm.apiKey),
    };
  }
  if (next.mcpServers) {
    next.mcpServers = transformMcpServers(next.mcpServers, (v) =>
      cipher.decrypt(v),
    );
  }
  return next;
}
