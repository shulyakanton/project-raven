import type OpenAI from 'openai';
import type { AIContentPart, AIProviderName } from './types';
import { OpenAIProvider } from './openaiProvider';

export class OllamaProvider extends OpenAIProvider {
  override readonly name: AIProviderName = 'ollama';

  protected override async createClient(): Promise<OpenAI> {
    const OpenAI = (await import('openai')).default;
    return new OpenAI({ apiKey: this.apiKey, baseURL: 'https://ollama.com/v1', timeout: 120_000, maxRetries: 0 });
  }

  protected override tokenLimitParams(maxTokens: number): Record<string, unknown> {
    return { max_tokens: maxTokens };
  }

  protected override effortParams(): Record<string, unknown> {
    return {};
  }

  protected override convertContent(content: string | AIContentPart[]): string {
    if (typeof content === 'string') return content;
    return content.map((part) => part.type === 'text' ? part.text : '[Screenshot omitted: this model cannot read images.]').join('\n');
  }
}
