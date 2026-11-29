import { describe, expect, it } from 'vitest';
import {
  MemorySharedStateStore,
  PgSharedStateStore,
  type SqlQueryable,
} from './SharedStateStore.js';

describe('MemorySharedStateStore', () => {
  it('claim 只成功一次并受 TTL 约束', async () => {
    let now = 1_000;
    const store = new MemorySharedStateStore(() => now);
    await expect(store.claim('msg-1', 10)).resolves.toBe(true);
    await expect(store.claim('msg-1', 10)).resolves.toBe(false);
    now = 12_000;
    await expect(store.claim('msg-1', 10)).resolves.toBe(true);
  });

  it('JSON 读写与删除', async () => {
    const store = new MemorySharedStateStore();
    await store.setJson('state', { a: 1 });
    await expect(store.getJson('state')).resolves.toEqual({ a: 1 });
    await store.delete('state');
    await expect(store.getJson('state')).resolves.toBeNull();
  });

  it('incrementWindow 在窗口内原子累加，过期后自动归零重置', async () => {
    let now = 10_000;
    const store = new MemorySharedStateStore(() => now);
    await expect(store.incrementWindow('quota:a', 60)).resolves.toBe(1);
    await expect(store.incrementWindow('quota:a', 60)).resolves.toBe(2);
    await expect(store.incrementWindow('quota:a', 60, 3)).resolves.toBe(5);
    await expect(store.getJson('quota:a')).resolves.toEqual({ count: 5 });

    now += 61_000;
    await expect(store.incrementWindow('quota:a', 60)).resolves.toBe(1);
  });

  it('takeJson 原子消费未过期数据，第二次读取或过期后返回 null', async () => {
    let now = 5_000;
    const store = new MemorySharedStateStore(() => now);
    await store.setJson('ticket:1', { ok: true }, 30);
    await expect(store.takeJson('ticket:1')).resolves.toEqual({ ok: true });
    await expect(store.takeJson('ticket:1')).resolves.toBeNull();

    await store.setJson('ticket:2', { ok: true }, 10);
    now += 11_000;
    await expect(store.takeJson('ticket:2')).resolves.toBeNull();
  });

  it('releaseClaim 只释放匹配 owner，不误删替换后的锁', async () => {
    const store = new MemorySharedStateStore(() => 1_000);
    await store.setJson('lock:1', { owner: 'owner-a' }, 10);
    await store.releaseClaim('lock:1', 'owner-b');
    await expect(store.getJson('lock:1')).resolves.toEqual({ owner: 'owner-a' });

    await store.setJson('lock:1', { owner: 'owner-b' }, 10);
    await store.releaseClaim('lock:1', 'owner-a');
    await expect(store.getJson('lock:1')).resolves.toEqual({ owner: 'owner-b' });
    await store.releaseClaim('lock:1', 'owner-b');
    await expect(store.getJson('lock:1')).resolves.toBeNull();
  });

  it('releaseClaim 不释放已过期票据', async () => {
    let now = 1_000;
    const store = new MemorySharedStateStore(() => now);
    await store.setJson('lock:1', { owner: 'owner-a' }, 1);
    now = 2_000;
    await store.releaseClaim('lock:1', 'owner-a');
    await expect(store.getJson('lock:1')).resolves.toBeNull();

    await store.setJson('lock:1', { owner: 'owner-b' }, 10);
    await store.releaseClaim('lock:1', 'owner-a');
    await expect(store.getJson('lock:1')).resolves.toEqual({ owner: 'owner-b' });
  });
  it('claimJson 原子保存 owner，过期前不会被其他实例覆盖', async () => {
    let now = 1_000;
    const store = new MemorySharedStateStore(() => now);
    await expect(
      store.claimJson('lock:1', { owner: 'owner-a' }, 1),
    ).resolves.toBe(true);
    await expect(
      store.claimJson('lock:1', { owner: 'owner-b' }, 10),
    ).resolves.toBe(false);
    await expect(store.getJson('lock:1')).resolves.toEqual({ owner: 'owner-a' });

    now = 2_000;
    await expect(
      store.claimJson('lock:1', { owner: 'owner-b' }, 10),
    ).resolves.toBe(true);
    await expect(store.getJson('lock:1')).resolves.toEqual({ owner: 'owner-b' });
  });

  it('renewClaim 只续期匹配 owner 且未过期的锁', async () => {
    let now = 1_000;
    const store = new MemorySharedStateStore(() => now);
    await store.setJson('lock:1', { owner: 'owner-a' }, 1);

    await expect(store.renewClaim('lock:1', 'owner-b', 10)).resolves.toBe(false);
    await expect(store.renewClaim('lock:1', 'owner-a', 10)).resolves.toBe(true);
    now = 10_000;
    await expect(store.getJson('lock:1')).resolves.toEqual({ owner: 'owner-a' });
    now = 11_000;
    await expect(store.renewClaim('lock:1', 'owner-a', 10)).resolves.toBe(false);
  });

  it('setJson TTL 0 立即过期，与 PG 语义一致', async () => {
    let now = 5_000;
    const store = new MemorySharedStateStore(() => now);
    await store.setJson('zero-ttl', { a: 1 }, 0);
    await expect(store.getJson('zero-ttl')).resolves.toBeNull();
  });

  it('claim TTL 0 规范化为最小 1 秒', async () => {
    let now = 1_000;
    const store = new MemorySharedStateStore(() => now);
    await expect(store.claim('zero-claim', 0)).resolves.toBe(true);
    await expect(store.claim('zero-claim', 0)).resolves.toBe(false);
    now = 1_999;
    await expect(store.claim('zero-claim', 0)).resolves.toBe(false);
    now = 2_000;
    await expect(store.claim('zero-claim', 0)).resolves.toBe(true);
  });

  it('deleteExpired 物理删除过期行并返回数量', async () => {
    let now = 1_000;
    const store = new MemorySharedStateStore(() => now);
    await store.setJson('live', { a: 1 }, 60);
    await store.setJson('dead-1', { b: 2 }, 1);
    await store.setJson('dead-2', { c: 3 }, 1);
    await store.setJson('permanent', { d: 4 });
    now = 3_000;
    await expect(store.deleteExpired()).resolves.toBe(2);
    await expect(store.getJson('live')).resolves.toEqual({ a: 1 });
    await expect(store.getJson('permanent')).resolves.toEqual({ d: 4 });
    await expect(store.deleteExpired()).resolves.toBe(0);
  });
});

