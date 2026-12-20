import { describe, expect, it } from 'vitest';
import { hostBlacklisted } from '../src/shared/siteRules';

describe('hostBlacklisted', () => {
  it('matches the listed host and its subdomains only', () => {
    expect(hostBlacklisted('bank.example.com', ['example.com'])).toBe(true);
    expect(hostBlacklisted('example.com', ['example.com'])).toBe(true);
    expect(hostBlacklisted('example.com.evil.test', ['example.com'])).toBe(false);
    expect(hostBlacklisted('other.test', ['example.com'])).toBe(false);
  });

  it('ignores empty and whitespace-only entries', () => {
    expect(hostBlacklisted('example.com', ['', '  '])).toBe(false);
  });
});
