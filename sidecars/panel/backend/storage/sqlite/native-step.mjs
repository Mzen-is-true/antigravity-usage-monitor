/** @fileoverview SQLite 步骤与按需 payload 解码，保留图片尺寸正缓存。 */

import {
  decodeProtoDurationSlice,
  decodeProtoTimestampSlice,
  readProtoString,
  readProtoUint32,
  readProtoVarint,
  readSubEnd,
  skipProtoField,
  toUint8Array,
} from '../proto-wire.mjs';
import {
  decodeProtoModelEnumInt,
  decodeProtoModelUsageSlice,
  decodeProtoPlannerConfigSlice,
  decodeProtoRetryInfoSlice,
  decodeProtoSubagentSpecSlice,
} from './native-metadata.mjs';
import { join } from 'node:path';
import { decodeWorkspaceFileUriToPath } from '../../../shared/workspace-uri.mjs';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
} from 'node:fs';

const PROTO_STEP_TYPES = Object.freeze({
  5: 'CORTEX_STEP_TYPE_CODE_ACTION',
  7: 'CORTEX_STEP_TYPE_GREP_SEARCH',
  8: 'CORTEX_STEP_TYPE_VIEW_FILE',
  9: 'CORTEX_STEP_TYPE_LIST_DIRECTORY',
  14: 'CORTEX_STEP_TYPE_USER_INPUT',
  15: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
  17: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
  21: 'CORTEX_STEP_TYPE_RUN_COMMAND',
  23: 'CORTEX_STEP_TYPE_CHECKPOINT',
  25: 'CORTEX_STEP_TYPE_FIND',
  28: 'CORTEX_STEP_TYPE_COMMAND_STATUS',
  31: 'CORTEX_STEP_TYPE_READ_URL_CONTENT',
  33: 'CORTEX_STEP_TYPE_SEARCH_WEB',
  38: 'CORTEX_STEP_TYPE_MCP_TOOL',
  51: 'CORTEX_STEP_TYPE_LIST_RESOURCES',
  52: 'CORTEX_STEP_TYPE_READ_RESOURCE',
  81: 'CORTEX_STEP_TYPE_TASK_BOUNDARY',
  82: 'CORTEX_STEP_TYPE_NOTIFY_USER',
  85: 'CORTEX_STEP_TYPE_BROWSER_SUBAGENT',
  90: 'CORTEX_STEP_TYPE_EPHEMERAL_MESSAGE',
  91: 'CORTEX_STEP_TYPE_GENERATE_IMAGE',
  100: 'CORTEX_STEP_TYPE_SEND_COMMAND_INPUT',
  101: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
  127: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT',
  132: 'CORTEX_STEP_TYPE_GENERIC',
  138: 'CORTEX_STEP_TYPE_ASK_QUESTION',
});

const PROTO_STEP_STATUSES = Object.freeze({
  1: 'CORTEX_STEP_STATUS_PENDING',
  2: 'CORTEX_STEP_STATUS_RUNNING',
  3: 'CORTEX_STEP_STATUS_DONE',
  4: 'CORTEX_STEP_STATUS_INVALID',
  5: 'CORTEX_STEP_STATUS_CLEARED',
  6: 'CORTEX_STEP_STATUS_CANCELED',
  7: 'CORTEX_STEP_STATUS_ERROR',
  8: 'CORTEX_STEP_STATUS_GENERATING',
  9: 'CORTEX_STEP_STATUS_WAITING',
  11: 'CORTEX_STEP_STATUS_QUEUED',
  12: 'CORTEX_STEP_STATUS_INTERRUPTED',
});

export function decodeProtoStepTypeEnum(val) {
  const n = Math.trunc(Number(val));
  return PROTO_STEP_TYPES[n] || 'CORTEX_STEP_TYPE_GENERIC';
}

export function decodeProtoStepStatusEnum(val) {
  const n = Math.trunc(Number(val));
  return PROTO_STEP_STATUSES[n] || 'CORTEX_STEP_STATUS_DONE';
}

