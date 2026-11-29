/** 跨实例共享状态：消息去重、旁听缓冲与冷却在故障接管后仍需生效 */

export interface SqlQueryResult<T> {
  rows: T[];
  rowCount: number | null;
}

export interface SqlQueryable {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<SqlQueryResult<T>>;
}

export interface SharedStateStore {
  /** 原子领取一个 key；已存在且未过期时返回 false（用于跨实例消息去重） */
  claim(key: string, ttlSeconds: number): Promise<boolean>;
  /** 原子领取 key 并写入初始值，避免先 claim 再 setJson 的换主竞态 */
  claimJson?(
    key: string,
    value: unknown,
    ttlSeconds: number,
  ): Promise<boolean>;
  getJson<T>(key: string): Promise<T | null>;
  setJson(key: string, value: unknown, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
  /** 原子递增固定时间窗口计数器并返回最新值；首次写入或过期后重置为 delta */
  incrementWindow?(
    key: string,
    ttlSeconds: number,
    delta?: number,
  ): Promise<number>;
  /** 原子读取并删除未过期的值（用于跨实例一次性票据消费） */
  takeJson?<T>(key: string): Promise<T | null>;
  /** 仅删除持有指定 owner 的未过期领取票据，避免旧实例误释放新锁 */
  releaseClaim?(key: string, owner: string): Promise<void>;
  /** 仅续期持有指定 owner 的未过期锁，过期或换主后返回 false */
  renewClaim?(key: string, owner: string, ttlSeconds: number): Promise<boolean>;
  /** 仅更新持有指定 owner 的未过期锁，用于把投递标记与锁 owner 原子绑定 */
  updateClaimJson?(
    key: string,
    owner: string,
    value: unknown,
    ttlSeconds: number,
  ): Promise<boolean>;
  /** 物理删除已过期行，返回删除数量；用于周期清理避免表膨胀 */
  deleteExpired?(): Promise<number>;
}

const TABLE = 'cluster_shared_state';

/**
 * 基于 PostgreSQL 的共享状态表。
 * claim 使用 INSERT ... ON CONFLICT ... WHERE 保证多实例只有一个能拿到 key。
 */
export class PgSharedStateStore implements SharedStateStore {
  constructor(private readonly db: SqlQueryable) {}

  public async claim(key: string, ttlSeconds: number): Promise<boolean> {
    const result = await this.db.query<{ key: string }>(
      `INSERT INTO ${TABLE} (key, value, expires_at)
       VALUES ($1, '{}'::jsonb, now() + ($2::numeric * interval '1 second'))
       ON CONFLICT (key) DO UPDATE
         SET value = '{}'::jsonb,
             expires_at = EXCLUDED.expires_at,
             updated_at = now()
         WHERE ${TABLE}.expires_at IS NULL
            OR ${TABLE}.expires_at <= now()
       RETURNING key`,
      [key, ttlSeconds],
    );
    return result.rows.length > 0;
  }

  public async claimJson(
    key: string,
    value: unknown,
    ttlSeconds: number,
  ): Promise<boolean> {
    const result = await this.db.query<{ key: string }>(
      `INSERT INTO ${TABLE} (key, value, expires_at)
       VALUES ($1, $2::jsonb, now() + ($3::numeric * interval '1 second'))
       ON CONFLICT (key) DO UPDATE
         SET value = EXCLUDED.value,
             expires_at = EXCLUDED.expires_at,
             updated_at = now()
         WHERE ${TABLE}.expires_at IS NULL
            OR ${TABLE}.expires_at <= now()
       RETURNING key`,
      [key, value, ttlSeconds],
    );
    return result.rows.length > 0;
  }

  public async getJson<T>(key: string): Promise<T | null> {
    const result = await this.db.query<{ value: T }>(
      `SELECT value FROM ${TABLE}
       WHERE key = $1
         AND (expires_at IS NULL OR expires_at > now())`,
      [key],
    );
    return result.rows[0]?.value ?? null;
  }

