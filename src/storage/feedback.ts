/**
 * Quality-feedback log (spec 3.0 §8.2): user-flagged bad translations.
 * Independent from the error log; ring buffer of 200 entries persisted in
 * chrome.storage.local. Runs in background + options pages.
 */
import { FEEDBACK_LOG_KEY, FEEDBACK_LOG_MAX } from '../shared/constants';
import type { FeedbackEntry } from '../shared/types';

export async function loadFeedbackLog(): Promise<FeedbackEntry[]> {
  const data = await chrome.storage.local.get(FEEDBACK_LOG_KEY);
  const entries = data[FEEDBACK_LOG_KEY];
  if (!Array.isArray(entries)) return [];
  return entries.filter((e): e is FeedbackEntry => {
    return (
      e !== null &&
      typeof e === 'object' &&
      typeof (e as FeedbackEntry).source === 'string' &&
      typeof (e as FeedbackEntry).translation === 'string'
    );
  });
}

let mutationChain: Promise<void> = Promise.resolve();

function mutate(operation: () => Promise<void>): Promise<void> {
  const run = mutationChain.then(operation);
  mutationChain = run.catch(() => undefined);
  return run;
}

/** Prepend one entry and enforce the ring limit. Serialized (M-62). */
export async function appendFeedback(entry: FeedbackEntry): Promise<void> {
  return mutate(async () => {
    const entries = await loadFeedbackLog();
    entries.unshift({ ...entry, pageUrl: sanitizeFeedbackPageUrl(entry.pageUrl) });
    await chrome.storage.local.set({ [FEEDBACK_LOG_KEY]: entries.slice(0, FEEDBACK_LOG_MAX) });
  });
}

export async function deleteFeedbackEntry(ts: number): Promise<void> {
  return mutate(async () => {
    const entries = await loadFeedbackLog();
    await chrome.storage.local.set({ [FEEDBACK_LOG_KEY]: entries.filter((e) => e.ts !== ts) });
  });
}

export async function clearFeedbackLog(): Promise<void> {
  return mutate(() => chrome.storage.local.remove(FEEDBACK_LOG_KEY));
}

/** Drop query/hash so feedback logs do not store tokens (M-59). */
export function sanitizeFeedbackPageUrl(raw: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return `${u.origin}${u.pathname}`;
    }
  } catch {
    /* fall through */
  }
  return trimmed.split(/[?#]/, 1)[0] ?? '';
}

/** CSV escaping: quote fields, double embedded quotes, neutralize formula prefixes (M-39). */
export function csvEscape(value: string): string {
  const guarded = /^[=+\-@\t]/.test(value) ? `'${value}` : value;
  if (guarded !== value || /[",\r\n]/.test(guarded)) {
    return `"${guarded.replace(/"/g, '""')}"`;
  }
  return guarded;
}

export function feedbackToCsv(entries: FeedbackEntry[]): string {
  const header = ['ts', 'source', 'translation', 'provider', 'pageUrl', 'where']
    .map(csvEscape)
    .join(',');
  const rows = entries.map((e) =>
    [
      new Date(e.ts).toISOString(),
      csvEscape(e.source),
      csvEscape(e.translation),
      csvEscape(e.providerName ?? ''),
      csvEscape(e.pageUrl),
      csvEscape(e.where),
    ].join(','),
  );
  return [header, ...rows].join('\r\n');
}

export function feedbackToJson(entries: FeedbackEntry[]): string {
  return JSON.stringify(entries, null, 2);
}