function decodeProtoErrorMessageSlice(buf, state, end) {
  let userErrorMessage = '';
  let shortError = '';
  let errorCode = 0;
  let shouldShowModel = false;
  let shouldShowUser = false;

  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 3 && wt === 2) {
      const eEnd = readSubEnd(buf, state, end);
      while (state.off < eEnd) {
        const eTag = readProtoUint32(buf, state, eEnd);
        const eFn = eTag >>> 3;
        const eWt = eTag & 7;
        if (eFn === 1 && eWt === 2) {
          const s = readProtoString(buf, state, eEnd).trim();
          if (s) userErrorMessage = s.length > 240 ? `${s.slice(0, 239)}…` : s;
        } else if (eFn === 2 && eWt === 2) {
          const s = readProtoString(buf, state, eEnd).trim();
          if (s) shortError = s.length > 320 ? `${s.slice(0, 319)}…` : s;
        } else if (eFn === 7 && eWt === 0) {
          errorCode = readProtoUint32(buf, state, eEnd);
        } else {
          skipProtoField(buf, state, eWt, eEnd);
        }
      }
      state.off = eEnd;
    } else if (fn === 4 && wt === 0) {
      shouldShowModel = readProtoVarint(buf, state, end) !== 0n;
    } else if (fn === 5 && wt === 0) {
      shouldShowUser = readProtoVarint(buf, state, end) !== 0n;
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  if (!userErrorMessage && !shortError && !errorCode) return null;
  return {
    error: {
      ...(userErrorMessage ? { userErrorMessage } : {}),
      ...(shortError ? { shortError } : {}),
      ...(errorCode > 0 ? { errorCode } : {}),
    },
    ...(shouldShowModel ? { shouldShowModel: true } : {}),
    ...(shouldShowUser ? { shouldShowUser: true } : {}),
  };
}

function decodeProtoToolCallSlice(buf, state, end, includeArgs = true) {
  const tc = {};
  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      tc.id = readProtoString(buf, state, end);
    } else if (fn === 2 && wt === 2) {
      tc.name = readProtoString(buf, state, end);
    } else if (fn === 3 && wt === 2) {
      if (includeArgs) {
        tc.argumentsJson = readProtoString(buf, state, end);
      } else {
        skipProtoField(buf, state, wt, end);
      }
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  return tc;
}

