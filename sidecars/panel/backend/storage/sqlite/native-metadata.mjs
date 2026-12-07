/** @fileoverview SQLite 轨迹与模型元数据解码。 */

import {
  decodeProtoDurationSlice,
  decodeProtoMapStringEntry,
  decodeProtoTimestampSlice,
  readProtoString,
  readProtoUint32,
  readProtoVarint,
  readSubEnd,
  skipProtoField,
  toUint8Array,
} from '../proto-wire.mjs';

const PROTO_STATIC_MODELS = Object.freeze({
  235: 'MODEL_CHAT_20706',
  246: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
  269: 'MODEL_CHAT_23310',
  281: 'MODEL_CLAUDE_4_SONNET',
  282: 'MODEL_CLAUDE_4_SONNET_THINKING',
  290: 'MODEL_CLAUDE_4_OPUS',
  291: 'MODEL_CLAUDE_4_OPUS_THINKING',
  312: 'MODEL_GOOGLE_GEMINI_2_5_FLASH',
  313: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING',
  327: 'MODEL_GOOGLE_GEMINI_FOR_GOOGLE_2_5_PRO',
  329: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING_TOOLS',
  330: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE',
  332: 'MODEL_GOOGLE_GEMINI_2_5_FLASH_IMAGE_PREVIEW',
  333: 'MODEL_CLAUDE_4_5_SONNET',
  334: 'MODEL_CLAUDE_4_5_SONNET_THINKING',
  340: 'MODEL_CLAUDE_4_5_HAIKU',
  341: 'MODEL_CLAUDE_4_5_HAIKU_THINKING',
  342: 'MODEL_OPENAI_GPT_OSS_120B_MEDIUM',
});

const PROTO_API_PROVIDERS = Object.freeze({
  1: 'API_PROVIDER_INTERNAL',
  3: 'API_PROVIDER_GOOGLE_VERTEX',
  24: 'API_PROVIDER_GOOGLE_GEMINI',
  26: 'API_PROVIDER_ANTHROPIC_VERTEX',
  30: 'API_PROVIDER_GOOGLE_EVERGREEN',
  31: 'API_PROVIDER_OPENAI_VERTEX',
  32: 'API_PROVIDER_OPENAI_RESPONSES_VERTEX',
});

const PROTO_RUN_STATUSES = Object.freeze({
  1: 'CASCADE_RUN_STATUS_IDLE',
  2: 'CASCADE_RUN_STATUS_RUNNING',
  3: 'CASCADE_RUN_STATUS_CANCELING',
  4: 'CASCADE_RUN_STATUS_BUSY',
});

const PROTO_TRAJECTORY_SOURCES = Object.freeze({
  1: 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT',
  12: 'CORTEX_TRAJECTORY_SOURCE_INTERACTIVE_CASCADE',
  15: 'CORTEX_TRAJECTORY_SOURCE_SDK',
  16: 'CORTEX_TRAJECTORY_SOURCE_SUBAGENT',
  17: 'CORTEX_TRAJECTORY_SOURCE_CLI',
  18: 'CORTEX_TRAJECTORY_SOURCE_JETBOX',
  22: 'CORTEX_TRAJECTORY_SOURCE_VSCODE',
  23: 'CORTEX_TRAJECTORY_SOURCE_VISUAL_STUDIO',
});

const PROTO_TOKEN_TYPES = Object.freeze({
  1: 'TOKEN_TYPE_SYSTEM_PROMPT',
  2: 'TOKEN_TYPE_TOOLS',
  3: 'TOKEN_TYPE_RULES',
  4: 'TOKEN_TYPE_MCP_TOOLS',
  5: 'TOKEN_TYPE_SKILLS',
  6: 'TOKEN_TYPE_SUBAGENTS',
  7: 'TOKEN_TYPE_CHAT_MESSAGES',
  8: 'TOKEN_TYPE_WORKFLOWS',
  9: 'TOKEN_TYPE_PLUGINS',
  10: 'TOKEN_TYPE_FLOWS',
});

const PROTO_TOKEN_SOURCES = Object.freeze({
  1: 'TOKEN_SOURCE_SYSTEM',
  2: 'TOKEN_SOURCE_USER',
});

