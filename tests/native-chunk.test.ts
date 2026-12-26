/**
 * binary.chunk client split + sha256 (spec 4.0 §6.2, §12.1).
 */
import { describe, expect, it } from 'vitest';
import {
  BINARY_CHUNK_RAW_MAX,
  assembleBinaryChunks,
  sha256Hex,
  splitBinaryChunks,
} from '../src/shared/binaryChunk';

describe('splitBinaryChunks', () => {
  it('fits complete UTF-8 RPCs within the independent native payload limit', async () => {
    const wireSize = (params:unknown) => new TextEncoder().encode(JSON.stringify({
      jsonrpc:'2.0',id:2147483647,method:'binary.chunk',params,
    })).length;
    for (const length of [524288,524289,1048640]) {
      const bytes=new Uint8Array(length);
      const chunks=splitBinaryChunks(bytes,'audio/webm;codecs=opus','fixture-多块',await sha256Hex(bytes));
      expect(chunks).toHaveLength(Math.ceil(length/524288));
      for(const chunk of chunks) expect(wireSize(chunk)).toBeLessThanOrEqual(1048576);
      expect(wireSize({...chunks[0],data:'A'.repeat(1048576)})).toBeGreaterThan(1048576);
    }
  });
  it('keeps a small payload in a single chunk and round-trips', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const digest = await sha256Hex(bytes);
    const chunks = splitBinaryChunks(bytes, 'audio/webm', 't1', digest);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].index).toBe(0);
    expect(chunks[0].total).toBe(1);
    expect(chunks[0].mime).toBe('audio/webm');
    expect(chunks[0].sha256).toBe(digest);
    expect(assembleBinaryChunks(chunks)).toEqual(bytes);
  });

  it('splits payloads larger than 512 KiB and preserves sha256', async () => {
    const bytes = new Uint8Array(BINARY_CHUNK_RAW_MAX + 64);
    bytes[0] = 7;
    bytes[bytes.length - 1] = 9;
    const digest = await sha256Hex(bytes);
    const chunks = splitBinaryChunks(bytes, 'application/octet-stream', 't2', digest);
    expect(chunks.length).toBe(2);
    expect(chunks[0].total).toBe(2);
    expect(chunks.every((c) => c.sha256 === digest)).toBe(true);
    const assembled = assembleBinaryChunks(chunks);
    expect(assembled.byteLength).toBe(bytes.byteLength);
    expect(assembled[0]).toBe(7);
    expect(assembled[assembled.length - 1]).toBe(9);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(await sha256Hex(assembled)).toBe(digest);
  });
});
