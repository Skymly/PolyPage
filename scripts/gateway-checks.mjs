import { splitBinaryChunks, sha256Hex } from './shared-source.mjs';

function validSuccess(reply, id) {
  return reply?.jsonrpc === '2.0' && reply.id === id && Object.hasOwn(reply, 'result') &&
    !Object.hasOwn(reply, 'error') && !Object.hasOwn(reply, 'method');
}

export async function uploadChecked(bytes, mime, transferId, send) {
  const sha = await sha256Hex(bytes);
  const chunks = splitBinaryChunks(bytes, mime, transferId, sha);
  for (const chunk of chunks) {
    const { id, reply } = await send(chunk);
    const result = reply?.result;
    const last = chunk.index === chunks.length - 1;
    if (!validSuccess(reply, id) || result?.transferId !== transferId ||
        result.received !== chunk.index + 1 || result.total !== chunks.length || result.complete !== last ||
        (last && (result.bytes !== bytes.length || result.sha256 !== sha || result.mime !== mime))) {
      throw Error(`binary.chunk ${chunk.index + 1}/${chunks.length} rejected or inconsistent`);
    }
  }
}

export function validStream(frames, id, expected) {
  const final = frames.at(-1);
  const translation = final?.result?.translation;
  if (frames.length < 2 || !validSuccess(final, id) ||
      typeof translation !== 'string' || !translation.trim()) return false;
  const deltas = [];
  for (const frame of frames.slice(0,-1)) {
    if (frame?.method !== 'translate.delta' || 'id' in frame || 'error' in frame || 'result' in frame ||
        frame.params?.id !== id ||
        typeof frame.params?.delta !== 'string' || !frame.params.delta) return false;
    deltas.push(frame.params.delta);
  }
  return frames.every(frame=>frame.jsonrpc==='2.0') &&
    deltas.join('') === translation && (!expected || JSON.stringify(expected) === JSON.stringify(deltas));
}