const PROTO_CHAT_MSG_SOURCES = Object.freeze({
  1: 'CHAT_MESSAGE_SOURCE_USER',
  2: 'CHAT_MESSAGE_SOURCE_SYSTEM',
  3: 'CHAT_MESSAGE_SOURCE_UNKNOWN',
  4: 'CHAT_MESSAGE_SOURCE_TOOL',
  5: 'CHAT_MESSAGE_SOURCE_SYSTEM_PROMPT',
  6: 'CHAT_MESSAGE_SOURCE_CONTEXT',
});

export function decodeProtoModelEnumInt(val) {
  const n = Math.trunc(Number(val));
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1000 && n < 100000) {
    return `MODEL_PLACEHOLDER_M${n - 1000}`;
  }
  return PROTO_STATIC_MODELS[n] || '';
}

export function decodeProtoSubagentSpecSlice(buf, state, end) {
  let typeName = '';
  let role = '';
  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      typeName = readProtoString(buf, state, end).trim();
    } else if (fn === 2 && wt === 2) {
      role = readProtoString(buf, state, end).trim();
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  return typeName || role ? { typeName, role } : null;
}

export function decodeProtoTrajectoryMetadataSlice(buf, state, end) {
  let createdAt = '';
  let parentConversationId = '';
  let rootConversationId = '';
  let nestingDepth = 0;
  let subagentSpec = null;
  let agentScript = null;

  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 2 && wt === 2) {
      createdAt = decodeProtoTimestampSlice(buf, state, readSubEnd(buf, state, end));
    } else if (fn === 4 && wt === 2) {
      const asEnd = readSubEnd(buf, state, end);
      let name = '';
      while (state.off < asEnd) {
        const asTag = readProtoUint32(buf, state, asEnd);
        if ((asTag >>> 3) === 1 && (asTag & 7) === 2) {
          name = readProtoString(buf, state, asEnd).trim();
        } else {
          skipProtoField(buf, state, asTag & 7, asEnd);
        }
      }
      state.off = asEnd;
      if (name) agentScript = { name };
    } else if (fn === 5 && wt === 2) {
      parentConversationId = readProtoString(buf, state, end).trim().toLowerCase();
    } else if (fn === 6 && wt === 2) {
      rootConversationId = readProtoString(buf, state, end).trim().toLowerCase();
    } else if (fn === 8 && wt === 2) {
      subagentSpec = decodeProtoSubagentSpecSlice(buf, state, readSubEnd(buf, state, end));
    } else if (fn === 17 && wt === 0) {
      nestingDepth = (readProtoUint32(buf, state, end) | 0);
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  return {
    createdAt,
    parentConversationId,
    rootConversationId,
    nestingDepth,
    subagentSpec,
    agentScript,
  };
}

export function decodeProtoCascadeTrajectorySummary(rawBlob) {
  const buf = toUint8Array(rawBlob);
  if (!buf || buf.length === 0) return null;
  const state = { off: 0 };
  const end = buf.length;

  let summary = '';
  let stepCount;
  let lastModifiedTime = '';
  let status = '';
  let createdTime = '';
  let source = '';
  let notFullyIdle;
  let trajectoryType = 0;
  let killed;
  let forkParentConversationId = '';
  let title = '';
  let archived = false;
  const sideQuestionCascadeIds = [];
  const sideQuestionTitles = {};
  let trajectoryMetadata = null;

  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      summary = readProtoString(buf, state, end);
    } else if (fn === 2 && wt === 0) {
      stepCount = readProtoUint32(buf, state, end);
    } else if (fn === 3 && wt === 2) {
      lastModifiedTime = decodeProtoTimestampSlice(buf, state, readSubEnd(buf, state, end));
    } else if (fn === 5 && wt === 0) {
      const sNum = readProtoUint32(buf, state, end);
      status = PROTO_RUN_STATUSES[sNum] || '';
    } else if (fn === 7 && wt === 2) {
      createdTime = decodeProtoTimestampSlice(buf, state, readSubEnd(buf, state, end));
    } else if (fn === 15 && wt === 2) {
      const annEnd = readSubEnd(buf, state, end);
      while (state.off < annEnd) {
        const aTag = readProtoUint32(buf, state, annEnd);
        const aFn = aTag >>> 3;
        const aWt = aTag & 7;
        if (aFn === 1 && aWt === 2) {
          title = readProtoString(buf, state, annEnd);
        } else if (aFn === 4 && aWt === 0) {
          archived = readProtoVarint(buf, state, annEnd) !== 0n;
        } else if (aFn === 17 && aWt === 2) {
          const sqId = readProtoString(buf, state, annEnd).trim().toLowerCase();
          if (sqId) sideQuestionCascadeIds.push(sqId);
        } else if (aFn === 18 && aWt === 2) {
          const [k, v] = decodeProtoMapStringEntry(buf, state, readSubEnd(buf, state, annEnd));
          const lk = k.trim().toLowerCase();
          if (lk) sideQuestionTitles[lk] = v;
        } else {
          skipProtoField(buf, state, aWt, annEnd);
        }
      }
      state.off = annEnd;
    } else if (fn === 17 && wt === 2) {
      trajectoryMetadata = decodeProtoTrajectoryMetadataSlice(buf, state, readSubEnd(buf, state, end));
    } else if (fn === 20 && wt === 0) {
      const srcNum = readProtoUint32(buf, state, end);
      source = PROTO_TRAJECTORY_SOURCES[srcNum] || '';
    } else if (fn === 21 && wt === 0) {
      notFullyIdle = readProtoVarint(buf, state, end) !== 0n;
    } else if (fn === 22 && wt === 0) {
      trajectoryType = readProtoUint32(buf, state, end);
    } else if (fn === 23 && wt === 0) {
      killed = readProtoVarint(buf, state, end) !== 0n;
    } else if (fn === 24 && wt === 2) {
      forkParentConversationId = readProtoString(buf, state, end).trim().toLowerCase();
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }

  return {
    summary,
    stepCount,
    lastModifiedTime,
    createdTime,
    status,
    source,
    notFullyIdle,
    trajectoryType,
    killed,
    forkParentConversationId,
    annotations: {
      title,
      archived,
      sideQuestionCascadeIds,
      sideQuestionTitles,
    },
    trajectoryMetadata,
  };
}

