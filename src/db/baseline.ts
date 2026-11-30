import 'dotenv/config';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

/**
 * 存量库基线标记：
 * 数据库曾通过历史 `db:push` 建表时，不仅 0000 基线表已存在，部分或全部增量迁移对象也已存在。
 * 若只标记 0000，`db:migrate` 会在 0002 等无 IF NOT EXISTS 的语句上因“列已存在”崩溃。
 * 本脚本按各迁移对应的实际表/列/默认值进度，幂等登记所有已满足的迁移条目。
 */

export interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}

export interface SchemaInspection {
  tables: Set<string>;
  columns: Set<string>;
  activationDefaultTrue: boolean;
}

const MIGRATION_MARKERS: Record<string, (schema: SchemaInspection) => boolean> = {
  '0000_fresh_bruce_banner': (s) =>
    s.tables.has('conversations') && s.tables.has('agent_jobs'),
  '0001_extensions': (s) =>
    s.columns.has('project_chunks.embedding') && s.columns.has('project_chunks.tsv'),
  '0002_long_justin_hammer': (s) => s.columns.has('pending_actions.status'),
  '0003_overjoyed_gressill': (s) => s.tables.has('tool_execution_ledger'),
  '0004_mean_pet_avengers': (s) => s.columns.has('usage_ledger.estimated'),
  '0005_orange_ken_ellis': (s) => s.columns.has('semantic_memories.review_status'),
  '0006_wise_firelord': (s) =>
    s.tables.has('agent_job_checkpoints') &&
    s.columns.has('semantic_memories.reinforcement_count'),
  '0007_moaning_the_hunter': (s) =>
    s.tables.has('testcase_workspaces') &&
    s.tables.has('testcase_workspace_versions'),
  '0008_solid_sauron': (s) =>
    s.columns.has('bystander_policies.qa_mode_enabled') &&
    s.columns.has('bystander_policies.qa_mode_expires_at'),
  '0009_group_activation_policy': (s) =>
    s.columns.has('bystander_policies.activation_enabled') &&
    s.columns.has('bystander_policies.activation_shadow_mode'),
  '0010_default_activation_full_group_capability': (s) =>
    s.activationDefaultTrue,
};

/** 仅连续满足前置条件时才标记后续迁移，防止跳过未执行的中间步骤 */
export function selectSatisfiedEntries(
  entries: readonly JournalEntry[],
  inspection: SchemaInspection,
): JournalEntry[] {
  const satisfied: JournalEntry[] = [];
  for (const entry of entries) {
    const check = MIGRATION_MARKERS[entry.tag];
    if (!check || !check(inspection)) break;
    satisfied.push(entry);
  }
  return satisfied;
}

async function inspectDatabaseSchema(client: pg.Client): Promise<SchemaInspection> {
  const tableRows = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
  );
  const colRows = await client.query<{
    table_name: string;
    column_name: string;
    column_default: string | null;
  }>(
    `SELECT table_name, column_name, column_default
     FROM information_schema.columns
     WHERE table_schema = 'public'`,
  );
  const tables = new Set(tableRows.rows.map((r) => r.table_name));
  const columns = new Set(
    colRows.rows.map((r) => `${r.table_name}.${r.column_name}`),
  );
  const activationCol = colRows.rows.find(
    (r) =>
      r.table_name === 'bystander_policies' &&
      r.column_name === 'activation_enabled',
  );
  const activationDefaultTrue = Boolean(
    activationCol?.column_default &&
      activationCol.column_default.toLowerCase().includes('true'),
  );
  return { tables, columns, activationDefaultTrue };
}

export async function runBaseline(databaseUrl: string): Promise<void> {
  const journalUrl = new URL('../../drizzle/meta/_journal.json', import.meta.url);
  const journal = JSON.parse(await readFile(journalUrl, 'utf8')) as {
    entries: JournalEntry[];
  };
  if (!journal.entries[0]) {
    throw new Error('drizzle/meta/_journal.json 缺少 idx=0 基线条目');
  }

  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const existing = await client.query<{ table_name: string | null }>(
      `SELECT to_regclass('public.conversations') AS table_name`,
    );
    if (!existing.rows[0]?.table_name) {
      console.log('empty database, baseline skipped (db:migrate will create schema)');
      return;
    }

    const required = [
      'conversations',
      'project_chunks',
      'semantic_memories',
      'pending_actions',
      'agent_jobs',
    ];
    const presence = await client.query<{ table_name: string; present: boolean }>(
      `SELECT t AS table_name, to_regclass('public.' || t) IS NOT NULL AS present
       FROM unnest($1::text[]) AS t`,
      [required],
    );
    const missing = presence.rows
      .filter((row) => !row.present)
      .map((row) => row.table_name);
    if (missing.length > 0) {
      throw new Error(
        `数据库表结构不完整（缺少 ${missing.join(', ')}），不能标记基线；请先核查数据库或通过空库运行 db:migrate`,
      );
    }

    await client.query('CREATE SCHEMA IF NOT EXISTS drizzle');
    await client.query(`
      CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint
      )
    `);
    const tracked = await client.query<{ hash: string }>(
      'SELECT hash FROM drizzle.__drizzle_migrations',
    );
    if (tracked.rows.length > 0) {
      console.log('migrations already tracked, baseline skipped');
      return;
    }

    const inspection = await inspectDatabaseSchema(client);
    const satisfied = selectSatisfiedEntries(journal.entries, inspection);
    for (const entry of satisfied) {
      const sql = await readFile(
        new URL(`../../drizzle/${entry.tag}.sql`, import.meta.url),
        'utf8',
      );
      const hash = createHash('sha256').update(sql).digest('hex');
      await client.query(
        'INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)',
        [hash, entry.when],
      );
      console.log(
        `baseline ${entry.tag} marked as applied (hash ${hash.slice(0, 12)}…)`,
      );
    }
  } finally {
    await client.end();
  }
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const databaseUrl =
    process.env.DATABASE_URL ?? 'postgres://localhost:5432/dingtalk_agent';
  await runBaseline(databaseUrl);
}
