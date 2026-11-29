import { promisify } from 'node:util';
import { crc32, inflate } from 'node:zlib';
import { assertProblemImageDimensions, MAX_PROBLEM_IMAGE_BYTES } from '../shared/intake-image-limits';
export { assertProblemImageDimensions, MAX_PROBLEM_IMAGE_BYTES, MAX_PROBLEM_IMAGE_SIDE, MAX_PROBLEM_IMAGE_PIXELS, MAX_PROBLEM_IMAGE_SET_PIXELS } from '../shared/intake-image-limits';

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const invalid = () => new Error('图片损坏或格式不受支持。请使用静态 PNG、JPEG 或 WebP。');
const inflateAsync = promisify(inflate);

export interface ProblemImageHeader { format: 'png' | 'jpeg' | 'webp'; width: number; height: number; }

function pngChunks(bytes: Buffer) {
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(pngSignature) || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') throw invalid();
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20), depth = bytes[24], color = bytes[25], interlace = bytes[28];
  assertProblemImageDimensions(width, height);
  const legalDepths: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
  if (!legalDepths[color]?.includes(depth) || bytes[26] !== 0 || bytes[27] !== 0 || interlace > 1) throw invalid();
  const canonicalChunks: Buffer[] = [pngSignature], idat: Buffer[] = [];
  let end = 8, count = 0, idatClosed = false, seenPalette = false, seenTransparency = false, seenEnd = false;
  while (end < bytes.length) {
    const start = end;
    if (++count > 4096 || bytes.length - start < 12) throw invalid();
    const length = bytes.readUInt32BE(start), type = bytes.toString('latin1', start + 4, start + 8);
    end = start + length + 12;
    if (end > bytes.length || !/^[A-Za-z]{4}$/.test(type) || crc32(bytes.subarray(start + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) throw invalid();
    if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') throw invalid();
    if (idat.length && type !== 'IDAT') idatClosed = true;
    switch (type) {
      case 'IHDR':
        if (count !== 1) throw invalid();
        break;
      case 'PLTE':
        if (seenPalette || seenTransparency || idat.length || color === 0 || color === 4 || length < 3 || length > 768 || length % 3 !== 0 || (color === 3 && length / 3 > 2 ** depth)) throw invalid();
        seenPalette = true;
        break;
      case 'tRNS':
        if (seenTransparency || idat.length || (color === 0 ? length !== 2 : color === 2 ? length !== 6 : color === 3 ? !seenPalette || !length || length > 256 : true)) throw invalid();
        seenTransparency = true;
        break;
      case 'IDAT':
        if (idatClosed || (color === 3 && !seenPalette)) throw invalid();
        idat.push(bytes.subarray(start + 8, end - 4));
        break;
      case 'IEND':
        if (length !== 0 || end !== bytes.length || idat.length === 0) throw invalid();
        seenEnd = true;
        break;
      default:
        if (type[0] < 'a') throw invalid();
        // Keep pixel chunks only. Color profiles and compressed ancillary text never enter the decoder.
        continue;
    }
    canonicalChunks.push(bytes.subarray(start, end));
  }
  if (!seenEnd) throw invalid();
  return { width, height, depth, color, interlace, canonicalChunks, idat };
}

function jpegDimensions(bytes: Buffer) {
  let offset = 2;
  let dimensions: { width: number; height: number } | undefined;
  while (offset + 2 < bytes.length) {
    if (bytes[offset++] !== 0xff) throw invalid();
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (offset + 2 > bytes.length || marker === 0 || marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) throw invalid();
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length) throw invalid();
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (![0xc0, 0xc1, 0xc2].includes(marker) || dimensions || size < 11 || bytes[offset + 2] !== 8) throw invalid();
      const height = bytes.readUInt16BE(offset + 3), width = bytes.readUInt16BE(offset + 5), components = bytes[offset + 7];
      if (![1, 3, 4].includes(components) || size !== 8 + 3 * components) throw invalid();
      assertProblemImageDimensions(width, height);
      dimensions = { width, height };
    }
    if (marker === 0xda) {
      if (!dimensions || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) throw invalid();
      return dimensions;
    }
    offset += size;
  }
  throw invalid();
}

