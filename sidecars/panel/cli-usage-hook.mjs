#!/usr/bin/env node
/**
 * @fileoverview Antigravity CLI (`agy`) 零重导入 PreInvocation Hook 入口 (`cli-usage-hook.mjs`)。
 *
 * 性能与安全红线：
 * 1. 顶层严禁静态导入 SQLite、轨迹解析或定价模块：99.9% 的普通用户消息与所有工具循环子调用
 *    （`invocationNum > 0`）在校验输入后直接输出 `{}` 并以 0 退出；
 * 2. 严格路径段隔离（`isCliHookPayload`）：桌面 App / IDE 会话及路径缺失载荷一律直接放行 `{}`；
 * 3. 严格带超时的有界 stdin 读取（2MB / 500ms），绝不因破损管道或手动 TTY 启动而挂死；
 * 4. 仅当整条输入精确命中 `#usage` / `#history` / `#models` / `#steps` / `#quota` 语法时才按需动态加载
 *    只读报表引擎并返回 `{ injectSteps: [{ errorMessage: { userMessage } }], terminationBehavior: 'terminate' }`，
 *    在模型调用前本地响应，消耗 0 请求与 0 配额。
 */

import { isDirectEntryScript } from './backend/core/paths.mjs';
import {
  isCliHookPayload,
  mayBeCliUsageTrigger,
  parseCliUsageHookTrigger,
} from './shared/cli-usage-triggers.mjs';

const MAX_HOOK_STDIN_BYTES = 2 * 1024 * 1024;
const HOOK_STDIN_TIMEOUT_MS = 500;

function readHookStdinJson(
  stream = process.stdin,
  maxBytes = MAX_HOOK_STDIN_BYTES,
  timeoutMs = HOOK_STDIN_TIMEOUT_MS
) {
  if (!stream || stream.isTTY) {
    return Promise.resolve(null);
  }
  return new Promise((resolveDone) => {
    const chunks = [];
    let totalBytes = 0;
    let overflowed = false;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off?.('data', onData);
      stream.off?.('end', finish);
      stream.off?.('error', finish);
      try {
        stream.pause?.();
      } catch {
        // 忽略流暂停异常
      }
      if (overflowed || chunks.length === 0) {
        resolveDone(null);
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').trim();
      if (!raw) {
        resolveDone(null);
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        resolveDone(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null);
      } catch {
        resolveDone(null);
      }
    };

    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();

    const onData = (chunk) => {
      if (settled || overflowed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        overflowed = true;
        finish();
        return;
      }
      chunks.push(buf);
    };

    stream.on('data', onData);
    stream.on('end', finish);
    stream.on('error', finish);
    stream.resume?.();
  });
}

/**
 * 处理单次 `PreInvocation` Hook 载荷；非命中或非 CLI 会话零延迟返回 `{}`。
 *
 * @param {unknown} payload
 * @param {{ env?: Record<string, string|undefined>, nowMs?: number }} [options={}]
 * @returns {Promise<object>}
 */
export async function handleCliUsageHookPayload(
  payload,
  { env = process.env, nowMs = Date.now() } = {}
) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {};
  }

  // 跳过同一轮次内的工具回调循环（invocationNum > 0），避免重复拦截或做无谓解析
  const invNum = Number(payload.invocationNum);
  if (Number.isFinite(invNum) && invNum > 0) {
    return {};
  }

  if (!mayBeCliUsageTrigger(payload.lastUserInput)) {
    return {};
  }

  const trigger = parseCliUsageHookTrigger(payload.lastUserInput);
  if (!trigger) {
    return {};
  }

  if (!isCliHookPayload(payload)) {
    return {};
  }

  try {
    const [{ generateCliUsageReport }, { renderCliUsageReport }] = await Promise.all([
      import('./backend/cli/usage-report.mjs'),
      import('./backend/cli/usage-render.mjs'),
    ]);

    const defaultLimit = trigger.view === 'history' ? 10 : 12;
    const report = generateCliUsageReport({
      env,
      nowMs,
      conversationId: String(payload.conversationId || '').trim(),
      sessionLabelMode: 'current',
      view: trigger.view,
      range: trigger.range,
      source: trigger.source,
      limit: trigger.limit ?? defaultLimit,
    });

    const text = renderCliUsageReport(report, {
      language: trigger.language || '',
      color: true,
      width: 74,
      forHook: true,
    });

    return {
      injectSteps: [
        {
          errorMessage: {
            userMessage: text,
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  } catch {
    return {
      injectSteps: [
        {
          errorMessage: {
            userMessage: 'Usage Monitor: local usage report temporarily unavailable.',
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  }
}

export async function runCliUsageHookMain() {
  const payload = await readHookStdinJson(process.stdin);
  const response = await handleCliUsageHookPayload(payload);
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

const isDirectEntry =
  isDirectEntryScript(import.meta.url) || import.meta.url.endsWith('#autorun');

if (isDirectEntry) {
  runCliUsageHookMain().catch(() => {
    process.stdout.write('{}\n');
    process.exitCode = 0;
  });
}