export function decodeProtoModelUsageSlice(buf, state, end) {
  const usage = {};
  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 0) {
      const m = decodeProtoModelEnumInt(readProtoVarint(buf, state, end));
      if (m) usage.model = m;
    } else if (fn === 1 && wt === 2) {
      const m = readProtoString(buf, state, end).trim();
      if (m) usage.model = m;
    } else if (fn === 2 && wt === 0) {
      const v = Number(BigInt.asUintN(64, readProtoVarint(buf, state, end)));
      if (v > 0) usage.inputTokens = v;
    } else if (fn === 3 && wt === 0) {
      const v = Number(BigInt.asUintN(64, readProtoVarint(buf, state, end)));
      if (v > 0) usage.outputTokens = v;
    } else if (fn === 5 && wt === 0) {
      const v = Number(BigInt.asUintN(64, readProtoVarint(buf, state, end)));
      if (v > 0) usage.cacheReadTokens = v;
    } else if (fn === 6 && wt === 0) {
      const provNum = readProtoUint32(buf, state, end);
      const prov = PROTO_API_PROVIDERS[provNum] || '';
      if (prov) usage.apiProvider = prov;
    } else if (fn === 9 && wt === 0) {
      const v = Number(BigInt.asUintN(64, readProtoVarint(buf, state, end)));
      if (v > 0) usage.thinkingOutputTokens = v;
    } else if (fn === 10 && wt === 0) {
      const v = Number(BigInt.asUintN(64, readProtoVarint(buf, state, end)));
      if (v > 0) usage.responseOutputTokens = v;
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  if (usage.inputTokens === undefined) usage.inputTokens = 0;
  if (usage.cacheReadTokens === undefined) usage.cacheReadTokens = 0;
  if (usage.outputTokens === undefined) usage.outputTokens = 0;
  return usage;
}

function decodeProtoChildTokenGroupSlice(buf, state, end, depth = 0) {
  let name = '';
  let type = '';
  let numTokens = 0;
  const children = [];

  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      name = readProtoString(buf, state, end);
    } else if (fn === 2 && wt === 2 && depth < 2) {
      // 子级 TokenGroup 的 children 位于 field 2
      children.push(decodeProtoChildTokenGroupSlice(buf, state, readSubEnd(buf, state, end), depth + 1));
    } else if (fn === 2 && wt === 0) {
      const tNum = readProtoUint32(buf, state, end);
      type = PROTO_TOKEN_TYPES[tNum] || '';
    } else if (fn === 3 && wt === 0) {
      // 子级 TokenGroup 的 numTokens 位于 field 3
      numTokens = (readProtoUint32(buf, state, end) | 0);
    } else if (fn === 4 && wt === 0) {
      // 兼容直接按顶层结构编码的子组（numTokens 位于 field 4）
      numTokens = (readProtoUint32(buf, state, end) | 0);
    } else if (fn === 5 && wt === 2 && depth < 2) {
      children.push(decodeProtoChildTokenGroupSlice(buf, state, readSubEnd(buf, state, end), depth + 1));
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  return {
    name,
    ...(type ? { type } : {}),
    numTokens,
    ...(children.length > 0 ? { children } : {}),
  };
}

