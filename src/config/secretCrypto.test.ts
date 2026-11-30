import { describe, expect, it } from 'vitest';
import {
  SecretCipher,
  decryptConfigSections,
  encryptConfigSection,
} from './secretCrypto.js';

describe('SecretCipher & config encryption at rest', () => {
  it('未配置主密钥时保持明文透明直通', () => {
    const cipher = new SecretCipher({ env: {} });
    expect(cipher.enabled).toBe(false);
    expect(cipher.encrypt('secret-123')).toBe('secret-123');
    expect(cipher.decrypt('secret-123')).toBe('secret-123');
  });

  it('配置 ENCRYPTION_MASTER_KEY 后加解密往返一致且支持密文轮换', () => {
    const oldCipher = new SecretCipher({ masterKey: 'old-master-passphrase' });
    const encryptedOld = oldCipher.encrypt('sk-real-secret-value');
    expect(encryptedOld.startsWith('enc:v1:')).toBe(true);
    expect(encryptedOld).not.toContain('sk-real-secret-value');

    const rotated = new SecretCipher({
      masterKey: 'new-master-passphrase',
      previousKey: 'old-master-passphrase',
    });
    expect(rotated.decrypt(encryptedOld)).toBe('sk-real-secret-value');
    // 兼容历史未加密明文
    expect(rotated.decrypt('legacy-plaintext')).toBe('legacy-plaintext');
  });

  it('encryptConfigSection / decryptConfigSections 保护 dingtalk、llm 与 mcpServers 敏感字段', () => {
    const cipher = new SecretCipher({
      masterKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    });
    const encryptedDing = encryptConfigSection(
      'dingtalk',
      {
        clientId: 'app-id',
        clientSecret: 'app-secret',
        robotCode: 'robot-code',
        aiCardTemplateId: '',
        adminStaffIds: ['admin-1'],
        dwsCliEnabled: false,
        webSearchEnabled: true,
      },
      cipher,
    );
    expect(encryptedDing.clientSecret.startsWith('enc:v1:')).toBe(true);

    const encryptedMcp = encryptConfigSection(
      'mcpServers',
      [
        {
          id: 'ent',
          name: '企业中台',
          domain: 'general',
          transport: 'streamable-http',
          endpointOrCommand: 'https://mcp.example.com',
          envOrHeaders: {
            authorization: 'Bearer token-abc',
            'x-region': 'cn-north',
          },
          timeoutMs: 30_000,
          maxResultChars: 16_000,
          enabled: true,
        },
      ],
      cipher,
    );
    expect(encryptedMcp[0]?.envOrHeaders?.authorization?.startsWith('enc:v1:')).toBe(true);
    expect(encryptedMcp[0]?.envOrHeaders?.['x-region']).toBe('cn-north');

    const decrypted = decryptConfigSections(
      { dingtalk: encryptedDing, mcpServers: encryptedMcp },
      cipher,
    );
    expect(decrypted.dingtalk?.clientSecret).toBe('app-secret');
    expect(decrypted.mcpServers?.[0]?.envOrHeaders?.authorization).toBe('Bearer token-abc');
  });
});
