import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runJavascriptInQuickJs } from './QuickJsSandbox.js';
import { IsolatedSandbox } from './IsolatedSandbox.js';

describe('QuickJsSandbox', () => {
  it('在 Wasm 沙盒中安全执行 JS 并返回计算结果与产物', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'anthys-qjs-'));
    try {
      const sandbox = new IsolatedSandbox({ jsEngine: 'quickjs' });
      const result = await sandbox.execute({
        language: 'javascript',
        code: `
          const rows = loadDataset('orders');
          const total = rows.reduce((sum, r) => sum + r.amount, 0);
          console.log('computed total:', total);
          emitArtifact('summary.json', { total });
          result = { count: rows.length, total };
        `,
        inputDatasets: {
          orders: [{ amount: 12 }, { amount: 30 }],
        },
        artifactOutput: {
          workspaceRoot,
          subdir: 'out',
        },
      });
      expect(result.exitCode).toBe(0);
      const parsed = JSON.parse(result.stdout) as {
        result: { count: number; total: number };
        logs: string[];
      };
      expect(parsed.result).toEqual({ count: 2, total: 42 });
      expect(parsed.logs).toContain('computed total: 42');
      expect(result.generatedArtifacts?.[0]?.fileName).toBe('summary.json');
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('不暴露 process / fetch / require 等宿主能力', async () => {
    const sandbox = new IsolatedSandbox({ jsEngine: 'quickjs' });
    const result = await sandbox.execute({
      language: 'javascript',
      code: `result = {
        hasProcess: typeof process !== 'undefined',
        hasFetch: typeof fetch !== 'undefined',
        hasRequire: typeof require !== 'undefined',
      };`,
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).result).toEqual({
      hasProcess: false,
      hasFetch: false,
      hasRequire: false,
    });
  });

  it('死循环会被 QuickJS 中断处理器超时终止', async () => {
    const res = await runJavascriptInQuickJs({
      wrappedCode: 'while (true) {}',
      datasetsJson: '{}',
      timeoutMs: 80,
      memoryLimitMb: 32,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.timedOut).toBe(true);
    }
  });
});
