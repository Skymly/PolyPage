import { describe, expect, it, vi } from 'vitest';
import { defaultSettings } from '../src/shared/constants';
import { effectiveRuleForHost } from '../src/content/rules';
import {
  applyFullSettingsSave,
  initializeSettings,
  mergeSettingsDraft,
  normalizeProvider,
  normalizeSettings,
  redactSettings,
  updateSettings,
  validateImportedSettings,
} from '../src/storage/settings';

describe('first installation', () => {
  it('cannot replace an Options save that is already committing when onInstalled fires', async () => {
    const store: Record<string, unknown> = {};
    let unblock!: () => void;
    const writesAllowed = new Promise<void>(done => { unblock = done; });
    let started!: () => void;
    const startedWriting = new Promise<void>(done => { started = done; });
    const local = {
      get: async () => ({ ...store }),
      set: vi.fn(async (changes: object) => {
        started();
        await writesAllowed;
        Object.assign(store, changes);
      }),
    };
    vi.stubGlobal('chrome', { storage: { local } });
    try {
      const saving = updateSettings(s => ({ ...s, defaultTargetLanguage: 'French' }));
      await startedWriting;
      const installing = initializeSettings();
      unblock();
      await Promise.all([saving, installing]);
      expect(store.settings).toMatchObject({ defaultTargetLanguage: 'French' });
      expect(local.set).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('writes once on an empty install and never overwrites a failed read', async () => {
    const store: Record<string, unknown> = {};
    const local = {
      get: vi.fn(async () => ({ ...store })),
      set: vi.fn(async (changes: object) => { Object.assign(store, changes); }),
    };
    vi.stubGlobal('chrome', { storage: { local } });
    try {
      local.get.mockRejectedValueOnce(new Error('read failed'));
      await expect(initializeSettings()).rejects.toThrow('read failed');
      expect(local.set).not.toHaveBeenCalled();
      await Promise.all([initializeSettings(), initializeSettings()]);
      expect(store.settings).toMatchObject({ activeProviderId: defaultSettings().activeProviderId });
      expect(local.set).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('normalizeSettings', () => {
  it('returns defaults for garbage input', () => {
    const s = normalizeSettings(undefined);
    expect(s.providers.length).toBe(1);
    expect(s.defaultDisplayMode).toBe('bilingual');
  });

  it('keeps valid providers and fixes the active id', () => {
    const s = normalizeSettings({
      activeProviderId: 'missing',
      providers: [
        { id: 'a', type: 'openai-compatible', baseUrl: 'http://x', name: 'A' },
        { id: 'b', type: 'bogus-type' },
      ],
    });
    expect(s.providers.map((p) => p.id)).toEqual(['a', 'b']);
    expect(s.activeProviderId).toBe('a');
  });

  it('clamps numeric fields', () => {
    const s = normalizeSettings({
      providers: [{ id: 'a', type: 'custom-http', timeoutMs: 5, maxBatchItems: 99999 }],
    });
    expect(s.providers[0].timeoutMs).toBe(1000);
    expect(s.providers[0].maxBatchItems).toBe(100);
  });

  it('does not replace a sole unknown-type provider with the default OpenAI (M-56)', () => {
    const s = normalizeSettings({
      providers: [{ id: 'legacy', type: 'future-llm', apiKey: 'keep-me', name: 'Future' }],
    });
    expect(s.providers).toHaveLength(1);
    expect(s.providers[0].id).toBe('legacy');
    expect(s.providers[0].type).toBe('future-llm');
    expect(s.providers[0].apiKey).toBe('keep-me');
    expect(s.activeProviderId).toBe('legacy');
  });
});

describe('normalizeProvider', () => {
  it('rejects providers without an id', () => {
    expect(normalizeProvider(null)).toBeNull();
    expect(normalizeProvider({ id: '', type: 'openai-compatible' })).toBeNull();
  });

  it('keeps unknown types and their apiKey (M-56)', () => {
    const p = normalizeProvider({ id: 'x', type: 'nope', apiKey: 'secret', name: 'Future' });
    expect(p?.id).toBe('x');
    expect(p?.type).toBe('nope');
    expect(p?.apiKey).toBe('secret');
    expect(p?.name).toBe('Future');
  });

  it('defaults openai-compatible extras: streaming on, vision/asr off (M-34)', () => {
    const p = normalizeProvider({ id: 'a', type: 'openai-compatible', baseUrl: 'http://x' });
    expect(p?.supportsStreaming).toBe(true);
    expect(p?.supportsVision).toBe(false);
    expect(p?.supportsAsr).toBe(false);
    expect(p).not.toHaveProperty('thinkingLevel');
    const on = normalizeProvider({
      id: 'b',
      type: 'openai-compatible',
      baseUrl: 'http://x',
      supportsVision: true,
      supportsAsr: true,
      supportsStreaming: false,
      thinkingLevel: 'none',
    });
    expect(on?.supportsVision).toBe(true);
    expect(on?.supportsAsr).toBe(true);
    expect(on?.supportsStreaming).toBe(false);
    expect(on?.thinkingLevel).toBe('none');
  });

  it('ignores an invalid thinking level and omits it for other provider types', () => {
    expect(normalizeProvider({ id: 'a', type: 'opencode-go', thinkingLevel: 3 })).not.toHaveProperty('thinkingLevel');
    expect(normalizeProvider({ id: 'b', type: 'deepl', thinkingLevel: 'low' })).not.toHaveProperty('thinkingLevel');
  });
});

describe('validateImportedSettings', () => {
  it('accepts an exported payload', () => {
    const payload = { app: 'polypage-web-translator', settings: defaultSettings() };
    payload.settings.providers[0].baseUrl = 'https://api.example.com/v1';
    expect(validateImportedSettings(payload)).not.toBeNull();
  });
  it('rejects payloads without a configured base URL', () => {
    expect(validateImportedSettings({ providers: [{ id: 'a', type: 'custom-http', baseUrl: '' }] })).toBeNull();
  });
  it('rejects non-objects', () => {
    expect(validateImportedSettings('hello')).toBeNull();
    expect(validateImportedSettings(null)).toBeNull();
  });
  it('rejects empty, unrelated and invalid backup shapes before defaults are added', () => {
    const rules = { app: 'polypage-site-rules', rules: [{ match: ['example.test'] }] };
    expect(validateImportedSettings({})).toBeNull();
    expect(validateImportedSettings([])).toBeNull();
    expect(validateImportedSettings(rules)).toBeNull();
    expect(validateImportedSettings({ app: 'wrong', settings: { providers: [] } })).toBeNull();
    expect(validateImportedSettings({ providers: [] })).toBeNull();
    expect(validateImportedSettings({ providers: [{}] })).toBeNull();
    expect(validateImportedSettings({ providers: [{ id: 'x', type: 'custom-http', baseUrl: '' }] })).toBeNull();
  });
});

describe('redactSettings (M-53)', () => {
  it('clears apiKey and headers without mutating the original', () => {
    const s = normalizeSettings({
      providers: [
        {
          id: 'a',
          type: 'openai-compatible',
          baseUrl: 'http://x',
          name: 'A',
          apiKey: 'secret',
          headers: { Authorization: 'Bearer x' },
        },
      ],
    });
    const redacted = redactSettings(s);
    expect(redacted.providers[0].apiKey).toBe('');
    expect(redacted.providers[0].headers).toEqual({});
    expect(s.providers[0].apiKey).toBe('secret');
    expect(s.providers[0].headers).toEqual({ Authorization: 'Bearer x' });
  });
});

describe('applyFullSettingsSave (M-40)', () => {
  it('does not let a stale Options draft drop OCR extraLangs', () => {
    const current = defaultSettings();
    current.ocrPacks = { extraLangs: ['jpn'] };
    current.imageTranslate = { ...current.imageTranslate, tessLangs: ['eng', 'jpn'] };
    const incoming = defaultSettings();
    incoming.defaultTargetLanguage = 'ja';
    incoming.ocrPacks = { extraLangs: [] };
    incoming.imageTranslate = { ...incoming.imageTranslate, tessLangs: ['eng'] };
    const next = applyFullSettingsSave(incoming, current, 'merge-packs');
    expect(next.ocrPacks.extraLangs).toEqual(['jpn']);
    expect(next.imageTranslate.tessLangs).toEqual(['eng', 'jpn']);
    expect(next.defaultTargetLanguage).toBe('ja');
  });

  it('replaceAll overwrites pack langs (import)', () => {
    const current = defaultSettings();
    current.ocrPacks = { extraLangs: ['jpn'] };
    const incoming = defaultSettings();
    incoming.ocrPacks = { extraLangs: [] };
    const next = applyFullSettingsSave(incoming, current, 'replace');
    expect(next.ocrPacks.extraLangs).toEqual([]);
  });

  it('bumps the glossary identity when an imported document changes terms', () => {
    const current = defaultSettings();
    current.glossaryVersion = 2;
    current.glossary = [{ source: 'blue', target: 'A' }];
    const incoming = structuredClone(current);
    incoming.glossary = [{ source: 'blue', target: 'B' }];
    const next = applyFullSettingsSave(incoming, current, 'replace');
    expect(next.glossaryVersion).toBe(3);
    expect(next.glossary).toEqual([{ source: 'blue', target: 'B' }]);
  });

  it('keeps an independent Popup write when an Options draft changes another field', () => {
    const base = defaultSettings();
    const incoming = structuredClone(base);
    incoming.defaultTargetLanguage = 'Français';
    const current = structuredClone(base);
    current.selectionTranslate = 'off';
    const next = mergeSettingsDraft(incoming, base, current);
    expect(next.defaultTargetLanguage).toBe('Français');
    expect(next.selectionTranslate).toBe('off');
  });

  it('merges concurrent additions and prunes removed ids from active, global and gateway fallbacks', () => {
    const base = defaultSettings();
    const original = base.providers[0];
    base.providers.push({ ...original, id: 'deleted' });
    base.failoverChain = ['deleted'];
    const incoming = structuredClone(base);
    incoming.providers.splice(1, 1, { ...original, id: 'local' });
    incoming.failoverChain = [];
    const current = structuredClone(base);
    current.activeProviderId = 'deleted';
    current.providers.push({ ...original, type: 'native-host', id: 'remote', fallbackProviderId: 'deleted' });
    current.failoverChain.push('remote');
    const next = mergeSettingsDraft(incoming, base, current);
    expect(next.providers.map(p => p.id)).toEqual([original.id, 'remote', 'local']);
    expect(next.providers[1].fallbackProviderId).toBe('');
    expect(next.activeProviderId).toBe(original.id);
    expect(next.failoverChain).toEqual(['remote']);
  });

  it('deletes a reset optional field without undoing independent changes', () => {
    const base = defaultSettings();
    base.providers[0].thinkingLevel = 'high';
    const incoming = structuredClone(base);
    delete incoming.providers[0].thinkingLevel;
    const current = structuredClone(base);
    current.providers[0].timeoutMs = 5000;
    const [provider] = mergeSettingsDraft(incoming, base, current).providers;
    expect(provider).not.toHaveProperty('thinkingLevel');
    expect(provider.timeoutMs).toBe(5000);
  });

  it('refuses another credential change racing a confirmed connection overwrite', () => {
    const base = defaultSettings();
    const incoming = structuredClone(base);
    incoming.providers[0].baseUrl = 'http://127.0.0.1:1/other';
    const current = structuredClone(base);
    current.providers[0].headers = { Authorization: 'new' };
    expect(() => mergeSettingsDraft(incoming, base, current)).toThrow(/连接配置.*冲突/);
    const retry = mergeSettingsDraft(incoming, base, current, () => true);
    const raced = structuredClone(current);
    raced.providers[0].apiKey = 'newest';
    expect(() => mergeSettingsDraft(retry, current, raced)).toThrow(/连接配置.*冲突/);
  });
});

describe('built-in site rules (M-64)', () => {
  it('recognizes the privacy-enhanced YouTube player in fresh and existing settings', () => {
    const original = { id: 'builtin-youtube', match: ['*.youtube.com'], subtitleSelectors: ['.ytp-caption-segment'] };
    for (const settings of [defaultSettings(), normalizeSettings({ siteRules: [original] })]) {
      expect(effectiveRuleForHost('www.youtube-nocookie.com', settings.siteRules).subtitleSelectors)
        .toEqual(['.ytp-caption-segment']);
      expect(effectiveRuleForHost('www.youtube-nocookie.com.example.org', settings.siteRules).subtitleSelectors)
        .toEqual([]);
    }
    const disabled = normalizeSettings({ siteRules: [{ ...original, enabled: false }] });
    expect(effectiveRuleForHost('www.youtube-nocookie.com', disabled.siteRules).subtitleSelectors).toEqual([]);
  });

  it('keeps a disabled built-in after normalize instead of resurrecting a second copy', () => {
    const s = normalizeSettings({
      siteRules: [{ id: 'builtin-wikipedia', match: ['*.wikipedia.org'], enabled: false }],
    });
    const wiki = s.siteRules.filter((r) => r.id === 'builtin-wikipedia');
    expect(wiki).toHaveLength(1);
    expect(wiki[0].enabled).toBe(false);
  });
});
