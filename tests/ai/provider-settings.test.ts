import assert from 'node:assert/strict';
import test from 'node:test';
import { readProviderSettings, rememberProviderSettings, serializeProviderSettings } from '../../src/ai/provider-settings.ts';
import { config } from './helpers.ts';

test('model input capabilities persist by endpoint, provider protocol and model with legacy migrations', () => {
  const legacy = config();
  const old = readProviderSettings(legacy);
  assert.deepEqual(old, { config: legacy, modelVisions: [] });
  const active = rememberProviderSettings({ ...legacy, vision: 'supported' }, old.modelVisions);
  const model = rememberProviderSettings({ ...legacy, model: 'next', vision: 'text-only' }, active.modelVisions);
  const protocol = rememberProviderSettings({ ...legacy, compatibility: 'deepseek', vision: 'unknown' }, model.modelVisions);
  const other = rememberProviderSettings({ ...legacy, baseUrl: 'https://other.example.invalid' }, protocol.modelVisions);
  assert.equal(other.config?.vision, undefined);
  const loaded = readProviderSettings(JSON.parse(serializeProviderSettings(other)));
  assert.deepEqual(loaded, other);
  assert.equal(rememberProviderSettings({ ...legacy, baseUrl: legacy.baseUrl + '/chat/completions' }, loaded.modelVisions).config?.vision, 'supported');
  assert.equal(rememberProviderSettings({ ...legacy, model: 'next' }, loaded.modelVisions).config?.vision, 'text-only');
  assert.equal(rememberProviderSettings({ ...legacy, compatibility: 'deepseek' }, loaded.modelVisions).config?.vision, 'unknown');
  assert.equal(rememberProviderSettings({ ...legacy, model: 'nobody-mentioned-this' }, loaded.modelVisions).config?.vision, undefined);
});
