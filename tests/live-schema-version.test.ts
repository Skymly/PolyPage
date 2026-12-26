// @ts-nocheck
/**
 * M-93: live-check scripts must seed the current schema, not a stale v5 shape.
 */
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { SCHEMA_VERSION } from '../src/shared/constants';
import { configureLive } from '../scripts/live-settings.mjs';

function options(fail = '') {
  let saved;
  const chrome = { runtime: { sendMessage: async msg => {
    if (fail === 'missing') throw Error('Receiving end does not exist');
    if (msg.type === 'save-settings') {
      saved = msg.settings;
      return { ok: fail !== 'save' };
    }
    if (msg.type === 'get-full-settings') {
      const settings = structuredClone(saved);
      if (fail === 'version') settings.schemaVersion = 4;
      if (fail === 'endpoint') settings.providers[0].baseUrl = 'https://other.invalid';
      if (fail === 'vision') settings.providers[0].supportsVision = false;
      if (fail === 'active') settings.activeProviderId = 'other';
      return { settings };
    }
    return { visionSupported: fail !== 'capability', providerConfigured: true, providerName: saved.providers[0].name };
  } } };
  return { eval: expression => runInNewContext(expression, { chrome }), settings: () => saved };
}
const config = { model: 'fixture', baseUrl: 'http://127.0.0.1:1234/v1', key: 'synthetic' };

describe('live-check schemaVersion (M-93)', () => {
  it.each(['load-edge-ollama', 'ollama-live-check', 'minimax-live-check'])('captures actual %s save-settings payload', async name => {
    const page = options();
    await configureLive(page, name, config);
    expect(page.settings().schemaVersion).toBe(SCHEMA_VERSION);
    expect(page.settings().providers[0].supportsVision).toBe(name === 'minimax-live-check');
  });
  it.each(['missing', 'save', 'endpoint', 'active', 'version', 'vision', 'capability'])('rejects %s', async fail => {
    await expect(configureLive(options(fail), 'minimax-live-check', config)).rejects.toThrow();
  });
});