function decodeProtoTopTokenGroupSlice(buf, state, end) {
  let name = '';
  let type = '';
  let source = '';
  let numTokens = 0;
  const children = [];

  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 2) {
      name = readProtoString(buf, state, end);
    } else if (fn === 2 && wt === 0) {
      const tNum = readProtoUint32(buf, state, end);
      type = PROTO_TOKEN_TYPES[tNum] || '';
    } else if (fn === 3 && wt === 0) {
      const sNum = readProtoUint32(buf, state, end);
      source = PROTO_TOKEN_SOURCES[sNum] || '';
    } else if (fn === 4 && wt === 0) {
      numTokens = (readProtoUint32(buf, state, end) | 0);
    } else if (fn === 5 && wt === 2) {
      children.push(decodeProtoChildTokenGroupSlice(buf, state, readSubEnd(buf, state, end), 0));
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  return {
    name,
    ...(type ? { type } : {}),
    ...(source ? { source } : {}),
    numTokens,
    ...(children.length > 0 ? { children } : {}),
  };
}

function decodeProtoContextWindowMetaSlice(buf, state, end, includeBreakdown) {
  let estimatedTokensUsed = 0;
  let maxContextTokens = 0;
  const groups = [];
  let totalTokens = 0;

  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 0) {
      estimatedTokensUsed = (readProtoUint32(buf, state, end) | 0);
    } else if (fn === 4 && wt === 0) {
      maxContextTokens = (readProtoUint32(buf, state, end) | 0);
    } else if (fn === 3 && wt === 2) {
      if (includeBreakdown) {
        const tbEnd = readSubEnd(buf, state, end);
        while (state.off < tbEnd) {
          const tbTag = readProtoUint32(buf, state, tbEnd);
          const tbFn = tbTag >>> 3;
          const tbWt = tbTag & 7;
          if (tbFn === 1 && tbWt === 2) {
            groups.push(decodeProtoTopTokenGroupSlice(buf, state, readSubEnd(buf, state, tbEnd)));
          } else if (tbFn === 2 && tbWt === 0) {
            totalTokens = (readProtoUint32(buf, state, tbEnd) | 0);
          } else {
            skipProtoField(buf, state, tbWt, tbEnd);
          }
        }
        state.off = tbEnd;
      } else {
        skipProtoField(buf, state, wt, end);
      }
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;

  return {
    ...(estimatedTokensUsed > 0 ? { estimatedTokensUsed } : {}),
    ...(maxContextTokens > 0 ? { maxContextTokens } : {}),
    ...(includeBreakdown && groups.length > 0
      ? { tokenBreakdown: { groups, ...(totalTokens > 0 ? { totalTokens } : {}) } }
      : {}),
  };
}

export function decodeProtoRetryInfoSlice(buf, state, end) {
  const ri = {};
  while (state.off < end) {
    const rTag = readProtoUint32(buf, state, end);
    const rFn = rTag >>> 3;
    const rWt = rTag & 7;
    if (rFn === 2 && rWt === 2) {
      ri.usage = decodeProtoModelUsageSlice(buf, state, readSubEnd(buf, state, end));
    } else if (rFn === 3 && rWt === 2) {
      const errStr = readProtoString(buf, state, end).trim();
      if (errStr) {
        ri.error = errStr.length > 320 ? `${errStr.slice(0, 319)}…` : errStr;
      }
    } else if (rFn === 5 && rWt === 0) {
      const code = readProtoUint32(buf, state, end);
      if (code > 0) ri.reasonCode = code;
    } else if (rFn === 7 && rWt === 2) {
      const dur = decodeProtoDurationSlice(buf, state, readSubEnd(buf, state, end));
      if (dur) ri.retryDelay = dur;
    } else {
      skipProtoField(buf, state, rWt, end);
    }
  }
  state.off = end;
  return ri;
}