  public async setJson(
    key: string,
    value: unknown,
    ttlSeconds?: number,
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO ${TABLE} (key, value, expires_at)
       VALUES (
         $1,
         $2::jsonb,
         CASE WHEN $3::double precision IS NULL THEN NULL
              ELSE now() + ($3::double precision * interval '1 second') END
       )
       ON CONFLICT (key) DO UPDATE
         SET value = EXCLUDED.value,
             expires_at = EXCLUDED.expires_at,
             updated_at = now()`,
      [key, JSON.stringify(value), ttlSeconds ?? null],
    );
  }

  public async delete(key: string): Promise<void> {
    await this.db.query(`DELETE FROM ${TABLE} WHERE key = $1`, [key]);
  }

  public async incrementWindow(
    key: string,
    ttlSeconds: number,
    delta = 1,
  ): Promise<number> {
    const step = Math.max(1, Math.trunc(delta));
    const result = await this.db.query<{ count: string | number }>(
      `INSERT INTO ${TABLE} (key, value, expires_at)
       VALUES (
         $1,
         jsonb_build_object('count', $2::bigint),
         now() + ($3::double precision * interval '1 second')
       )
       ON CONFLICT (key) DO UPDATE
         SET value = CASE
               WHEN ${TABLE}.expires_at IS NOT NULL AND ${TABLE}.expires_at <= now()
                 THEN jsonb_build_object('count', $2::bigint)
               ELSE jsonb_build_object(
                 'count',
                 COALESCE((${TABLE}.value->>'count')::bigint, 0) + $2::bigint
               )
             END,
             expires_at = CASE
               WHEN ${TABLE}.expires_at IS NOT NULL AND ${TABLE}.expires_at <= now()
                 THEN EXCLUDED.expires_at
               ELSE ${TABLE}.expires_at
             END,
             updated_at = now()
       RETURNING (value->>'count')::bigint AS count`,
      [key, step, ttlSeconds],
    );
    return Number(result.rows[0]?.count ?? step);
  }

  public async updateClaimJson(
    key: string,
    owner: string,
    value: unknown,
    ttlSeconds: number,
  ): Promise<boolean> {
    const result = await this.db.query<{ key: string }>(
      `UPDATE ${TABLE}
       SET value = $3::jsonb,
           expires_at = now() + ($4::numeric * interval '1 second'),
           updated_at = now()
       WHERE key = $1
         AND value->>'owner' = $2
         AND (expires_at IS NULL OR expires_at > now())
       RETURNING key`,
      [key, owner, value, ttlSeconds],
    );
    return result.rows.length > 0;
  }

  public async takeJson<T>(key: string): Promise<T | null> {
    const result = await this.db.query<{ value: T }>(
      `DELETE FROM ${TABLE}
       WHERE key = $1
         AND (expires_at IS NULL OR expires_at > now())
       RETURNING value`,
      [key],
    );
    return result.rows[0]?.value ?? null;
  }

  public async releaseClaim(key: string, owner: string): Promise<void> {
    await this.db.query(
      `DELETE FROM ${TABLE}
       WHERE key = $1
         AND value->>'owner' = $2
         AND (expires_at IS NULL OR expires_at > now())`,
      [key, owner],
    );
  }

  public async renewClaim(
    key: string,
    owner: string,
    ttlSeconds: number,
  ): Promise<boolean> {
    const result = await this.db.query<{ key: string }>(
      `UPDATE ${TABLE}
       SET expires_at = now() + ($3::numeric * interval '1 second'),
           updated_at = now()
       WHERE key = $1
         AND value->>'owner' = $2
         AND (expires_at IS NULL OR expires_at > now())
       RETURNING key`,
      [key, owner, ttlSeconds],
    );
    return result.rows.length > 0;
  }

  public async deleteExpired(): Promise<number> {
    const result = await this.db.query(
      `DELETE FROM ${TABLE}
       WHERE expires_at IS NOT NULL AND expires_at <= now()`,
    );
    return result.rowCount ?? 0;
  }
}

/** 单实例或测试用的内存实现，行为与 PG 版保持一致 */
export class MemorySharedStateStore implements SharedStateStore {
  private readonly entries = new Map<
    string,
    { value: unknown; expiresAt: number | null }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  public async claim(key: string, ttlSeconds: number): Promise<boolean> {
    const current = this.read(key);
    if (current) return false;
    this.entries.set(key, {
      value: {},
      expiresAt: this.now() + Math.max(1, Math.trunc(ttlSeconds)) * 1000,
    });
    return true;
  }

  public async claimJson(
    key: string,
    value: unknown,
    ttlSeconds: number,
  ): Promise<boolean> {
    if (this.read(key)) return false;
    this.entries.set(key, {
      value,
      expiresAt: this.now() + Math.max(1, Math.trunc(ttlSeconds)) * 1_000,
    });
    return true;
  }

  public async getJson<T>(key: string): Promise<T | null> {
    return (this.read(key)?.value as T | undefined) ?? null;
  }

  public async setJson(
    key: string,
    value: unknown,
    ttlSeconds?: number,
  ): Promise<void> {
    this.entries.set(key, {
      value,
      expiresAt:
        ttlSeconds != null ? this.now() + ttlSeconds * 1000 : null,
    });
  }

  public async delete(key: string): Promise<void> {
    this.entries.delete(key);
  }

  public async incrementWindow(
    key: string,
    ttlSeconds: number,
    delta = 1,
  ): Promise<number> {
    const step = Math.max(1, Math.trunc(delta));
    const current = this.read(key);
    if (!current) {
      this.entries.set(key, {
        value: { count: step },
        expiresAt: this.now() + ttlSeconds * 1000,
      });
      return step;
    }
    const existing =
      typeof (current.value as { count?: unknown })?.count === 'number'
        ? (current.value as { count: number }).count
        : 0;
    const next = existing + step;
    current.value = { count: next };
    return next;
  }

  public async takeJson<T>(key: string): Promise<T | null> {
    const entry = this.read(key);
    if (!entry) return null;
    this.entries.delete(key);
    return entry.value as T;
  }

  public async releaseClaim(key: string, owner: string): Promise<void> {
    const entry = this.read(key);
    if (!entry) return;
    const value = entry.value as { owner?: unknown } | null;
    if (value?.owner === owner) this.entries.delete(key);
  }

  public async renewClaim(
    key: string,
    owner: string,
    ttlSeconds: number,
  ): Promise<boolean> {
    const entry = this.read(key);
    if (!entry) return false;
    const value = entry.value as { owner?: unknown } | null;
    if (value?.owner !== owner) return false;
    entry.expiresAt = this.now() + Math.max(1, Math.trunc(ttlSeconds)) * 1_000;
    return true;
  }

  public async updateClaimJson(
    key: string,
    owner: string,
    value: unknown,
    ttlSeconds: number,
  ): Promise<boolean> {
    const entry = this.read(key);
    if (!entry) return false;
    const current = entry.value as { owner?: unknown } | null;
    if (current?.owner !== owner) return false;
    entry.value = value;
    entry.expiresAt = this.now() + Math.max(1, Math.trunc(ttlSeconds)) * 1_000;
    return true;
  }

  public async deleteExpired(): Promise<number> {
    const now = this.now();
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt !== null && entry.expiresAt <= now) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  private read(
    key: string,
  ): { value: unknown; expiresAt: number | null } | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== null && entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }
}
