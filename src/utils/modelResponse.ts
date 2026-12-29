// OpenAI-compatible gateways may return a normal JSON envelope even for stream=true.
export class ModelResponseError extends Error {
  constructor(message: string, readonly reason: 'context' | 'stream' | 'response' = 'response') {
    super(message);
  }
}

function failure(status: number, detail: string) {
  if (status === 401 || status === 403) return new ModelResponseError('模型鉴权失败，请检查 API Key 和访问权限');
  if (status === 429) return new ModelResponseError('模型请求过于频繁或额度不足，请稍后重试');
  if (status >= 500) return new ModelResponseError(`模型服务暂时不可用（${status}），请稍后重试`);
  if (status === 413 || /context[_ -](length|window)|too many (input )?tokens|prompt (is )?too long|maximum.*tokens|上下文.*(超|长)/i.test(detail))
    return new ModelResponseError('输入超过模型上下文限制，请缩短问题或新建对话', 'context');
  if (/stream(?:ing)?.{0,50}(unsupported|not support|not allowed|false)|(?:unsupported|not support|不支持).{0,30}(?:stream|流式)/i.test(detail))
    return new ModelResponseError('当前模型不支持流式回答', 'stream');
  if (status === 404 || /model_not_found/i.test(detail)) return new ModelResponseError('找不到模型或接口，请检查模型名称和 API 地址');
  // Never echo an entire gateway response (it may include credentials or HTML).
  return new ModelResponseError(`模型请求失败${status ? '（' + status + '）' : ''}，请检查配置和请求参数`);
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(textOf).join('');
  if (!value || typeof value !== 'object') return '';
  const part = value as {type?: string; text?: unknown; content?: unknown; value?: unknown};
  if (part.type && !['text', 'output_text', 'message'].includes(part.type)) return '';
  return textOf(part.text ?? part.content ?? part.value);
}

export async function readModelResponse(response: Response, onChunk?: (text: string) => void): Promise<string> {
  if (!response.ok) throw failure(response.status, await response.text());
  const reader = response.body?.getReader();
  if (!reader) throw new ModelResponseError('模型未返回响应内容');
  let answer = '', finished = false, truncated = false, malformed = false;
  const ndjson = /ndjson|jsonl/i.test(response.headers.get('content-type') || '');
  function parse(raw: string) {
    if (!raw || finished) return;
    if (raw === '[DONE]') { finished = true; return; }
    let data;
    try { data = JSON.parse(raw); }
    catch { malformed = true; return; }
    if (data?.error || data?.type === 'error' || data?.type === 'response.failed')
      throw failure(0, raw);
    const choice = data?.choices?.[0];
    if (choice?.finish_reason === 'length' || data?.status === 'incomplete' || data?.type === 'response.incomplete' || data?.done_reason === 'length') truncated = true;
    if (choice?.finish_reason === 'content_filter') throw new ModelResponseError('回答被模型服务过滤，请调整问题');
    // Only display the answer. Reasoning deltas are not user-facing text.
    const delta = choice?.delta?.content ?? choice?.text ??
      (ndjson ? data?.message?.content ?? data?.response : undefined) ??
      (data?.type === 'response.output_text.delta' ? data.delta : data?.delta?.text);
    let text = textOf(delta);
    if (!text) {
      const full = textOf(choice?.message?.content ?? data?.message?.content ?? data?.output_text ??
        data?.output ?? data?.content ?? data?.response?.output ?? data?.response);
      if (full.startsWith(answer)) text = full.slice(answer.length);
    }
    if (text) { answer += text; onChunk?.(text); }
  }

  const decoder = new TextDecoder();
  let buffer = '', json = '';
  function line(raw: string) {
    const value = raw.trim();
    if (!value || /^(?:[:]|event:|id:|retry:)/.test(value)) return;
    if (value.startsWith('data:')) parse(value.slice(5).trim());
    else if (ndjson) parse(value);
    else json += value + '\n';
  }
  try {
    while (!finished) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, {stream: !done});
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const raw of lines) line(raw);
      if (done) { line(buffer); break; }
    }
    if (json.trim()) parse(json.trim());
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (malformed) throw new ModelResponseError('模型返回格式异常，请检查接口地址和响应格式');
  if (truncated) throw new ModelResponseError('回答达到模型输出上限，请缩小问题范围或分段提问');
  if (!answer.trim()) throw new ModelResponseError('模型未返回有效正文，请重试或切换模型');
  return answer;
}