function decodeProtoChatModelMetaSlice(buf, state, end, includeBreakdown) {
  let model = '';
  let usage = null;
  let contextWindowMetadata = null;
  let timeToFirstToken = '';
  let streamingDuration = '';
  let responseModel = '';
  let modelDisplayName = '';
  let retryCount = 0;
  let retryInfos = null;
  const extraMeta = {};
  let messagePrompts = null;
  let tools = null;
  let promptSections = null;

  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 2 && wt === 2) {
      if (includeBreakdown) {
        const mpEnd = readSubEnd(buf, state, end);
        const msg = {};
        while (state.off < mpEnd) {
          const mTag = readProtoUint32(buf, state, mpEnd);
          const mFn = mTag >>> 3;
          const mWt = mTag & 7;
          if (mFn === 2 && mWt === 0) {
            const src = PROTO_CHAT_MSG_SOURCES[readProtoUint32(buf, state, mpEnd)];
            if (src) msg.source = src;
          } else if (mFn === 3 && mWt === 2) {
            msg.prompt = readProtoString(buf, state, mpEnd);
          } else if (mFn === 4 && mWt === 0) {
            const nt = readProtoUint32(buf, state, mpEnd);
            if (nt > 0) msg.numTokens = nt;
          } else {
            skipProtoField(buf, state, mWt, mpEnd);
          }
        }
        state.off = mpEnd;
        if (!messagePrompts) messagePrompts = [];
        messagePrompts.push(msg);
      } else {
        skipProtoField(buf, state, wt, end);
      }
    } else if (fn === 3 && wt === 0) {
      const enumStr = decodeProtoModelEnumInt(readProtoVarint(buf, state, end));
      if (enumStr && !model) model = enumStr;
    } else if (fn === 4 && wt === 2) {
      usage = decodeProtoModelUsageSlice(buf, state, readSubEnd(buf, state, end));
    } else if (fn === 8 && wt === 2) {
      if (includeBreakdown) {
        const tdEnd = readSubEnd(buf, state, end);
        const tool = {};
        while (state.off < tdEnd) {
          const tTag = readProtoUint32(buf, state, tdEnd);
          const tFn = tTag >>> 3;
          const tWt = tTag & 7;
          if (tFn === 1 && tWt === 2) tool.name = readProtoString(buf, state, tdEnd);
          else if (tFn === 2 && tWt === 2) tool.description = readProtoString(buf, state, tdEnd);
          else if (tFn === 3 && tWt === 2) tool.jsonSchemaString = readProtoString(buf, state, tdEnd);
          else if (tFn === 6 && tWt === 2) tool.serverName = readProtoString(buf, state, tdEnd);
          else skipProtoField(buf, state, tWt, tdEnd);
        }
        state.off = tdEnd;
        if (!tools) tools = [];
        tools.push(tool);
      } else {
        skipProtoField(buf, state, wt, end);
      }
    } else if (fn === 9 && wt === 2) {
      const csEnd = readSubEnd(buf, state, end);
      while (state.off < csEnd) {
        const csTag = readProtoUint32(buf, state, csEnd);
        const csFn = csTag >>> 3;
        const csWt = csTag & 7;
        if (csFn === 10 && csWt === 2) {
          contextWindowMetadata = decodeProtoContextWindowMetaSlice(
            buf,
            state,
            readSubEnd(buf, state, csEnd),
            includeBreakdown
          );
        } else {
          skipProtoField(buf, state, csWt, csEnd);
        }
      }
      state.off = csEnd;
    } else if (fn === 11 && wt === 2) {
      timeToFirstToken = decodeProtoDurationSlice(buf, state, readSubEnd(buf, state, end));
    } else if (fn === 12 && wt === 2) {
      streamingDuration = decodeProtoDurationSlice(buf, state, readSubEnd(buf, state, end));
    } else if (fn === 14 && wt === 0) {
      retryCount = readProtoUint32(buf, state, end);
    } else if (fn === 16 && wt === 2) {
      if (includeBreakdown) {
        const psEnd = readSubEnd(buf, state, end);
        const sec = {};
        while (state.off < psEnd) {
          const pTag = readProtoUint32(buf, state, psEnd);
          const pFn = pTag >>> 3;
          const pWt = pTag & 7;
          if (pFn === 1 && pWt === 2) sec.title = readProtoString(buf, state, psEnd);
          else if (pFn === 2 && pWt === 2) sec.content = readProtoString(buf, state, psEnd);
          else if (pFn === 6 && pWt === 0) {
            const tt = PROTO_TOKEN_TYPES[readProtoUint32(buf, state, psEnd)];
            if (tt) sec.tokenType = tt;
          } else if (pFn === 7 && pWt === 0) {
            const ts = PROTO_TOKEN_SOURCES[readProtoUint32(buf, state, psEnd)];
            if (ts) sec.tokenSource = ts;
          } else {
            skipProtoField(buf, state, pWt, psEnd);
          }
        }
        state.off = psEnd;
        if (!promptSections) promptSections = [];
        promptSections.push(sec);
      } else {
        skipProtoField(buf, state, wt, end);
      }
    } else if (fn === 17 && wt === 2) {
      const ri = decodeProtoRetryInfoSlice(buf, state, readSubEnd(buf, state, end));
      if (!retryInfos) retryInfos = [];
      retryInfos.push(ri);
    } else if (fn === 19 && wt === 2) {
      responseModel = readProtoString(buf, state, end).trim();
    } else if (fn === 20 && wt === 2) {
      const [k, v] = decodeProtoMapStringEntry(buf, state, readSubEnd(buf, state, end));
      if (k && v) extraMeta[k] = v;
    } else if (fn === 21 && wt === 2) {
      modelDisplayName = readProtoString(buf, state, end).trim();
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;

  if (extraMeta.model_enum) {
    const cleanEnum = extraMeta.model_enum.trim();
    if (cleanEnum && !/^MODEL_(?:UNSPECIFIED|UNKNOWN)$/i.test(cleanEnum) && cleanEnum !== '0') {
      model = cleanEnum;
      if (usage && !usage.model) {
        usage.model = model;
      }
    }
  }
  if (extraMeta.used_claude === 'true' && usage && !usage.apiProvider) {
    usage.apiProvider = 'API_PROVIDER_ANTHROPIC';
  }

  const hasRetryEvidence =
    retryCount > 0 || Boolean(retryInfos && retryInfos.some((r) => r?.error || r?.reasonCode));
  return {
    chatModel: {
      ...(model ? { model } : {}),
      ...(usage ? { usage } : {}),
      ...(contextWindowMetadata && Object.keys(contextWindowMetadata).length > 0
        ? { chatStartMetadata: { contextWindowMetadata } }
        : {}),
      ...(timeToFirstToken ? { timeToFirstToken } : {}),
      ...(streamingDuration ? { streamingDuration } : {}),
      ...(retryCount > 0 ? { retryCount } : {}),
      ...(hasRetryEvidence && retryInfos ? { retryInfos } : {}),
      ...(responseModel ? { responseModel } : {}),
      ...(modelDisplayName ? { modelDisplayName } : {}),
      ...(messagePrompts ? { messagePrompts } : {}),
      ...(tools ? { tools } : {}),
      ...(promptSections ? { promptSections } : {}),
    },
    extraMeta,
  };
}

