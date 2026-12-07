import type { AIProvider, AIProviderConfig, AIProviderName } from './types';
import { DEFAULT_EFFORT, MODEL_CATALOG, modelLabel, resolveCatalogModel } from './types';
import { AnthropicProvider } from './anthropicProvider';
import { OpenAIProvider } from './openaiProvider';
import { chatGptStatus } from './chatGptAuth';
import { ChatGptProvider } from './chatGptProvider';
import type { ChatGptSlot } from '../../../shared/chatGpt';
import { LocalGptProvider } from './localGptProvider';
import { OllamaProvider } from './ollamaProvider';
import { OpenCodeGoProvider } from './openCodeGoProvider';
import { ZaiProvider } from './zaiProvider';
import { createLogger } from '../../logger';
import { pickScreenshotDescriber } from '../../../shared/screenshots';
import {
  AI_PROVIDERS,
  summaryModelLabel,
  type SummaryModelOptions,
  NOTES_FAST_MODELS,
  PROVIDER_API_KEY_FIELD,
  resolveMemoryModel,
  resolveMemoryProvider,
  resolveNotesProvider,
  resolveSettingsPickerEffort,
  resolveSettingsPickerModel,
  type AIProviderKeyField,
} from '../../../shared/aiSlots';

const log = createLogger('AI');

let cachedProvider: AIProvider | null = null;
let cachedConfigKey = '';

function configKey(config: AIProviderConfig): string {
  return `${config.provider}:${config.model}:${config.effort ?? ''}:${config.apiKey}:${config.baseURL ?? ''}:${config.outputLanguage ?? ''}`;
}

export function getProvider(config: AIProviderConfig): AIProvider {
  const key = configKey(config);
  if (cachedProvider && cachedConfigKey === key) {
    return cachedProvider;
  }

  switch (config.provider) {
    case 'anthropic':
      cachedProvider = new AnthropicProvider(config.apiKey, config.model, config.effort);
      break;
    case 'openai':
      cachedProvider = new OpenAIProvider(config.apiKey, config.model, config.effort);
      break;
    case 'local-gpt':
      cachedProvider = new LocalGptProvider(config.apiKey, config.model, config.effort, config.baseURL);
      break;
    case 'ollama':
      cachedProvider = new OllamaProvider(config.apiKey, config.model, config.effort);
      break;
    case 'opencode-go':
      cachedProvider = new OpenCodeGoProvider(config.apiKey, config.model, config.effort);
      break;
    case 'zai':
      cachedProvider = new ZaiProvider(config.apiKey, config.model, config.effort);
      break;
    default:
      throw new Error(`Unknown AI provider: ${config.provider}`);
  }

  if (config.outputLanguage && /^[a-z]{2,3}$/.test(config.outputLanguage)) {
    const language = new Intl.DisplayNames(['en'], { type: 'language' }).of(config.outputLanguage);
    const instruction = `Respond in ${language}. Keep names, code and direct quotations in their original language. Preserve required output formats and JSON field names.`;
    const provider = cachedProvider;
    cachedProvider = {
      name: provider.name, model: provider.model,
      streamResponse: (params, callbacks) => provider.streamResponse({ ...params, system: `${params.system}\n\n${instruction}` }, callbacks),
      generateShort: (params) => provider.generateShort({ ...params, system: `${params.system ?? ''}\n\n${instruction}` }),
    };
  }
  cachedConfigKey = key;
  log.info(`Created ${config.provider} provider with model ${config.model} effort ${config.effort ?? 'default'}`);
  return cachedProvider;
}

export function clearProviderCache(): void {
  cachedProvider = null;
  cachedConfigKey = '';
}

/** Cheap notes fallback (Haiku / Luna / GLM Flash). Memory uses MEMORY_MODELS, not this. */
export const FAST_MODELS: Record<AIProviderName, string> = NOTES_FAST_MODELS;

function requireApiKey(
  provider: AIProviderName,
  getApiKey: (key: AIProviderKeyField) => string,
): string {
  const apiKey = getApiKey(PROVIDER_API_KEY_FIELD[provider]);
  if (!apiKey) {
    throw new Error(`No API key configured for ${provider}. Add it in Settings.`);
  }
  return apiKey;
}

function getChatGptProvider(slot: ChatGptSlot, language: string): AIProvider | null {
  const account = chatGptStatus();
  const model = account[slot];
  return model ? new ChatGptProvider(model, language) : null;
}

/** Live assist: overlay Assist / What should I say / Recap. */
export async function getProviderFromStore(): Promise<AIProvider> {
  const { getSetting, getApiKey } = await import('../../store');
  const chatGpt = getSetting('chatGptEnabled') !== false && getChatGptProvider('assist', getSetting('outputLanguage'));
  if (chatGpt) return chatGpt;

  const provider = (getSetting('aiProvider') || 'anthropic') as AIProviderName;
  const model = resolveCatalogModel(provider, getSetting('aiModel') as string);
  const effort = (getSetting('aiEffort') as string) || (provider === 'opencode-go' ? 'max' : DEFAULT_EFFORT);
  const apiKey = requireApiKey(provider, getApiKey);

  return getProvider({ provider, model, apiKey, outputLanguage: getSetting('outputLanguage') as string, effort, ...(provider === 'local-gpt' ? { baseURL: getSetting('gemma4BaseUrl') as string } : {}) });
}

