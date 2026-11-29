import { isAuthoringVision, type AiModelVisionPreference, type AiProviderConfig } from '../shared/ai.ts';
import { aiCompletionEndpoint } from '../shared/ai-endpoint.ts';
import { completionEndpoint, normalizeProviderConfig } from './canonical.ts';
import { AiServiceError } from './errors.ts';

const MAX_MODEL_PREFERENCES = 64;
export interface AiProviderSettings {
  config: AiProviderConfig | null;
  modelVisions: AiModelVisionPreference[];
}

export function rememberProviderSettings(config: AiProviderConfig, previous: readonly AiModelVisionPreference[]): AiProviderSettings {
  const endpoint = completionEndpoint(config), compatibility = config.compatibility ?? 'openai-compatible';
  const current = previous.find(entry => entry.endpoint === endpoint && entry.model === config.model && entry.compatibility === compatibility);
  const vision = config.vision ?? current?.vision;
  const history = previous.filter(entry => entry !== current);
  const modelVisions = vision ? [{ endpoint, compatibility, model: config.model, vision }, ...history] : history;
  return { config: vision ? { ...config, vision } : config, modelVisions: modelVisions.slice(0, MAX_MODEL_PREFERENCES) };
}

export function readProviderSettings(input: unknown): AiProviderSettings {
  if (input === null) return { config: null, modelVisions: [] };
  if (!input || typeof input !== 'object' || !('schemaVersion' in input)) return rememberProviderSettings(normalizeProviderConfig(input), []);
  if (input.schemaVersion !== 1 || !('config' in input) || !('modelVisions' in input) || !Array.isArray(input.modelVisions) || input.modelVisions.length > MAX_MODEL_PREFERENCES) {
    throw new AiServiceError('INVALID_CONFIG');
  }
  const modelVisions: AiModelVisionPreference[] = [];
  for (const value of input.modelVisions) {
    if (!value || typeof value !== 'object' || !('endpoint' in value) || !('compatibility' in value) || !('model' in value) || !('vision' in value)) {
      throw new AiServiceError('INVALID_CONFIG');
    }
    const { endpoint, compatibility, model, vision } = value;
    if (typeof endpoint !== 'string' || aiCompletionEndpoint(endpoint) !== endpoint || typeof model !== 'string' || !model.trim() || model.length > 200
      || (compatibility !== 'openai-compatible' && compatibility !== 'deepseek' && compatibility !== 'glm' && compatibility !== 'qwen')
      || !isAuthoringVision(vision)) throw new AiServiceError('INVALID_CONFIG');
    if (modelVisions.some(entry => entry.endpoint === endpoint && entry.compatibility === compatibility && entry.model === model)) throw new AiServiceError('INVALID_CONFIG');
    modelVisions.push({ endpoint, compatibility, model, vision });
  }
  return rememberProviderSettings(normalizeProviderConfig(input.config), modelVisions);
}

export function serializeProviderSettings(settings: AiProviderSettings): string {
  // A single atomic settings write keeps the active model and its remembered capability in sync.
  return JSON.stringify(settings.modelVisions.length ? { schemaVersion: 1, ...settings } : settings.config, null, 2);
}
