import { existsSync, readFileSync } from 'node:fs';
import { is } from 'drizzle-orm';
import { PgTable, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import * as schemaIndex from './schemaIndex.js';
import { selectSatisfiedEntries } from './baseline.js';

const journal = JSON.parse(
  readFileSync(new URL('../../drizzle/meta/_journal.json', import.meta.url), 'utf8'),
) as { entries: Array<{ idx: number; when: number; tag: string }> };

function migrationSql(tag: string): string {
  return readFileSync(
    new URL(`../../drizzle/${tag}.sql`, import.meta.url),
    'utf8',
  );
}

describe('版本化迁移完整性', () => {
  it('journal 条目连续递增且文件齐全', () => {
    expect(journal.entries.length).toBeGreaterThanOrEqual(2);
    journal.entries.forEach((entry, index) => {
      expect(entry.idx).toBe(index);
      expect(() => migrationSql(entry.tag)).not.toThrow();
      if (index > 0) {
        expect(entry.when).toBeGreaterThan(journal.entries[index - 1]!.when);
      }
    });
  });

  it('基线 + 后续迁移覆盖 schemaIndex 导出的全部表', () => {
    const allSql = journal.entries
      .map((entry) => migrationSql(entry.tag))
      .join('\n');
    const tables = Object.values(schemaIndex).filter((value) =>
      is(value, PgTable),
    );
    expect(tables.length).toBeGreaterThanOrEqual(45);
    for (const table of tables) {
      const { name } = getTableConfig(table);
      expect(allSql).toContain(`CREATE TABLE "${name}"`);
    }
  });

  it('0007 创建测试用例工作区及版本表', () => {
    const migration = migrationSql('0007_moaning_the_hunter');
    expect(migration).toContain('CREATE TABLE "testcase_workspaces"');
    expect(migration).toContain('CREATE TABLE "testcase_workspace_versions"');
    expect(migration).toContain('"workspace_id","version"');
    expect(migration).toContain('ON DELETE cascade');
  });

  it('0009 为群旁听策略补齐默认关闭的激活字段', () => {
    const migration = migrationSql('0009_group_activation_policy');
    expect(migration).toContain('ALTER TABLE "bystander_policies"');
    expect(migration).toContain('"activation_enabled" boolean DEFAULT false NOT NULL');
    expect(migration).toContain('"activation_ttl_seconds" integer DEFAULT 300 NOT NULL');
    expect(migration).toContain('"activation_confidence" real DEFAULT 0.7 NOT NULL');
    expect(migration).toContain('"activation_debounce_ms" integer DEFAULT 1500 NOT NULL');
    expect(migration).toContain('"activation_judge_timeout_ms" integer DEFAULT 4000 NOT NULL');
    expect(migration).toContain('"activation_model_role" varchar(16) DEFAULT \'proactive\' NOT NULL');
    expect(migration).toContain('"activation_max_replies" integer DEFAULT 0 NOT NULL');
    expect(migration).toContain('"activation_reply_window_seconds" integer DEFAULT 600 NOT NULL');
    expect(migration).toContain('"activation_reply_lock_seconds" integer DEFAULT 180 NOT NULL');
    expect(migration).toContain('"activation_refresh_on_scheduled" boolean DEFAULT false NOT NULL');
    expect(migration).toContain('"activation_shadow_mode" boolean DEFAULT false NOT NULL');
  });

  it('0000 基线前置 vector / pg_trgm 扩展，保证空库可直接 migrate', () => {
    const baseline = migrationSql(journal.entries[0]!.tag);
    const firstStatements = baseline.split('--> statement-breakpoint').slice(0, 2);
    expect(firstStatements[0]).toContain('CREATE EXTENSION IF NOT EXISTS vector');
    expect(firstStatements[1]).toContain('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  });

  it('0001 扩展迁移全部幂等，可在存量库安全执行', () => {
    const extensions = migrationSql('0001_extensions');
    const statements = extensions
      .split('--> statement-breakpoint')
      .map((stmt) => stmt.trim())
      .filter((stmt) => stmt.length > 0 && !stmt.startsWith('--'));
    for (const stmt of statements) {
      const upper = stmt.toUpperCase();
      if (upper.startsWith('CREATE INDEX')) {
        expect(upper).toContain('IF NOT EXISTS');
      } else if (upper.startsWith('CREATE EXTENSION')) {
        expect(upper).toContain('IF NOT EXISTS');
      } else if (upper.startsWith('ALTER TABLE')) {
        expect(upper).toContain('IF NOT EXISTS');
      } else {
        expect(upper.startsWith('DO $$')).toBe(true);
      }
    }
    expect(extensions).toContain('pending_actions_conv_idx');
    expect(extensions).toContain('semantic_memories_embedding_idx');
    expect(extensions).toContain('glossary_terms_embedding_idx');
  });

  it('每个 journal 条目均有对应 snapshot 快照且存量 baseline 按表结构连续标记', () => {
    for (const entry of journal.entries) {
      const prefix = String(entry.idx).padStart(4, '0');
      const snapshotUrl = new URL(
        `../../drizzle/meta/${prefix}_snapshot.json`,
        import.meta.url,
      );
      expect(existsSync(snapshotUrl), `缺少快照 ${prefix}_snapshot.json`).toBe(true);
    }

    const satisfiedPartial = selectSatisfiedEntries(journal.entries, {
      tables: new Set(['conversations', 'agent_jobs', 'tool_execution_ledger']),
      columns: new Set([
        'project_chunks.embedding',
        'project_chunks.tsv',
        'pending_actions.status',
      ]),
      activationDefaultTrue: false,
    });
    expect(satisfiedPartial.map((e) => e.idx)).toEqual([0, 1, 2, 3]);

    const satisfiedFull = selectSatisfiedEntries(journal.entries, {
      tables: new Set([
        'conversations',
        'agent_jobs',
        'tool_execution_ledger',
        'agent_job_checkpoints',
        'testcase_workspaces',
        'testcase_workspace_versions',
      ]),
      columns: new Set([
        'project_chunks.embedding',
        'project_chunks.tsv',
        'pending_actions.status',
        'usage_ledger.estimated',
        'semantic_memories.review_status',
        'semantic_memories.reinforcement_count',
        'bystander_policies.qa_mode_enabled',
        'bystander_policies.qa_mode_expires_at',
        'bystander_policies.activation_enabled',
        'bystander_policies.activation_shadow_mode',
      ]),
      activationDefaultTrue: true,
    });
    expect(satisfiedFull.map((e) => e.idx)).toEqual(
      journal.entries.map((e) => e.idx),
    );
  });
});