function webpDimensions(bytes: Buffer) {
  if (bytes.length < 20 || bytes.readUInt32LE(4) !== bytes.length - 8) throw invalid();
  let offset = 12, count = 0;
  let canvas: { width: number; height: number } | undefined;
  let frame: { width: number; height: number } | undefined;
  while (offset < bytes.length) {
    if (++count > 4096 || bytes.length - offset < 8) throw invalid();
    const type = bytes.toString('latin1', offset, offset + 4), length = bytes.readUInt32LE(offset + 4), payload = offset + 8;
    offset = payload + length + (length % 2);
    if (offset > bytes.length || (length % 2 && bytes[offset - 1] !== 0) || type === 'ANIM' || type === 'ANMF') throw invalid();
    if (type === 'VP8X') {
      if (count !== 1 || length !== 10 || (bytes[payload] & 0xc3) !== 0 || bytes.readUIntBE(payload + 1, 3) !== 0) throw invalid();
      canvas = { width: bytes.readUIntLE(payload + 4, 3) + 1, height: bytes.readUIntLE(payload + 7, 3) + 1 };
      assertProblemImageDimensions(canvas.width, canvas.height);
    }
    if (type === 'VP8 ') {
      if (frame || length < 10 || (bytes[payload] & 1) !== 0 || bytes.readUIntBE(payload + 3, 3) !== 0x9d012a) throw invalid();
      frame = { width: bytes.readUInt16LE(payload + 6) & 0x3fff, height: bytes.readUInt16LE(payload + 8) & 0x3fff };
    }
    if (type === 'VP8L') {
      if (frame || length < 5 || bytes[payload] !== 0x2f || (bytes[payload + 4] & 0xe0) !== 0) throw invalid();
      const size = bytes.readUInt32LE(payload + 1);
      frame = { width: (size & 0x3fff) + 1, height: ((size >>> 14) & 0x3fff) + 1 };
    }
  }
  if (!frame || (canvas && (canvas.width !== frame.width || canvas.height !== frame.height))) throw invalid();
  return frame;
}

export function inspectImage(bytes: Buffer): ProblemImageHeader {
  if (!bytes.length || bytes.length > MAX_PROBLEM_IMAGE_BYTES) throw new Error('单张截图必须在 8 MiB 以内。');
  if (bytes.subarray(0, 8).equals(pngSignature)) {
    const { width, height } = pngChunks(bytes);
    return { format: 'png', width, height };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return { format: 'jpeg', ...jpegDimensions(bytes) };
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    const { width, height } = webpDimensions(bytes);
    assertProblemImageDimensions(width, height);
    return { format: 'webp', width, height };
  }
  throw invalid();
}

export function stripPngMetadata(bytes: Buffer): Buffer {
  return Buffer.concat(pngChunks(bytes).canonicalChunks);
}

/** Stored PNGs are non-interlaced, RGB/RGBA, and contain only pixel chunks. */
export async function validateStoredPng(bytes: Buffer): Promise<{ width: number; height: number }> {
  if (!bytes.length || bytes.length > MAX_PROBLEM_IMAGE_BYTES) throw invalid();
  const png = pngChunks(bytes);
  if (png.depth !== 8 || png.interlace !== 0 || (png.color !== 2 && png.color !== 6)
    || png.canonicalChunks.reduce((total, chunk) => total + chunk.length, 0) !== bytes.length) throw invalid();
  const scanline = png.width * (png.color === 2 ? 3 : 4) + 1;
  const length = scanline * png.height;
  const pixels = await inflateAsync(Buffer.concat(png.idat), { maxOutputLength: length }).catch(() => { throw invalid(); });
  if (pixels.length !== length) throw invalid();
  for (let offset = 0; offset < length; offset += scanline) if (pixels[offset] > 4) throw invalid();
  return { width: png.width, height: png.height };
}