export function decodeProtoStepMeta(rawBlob, fallbackIdx) {
  const buf = toUint8Array(rawBlob);
  if (!buf || buf.length === 0) {
    return { sourceTrajectoryStepInfo: { stepIndex: fallbackIdx, cascadeId: '' } };
  }
  const state = { off: 0 };
  const end = buf.length;

  let createdAt = '';
  let viewableAt = '';
  let finishedGeneratingAt = '';
  let completedAt = '';
  let startedAt = '';
  let modelUsage = null;
  let generatorModel = '';
  let executionId = '';
  let toolCall = null;
  let retryInfos = null;
  let toolSummary = '';
  let stepIndex = fallbackIdx;
  let sawStepIndex = false;
  let originCascadeId = '';

  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      createdAt = decodeProtoTimestampSlice(buf, state, readSubEnd(buf, state, end));
    } else if (fn === 4 && wt === 2) {
      toolCall = decodeProtoToolCallSlice(buf, state, readSubEnd(buf, state, end), true);
    } else if (fn === 6 && wt === 2) {
      viewableAt = decodeProtoTimestampSlice(buf, state, readSubEnd(buf, state, end));
    } else if (fn === 7 && wt === 2) {
      finishedGeneratingAt = decodeProtoTimestampSlice(buf, state, readSubEnd(buf, state, end));
    } else if (fn === 8 && wt === 2) {
      completedAt = decodeProtoTimestampSlice(buf, state, readSubEnd(buf, state, end));
    } else if (fn === 9 && wt === 2) {
      modelUsage = decodeProtoModelUsageSlice(buf, state, readSubEnd(buf, state, end));
    } else if (fn === 11 && wt === 0) {
      generatorModel = decodeProtoModelEnumInt(readProtoVarint(buf, state, end));
    } else if (fn === 12 && wt === 2) {
      executionId = readProtoString(buf, state, end).trim();
    } else if (fn === 20 && wt === 2) {
      const siEnd = readSubEnd(buf, state, end);
      while (state.off < siEnd) {
        const siTag = readProtoUint32(buf, state, siEnd);
        const siFn = siTag >>> 3;
        const siWt = siTag & 7;
        if (siFn === 2 && siWt === 0) {
          stepIndex = readProtoUint32(buf, state, siEnd);
          sawStepIndex = true;
        } else if (siFn === 4 && siWt === 2) {
          originCascadeId = readProtoString(buf, state, siEnd).trim().toLowerCase();
        } else {
          skipProtoField(buf, state, siWt, siEnd);
        }
      }
      state.off = siEnd;
    } else if (fn === 28 && wt === 2) {
      const ri = decodeProtoRetryInfoSlice(buf, state, readSubEnd(buf, state, end));
      if (!retryInfos) retryInfos = [];
      retryInfos.push(ri);
    } else if (fn === 30 && wt === 2) {
      toolSummary = readProtoString(buf, state, end);
    } else if (fn === 32 && wt === 2) {
      startedAt = decodeProtoTimestampSlice(buf, state, readSubEnd(buf, state, end));
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }

  return {
    ...(createdAt ? { createdAt } : {}),
    ...(viewableAt ? { viewableAt } : {}),
    ...(finishedGeneratingAt ? { finishedGeneratingAt } : {}),
    ...(completedAt ? { completedAt } : startedAt && !finishedGeneratingAt ? { completedAt: startedAt } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(generatorModel ? { generatorModel } : {}),
    ...(executionId ? { executionId } : {}),
    ...(toolCall ? { toolCall } : {}),
    ...(retryInfos ? { retryInfos } : {}),
    ...(toolSummary ? { toolSummary } : {}),
    sourceTrajectoryStepInfo: {
      stepIndex: sawStepIndex ? stepIndex : fallbackIdx,
      ...(originCascadeId ? { cascadeId: originCascadeId } : {}),
    },
    ...(modelUsage ? { modelUsage } : {}),
  };
}

/**
 * 轻量解码 SQLite `steps.task_details` Protobuf 载荷，仅提取任务 ID、展示标题、描述与转后台时间戳，
 * 跳过大体积日志路径（`#2`）与实时输出片段（`#3`）以避免热路径内存分配。
 *
 * @param {Uint8Array|Buffer|null|undefined} rawBlob
 * @returns {{ id?: string, title?: string, description?: string, movedToBackgroundAt?: string } | null}
 */
export function decodeProtoTaskDetails(rawBlob) {
  const buf = toUint8Array(rawBlob);
  if (!buf || buf.length === 0) return null;
  const state = { off: 0 };
  const end = buf.length;

  let id = '';
  let description = '';
  let title = '';
  let movedToBackgroundAt = '';

  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      id = readProtoString(buf, state, end).trim();
    } else if (fn === 4 && wt === 2) {
      const rawDesc = readProtoString(buf, state, end).trim();
      description = rawDesc.length > 240 ? rawDesc.slice(0, 240) : rawDesc;
    } else if (fn === 7 && wt === 2) {
      const rawTitle = readProtoString(buf, state, end).trim();
      title = rawTitle.length > 120 ? rawTitle.slice(0, 120) : rawTitle;
    } else if (fn === 8 && wt === 2) {
      movedToBackgroundAt = decodeProtoTimestampSlice(buf, state, readSubEnd(buf, state, end));
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }

  if (!id && !title && !description && !movedToBackgroundAt) return null;
  return {
    ...(id ? { id } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(movedToBackgroundAt ? { movedToBackgroundAt } : {}),
  };
}

function hasNonWhitespaceUtf8(buf, start, end) {
  for (let i = start; i < end; i++) {
    const b = buf[i];
    if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) return true;
  }
  return false;
}

