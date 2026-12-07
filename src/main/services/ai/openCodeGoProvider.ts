import type OpenAI from 'openai';
import { randomUUID } from 'node:crypto';
import { ZaiProvider } from './zaiProvider';
import type { AIProviderName } from './types';

export const OPENCODE_GO_BASE_URL = 'https://opencode.ai/inference/go/openai/v1';

export class OpenCodeGoProvider extends ZaiProvider {
  override readonly name: AIProviderName = 'opencode-go';
  private readonly sessionId = randomUUID();

  protected override async createClient(): Promise<OpenAI> {
    const OpenAI = (await import('openai')).default;
    return new OpenAI({
      apiKey: this.apiKey,
      baseURL: OPENCODE_GO_BASE_URL,
      defaultHeaders: { 'User-Agent': 'Raven/2.5.0', 'x-opencode-session': this.sessionId },
    });
  }
}
