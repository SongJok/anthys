import type { ExecutionContext } from '../../types/core.js';
import type { DwsCommandRequest } from '../../types/mcp-and-sandbox.js';
import type { DwsRunResult } from './DwsCliRunner.js';

export const DOC_TARGETS = ['doc', 'wiki'] as const;
export const DOC_ACTIONS = ['search', 'read', 'list', 'get'] as const;
export const ORG_RESOURCES = ['contact', 'calendar', 'todo', 'approval'] as const;

/** 只读工具只允许这些子命令，即使白名单里已有写命令也不能借道执行 */
export const ORG_READ_ACTIONS: Record<
  (typeof ORG_RESOURCES)[number],
  readonly string[]
> = {
  contact: ['search', 'get', 'list', 'self'],
  calendar: ['list', 'today', 'search', 'freebusy'],
  todo: ['list', 'search', 'get', 'today'],
  approval: [
    'list-pending',
    'list-submitted',
    'list-executed',
    'list-cc',
    'detail',
    'records',
    'tasks',
    'list-forms',
    'search-forms',
    'form-schema',
  ],
};

export const ORG_ACTIONS = [
  ...new Set(Object.values(ORG_READ_ACTIONS).flat()),
] as const;

export const MAX_CONTENT_CHARS = 30_000;

export type DocTarget = (typeof DOC_TARGETS)[number];
export type DocAction = (typeof DOC_ACTIONS)[number];
export type OrgResource = (typeof ORG_RESOURCES)[number];
export type OrgAction = (typeof ORG_ACTIONS)[number];

export interface DwsToolRuntime {
  execute(
    ctx: ExecutionContext,
    toolName: string,
    request: DwsCommandRequest,
    page: number,
    write?: boolean,
  ): Promise<string>;
  executeWithFile(
    ctx: ExecutionContext,
    toolName: string,
    request: DwsCommandRequest,
    page: number,
    write: boolean,
    fileFlag: 'content-file' | 'contents-file',
    content: string,
    extension: 'md' | 'json',
  ): Promise<string>;
}

export function requireString(
  args: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`参数 ${key}（${label}）必须是非空字符串`);
  }
  return value.trim();
}

export function optionalString(
  args: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`参数 ${key} 必须是字符串`);
  }
  return value.trim() === '' ? undefined : value.trim();
}

export function optionalStringList(
  args: Record<string, unknown>,
  key: string,
  label: string,
): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const list = value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    return list.length > 0 ? list : undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error(`参数 ${key}（${label}）必须是字符串数组或逗号分隔字符串`);
  }
  const list = value.map((item) => {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new Error(`参数 ${key}（${label}）的每一项都必须是非空字符串`);
    }
    return item.trim();
  });
  return list.length > 0 ? list : undefined;
}

export function optionalNumberList(
  args: Record<string, unknown>,
  key: string,
  label: string,
): number[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`参数 ${key}（${label}）必须是数字数组`);
  }
  const list = value.map((item) => {
    const number = typeof item === 'number' ? item : Number(item);
    if (!Number.isFinite(number)) {
      throw new Error(`参数 ${key}（${label}）的每一项都必须是数字`);
    }
    return Math.floor(number);
  });
  return list.length > 0 ? list : undefined;
}

export function optionalJsonObject(
  args: Record<string, unknown>,
  key: string,
  label: string,
): Record<string, unknown> | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error(`参数 ${key}（${label}）必须是合法 JSON 对象`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`参数 ${key}（${label}）必须是 JSON 对象`);
    }
    return parsed as Record<string, unknown>;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`参数 ${key}（${label}）必须是 JSON 对象`);
  }
  return value as Record<string, unknown>;
}

export function requireNumericId(
  args: Record<string, unknown>,
  key: string,
  label: string,
): number {
  const value = args[key];
  const number =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN;
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`参数 ${key}（${label}）必须是正整数 ID`);
  }
  return number;
}

export function optionalPage(args: Record<string, unknown>): number {
  const value = args.page;
  if (value === undefined || value === null) return 1;
  const page = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(page) || page < 1) {
    throw new Error('参数 page 必须是大于等于 1 的整数');
  }
  return Math.floor(page);
}

export function optionalInteger(
  args: Record<string, unknown>,
  key: string,
  label: string,
  min: number,
  max: number,
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`参数 ${key}（${label}）必须是 ${min}-${max} 的整数`);
  }
  return number;
}

/** 接受对象/数组或 JSON 字符串，校验后统一序列化为 CLI 需要的 JSON 字符串 */
export function optionalJsonFlag(
  args: Record<string, unknown>,
  key: string,
  label: string,
  expected: 'object' | 'array',
): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  let parsed: unknown = value;
  if (typeof value === 'string') {
    if (value.trim() === '') return undefined;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error(`参数 ${key}（${label}）必须是合法 JSON`);
    }
  }
  const valid =
    expected === 'array'
      ? Array.isArray(parsed)
      : Boolean(parsed) && typeof parsed === 'object' && !Array.isArray(parsed);
  if (!valid) {
    throw new Error(
      `参数 ${key}（${label}）必须是 JSON ${expected === 'array' ? '数组' : '对象'}`,
    );
  }
  const text = JSON.stringify(parsed);
  if (text.length > 1_900) {
    throw new Error(`参数 ${key}（${label}）过长，请减少条件后重试`);
  }
  return text;
}

export function formatResult(
  request: DwsCommandRequest,
  result: DwsRunResult,
): string {
  const hint = result.timedOut
    ? 'DWS 命令执行超时，可缩小查询范围或稍后重试。'
    : result.exitCode !== 0
      ? 'DWS 命令执行失败，请根据 stderr 调整查询条件。'
      : result.hasMore
        ? `输出较长，已分页：当前第 ${result.page}/${result.totalPages} 页，可传入 page=${result.page + 1} 获取后续内容。`
        : undefined;
  return JSON.stringify({
    ok: result.exitCode === 0,
    domain: request.domain,
    subcommand: request.subcommand,
    command: result.command,
    exitCode: result.exitCode,
    page: result.page,
    totalPages: result.totalPages,
    hasMore: result.hasMore,
    truncated: result.truncated,
    timedOut: result.timedOut,
    stdout: result.stdout,
    stderr: result.stderr,
    ...(hint ? { hint } : {}),
  });
}

export function deptsFlag(deptIds: number[] | undefined): string | undefined {
  return deptIds
    ? JSON.stringify(deptIds.map((deptId) => ({ deptId })))
    : undefined;
}