/** Only offer routes the user has connected. Keys stay in the main process. */
export async function getSummaryModelOptions(): Promise<SummaryModelOptions> {
  const { getSetting, getApiKey } = await import('../../store');
  const account = chatGptStatus();
  const provider = resolveNotesProvider(getSetting('notesProvider'), getSetting('aiProvider'));
  const model = resolveSettingsPickerModel(provider, getSetting('notesModel'));
  const chatDefault = getSetting('chatGptEnabled') !== false && account.notes;
  const models = AI_PROVIDERS.filter(p => getApiKey(PROVIDER_API_KEY_FIELD[p])).flatMap(p =>
    MODEL_CATALOG[p].map(m => ({ id: p + ':' + m.id, label: summaryModelLabel(p, m.label) })),
  );
  if (account.connected) {
    models.push(...account.models.map(m => ({ id: 'chatgpt:' + m.id, label: summaryModelLabel('chatgpt', m.label) })));
  }
  const defaultLabel = chatDefault
    ? summaryModelLabel('chatgpt', account.models.find(m => m.id === chatDefault)?.label ?? chatDefault)
    : summaryModelLabel(provider, modelLabel(provider, model));
  return { models, defaultLabel };
}

/** A meeting override applies only to this invocation. */
export async function getNotesProvider(selection?: string): Promise<AIProvider> {
  const { getSetting, getApiKey } = await import('../../store');
  const language = getSetting('outputLanguage');
  const defaultProvider = resolveNotesProvider(getSetting('notesProvider'), getSetting('aiProvider'));
  let provider = defaultProvider;
  let model = resolveSettingsPickerModel(provider, getSetting('notesModel'));
  if (selection === undefined) {
    const chatGpt = getSetting('chatGptEnabled') !== false && getChatGptProvider('notes', language);
    if (chatGpt) return chatGpt;
  } else {
    if (typeof selection !== 'string') throw new Error('Invalid summary model.');
    const separator = selection.indexOf(':');
    const route = selection.slice(0, separator);
    model = selection.slice(separator + 1);
    if (route === 'chatgpt') {
      const account = chatGptStatus();
      if (!account.connected || !account.models.some(m => m.id === model)) throw new Error('Reconnect ChatGPT or select another model.');
      return new ChatGptProvider(model, language);
    }
    const selected = AI_PROVIDERS.find(p => p === route);
    if (!selected || !MODEL_CATALOG[selected].some(m => m.id === model)) throw new Error('Unknown summary model.');
    provider = selected;
  }
  const effort = resolveSettingsPickerEffort(provider === defaultProvider ? getSetting('notesEffort') : undefined, provider);
  const apiKey = requireApiKey(provider, getApiKey);
  return getProvider({ provider, model, apiKey, outputLanguage: language, effort, ...(provider === 'local-gpt' ? { baseURL: getSetting('gemma4BaseUrl') as string } : {}) });
}

/**
 * Session memory compact. Not a Settings slot.
 * Same vendor as Live assist: Sonnet 5 (Anthropic), GPT-5.6 Terra (OpenAI) or GLM-5.1 (Z.ai).
 */
export async function getMemoryProvider(): Promise<AIProvider> {
  const { getSetting, getApiKey } = await import('../../store');
  const chatGpt = getSetting('chatGptEnabled') !== false && getChatGptProvider('assist', getSetting('outputLanguage'));
  if (chatGpt) return chatGpt;

  const provider = resolveMemoryProvider(getSetting('aiProvider'));
  const model = resolveMemoryModel(getSetting('aiProvider'));
  const apiKey = requireApiKey(provider, getApiKey);

  return getProvider({ provider, model, apiKey, outputLanguage: getSetting('outputLanguage') as string, effort: DEFAULT_EFFORT, ...(provider === 'local-gpt' ? { baseURL: getSetting('gemma4BaseUrl') as string } : {}) });
}

/**
 * Writes the background text descriptions of pasted screenshots. Prefers the
 * session-memory model, falls back to the Live assist model, and returns null
 * when neither reads images.
 */
export async function getScreenshotDescriberProvider(): Promise<AIProvider | null> {
  const { getSetting } = await import('../../store');
  const chatGpt = getSetting('chatGptEnabled') !== false && getChatGptProvider('assist', getSetting('outputLanguage'));
  if (chatGpt) return chatGpt;

  const provider = resolveMemoryProvider(getSetting('aiProvider'));
  const slot = pickScreenshotDescriber({
    provider,
    memoryModel: resolveMemoryModel(getSetting('aiProvider')),
    assistModel: resolveCatalogModel(provider, getSetting('aiModel') as string),
  });
  if (slot === 'memory') return getMemoryProvider();
  if (slot === 'assist') return getProviderFromStore();
  return null;
}

/** @deprecated Use getMemoryProvider. Kept so older callers keep the cheap system model. */
export async function getFastProvider(): Promise<AIProvider> {
  return getMemoryProvider();
}
