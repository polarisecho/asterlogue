/* OpenAI 兼容流式客户端（chat completions）。Strata serving、llama.cpp、LM Studio、
   vLLM 或任何 /v1 端点都能用：只改 baseUrl/model/apiKey。 */

export interface ChatCfg {
  baseUrl: string;
  model: string;
  apiKey?: string;
}

export interface OutMsg {
  role: string;
  content: string | null;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

type ImageMessage = { role: 'user'; content: ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[] };

// Only the in-memory message carries the scan. Tool history and replay store the page reference.
const scans = new WeakMap<OutMsg,string>();
export function scanMessage(text:string, jpeg:string): OutMsg {
  const message:OutMsg = {role:'user',content:text};
  scans.set(message,jpeg);
  return message;
}
export function scanCost(message:OutMsg) { return scans.has(message) ? 1024 : 0; }
function wireMessage(message:OutMsg | ImageMessage) {
  const jpeg = scans.get(message as OutMsg);
  return jpeg ? {role:'user',content:[{type:'text',text:message.content},
    {type:'image_url',image_url:{url:jpeg}}]} : message;
}

export interface ToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export type LlmErrorKind = 'request_error' | 'http_error' | 'missing_body' |
  'stream_read_error' | 'incomplete_stream' | 'upstream_error';

export type LlmEvent =
  | { type: 'reasoning'; text: string }
  | { type: 'delta'; text: string }
  | { type: 'tool_calls'; calls: { id: string; name: string; args: Record<string, unknown> }[] }
  | { type: 'usage'; usage: unknown }
  | { type: 'timing'; decodedPerSecond: number }
  | /* 结束原因（stop/length/…）：摘要提交前要查，截断的不入库 */ { type: 'finish'; reason: string }
  | { type: 'error'; kind: LlmErrorKind; message: string; httpStatus?: number }
  | { type: 'aborted' };

export async function* streamChat(
  cfg: ChatCfg,
  messages: (OutMsg | ImageMessage)[],
  tools: ToolSpec[],
  signal: AbortSignal,
  includeUsage = false,
  effort?: 'low'|'high',
): AsyncGenerator<LlmEvent> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  let res: Response;
  try {
    const request = (reportUsage: boolean) => fetch(cfg.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        ...(effort && /qwen4/i.test(cfg.model) ? {reasoning_effort:effort,chat_template_kwargs:{enable_thinking:true,reasoning_effort:effort}} : {}),
        model: cfg.model, messages:messages.map(wireMessage), stream: true, ...(tools.length ? { tools } : {}),
        ...(reportUsage ? { stream_options: { include_usage: true } } : {}),
      }),
    });
    res = await request(includeUsage);
    if (includeUsage && (res.status === 400 || res.status === 422)) {
      if (/stream_options|include_usage/i.test(await res.clone().text())) {
        await res.body?.cancel();
        res = await request(false);
      }
    }
  } catch (err) {
    /* 客户端断开走 aborted，其余失败走 error；宿主据此区分打断与失败 */
    if (signal.aborted) yield { type: 'aborted' };
    else yield { type: 'error', kind: 'request_error', message: err instanceof Error ? err.message : String(err) };
    return;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    yield { type: 'error', kind: 'http_error', httpStatus: res.status, message: `HTTP ${res.status}: ${text.slice(0, 300)}` };
    return;
  }
  if (!res.body) {
    yield { type: 'error', kind: 'missing_body', message: '上游响应没有正文流' };
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let sawDone = false;
  let streamFailed = '';
  const acc = new Map<number, { id: string; name: string; args: string }>();
  while (!sawDone) {
    let value: Uint8Array | undefined;
    let done = false;
    try {
      const chunk = await reader.read();
      value = chunk.value;
      done = chunk.done;
    } catch (err) {
      /* 流中途取消也走 aborted */
      if (signal.aborted) { yield { type: 'aborted' }; return }
      streamFailed = err instanceof Error ? err.message : String(err);
      break;
    }
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let cut: number;
    while ((cut = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, cut).trim();
      buf = buf.slice(cut + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') { sawDone = true; break }
      let json: Record<string, unknown>;
      try { json = JSON.parse(payload) as Record<string, unknown> } catch { continue }
      if (json.error) {
        const error = json.error as { message?: unknown };
        try { await reader.cancel() } catch { /* 优先保留上游错误 */ }
        yield { type: 'error', kind: 'upstream_error', message: typeof error.message === 'string' ? error.message : '上游返回错误事件' };
        return;
      }
      if (json.usage) yield { type: 'usage', usage: json.usage };
      const timings = json.timings as { predicted_per_second?: unknown } | undefined;
      if (typeof timings?.predicted_per_second === 'number' && Number.isFinite(timings.predicted_per_second) && timings.predicted_per_second > 0) {
        yield { type: 'timing', decodedPerSecond: timings.predicted_per_second };
      }
      const choices = json.choices as { delta?: { reasoning_content?: string; reasoning?: string; content?: string; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string | null }[] | undefined;
      if (choices?.[0]?.finish_reason) yield { type: 'finish', reason: choices[0].finish_reason };
      const delta = choices?.[0]?.delta;
      const reasoning = delta?.reasoning_content || delta?.reasoning;
      if (typeof reasoning === 'string' && reasoning) yield { type: 'reasoning', text: reasoning };
      if (delta?.content) yield { type: 'delta', text: delta.content };
      for (const tc of delta?.tool_calls ?? []) {
        const index = tc.index ?? 0;
        const slot = acc.get(index) ?? { id: '', name: '', args: '' };
        if (tc.id) slot.id = tc.id;
        slot.name += tc.function?.name ?? '';
        slot.args += tc.function?.arguments ?? '';
        acc.set(index, slot);
      }
    }
  }
  if (streamFailed) { yield { type: 'error', kind: 'stream_read_error', message: streamFailed }; return }
  /* 上游流没收到 [DONE] 就结束 = 提前断开，按失败处理而不是完成 */
  if (!sawDone) { yield { type: 'error', kind: 'incomplete_stream', message: '上游流提前结束（未收到 [DONE]）' }; return }
  if (acc.size) {
    const calls = [...acc.values()].map(c => {
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(c.args || '{}') as Record<string, unknown> } catch { args = {} }
      return { id: c.id, name: c.name, args };
    });
    yield { type: 'tool_calls', calls };
  }
}
