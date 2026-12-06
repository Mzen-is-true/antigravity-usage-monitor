/** @fileoverview 工具参数、任务进度与工具族摘要；纯计算，不持有业务状态。 */

import {
  getStepPlannerToolCalls,
} from './measurement.mjs';
import {
  isMcpToolItem,
} from './context.mjs';

/**
 * 反转义 `transcript.jsonl` 或工具参数中可能被二次 JSON 序列化的字段值。
 *
 * @param {unknown} val
 * @returns {unknown}
 */
function unwrapArgValue(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // 半流式或非标准 JSON 回退至正则反转义
    }
  }
  return trimmed
    .replace(/^"+|"+$/g, '')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .replace(/\\n/g, ' ')
    .replace(/\\r/g, '');
}

function unwrapArgString(val) {
  const unwrapped = unwrapArgValue(val);
  if (typeof unwrapped === 'string') return unwrapped.trim();
  if (typeof unwrapped === 'number' && Number.isFinite(unwrapped)) return String(unwrapped);
  return '';
}

/**
 * 截取路径末尾的文件或目录基名（兼容 Windows 反斜杠、`file://` URI 及二次转义字符串）。
 *
 * @param {unknown} rawPath
 * @returns {string}
 */
function shortBasename(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  let cleaned = unwrapArgString(rawPath).replace(/^file:\/\/\/?/i, '');
  try {
    if (cleaned.includes('%')) {
      cleaned = decodeURIComponent(cleaned);
    }
  } catch {
    // 忽略 URI 解码异常
  }
  cleaned = cleaned.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

/**
 * 将多行或含 Markdown 标记的文本清洗为紧凑的单行预览摘要。
 *
 * @param {unknown} rawText
 * @param {number} [maxLen=52]
 * @param {boolean} [takeLastLine=false]
 * @returns {string}
 */
export function cleanSingleLineSnippet(rawText, maxLen = 52, takeLastLine = false) {
  if (typeof rawText !== 'string' || !rawText.trim()) return '';
  const lines = rawText
    .split(/\r?\n/)
    .map((l) =>
      l
        .replace(/^[#>*\-\d.\s]+/, '')
        .replace(/[`*_~]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter(Boolean);
  if (lines.length === 0) return '';
  const target = takeLastLine ? lines[lines.length - 1] : lines[0];
  return target.length > maxLen ? `${target.slice(0, maxLen - 1)}…` : target;
}

/**
 * 提取字面量参数（命令行、搜索词、URL）的首行摘要：仅折叠空白并截断，不做 Markdown 清洗。
 *
 * @param {unknown} rawText
 * @param {number} [maxLen=52]
 * @returns {string}
 */
export function cleanLiteralSnippet(rawText, maxLen = 52) {
  if (typeof rawText !== 'string' || !rawText.trim()) return '';
  const first = rawText
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .find(Boolean);
  if (!first) return '';
  return first.length > maxLen ? `${first.slice(0, maxLen - 1)}…` : first;
}

/**
 * 从可能尚未流式接收完毕的半截 JSON 字符串中按字段名提取字符串值。
 *
 * @param {string} rawJson
 * @param {string[]} keys
 * @returns {string}
 */
function extractPartialJsonStringField(rawJson, keys) {
  if (typeof rawJson !== 'string' || !rawJson) return '';
  for (const key of keys) {
    const re = new RegExp(`"${key}"\\s*:\\s*"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)`, 'i');
    const m = rawJson.match(re);
    if (m && m[1]) {
      return m[1]
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\')
        .replace(/\\n/g, ' ')
        .replace(/\\r/g, '')
        .trim();
    }
  }
  return '';
}

const MAX_EXTRACTED_TASK_STEPS = 12;

function normalizeTaskStepStatus(rawStatus) {
  const s = String(rawStatus ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (s === 'done' || s === 'completed' || s === 'complete') return 'done';
  if (s === 'in_progress' || s === 'inprogress' || s === 'running' || s === 'active') {
    return 'in_progress';
  }
  if (s === 'failed' || s === 'fail' || s === 'error') return 'failed';
  if (s === 'skipped' || s === 'skip') return 'skipped';
  return 'pending';
}

function unescapePartialJsonStr(raw) {
  return String(raw || '')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .replace(/\\n/g, ' ')
    .replace(/\\r/g, '')
    .trim();
}

export function cleanTaskStepTitle(raw, maxLen = 60) {
  const s = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function parsePartialTaskStepsFromJson(rawArgsStr) {
  if (typeof rawArgsStr !== 'string' || !rawArgsStr.includes('"title"')) return [];
  const items = [];
  const objRe = /\{[^{}]*\}/g;
  let match;
  while ((match = objRe.exec(rawArgsStr)) !== null && items.length < MAX_EXTRACTED_TASK_STEPS) {
    const chunk = match[0];
    const titleM = chunk.match(/"title"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/i);
    const statusM = chunk.match(/"status"\s*:\s*"([^"\\]*)"/i);
    const title = titleM ? cleanTaskStepTitle(unescapePartialJsonStr(titleM[1]), 60) : '';
    if (!title) continue;
    items.push({
      title,
      status: normalizeTaskStepStatus(statusM ? statusM[1] : 'pending'),
    });
  }
  return items;
}

function buildTaskStepsSummary(rawStepsVal, rawArgsStr = '') {
  const unwrapped = unwrapArgValue(rawStepsVal);
  let allItems = [];
  if (Array.isArray(unwrapped)) {
    for (let i = 0; i < unwrapped.length; i += 1) {
      const entry = unwrapped[i];
      if (!entry || typeof entry !== 'object') continue;
      const title = cleanTaskStepTitle(
        unwrapArgString(entry.title ?? entry.Title ?? entry.label ?? entry.name),
        60
      );
      if (!title) continue;
      const status = normalizeTaskStepStatus(entry.status ?? entry.Status);
      allItems.push({ title, status });
    }
  } else if (rawArgsStr) {
    allItems = parsePartialTaskStepsFromJson(rawArgsStr);
  }
  if (allItems.length === 0) return null;

  let done = 0;
  let inProgress = 0;
  let failed = 0;
  let skipped = 0;
  let firstInProgressTitle = '';
  let firstPendingTitle = '';
  let lastFailedTitle = '';
  let lastDoneTitle = '';

  for (const item of allItems) {
    if (item.status === 'done') {
      done += 1;
      lastDoneTitle = item.title;
    } else if (item.status === 'in_progress') {
      inProgress += 1;
      if (!firstInProgressTitle) firstInProgressTitle = item.title;
    } else if (item.status === 'failed') {
      failed += 1;
      lastFailedTitle = item.title;
    } else if (item.status === 'skipped') {
      skipped += 1;
    } else if (!firstPendingTitle) {
      firstPendingTitle = item.title;
    }
  }

  const currentTitle =
    firstInProgressTitle || firstPendingTitle || lastFailedTitle || lastDoneTitle || '';
  return {
    total: allItems.length,
    done,
    inProgress,
    failed,
    skipped,
    currentTitle,
    items: allItems.slice(0, MAX_EXTRACTED_TASK_STEPS),
  };
}

function extractTaskStepsFromToolCall(rawToolCall, fallbackStep = null) {
  const stepToolCall = fallbackStep?.metadata?.toolCall || {};
  const stepType = String(fallbackStep?.type || '').toUpperCase();
  const rawName = String(
    rawToolCall?.name ||
      rawToolCall?.toolName ||
      rawToolCall?.function?.name ||
      stepToolCall?.name ||
      ''
  )
    .trim()
    .toLowerCase()
    .replace(/^default_api:/, '');
  const isStepsTool =
    rawName === 'update_steps' ||
    (!rawName && (stepType.includes('UPDATE_STEPS') || Boolean(fallbackStep?.updateSteps)));
  if (!isStepsTool) return null;

  const candidateArgs =
    rawToolCall?.args ??
    rawToolCall?.arguments ??
    rawToolCall?.argumentsJson ??
    rawToolCall?.function?.arguments ??
    stepToolCall?.argumentsJson;

  let args = {};
  let rawArgsStr = '';
  if (candidateArgs && typeof candidateArgs === 'object') {
    args = candidateArgs;
  } else if (typeof candidateArgs === 'string' && candidateArgs.trim()) {
    rawArgsStr = candidateArgs.trim();
    try {
      const parsed = JSON.parse(rawArgsStr);
      if (parsed && typeof parsed === 'object') args = parsed;
    } catch {
      // 半流式 JSON 将回退至正则提取已完成条目
    }
  }

  const rawSteps = args?.steps ?? args?.Steps ?? fallbackStep?.updateSteps?.steps;
  return buildTaskStepsSummary(rawSteps, rawArgsStr);
}

export function extractLatestTaskSteps(rawSteps = [], minIdx = 0) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return null;
  const floor = Math.max(0, minIdx, rawSteps.length - 200);
  for (let i = rawSteps.length - 1; i >= floor; i -= 1) {
    const st = rawSteps[i];
    if (!st || typeof st !== 'object') continue;
    if (st.metadata?.toolCall || st.updateSteps || String(st.type || '').toUpperCase().includes('UPDATE_STEPS')) {
      const direct = extractTaskStepsFromToolCall(st.metadata?.toolCall || null, st);
      if (direct) return direct;
    }
    const plannerCalls = getStepPlannerToolCalls(st);
    for (let j = plannerCalls.length - 1; j >= 0; j -= 1) {
      const fromPlanner = extractTaskStepsFromToolCall(plannerCalls[j], null);
      if (fromPlanner) return fromPlanner;
    }
  }
  return null;
}

function resolveToolCallName(rawToolCall, fallbackStep, stepToolCall, stepType) {
  let rawName = String(
    rawToolCall?.name ||
      rawToolCall?.toolName ||
      rawToolCall?.function?.name ||
      stepToolCall?.name ||
      ''
  ).trim();

  if (!rawName) {
    if (
      stepType.includes('RUN_COMMAND') ||
      stepType.includes('COMMAND_STATUS') ||
      fallbackStep?.runCommand
    ) {
      rawName = 'run_command';
    } else if (stepType.includes('INVOKE_SUBAGENT') || fallbackStep?.invokeSubagent) {
      rawName = 'invoke_subagent';
    } else if (
      stepType.includes('VIEW_FILE') ||
      stepType.includes('READ_FILE') ||
      fallbackStep?.viewFile ||
      fallbackStep?.readFile
    ) {
      rawName = 'read_file';
    } else if (
      stepType.includes('CODE_ACTION') ||
      stepType.includes('EDIT_FILE') ||
      fallbackStep?.codeAction ||
      fallbackStep?.editFile
    ) {
      rawName = 'edit_file';
    } else if (stepType.includes('GREP_SEARCH') || fallbackStep?.grepSearch) {
      rawName = 'grep_search';
    } else if (
      stepType.includes('FIND_BY_NAME') ||
      stepType === 'CORTEX_STEP_TYPE_FIND' ||
      fallbackStep?.findByName
    ) {
      rawName = 'find_by_name';
    } else if (stepType.includes('SEARCH_WEB') || fallbackStep?.searchWeb) {
      rawName = 'search_web';
    } else if (stepType.includes('GENERATE_IMAGE') || fallbackStep?.generateImage) {
      rawName = 'generate_image';
    } else if (stepType.includes('UPDATE_STEPS') || fallbackStep?.updateSteps) {
      rawName = 'update_steps';
    } else if (stepType.includes('UPDATE_FOCUS') || fallbackStep?.updateFocus) {
      rawName = 'update_focus';
    }
  }
  return rawName;
}

function summarizeFileCommandTool(nameLower, pickField) {
  if (
    nameLower === 'run_command' ||
    nameLower === 'command_status' ||
    nameLower === 'send_command_input'
  ) {
    const summary = pickField(['toolSummary', 'Description', 'Summary']);
    const cmd = pickField(['CommandLine', 'Command', 'command']);
    const cmdSnippet = cleanLiteralSnippet(cmd, 48);
    const detail =
      summary && cmdSnippet && summary !== cmdSnippet
        ? `${summary} (${cmdSnippet})`
        : summary || cmdSnippet || '';
    return {
      toolName: nameLower,
      actionKey: 'run_command',
      isAskUser: false,
      label: '执行命令',
      detail,
    };
  }

  if (
    nameLower === 'read_file' ||
    nameLower === 'view_file' ||
    nameLower === 'view_file_outline' ||
    nameLower === 'view_code_item' ||
    nameLower === 'read_notebook'
  ) {
    const file = shortBasename(
      pickField(['Path', 'AbsolutePath', 'AbsolutePathUri', 'FilePath', 'File', 'Uri'])
    );
    const startLine = pickField(['StartLine', 'startLine']);
    const endLine = pickField(['EndLine', 'endLine']);
    const rangeSuffix =
      startLine && endLine
        ? `:${startLine}-${endLine}`
        : startLine
          ? `:${startLine}+`
          : '';
    return {
      toolName: nameLower,
      actionKey: 'read_file',
      isAskUser: false,
      label: '读取文件',
      detail: file ? `${file}${rangeSuffix}` : '',
    };
  }

  if (
    nameLower === 'edit_file' ||
    nameLower === 'replace_file_content' ||
    nameLower === 'multi_replace_file_content' ||
    nameLower === 'edit_notebook'
  ) {
    const file = shortBasename(
      pickField(['Path', 'TargetFile', 'AbsolutePath', 'AbsolutePathUri', 'FilePath', 'Uri'])
    );
    return {
      toolName: nameLower,
      actionKey: 'edit_file',
      isAskUser: false,
      label: '修改文件',
      detail: file || '',
    };
  }

  if (nameLower === 'write_file' || nameLower === 'write_to_file') {
    const file = shortBasename(
      pickField(['Path', 'TargetFile', 'AbsolutePath', 'AbsolutePathUri', 'FilePath', 'Uri'])
    );
    return {
      toolName: nameLower,
      actionKey: 'write_file',
      isAskUser: false,
      label: '写入文件',
      detail: file || '',
    };
  }

  if (nameLower === 'grep_search' || nameLower === 'ripgrep') {
    const query = pickField(['Query', 'Pattern', 'query']);
    const searchPath = shortBasename(pickField(['SearchPath', 'DirectoryPath', 'Path']));
    const detail =
      query && searchPath
        ? `${cleanLiteralSnippet(query, 32)} (${searchPath})`
        : cleanLiteralSnippet(query, 48) || searchPath || '';
    return {
      toolName: nameLower,
      actionKey: 'grep_search',
      isAskUser: false,
      label: '搜索代码',
      detail,
    };
  }

  if (nameLower === 'find_by_name' || nameLower === 'list_dir') {
    const pattern = pickField(['Pattern', 'Query']);
    const dir = shortBasename(pickField(['SearchDirectory', 'DirectoryPath', 'Path']));
    return {
      toolName: nameLower,
      actionKey: 'find_file',
      isAskUser: false,
      label: '查找文件',
      detail: pattern && dir ? `${pattern} (${dir})` : pattern || dir || '',
    };
  }
}

function summarizeWebAgentTool(nameLower, pickField, fallbackStep) {
  if (nameLower === 'search_web' || nameLower === 'read_url_content' || nameLower === 'fetch_url') {
    const isUrl = nameLower.includes('url');
    const target = pickField(['query', 'Query', 'Url', 'url']);
    return {
      toolName: nameLower,
      actionKey: isUrl ? 'read_url' : 'search_web',
      isAskUser: false,
      label: isUrl ? '读取网页' : '网页搜索',
      detail: cleanLiteralSnippet(target, 52) || '',
    };
  }

  if (nameLower === 'generate_image') {
    const imgName =
      pickField(['ImageName', 'imageName']) ||
      String(fallbackStep?.generateImage?.imageName || '').trim();
    const ratio =
      pickField(['AspectRatio', 'aspectRatio']) ||
      String(fallbackStep?.generateImage?.aspectRatio || '').trim();
    const detail = imgName && ratio ? `${imgName} (${ratio})` : imgName || ratio || '';
    return {
      toolName: nameLower,
      actionKey: 'generate_image',
      isAskUser: false,
      label: '生成图片',
      detail,
    };
  }

  if (nameLower === 'invoke_subagent') {
    const subSpec = fallbackStep?.invokeSubagent?.subagents?.[0] || {};
    const role =
      pickField(['Role', 'role']) ||
      String(subSpec.role || '').trim() ||
      pickField(['TypeName', 'typeName']) ||
      String(subSpec.typeName || '').trim();
    return {
      toolName: nameLower,
      actionKey: 'invoke_subagent',
      isAskUser: false,
      label: '调用子代理',
      detail: role || '',
    };
  }

  if (nameLower === 'send_message') {
    const recipient = pickField(['Recipient', 'recipient']);
    return {
      toolName: nameLower,
      actionKey: 'send_message',
      isAskUser: false,
      label: '通信子代理',
      detail: recipient ? recipient.slice(0, 8) : '',
    };
  }

  if (nameLower === 'manage_subagents' || nameLower === 'define_subagent') {
    const subName = pickField(['Name', 'Action', 'action']);
    return {
      toolName: nameLower,
      actionKey: 'manage_subagents',
      isAskUser: false,
      label: '管理子代理',
      detail: subName || '',
    };
  }
}

function summarizeSwarmTool(nameLower, pickField, args) {
  if (nameLower === 'swarm') {
    const action = pickField(['action', 'Action']).toLowerCase();
    const memberName = pickField(['name', 'Name']).replace(/^@+/, '').trim();
    if (action === 'add') {
      const rawTasks = unwrapArgValue(args?.tasks);
      const rawCount = Number(unwrapArgValue(args?.n) || 0);
      const shardCount = Array.isArray(rawTasks) && rawTasks.length > 1
        ? rawTasks.length
        : rawCount > 1
          ? Math.floor(rawCount)
          : 0;
      const detail = memberName
        ? shardCount > 1
          ? `@${memberName}-1..${shardCount}`
          : `@${memberName}`
        : '';
      return {
        toolName: nameLower,
        actionKey: 'swarm_add',
        isAskUser: false,
        label: '派生工蜂',
        detail,
      };
    }
    if (action === 'title') {
      return {
        toolName: nameLower,
        actionKey: 'swarm_title',
        isAskUser: false,
        label: '命名蜂群',
        detail: cleanSingleLineSnippet(pickField(['title', 'Title']), 44) || '',
      };
    }
    if (action === 'kill') {
      return {
        toolName: nameLower,
        actionKey: 'swarm_kill',
        isAskUser: false,
        label: '终止工蜂',
        detail: memberName ? `@${memberName}` : '',
      };
    }
    if (action === 'model') {
      const target = memberName ? `@${memberName}` : '@coordinator';
      const nextModel = pickField(['model', 'Model']);
      return {
        toolName: nameLower,
        actionKey: 'swarm_model',
        isAskUser: false,
        label: '切换工蜂模型',
        detail: nextModel ? `${target} -> ${nextModel}` : target,
      };
    }
    if (action === 'channel') {
      const op = pickField(['op', 'Op']);
      const ch = pickField(['channel', 'Channel']).replace(/^#+/, '').trim();
      return {
        toolName: nameLower,
        actionKey: 'swarm_channel',
        isAskUser: false,
        label: '蜂群频道',
        detail: ch ? `${op ? `${op} ` : ''}#${ch}` : op || '',
      };
    }
    return {
      toolName: nameLower,
      actionKey: 'swarm_status',
      isAskUser: false,
      label: '巡检蜂群',
      detail: action || 'status',
    };
  }

  if (nameLower === 'post_message') {
    const channel = pickField(['channel', 'Channel']).replace(/^#+/, '').trim();
    const textSnippet = cleanSingleLineSnippet(pickField(['text', 'Text']), 48);
    const detail =
      channel && channel !== 'main'
        ? `[#${channel}]${textSnippet ? ` ${textSnippet}` : ''}`
        : textSnippet || '';
    return {
      toolName: nameLower,
      actionKey: 'post_message',
      isAskUser: false,
      label: '发布看板',
      detail,
    };
  }

  if (nameLower === 'read_board') {
    const rawStatus = unwrapArgValue(args?.status) ?? pickField(['status']);
    const isStatus = String(rawStatus).trim().toLowerCase() === 'true';
    const rawSeqs = unwrapArgValue(args?.seqs);
    const seqsLabel =
      Array.isArray(rawSeqs) && rawSeqs.length > 0
        ? `${rawSeqs
            .slice(0, 4)
            .map((n) => `#${String(unwrapArgValue(n) ?? n).trim()}`)
            .join(', ')}${rawSeqs.length > 4 ? '…' : ''}`
        : '';
    const sinceVal = unwrapArgValue(args?.since) ?? pickField(['since']);
    const channel = pickField(['channel', 'Channel']).replace(/^#+/, '').trim();
    const detail = isStatus
      ? 'status'
      : [
          channel && channel !== 'main' ? `#${channel}` : '',
          seqsLabel ||
            (sinceVal !== undefined && sinceVal !== null && String(sinceVal).trim() !== ''
              ? `#${String(sinceVal).trim()}+`
              : ''),
        ]
          .filter(Boolean)
          .join(' ');
    return {
      toolName: nameLower,
      actionKey: 'read_board',
      isAskUser: false,
      label: '读取看板',
      detail,
    };
  }

  if (nameLower === 'swarm_wait') {
    const sinceVal = unwrapArgValue(args?.since) ?? pickField(['since']);
    const detail =
      sinceVal !== undefined && sinceVal !== null && String(sinceVal).trim() !== ''
        ? `#${String(sinceVal).trim()}+`
        : '';
    return {
      toolName: nameLower,
      actionKey: 'swarm_wait',
      isAskUser: false,
      isSwarmWait: true,
      label: '看板待命',
      detail,
    };
  }
}

function summarizeTaskQuestionTool(nameLower, pickField, args, fallbackStep, rawArgsStr) {
  if (nameLower === 'manage_task') {
    const action = pickField(['Action', 'action']);
    const taskId = pickField(['TaskId', 'taskId']);
    return {
      toolName: nameLower,
      actionKey: 'manage_task',
      isAskUser: false,
      label: '后台任务',
      detail: taskId ? `${action || 'status'} (${taskId})` : action || '',
    };
  }

  if (nameLower === 'schedule') {
    const dur = pickField(['DurationSeconds']);
    const cron = pickField(['CronExpression']);
    return {
      toolName: nameLower,
      actionKey: 'schedule',
      isAskUser: false,
      label: '定时任务',
      detail: dur ? `${dur}s` : cron || '',
    };
  }

  if (nameLower === 'update_steps') {
    const summary = buildTaskStepsSummary(
      args?.steps ?? args?.Steps ?? fallbackStep?.updateSteps?.steps,
      rawArgsStr
    );
    const detail = summary
      ? summary.currentTitle
        ? `${summary.done}/${summary.total} · ${summary.currentTitle}`
        : `${summary.done}/${summary.total}`
      : '';
    return {
      toolName: nameLower,
      actionKey: 'update_steps',
      isAskUser: false,
      label: '更新进度',
      detail,
    };
  }

  if (nameLower === 'update_focus') {
    const focusText =
      pickField(['focus', 'Focus', 'status', 'Status']) ||
      unwrapArgString(fallbackStep?.updateFocus?.focus);
    return {
      toolName: nameLower,
      actionKey: 'update_focus',
      isAskUser: false,
      label: '更新状态',
      detail: cleanTaskStepTitle(focusText, 56) || '',
    };
  }

  if (nameLower === 'ask_question') {
    const rawQuestions = unwrapArgValue(args?.questions);
    const qText =
      (Array.isArray(rawQuestions) ? rawQuestions[0]?.question : '') ||
      extractPartialJsonStringField(
        typeof args?.questions === 'string' ? args.questions : rawArgsStr,
        ['question']
      );
    return {
      toolName: nameLower,
      actionKey: 'ask_question',
      isAskUser: true,
      label: '等待用户选择',
      detail: cleanSingleLineSnippet(qText, 50) || '',
    };
  }

  if (nameLower === 'search_marketplace' || nameLower === 'list_plugin_accounts') {
    const rawQueries = unwrapArgValue(args?.queries);
    const q = Array.isArray(rawQueries) ? rawQueries.join(', ') : '';
    return {
      toolName: nameLower,
      actionKey: 'search_marketplace',
      isAskUser: false,
      label: '查询插件',
      detail: cleanSingleLineSnippet(q, 48) || '',
    };
  }
}

/**
 * 解析工具调用对象或半流式 JSON 参数，返回适合界面单行展示的中文动作标签与详情描述。
 *
 * @param {object|null|undefined} rawToolCall
 * @param {object|null|undefined} [fallbackStep=null]
 * @returns {{ toolName: string, isAskUser: boolean, label: string, detail: string }}
 */
export function summarizeToolCall(rawToolCall, fallbackStep = null) {
  const stepToolCall = fallbackStep?.metadata?.toolCall || {};
  const stepType = String(fallbackStep?.type || '').toUpperCase();
  const rawName = resolveToolCallName(rawToolCall, fallbackStep, stepToolCall, stepType);

  const nameLower = rawName.toLowerCase().replace(/^default_api:/, '');
  let args = {};
  let rawArgsStr = '';

  const candidateArgs =
    rawToolCall?.args ??
    rawToolCall?.arguments ??
    rawToolCall?.argumentsJson ??
    rawToolCall?.function?.arguments ??
    stepToolCall?.argumentsJson;

  if (candidateArgs && typeof candidateArgs === 'object') {
    args = candidateArgs;
  } else if (typeof candidateArgs === 'string' && candidateArgs.trim()) {
    rawArgsStr = candidateArgs.trim();
    try {
      const parsed = JSON.parse(rawArgsStr);
      if (parsed && typeof parsed === 'object') args = parsed;
    } catch {
      // 半流式 JSON 尚未闭合，后续通过正则提取关键字段
    }
  }

  const stepPayload =
    fallbackStep?.runCommand ||
    fallbackStep?.commandStatus ||
    fallbackStep?.viewFile ||
    fallbackStep?.readFile ||
    fallbackStep?.viewFileOutline ||
    fallbackStep?.viewCodeItem ||
    fallbackStep?.codeAction ||
    fallbackStep?.editFile ||
    fallbackStep?.replaceFileContent ||
    fallbackStep?.writeToFile ||
    fallbackStep?.grepSearch ||
    fallbackStep?.findByName ||
    fallbackStep?.listDir ||
    fallbackStep?.searchWeb ||
    fallbackStep?.readUrlContent ||
    null;

  const pickField = (keys) => {
    for (const k of keys) {
      const fromArgs = unwrapArgString(args?.[k]);
      if (fromArgs) return fromArgs;
      const camelKey = k.charAt(0).toLowerCase() + k.slice(1);
      const fromArgsCamel = unwrapArgString(args?.[camelKey]);
      if (fromArgsCamel) return fromArgsCamel;
      if (stepPayload && typeof stepPayload === 'object') {
        const fromStep = unwrapArgString(stepPayload[k] ?? stepPayload[camelKey]);
        if (fromStep) return fromStep;
      }
    }
    return extractPartialJsonStringField(rawArgsStr, keys);
  };

  const fileCommandSummary = summarizeFileCommandTool(nameLower, pickField);
  if (fileCommandSummary) return fileCommandSummary;

  const webAgentSummary = summarizeWebAgentTool(nameLower, pickField, fallbackStep);
  if (webAgentSummary) return webAgentSummary;

  const swarmSummary = summarizeSwarmTool(nameLower, pickField, args);
  if (swarmSummary) return swarmSummary;

  const taskQuestionSummary = summarizeTaskQuestionTool(nameLower, pickField, args, fallbackStep, rawArgsStr);
  if (taskQuestionSummary) return taskQuestionSummary;

  if (isMcpToolItem(nameLower)) {
    const mcpClean = nameLower.replace(/^mcp[_-]/i, '').replace(/_/g, ' · ');
    return {
      toolName: nameLower,
      actionKey: 'mcp_tool',
      isAskUser: false,
      label: '调用 MCP',
      detail: mcpClean || '',
    };
  }

  return {
    toolName: nameLower || 'tool',
    actionKey: 'tool_call',
    isAskUser: false,
    label: '调用工具',
    detail: nameLower || '',
  };
}