function decodeProtoPlannerResponseSlice(buf, state, end, keepFullText) {
  const pr = {};
  let hasText = false;
  let toolCalls = null;

  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if ((fn === 1 || fn === 8) && wt === 2) {
      if (keepFullText) {
        const str = readProtoString(buf, state, end);
        if (str) {
          if (fn === 1) pr.response = str;
          else pr.modifiedResponse = str;
        }
      } else {
        const sEnd = readSubEnd(buf, state, end);
        if (!hasText && hasNonWhitespaceUtf8(buf, state.off, sEnd)) {
          hasText = true;
        }
        state.off = sEnd;
      }
    } else if ((fn === 3 || fn === 16) && wt === 2) {
      if (keepFullText) {
        const str = readProtoString(buf, state, end);
        if (str) {
          if (fn === 3) pr.thinking = str;
          else pr.rawThinking = str;
        }
      } else {
        skipProtoField(buf, state, wt, end);
      }
    } else if (fn === 7 && wt === 2) {
      if (!toolCalls) toolCalls = [];
      toolCalls.push(decodeProtoToolCallSlice(buf, state, readSubEnd(buf, state, end), keepFullText));
    } else if (fn === 11 && wt === 2) {
      const dur = decodeProtoDurationSlice(buf, state, readSubEnd(buf, state, end));
      if (dur) pr.thinkingDuration = dur;
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  if (!keepFullText && hasText) {
    pr.response = '1';
  }
  if (toolCalls) {
    pr.toolCalls = toolCalls;
  }
  return pr;
}

function decodeProtoUserInputSlice(buf, state, end) {
  let query = '';
  let userResponse = '';
  const items = [];
  let hasMedia = false;
  let plannerConfig = null;

  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      query = readProtoString(buf, state, end);
    } else if (fn === 2 && wt === 2) {
      userResponse = readProtoString(buf, state, end);
    } else if (fn === 3 && wt === 2) {
      const itEnd = readSubEnd(buf, state, end);
      let itemText = '';
      while (state.off < itEnd) {
        const iTag = readProtoUint32(buf, state, itEnd);
        if ((iTag >>> 3) === 1 && (iTag & 7) === 2) {
          itemText = readProtoString(buf, state, itEnd);
        } else {
          skipProtoField(buf, state, iTag & 7, itEnd);
        }
      }
      state.off = itEnd;
      if (itemText) items.push({ text: itemText });
    } else if ((fn === 4 || fn === 5 || fn === 6) && wt === 2) {
      const mEnd = readSubEnd(buf, state, end);
      if (mEnd > state.off) hasMedia = true;
      state.off = mEnd;
    } else if (fn === 12 && wt === 2) {
      const cfgEnd = readSubEnd(buf, state, end);
      while (state.off < cfgEnd) {
        const cTag = readProtoUint32(buf, state, cfgEnd);
        if ((cTag >>> 3) === 1 && (cTag & 7) === 2) {
          plannerConfig = decodeProtoPlannerConfigSlice(
            buf,
            state,
            readSubEnd(buf, state, cfgEnd)
          );
        } else {
          skipProtoField(buf, state, cTag & 7, cfgEnd);
        }
      }
      state.off = cfgEnd;
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;

  const primaryText = userResponse || query || items.map((x) => x.text).join('\n') || '';
  if (!primaryText && !hasMedia && !plannerConfig) return null;
  return {
    ...(primaryText ? { userResponse: primaryText } : {}),
    ...(items.length > 0 ? { items } : {}),
    ...(hasMedia ? { media: [{}] } : {}),
    ...(plannerConfig ? { userConfig: { plannerConfig } } : {}),
  };
}

function decodeProtoInvokeSubagentSlice(buf, state, end) {
  const subagents = [];
  const results = [];
  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      const spec = decodeProtoSubagentSpecSlice(buf, state, readSubEnd(buf, state, end));
      subagents.push(spec || { typeName: '', role: '' });
    } else if (fn === 2 && wt === 2) {
      const resEnd = readSubEnd(buf, state, end);
      let conversationId = '';
      while (state.off < resEnd) {
        const rTag = readProtoUint32(buf, state, resEnd);
        if ((rTag >>> 3) === 1 && (rTag & 7) === 2) {
          conversationId = readProtoString(buf, state, resEnd).trim().toLowerCase();
        } else {
          skipProtoField(buf, state, rTag & 7, resEnd);
        }
      }
      state.off = resEnd;
      results.push({ conversationId });
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  return { subagents, results };
}

const imageDimsMemo = new Map();

function parseImageBufferDimensions(buf) {
  if (!buf || buf.length < 11) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf.length >= 24
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  // JPEG: FF D8 ... SOF0..SOF3 (FF C0..C3)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 <= buf.length) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = buf[i + 1];
      if (marker === 0xff) {
        i += 1;
        continue;
      }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        i += 2;
        continue;
      }
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        const height = buf.readUInt16BE(i + 5);
        const width = buf.readUInt16BE(i + 7);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      if (i + 4 > buf.length) break;
      const segLen = buf.readUInt16BE(i + 2);
      if (segLen < 2) break;
      i += 2 + segLen;
    }
    return null;
  }
  // WebP: RIFF....WEBP
  if (
    buf.length >= 30 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    const chunk = buf.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X' && buf.length >= 30) {
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8 ' && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8L' && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
  }
  return null;
}