export function decodeProtoPlannerConfigSlice(buf, state, end) {
  const pc = {};
  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 1 && wt === 0) {
      const pm = decodeProtoModelEnumInt(readProtoVarint(buf, state, end));
      if (pm) pc.planModel = pm;
    } else if (fn === 15 && wt === 2) {
      const rmEnd = readSubEnd(buf, state, end);
      let rmModel = '';
      let rmAlias = '';
      while (state.off < rmEnd) {
        const rTag = readProtoUint32(buf, state, rmEnd);
        const rFn = rTag >>> 3;
        const rWt = rTag & 7;
        if (rFn === 1 && rWt === 0) {
          rmModel = decodeProtoModelEnumInt(readProtoVarint(buf, state, rmEnd));
        } else if (rFn === 2 && rWt === 2) {
          rmAlias = readProtoString(buf, state, rmEnd).trim();
        } else {
          skipProtoField(buf, state, rWt, rmEnd);
        }
      }
      state.off = rmEnd;
      if (rmModel || rmAlias) {
        pc.requestedModel = {
          ...(rmModel ? { model: rmModel } : {}),
          ...(rmAlias ? { alias: rmAlias } : {}),
        };
      }
    } else if (fn === 28 && wt === 2) {
      const mn = readProtoString(buf, state, end).trim();
      if (mn) pc.modelName = mn;
    } else if (fn === 60 && wt === 2) {
      const pecEnd = readSubEnd(buf, state, end);
      let execModel = '';
      while (state.off < pecEnd) {
        const pTag = readProtoUint32(buf, state, pecEnd);
        if ((pTag >>> 3) === 1 && (pTag & 7) === 0) {
          execModel = decodeProtoModelEnumInt(readProtoVarint(buf, state, pecEnd));
        } else {
          skipProtoField(buf, state, pTag & 7, pecEnd);
        }
      }
      state.off = pecEnd;
      if (execModel) pc.planExecuteConfig = { executionModel: execModel };
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }
  state.off = end;
  return Object.keys(pc).length > 0 ? pc : null;
}

