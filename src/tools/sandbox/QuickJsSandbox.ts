import { getQuickJS, type QuickJSWASMModule } from 'quickjs-emscripten';

export interface QuickJsRequest {
  wrappedCode: string;
  datasetsJson: string;
  timeoutMs: number;
  memoryLimitMb: number;
}

export type QuickJsResult =
  | { ok: true; raw: string }
  | { ok: false; stderr: string; timedOut: boolean };

let cachedQuickJs: Promise<QuickJSWASMModule> | null = null;

async function loadQuickJs(): Promise<QuickJSWASMModule> {
  if (!cachedQuickJs) {
    cachedQuickJs = getQuickJS().catch((error) => {
      cachedQuickJs = null;
      throw error;
    });
  }
  return cachedQuickJs;
}

/**
 * 基于 QuickJS WebAssembly 的纯用户态 JS 沙盒：
 * - 不依赖 C++ 原生扩展，Node 主版本升级零 ABI 兼容性问题；
 * - 独立 Wasm 线性内存与 QuickJS Runtime，默认无 fetch/fs/process/env/require 能力；
 * - 硬性约束堆内存上限、调用栈深度与中断超时，防止死循环与内存炸弹。
 */
export async function runJavascriptInQuickJs(
  request: QuickJsRequest,
): Promise<QuickJsResult> {
  const quickjs = await loadQuickJs();
  const runtime = quickjs.newRuntime();
  const memoryBytes = Math.max(8, request.memoryLimitMb) * 1024 * 1024;
  runtime.setMemoryLimit(memoryBytes);
  runtime.setMaxStackSize(512 * 1024);

  const deadline = Date.now() + Math.max(50, request.timeoutMs);
  let timedOut = false;
  runtime.setInterruptHandler(() => {
    if (Date.now() > deadline) {
      timedOut = true;
      return true;
    }
    return false;
  });

  const context = runtime.newContext();
  try {
    const datasetsHandle = context.newString(request.datasetsJson);
    context.setProp(context.global, '__DATASETS_JSON__', datasetsHandle);
    datasetsHandle.dispose();

    const evalResult = context.evalCode(request.wrappedCode, 'sandbox.js');
    if (evalResult.error) {
      const errorObj = context.dump(evalResult.error) as unknown;
      evalResult.error.dispose();
      let message: string;
      if (errorObj && typeof errorObj === 'object') {
        const name = 'name' in errorObj ? String((errorObj as { name?: unknown }).name ?? '') : '';
        const msg = 'message' in errorObj ? String((errorObj as { message?: unknown }).message ?? '') : '';
        const stack = 'stack' in errorObj ? String((errorObj as { stack?: unknown }).stack ?? '') : '';
        const head = [name, msg].filter(Boolean).join(': ');
        message = [head, stack].filter(Boolean).join('\n') || String(errorObj);
      } else {
        message = String(errorObj);
      }
      if (/out of memory|memory limit/i.test(message)) {
        return {
          ok: false,
          stderr: `QuickJS memory limit exceeded: ${message}`,
          timedOut: false,
        };
      }
      if (timedOut || /interrupted/i.test(message)) {
        return {
          ok: false,
          stderr: `QuickJS script execution timed out after ${request.timeoutMs}ms`,
          timedOut: true,
        };
      }
      return { ok: false, stderr: message, timedOut: false };
    }

    const valueHandle = evalResult.value;
    const rawValue = context.dump(valueHandle) as unknown;
    valueHandle.dispose();
    return {
      ok: true,
      raw: typeof rawValue === 'string' ? rawValue : JSON.stringify(rawValue ?? null),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      stderr: timedOut
        ? `QuickJS script execution timed out after ${request.timeoutMs}ms`
        : message,
      timedOut,
    };
  } finally {
    context.dispose();
    runtime.dispose();
  }
}