/**
 * 仅读取本地生成图片文件前 32KB 头部字节解析真实像素尺寸（PNG / JPEG / WebP），用于精确匹配图片分辨率计费档位。
 *
 * @param {string} rawUri
 * @returns {{ width: number, height: number } | null}
 */
export function readLocalImageDimensionsFromUri(rawUri) {
  const localPath = decodeWorkspaceFileUriToPath(rawUri);
  if (!localPath) return null;
  if (imageDimsMemo.has(localPath)) {
    return imageDimsMemo.get(localPath);
  }
  let dims = null;
  try {
    if (existsSync(localPath)) {
      if (typeof openSync === 'function' && typeof readSync === 'function' && typeof closeSync === 'function') {
        const fd = openSync(localPath, 'r');
        try {
          const head = Buffer.allocUnsafe(32768);
          const bytesRead = readSync(fd, head, 0, head.length, 0);
          if (bytesRead >= 11) {
            dims = parseImageBufferDimensions(head.subarray(0, bytesRead));
          }
        } finally {
          closeSync(fd);
        }
      } else if (typeof readFileSync === 'function') {
        const raw = readFileSync(localPath);
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        dims = parseImageBufferDimensions(buf);
      }
    }
  } catch {
    dims = null;
  }
  if (dims) {
    if (imageDimsMemo.size >= 512) {
      const firstKey = imageDimsMemo.keys().next().value;
      if (firstKey !== undefined) imageDimsMemo.delete(firstKey);
    }
    imageDimsMemo.set(localPath, dims);
  }
  return dims;
}

function decodeProtoGenerateImageSlice(buf, state, end) {
  let prompt = '';
  let aspectRatio = '';
  let uri = '';
  let fileSizeBytes = 0;
  let modelName = '';
  let imageName = '';
  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      prompt = readProtoString(buf, state, end);
    } else if (fn === 3 && wt === 2) {
      aspectRatio = readProtoString(buf, state, end);
    } else if (fn === 4 && wt === 2) {
      uri = readProtoString(buf, state, end);
    } else if (fn === 5 && wt === 0) {
      fileSizeBytes = Number(readProtoVarint(buf, state, end));
    } else if (fn === 6 && wt === 2) {
      modelName = readProtoString(buf, state, end);
    } else if (fn === 8 && wt === 2) {
      imageName = readProtoString(buf, state, end);
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  return { prompt, aspectRatio, uri, fileSizeBytes, modelName, imageName };
}

function decodeProtoGeneratedMediaSlice(buf, state, end) {
  let mimeType = '';
  let uri = '';
  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      mimeType = readProtoString(buf, state, end);
    } else if (fn === 5 && wt === 2) {
      uri = readProtoString(buf, state, end);
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  return mimeType || uri ? { mimeType, uri } : null;
}

