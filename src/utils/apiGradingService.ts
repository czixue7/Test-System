import { readModelResponse } from './modelResponse';

export interface APIGradingConfig {
  apiKey: string;
  model: string;
  endpoint: string;
}

export interface StreamCallbacks {
  onChunk?: (chunk: string) => void;
  onComplete?: (fullResponse: string) => void;
  onError?: (error: Error) => void;
}

// 流式判题回调，支持逐题解析完成通知
export interface GradingStreamCallbacks {
  onQuestionParsed?: (questionIndex: number, questionContent: string) => void;
  onQuestionComplete?: (questionIndex: number, result: string) => void;
  onComplete?: (fullResponse: string) => void;
  onError?: (error: Error) => void;
}

export type APIProvider = 'zhipu' | 'volcengine' | 'unknown';

/** 单次请求总超时 */
const REQUEST_TIMEOUT_MS = 120_000;

/**
 * 带超时的 AbortSignal。
 * 之前所有请求都没有超时/取消：API 端连接被中间设备静默丢弃时 await 永不 settle，
 * 交卷界面会永久卡在「AI 判题中」（catch/finally 都不执行），
 * 知识库问答的 searching 也永远是 true，用户只能强杀应用。
 */
function createTimeoutSignal(timeoutMs: number): { signal: AbortSignal; clear: () => void; timedOut: () => boolean } {
  const controller = new AbortController();
  let didTimeout = false;
  const timer = setTimeout(() => {
    didTimeout = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
    timedOut: () => didTimeout,
  };
}

function toAbortError(error: unknown, timedOut: boolean, timeoutMs: number): Error {
  if (timedOut) {
    return new Error(`API 请求超时（${Math.round(timeoutMs / 1000)} 秒无响应），已中止`);
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') return new Error('API 请求已被中止');
    return error;
  }
  return new Error('未知错误');
}

export class APIGradingService {
  private config: APIGradingConfig | null = null;

  setConfig(config: APIGradingConfig): void {
    this.config = config;
  }

  clearConfig(): void {
    this.config = null;
  }

  getConfig(): APIGradingConfig | null {
    return this.config;
  }

  isConfigured(): boolean {
    return this.config !== null && this.config.apiKey.length > 0;
  }

  async testConnection(): Promise<{ success: boolean; message: string }> {
    if (!this.isConfigured()) {
      return { success: false, message: 'API未配置' };
    }

    try {
      await this.callAPI('测试连接', 50);
      return { success: true, message: 'API连接成功' };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : '未知错误';
      return { success: false, message: `连接失败: ${errorMessage}` };
    }
  }

  async warmUp(): Promise<boolean> {
    const result = await this.testConnection();
    return result.success;
  }

  async gradeWithStream(prompt: string, maxTokens: number, callbacks?: StreamCallbacks): Promise<string> {
    try {
      const answer = await this.request(prompt, maxTokens, true, callbacks?.onChunk);
      callbacks?.onComplete?.(answer);
      return answer;
    } catch (error) {
      callbacks?.onError?.(error as Error);
      throw error;
    }
  }

  callAPI(prompt: string, maxTokens: number): Promise<string> {
    return this.request(prompt, maxTokens, false);
  }

  private async request(prompt: string, maxTokens: number, stream: boolean, onChunk?: (text: string) => void) {
    if (!this.config) throw new Error('API未配置');
    const { endpoint, apiKey, model } = this.config;
    const guard = createTimeoutSignal(REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model, messages: [{ role: 'user', content: prompt }],
          max_tokens: maxTokens, temperature: 0.1, ...(stream ? { stream: true } : {}),
        }),
        signal: guard.signal,
      });
      return await readModelResponse(response, onChunk);
    } catch (error) {
      if (error instanceof TypeError && !guard.timedOut()) throw new Error('无法连接模型服务，请检查网络、API 地址和跨域设置');
      throw toAbortError(error, guard.timedOut(), REQUEST_TIMEOUT_MS);
    } finally {
      guard.clear();
    }
  }
}

export const apiGradingService = new APIGradingService();
