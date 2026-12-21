/** Shared by the executor, live output endpoint and task history. */
export interface OutputMeta {
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  cost?: number;
  durationMs?: number;
  apiDurationMs?: number;
  numTurns?: number;
  inputTokens?: number;
  outputTokens?: number;
}

export interface ParsedOutput {
  /** The human-readable content */
  content: string;
  /** Whether the provider reported the payload as an error */
  isError?: boolean;
  /** Metadata extracted from structured CLI output */
  meta?: OutputMeta;
  /** Whether the raw output was JSON (for display hints) */
  wasJson: boolean;
}

/**
 * Parse raw CLI stdout and extract readable content.
 */
export function parseCliOutput(raw: string, live = false): ParsedOutput {
  const trimmed = raw.trim();
  if (!trimmed) return { content: '', wasJson: false };

  // Try single JSON object
  // Gemini sometimes prefixes JSON with warnings like "MCP issues detected..."
  const jsonStart = trimmed.indexOf('{');
  if (jsonStart >= 0 && (trimmed.startsWith('{') || trimmed.includes('{"session_id"') || trimmed.includes('{"type"'))) {
    const jsonStr = trimmed.slice(jsonStart);
    try {
      const parsed = JSON.parse(jsonStr);
      // Claude: { type: "result", result: "..." }
      if (parsed.type === 'result' && typeof parsed.result === 'string') {
        return {
          content: live && parsed.is_error === true ? '' : parsed.result,
          isError: parsed.is_error === true,
          meta: extractMeta(parsed),
          wasJson: true,
        };
      }
      // Gemini: { session_id, response, stats }
      if (typeof parsed.response === 'string' && parsed.session_id) {
        return {
          content: parsed.response,
          meta: extractGeminiMeta(parsed),
          wasJson: true,
        };
      }
      if (parsed.type === 'error' && typeof parsed.message === 'string') {
        return {
          content: parsed.message,
          isError: true,
          wasJson: true,
        };
      }
    } catch {
      // Not valid single-line JSON, try stream-json below
    }
  }

  if (!trimmed.includes('"type"')) return { content: trimmed, wasJson: false };

  const claude: string[] = [];
  const errors: string[] = [];
  let pending = '';
  let codex = '';
  let gemini = '';
  let meta: OutputMeta | undefined;
  let structured = false;
  let result: ParsedOutput | undefined;
  for (const line of trimmed.split('\n')) {
    if (!line.includes('"type"')) continue;
    try {
      const obj = JSON.parse(line);
      switch (obj.type) {
        case 'result':
          if (typeof obj.result === 'string') {
            result = { content: obj.result, isError: obj.is_error === true, meta: extractMeta(obj), wasJson: true };
          }
          if (obj.stats) meta = extractMeta({ usage: obj.stats }) ?? extractGeminiMeta(obj);
          break;
        case 'stream_event': {
          const event = obj.event;
          if (event?.type === 'message_start') pending = '';
          if (event?.delta?.type === 'text_delta' && typeof event.delta.text === 'string') {
            pending += event.delta.text;
          }
          break;
        }
        case 'assistant':
          if (obj.error === 'rate_limit') {
            for (const block of obj.message?.content ?? []) {
              if (block?.type === 'text' && typeof block.text === 'string') errors.push(block.text);
            }
            break;
          }
          if (Array.isArray(obj.message?.content)) {
            for (const block of obj.message.content) {
              if (block?.type === 'text' && typeof block.text === 'string') {
                claude.push(block.text);
                pending = '';
              }
            }
          }
          if (obj.message?.usage) meta = extractMeta(obj.message) ?? meta;
          break;
        case 'message':
          if (obj.role === 'assistant' && typeof obj.content === 'string') {
            gemini = obj.delta === true ? gemini + obj.content : obj.content;
          }
          break;
        case 'tool_use':
          // A later assistant delta starts a new answer after a tool call.
          if (gemini) gemini = '';
          break;
        case 'item.completed':
          if (obj.item?.type === 'agent_message' && typeof obj.item.text === 'string' && obj.item.text.trim()) {
            codex = obj.item.text;
          }
          if (obj.item?.type === 'error' && typeof obj.item.message === 'string') errors.push(obj.item.message);
          break;
        case 'turn.completed':
          if (obj.usage) meta = extractMeta(obj);
          break;
        case 'turn.failed':
          if (typeof obj.error?.message === 'string') errors.push(obj.error.message);
          break;
        case 'error':
          if (typeof obj.message === 'string') errors.push(obj.message);
          break;
        case 'init': case 'system': case 'user': case 'thread.started': case 'turn.started':
        case 'item.started': case 'tool_result': case 'rate_limit_event':
          break;
        default:
          continue;
      }
      structured = true;
    } catch {
      // Partial lines are completed by subsequent polls.
    }
  }
  if (result) return live && result.isError ? { ...result, content: '' } : result;
  if (!structured) return { content: trimmed, wasJson: false };
  const content = codex || gemini || pending || (live ? claude[claude.length - 1] : claude.join('\n\n')) || '';
  if (!content && errors.length) return { content: live ? '' : errors.join('\n'), isError: true, wasJson: true };
  return { content, meta, wasJson: true };
}

function extractMeta(obj: Record<string, unknown>): OutputMeta | undefined {
  const meta: OutputMeta = {};
  let hasMeta = false;

  if (typeof obj.total_cost_usd === 'number') {
    meta.cost = obj.total_cost_usd;
    hasMeta = true;
  }
  if (typeof obj.duration_ms === 'number') {
    meta.durationMs = obj.duration_ms;
    hasMeta = true;
  }
  if (typeof obj.duration_api_ms === 'number') {
    meta.apiDurationMs = obj.duration_api_ms;
    hasMeta = true;
  }
  if (typeof obj.num_turns === 'number') {
    meta.numTurns = obj.num_turns;
    hasMeta = true;
  }

  const usage = obj.usage as Record<string, unknown> | undefined;
  if (usage && typeof usage === 'object') {
    if (typeof usage.input_tokens === 'number') {
      meta.inputTokens = usage.input_tokens;
      hasMeta = true;
    }
    if (typeof usage.output_tokens === 'number') {
      meta.outputTokens = usage.output_tokens;
      hasMeta = true;
    }
    if (typeof usage.cache_read_input_tokens === 'number') {
      meta.cacheReadInputTokens = usage.cache_read_input_tokens;
      hasMeta = true;
    }
    if (typeof usage.cache_creation_input_tokens === 'number') {
      meta.cacheCreationInputTokens = usage.cache_creation_input_tokens;
      hasMeta = true;
    }
  }

  return hasMeta ? meta : undefined;
}

function extractGeminiMeta(obj: Record<string, unknown>): OutputMeta | undefined {
  const stats = obj.stats as Record<string, unknown> | undefined;
  if (!stats || typeof stats !== 'object') return undefined;

  const meta: OutputMeta = {};
  let hasMeta = false;

  // Aggregate tokens across all models
  const models = stats.models as Record<string, Record<string, unknown>> | undefined;
  if (models && typeof models === 'object') {
    let totalInput = 0;
    let totalOutput = 0;
    for (const model of Object.values(models)) {
      const tokens = model.tokens as Record<string, number> | undefined;
      if (tokens) {
        totalInput += tokens.prompt ?? 0;
        totalOutput += tokens.candidates ?? 0;
      }
    }
    if (totalInput > 0) { meta.inputTokens = totalInput; hasMeta = true; }
    if (totalOutput > 0) { meta.outputTokens = totalOutput; hasMeta = true; }
  }

  return hasMeta ? meta : undefined;
}