function decodeProtoGenericStepToolPayloadSlice(
  buf,
  state,
  end,
  { wantInvokeSubagent = false, wantGenerateImage = false } = {}
) {
  let invokeSubagent = null;
  let generateImage = null;
  let mediaFallback = null;
  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 2 && wt === 2) {
      const resEnd = readSubEnd(buf, state, end);
      while (state.off < resEnd) {
        const resTag = readProtoUint32(buf, state, resEnd);
        const rFn = resTag >>> 3;
        const rWt = resTag & 7;
        if (rFn === 4 && rWt === 2 && wantGenerateImage) {
          mediaFallback = decodeProtoGeneratedMediaSlice(buf, state, readSubEnd(buf, state, resEnd));
        } else if (rFn === 6 && rWt === 2) {
          const anyEnd = readSubEnd(buf, state, resEnd);
          let typeUrl = '';
          let valStart = 0;
          let valEnd = 0;
          while (state.off < anyEnd) {
            const aTag = readProtoUint32(buf, state, anyEnd);
            if ((aTag >>> 3) === 1 && (aTag & 7) === 2) {
              typeUrl = readProtoString(buf, state, anyEnd);
            } else if ((aTag >>> 3) === 2 && (aTag & 7) === 2) {
              valEnd = readSubEnd(buf, state, anyEnd);
              valStart = state.off;
              state.off = valEnd;
            } else {
              skipProtoField(buf, state, aTag & 7, anyEnd);
            }
          }
          state.off = anyEnd;
          if (valEnd > valStart) {
            if (
              wantInvokeSubagent &&
              (typeUrl.endsWith('/exa.cortex.core.tools.InvokeSubagent') ||
                typeUrl === 'exa.cortex.core.tools.InvokeSubagent')
            ) {
              invokeSubagent = decodeProtoInvokeSubagentSlice(buf, { off: valStart }, valEnd);
            } else if (
              wantGenerateImage &&
              (typeUrl.endsWith('/exa.cortex.core.tools.GenerateImage') ||
                typeUrl === 'exa.cortex.core.tools.GenerateImage')
            ) {
              generateImage = decodeProtoGenerateImageSlice(buf, { off: valStart }, valEnd);
            }
          }
        } else {
          skipProtoField(buf, state, rWt, resEnd);
        }
      }
      state.off = resEnd;
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  if (generateImage || mediaFallback) {
    const resolvedUri = generateImage?.uri || mediaFallback?.uri || '';
    const dims = resolvedUri ? readLocalImageDimensionsFromUri(resolvedUri) : null;
    generateImage = {
      prompt: generateImage?.prompt || '',
      imageName: generateImage?.imageName || '',
      aspectRatio: generateImage?.aspectRatio || '',
      modelName: generateImage?.modelName || '',
      ...(generateImage?.fileSizeBytes > 0 ? { fileSizeBytes: generateImage.fileSizeBytes } : {}),
      ...(resolvedUri || mediaFallback?.mimeType
        ? {
            generatedMedia: {
              mimeType: mediaFallback?.mimeType || '',
              uri: resolvedUri,
            },
          }
        : {}),
      ...(dims ? { width: dims.width, height: dims.height } : {}),
    };
  }
  return { invokeSubagent, generateImage };
}

function decodeProtoSystemMessageSlice(buf, state, end) {
  let message = '';
  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      message = readProtoString(buf, state, end);
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  return message;
}

