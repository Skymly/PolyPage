/**
 * Native Messaging hostName whitelist (M-55).
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_NATIVE_HOST_NAME } from '../src/shared/constants';
import { isAllowedNativeHostName } from '../src/shared/nativeHostName';
import { normalizeProvider, validateImportedSettings } from '../src/storage/settings';

describe('isAllowedNativeHostName (M-55)', () => {
  it('allows the production and smoke hosts', () => {
    expect(isAllowedNativeHostName(DEFAULT_NATIVE_HOST_NAME)).toBe(true);
    expect(isAllowedNativeHostName('com.skymly.polypage.gateway.smoke')).toBe(true);
  });

  it('rejects hyphens in every component and permits underscores', () => {
    for (const suffix of ['dev-test','gateway.dev-test','gateway.-']) {
      const hostName = 'com.skymly.polypage.' + suffix;
      expect(isAllowedNativeHostName(hostName)).toBe(false);
      expect(validateImportedSettings({ providers: [{ id: 'n', type: 'native-host', hostName }] })).toBeNull();
    }
    expect(isAllowedNativeHostName('com.skymly.polypage.dev_test.0')).toBe(true);
  });

  it('rejects arbitrary registered native hosts', () => {
    expect(isAllowedNativeHostName('com.google.chrome.example')).toBe(false);
    expect(isAllowedNativeHostName('com.skymly.polypage')).toBe(false);
    expect(isAllowedNativeHostName('com.skymly.polypage.Gateway')).toBe(false);
    expect(isAllowedNativeHostName('com.skymly.other.gateway')).toBe(false);
    expect(isAllowedNativeHostName('com.skymly.polypage.gateway.')).toBe(false);
    expect(isAllowedNativeHostName('com.skymly.polypage.gateway..custom')).toBe(false);
  });
});

describe('normalizeProvider hostName (M-55)', () => {
  it('rejects new imports with an invalid explicit host before legacy normalization', () => {
    const config = (hostName?: unknown) => ({ providers: [{ id: 'n', type: 'native-host', hostName }] });
    for (const host of ['com.other.example', 'com.skymly.polypage.gateway..wrong', 5, null]) {
      expect(validateImportedSettings(config(host))).toBeNull();
    }
    for (const host of [undefined, '', '  ', 'com.skymly.polypage.gateway.custom']) {
      expect(validateImportedSettings(config(host))?.providers[0].hostName).toBe(host?.trim() || DEFAULT_NATIVE_HOST_NAME);
    }
  });

  it('rewrites a disallowed hostName to the default gateway', () => {
    const p = normalizeProvider({
      id: 'n',
      type: 'native-host',
      hostName: 'com.google.chrome.example',
    });
    expect(p?.hostName).toBe(DEFAULT_NATIVE_HOST_NAME);
  });
});