describe('PgSharedStateStore', () => {
  it('claim 通过 ON CONFLICT 原子领取', async () => {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const db = {
      async query<T>(text: string, values?: unknown[]) {
        calls.push({ text, values });
        return {
          rows: (values?.[0] === 'taken' ? [] : [{ key: 'x' }]) as T[],
          rowCount: 1,
        };
      },
    } as SqlQueryable;
    const store = new PgSharedStateStore(db);
    await expect(store.claim('free', 60)).resolves.toBe(true);
    await expect(store.claim('taken', 60)).resolves.toBe(false);
    expect(calls[0]?.text).toContain('ON CONFLICT (key) DO UPDATE');
    expect(calls[0]?.values).toEqual(['free', 60]);
  });

  it('读取消过期的 key，写入支持 TTL', async () => {
    const queries: string[] = [];
    const db = {
      async query<T>(text: string) {
        queries.push(text);
        return { rows: [{ value: { ok: true } }] as T[], rowCount: 1 };
      },
    } as SqlQueryable;
    const store = new PgSharedStateStore(db);
    await expect(store.getJson('state')).resolves.toEqual({ ok: true });
    await store.setJson('state', { a: 1 }, 30);
    expect(queries[0]).toContain('expires_at > now()');
    expect(queries[1]).toContain('interval');
  });

  it('incrementWindow 与 takeJson 生成原子 SQL', async () => {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const db = {
      async query<T>(text: string, values?: unknown[]) {
        calls.push({ text, values });
        if (text.includes('RETURNING (value->>')) {
          return { rows: [{ count: '3' }] as T[], rowCount: 1 };
        }
        return { rows: [{ value: { ticket: 'ok' } }] as T[], rowCount: 1 };
      },
    } as SqlQueryable;
    const store = new PgSharedStateStore(db);

    await expect(store.incrementWindow('q:hour', 3600, 1)).resolves.toBe(3);
    expect(calls[0]?.text).toContain('ON CONFLICT (key) DO UPDATE');
    expect(calls[0]?.values).toEqual(['q:hour', 1, 3600]);

    await expect(store.takeJson('sse_ticket:abc')).resolves.toEqual({
      ticket: 'ok',
    });
    expect(calls[1]?.text).toContain('DELETE FROM cluster_shared_state');
    expect(calls[1]?.text).toContain('RETURNING value');
  });

  it('releaseClaim SQL 同时校验 owner 与未过期条件', async () => {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const db = {
      async query<T>(text: string, values?: unknown[]) {
        calls.push({ text, values });
        return { rows: [] as T[], rowCount: 0 };
      },
    } as SqlQueryable;
    const store = new PgSharedStateStore(db);
    await store.releaseClaim('activation:reply-lock:abc', 'owner-a');

    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain('DELETE FROM cluster_shared_state');
    expect(calls[0]?.text).toContain("value->>'owner' = $2");
    expect(calls[0]?.text).toContain('expires_at IS NULL OR expires_at > now()');
    expect(calls[0]?.values).toEqual(['activation:reply-lock:abc', 'owner-a']);
  });

  it('claimJson SQL 通过 ON CONFLICT 原子写入 owner', async () => {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const db = {
      async query<T>(text: string, values?: unknown[]) {
        calls.push({ text, values });
        return { rows: [{ key: 'lock:1' }] as T[], rowCount: 1 };
      },
    } as SqlQueryable;
    const store = new PgSharedStateStore(db);

    await expect(
      store.claimJson('lock:1', { owner: 'owner-a' }, 10),
    ).resolves.toBe(true);
    expect(calls[0]?.text).toContain('INSERT INTO cluster_shared_state');
    expect(calls[0]?.text).toContain('$2::jsonb');
    expect(calls[0]?.text).toContain('ON CONFLICT (key) DO UPDATE');
    expect(calls[0]?.values).toEqual(['lock:1', { owner: 'owner-a' }, 10]);
  });

  it('renewClaim SQL 同时校验 owner 与未过期条件', async () => {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const db = {
      async query<T>(text: string, values?: unknown[]) {
        calls.push({ text, values });
        return { rows: [{ key: 'activation:reply-lock:abc' }] as T[], rowCount: 1 };
      },
    } as SqlQueryable;
    const store = new PgSharedStateStore(db);

    await expect(
      store.renewClaim('activation:reply-lock:abc', 'owner-a', 30),
    ).resolves.toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain('UPDATE cluster_shared_state');
    expect(calls[0]?.text).toContain("value->>'owner' = $2");
    expect(calls[0]?.text).toContain('expires_at IS NULL OR expires_at > now()');
    expect(calls[0]?.values).toEqual([
      'activation:reply-lock:abc',
      'owner-a',
      30,
    ]);
  });

  it('deleteExpired 生成删除过期行的 SQL', async () => {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const db = {
      async query<T>(text: string, values?: unknown[]) {
        calls.push({ text, values });
        return { rows: [] as T[], rowCount: 7 };
      },
    } as SqlQueryable;
    const store = new PgSharedStateStore(db);

    await expect(store.deleteExpired()).resolves.toBe(7);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain('DELETE FROM cluster_shared_state');
    expect(calls[0]?.text).toContain('expires_at IS NOT NULL');
    expect(calls[0]?.text).toContain('expires_at <= now()');
  });
});