export function decodeProtoGeneratorMeta(rawBlob, includeBreakdown = true) {
  const buf = toUint8Array(rawBlob);
  if (!buf || buf.length === 0) return null;
  const state = { off: 0 };
  const end = buf.length;
  const stepIndices = [];
  let chatDecoded = null;
  let plannerConfig = null;
  let executionId = '';
  let error = '';

  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 2 && wt === 0) {
      stepIndices.push(readProtoUint32(buf, state, end));
    } else if (fn === 2 && wt === 2) {
      const pEnd = readSubEnd(buf, state, end);
      while (state.off < pEnd) {
        stepIndices.push(readProtoUint32(buf, state, pEnd));
      }
      state.off = pEnd;
    } else if (fn === 1 && wt === 2) {
      chatDecoded = decodeProtoChatModelMetaSlice(
        buf,
        state,
        readSubEnd(buf, state, end),
        includeBreakdown
      );
    } else if (fn === 3 && wt === 2) {
      plannerConfig = decodeProtoPlannerConfigSlice(buf, state, readSubEnd(buf, state, end));
    } else if (fn === 4 && wt === 2) {
      executionId = readProtoString(buf, state, end).trim();
    } else if (fn === 5 && wt === 2) {
      const rawErr = readProtoString(buf, state, end).trim();
      error = rawErr.length > 512 ? rawErr.slice(0, 512) : rawErr;
    } else {
      skipProtoField(buf, state, wt, end);
    }
  }

  if (!chatDecoded && !plannerConfig) return null;
  const rawLastStepIdx = chatDecoded?.extraMeta?.last_step_index;
  const parsedLastStepIdx =
    rawLastStepIdx !== undefined && /^\d+$/.test(String(rawLastStepIdx).trim())
      ? Number(String(rawLastStepIdx).trim())
      : -1;
  return {
    stepIndices,
    ...(chatDecoded ? { chatModel: chatDecoded.chatModel } : {}),
    ...(plannerConfig ? { plannerConfig } : {}),
    ...(executionId ? { executionId } : {}),
    ...(error ? { error } : {}),
    ...(parsedLastStepIdx >= 0 ? { lastStepIndex: parsedLastStepIdx } : {}),
    extraMeta: chatDecoded?.extraMeta || {},
  };
}

function decodeProtoExecutorMeta(rawBlob) {
  const buf = toUint8Array(rawBlob);
  if (!buf || buf.length === 0) return null;
  const state = { off: 0 };
  const end = buf.length;
  let executionId = '';
  let plannerConfig = null;

  while (state.off < end) {
    const tag = readProtoUint32(buf, state, end);
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn === 9 && wt === 2) {
      executionId = readProtoString(buf, state, end).trim();
    } else if (fn === 10 && wt === 2) {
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

  if (!executionId && !plannerConfig) return null;
  return {
    ...(executionId ? { executionId } : {}),
    ...(plannerConfig ? { cascadeConfig: { plannerConfig } } : {}),
  };
}

export function readExecutorMetadatasForErrorSteps(db) {
  const out = [];
  if (!db) return out;
  try {
    for (const row of db
      .prepare('SELECT data FROM executor_metadata ORDER BY idx ASC')
      .iterate()) {
      if (!row?.data || row.data.byteLength <= 0) continue;
      try {
        const decoded = decodeProtoExecutorMeta(row.data);
        if (decoded?.cascadeConfig?.plannerConfig) {
          out.push(decoded);
        }
      } catch {
        // 忽略单条损坏的 executor_metadata
      }
    }
  } catch {
    // 兼容不含 executor_metadata 表的精简库
  }
  return out;
}
