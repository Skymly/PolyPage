// CLI checks use the same wire codec, chunking and hash as the extension.
export { encodeFrame, FrameDecoder } from '../src/shared/nativeFrames.ts';
export { splitBinaryChunks, sha256Hex } from '../src/shared/binaryChunk.ts';
export { hashText } from '../src/shared/utils.ts';