export function decodeProtoSelectiveStepPayload(
  rawBlob,
  {
    stepTypeNum,
    isInvokeSubagent,
    isGenerateImage = false,
    includeSystemMessage = false,
    keepFullText,
  }
) {
  const buf = toUint8Array(rawBlob);
  if (!buf || buf.length === 0) return {};
  const state = { off: 0 };
  const end = buf.length;
  const out = {};

  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 19 && wt === 2 && stepTypeNum === 14) {
      const ui = decodeProtoUserInputSlice(buf, state, readSubEnd(buf, state, end));
      if (ui) out.userInput = ui;
    } else if (fn === 20 && wt === 2 && stepTypeNum === 15) {
      out.plannerResponse = decodeProtoPlannerResponseSlice(
        buf,
        state,
        readSubEnd(buf, state, end),
        keepFullText
      );
    } else if (fn === 24 && wt === 2 && stepTypeNum === 17) {
      const em = decodeProtoErrorMessageSlice(buf, state, readSubEnd(buf, state, end));
      if (em) out.errorMessage = em;
    } else if (fn === 114 && wt === 2 && stepTypeNum === 101 && includeSystemMessage) {
      const sysMsg = decodeProtoSystemMessageSlice(buf, state, readSubEnd(buf, state, end));
      if (sysMsg) out.systemMessage = { message: sysMsg };
    } else if (fn === 140 && wt === 2 && (isInvokeSubagent || isGenerateImage)) {
      const toolParsed = decodeProtoGenericStepToolPayloadSlice(
        buf,
        state,
        readSubEnd(buf, state, end),
        { wantInvokeSubagent: isInvokeSubagent, wantGenerateImage: isGenerateImage }
      );
      if (toolParsed.invokeSubagent) out.invokeSubagent = toolParsed.invokeSubagent;
      if (toolParsed.generateImage) out.generateImage = toolParsed.generateImage;
    } else if (fn === 143 && wt === 2 && isInvokeSubagent) {
      out.invokeSubagent = decodeProtoInvokeSubagentSlice(buf, state, readSubEnd(buf, state, end));
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  return out;
}

export function isInvokeSubagentToolName(rawName) {
  return /^(?:default_api:)?invoke_subagent$/i.test(String(rawName || '').trim());
}

export function isGenerateImageToolName(rawName) {
  return /^(?:default_api:)?generate_image$/i.test(String(rawName || '').trim());
}

export function mapRunningGenericToolStepType(rawToolName) {
  const name = String(rawToolName || '')
    .trim()
    .toLowerCase()
    .replace(/^default_api:/, '');
  if (!name) return 'CORTEX_STEP_TYPE_GENERIC';
  if (name === 'invoke_subagent') return 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT';
  if (name === 'generate_image') return 'CORTEX_STEP_TYPE_GENERATE_IMAGE';
  if (name === 'run_command') return 'CORTEX_STEP_TYPE_RUN_COMMAND';
  if (name === 'command_status') return 'CORTEX_STEP_TYPE_COMMAND_STATUS';
  if (name === 'send_command_input') return 'CORTEX_STEP_TYPE_SEND_COMMAND_INPUT';
  if (
    name === 'read_file' ||
    name === 'view_file' ||
    name === 'view_file_outline' ||
    name === 'view_code_item'
  ) {
    return 'CORTEX_STEP_TYPE_VIEW_FILE';
  }
  if (
    name === 'edit_file' ||
    name === 'write_file' ||
    name === 'write_to_file' ||
    name === 'replace_file_content' ||
    name === 'multi_replace_file_content'
  ) {
    return 'CORTEX_STEP_TYPE_CODE_ACTION';
  }
  if (name === 'grep_search' || name === 'ripgrep') return 'CORTEX_STEP_TYPE_GREP_SEARCH';
  if (name === 'find_by_name') return 'CORTEX_STEP_TYPE_FIND';
  if (name === 'list_dir') return 'CORTEX_STEP_TYPE_LIST_DIRECTORY';
  if (name === 'search_web') return 'CORTEX_STEP_TYPE_SEARCH_WEB';
  if (name === 'read_url_content' || name === 'fetch_url') return 'CORTEX_STEP_TYPE_READ_URL_CONTENT';
  if (name === 'ask_question') return 'CORTEX_STEP_TYPE_ASK_QUESTION';
  if (name === 'call_mcp_tool' || name.startsWith('mcp_') || name.startsWith('mcp-')) {
    return 'CORTEX_STEP_TYPE_MCP_TOOL';
  }
  if (name === 'list_resources') return 'CORTEX_STEP_TYPE_LIST_RESOURCES';
  if (name === 'read_resource') return 'CORTEX_STEP_TYPE_READ_RESOURCE';
  return 'CORTEX_STEP_TYPE_GENERIC';
}
