import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as schema from './schemaIndex.js';

export type Database = NodePgDatabase<typeof schema>;

export interface DatabaseHandle {
  db: Database;
  pool: pg.Pool;
  close(): Promise<void>;
}

export interface DatabasePoolOptions {
  max?: number;
  idleTimeoutMs?: number;
  connectionTimeoutMs?: number;
  statementTimeoutMs?: number;
  ssl?: pg.PoolConfig['ssl'];
  onPoolError?: (error: Error) => void;
  env?: NodeJS.ProcessEnv;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Math.trunc(Number(raw));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function optionalPositiveInt(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const parsed = Math.trunc(Number(raw));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function resolveSslConfig(
  raw: string | undefined,
): pg.PoolConfig['ssl'] | undefined {
  const mode = (raw ?? '').trim().toLowerCase();
  if (!mode || mode === 'false' || mode === '0' || mode === 'disable') {
    return undefined;
  }
  if (mode === 'no-verify' || mode === 'allow-self-signed') {
    return { rejectUnauthorized: false };
  }
  if (mode === 'true' || mode === '1' || mode === 'require' || mode === 'verify-full') {
    return { rejectUnauthorized: true };
  }
  return undefined;
}

export function buildPoolConfig(
  databaseUrl: string,
  options: DatabasePoolOptions = {},
): pg.PoolConfig {
  const env = options.env ?? process.env;
  const max = options.max ?? positiveInt(env.DB_POOL_MAX, 10);
  const idleTimeoutMillis =
    options.idleTimeoutMs ?? positiveInt(env.DB_POOL_IDLE_TIMEOUT_MS, 30_000);
  const connectionTimeoutMillis =
    options.connectionTimeoutMs ??
    positiveInt(env.DB_POOL_CONNECTION_TIMEOUT_MS, 10_000);
  const statementTimeout =
    options.statementTimeoutMs ??
    optionalPositiveInt(env.DB_STATEMENT_TIMEOUT_MS);
  const ssl = options.ssl ?? resolveSslConfig(env.DB_SSL);

  return {
    connectionString: databaseUrl,
    max,
    idleTimeoutMillis,
    connectionTimeoutMillis,
    ...(statementTimeout !== undefined ? { statement_timeout: statementTimeout } : {}),
    ...(ssl !== undefined ? { ssl } : {}),
  };
}

export function createDatabase(
  databaseUrl: string,
  options: DatabasePoolOptions = {},
): DatabaseHandle {
  const pool = new pg.Pool(buildPoolConfig(databaseUrl, options));
  pool.on('error', (error) => {
    if (options.onPoolError) {
      options.onPoolError(error);
    } else {
      console.error('[pg-pool] idle client error:', error.message);
    }
  });
  const db = drizzle(pool, { schema });
  return {
    db,
    pool,
    async close() {
      await pool.end();
    },
  };
}
