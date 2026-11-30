import { describe, expect, it, vi } from 'vitest';
import { buildPoolConfig, createDatabase, resolveSslConfig } from './client.js';

describe('db/client', () => {
  it('默认连接池参数与环境变量覆盖', () => {
    const defaults = buildPoolConfig('postgres://localhost:5432/test', { env: {} });
    expect(defaults).toMatchObject({
      connectionString: 'postgres://localhost:5432/test',
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    expect(defaults.ssl).toBeUndefined();

    const custom = buildPoolConfig('postgres://localhost:5432/test', {
      env: {
        DB_POOL_MAX: '25',
        DB_POOL_IDLE_TIMEOUT_MS: '60000',
        DB_POOL_CONNECTION_TIMEOUT_MS: '5000',
        DB_STATEMENT_TIMEOUT_MS: '15000',
        DB_SSL: 'no-verify',
      },
    });
    expect(custom).toMatchObject({
      max: 25,
      idleTimeoutMillis: 60_000,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 15_000,
      ssl: { rejectUnauthorized: false },
    });
  });

  it('resolveSslConfig 正确处理严格校验与禁用模式', () => {
    expect(resolveSslConfig(undefined)).toBeUndefined();
    expect(resolveSslConfig('disable')).toBeUndefined();
    expect(resolveSslConfig('require')).toEqual({ rejectUnauthorized: true });
    expect(resolveSslConfig('no-verify')).toEqual({ rejectUnauthorized: false });
  });

  it('createDatabase 注册 pool error 回调避免空闲连接异常崩溃进程', async () => {
    const onPoolError = vi.fn();
    const handle = createDatabase('postgres://localhost:5432/test', { onPoolError });
    expect(handle.pool.listenerCount('error')).toBeGreaterThanOrEqual(1);
    handle.pool.emit('error', new Error('connection terminated unexpectedly'));
    expect(onPoolError).toHaveBeenCalledTimes(1);
    await handle.close();
  });
});
