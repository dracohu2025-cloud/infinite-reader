/** Pure-JS MPEG Layer III frame parser and lossless concatenator (zero external deps, Workers-safe). */

// Bitrates in kbps indexed by [versionGroup][bitrateIndex] for Layer III.
// versionGroup: 0 = MPEG-1, 1 = MPEG-2 / MPEG-2.5
const BITRATES_L3 = [
  [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0],
  [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
];

// Sample rates in Hz indexed by [versionId][srIndex].
// versionId: 0 = MPEG-2.5, 1 = reserved, 2 = MPEG-2, 3 = MPEG-1
const SAMPLE_RATES: Record<number, number[]> = {
  3: [44100, 48000, 32000, 0],
  2: [22050, 24000, 16000, 0],
  0: [11025, 12000, 8000, 0],
};

function id3v2Size(bytes: Uint8Array): number {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return 0;
  const size =
    ((bytes[6]! & 0x7f) << 21) |
    ((bytes[7]! & 0x7f) << 14) |
    ((bytes[8]! & 0x7f) << 7) |
    (bytes[9]! & 0x7f);
  const footer = (bytes[5]! & 0x10) ? 10 : 0;
  return Math.min(bytes.length, 10 + size + footer);
}

function stripId3v1End(bytes: Uint8Array): number {
  if (bytes.length >= 128 && bytes[bytes.length - 128] === 0x54 && bytes[bytes.length - 127] === 0x41 && bytes[bytes.length - 126] === 0x47) {
    return bytes.length - 128;
  }
  return bytes.length;
}

function isAsciiTagAt(bytes: Uint8Array, offset: number, tag: string): boolean {
  if (offset + tag.length > bytes.length) return false;
  for (let i = 0; i < tag.length; i++) {
    if (bytes[offset + i] !== tag.charCodeAt(i)) return false;
  }
  return true;
}

function isVbrHeaderFrame(bytes: Uint8Array, frameStart: number, frameLength: number, versionId: number, channelMode: number): boolean {
  if (frameLength < 40) return false;
  const isMpeg1 = versionId === 3;
  const isMono = channelMode === 3;
  const sideInfo = isMpeg1 ? (isMono ? 17 : 32) : (isMono ? 9 : 17);
  const xingOffset = frameStart + 4 + sideInfo;
  if (isAsciiTagAt(bytes, xingOffset, 'Xing') || isAsciiTagAt(bytes, xingOffset, 'Info')) return true;
  if (isAsciiTagAt(bytes, frameStart + 36, 'VBRI')) return true;
  return false;
}

export interface ParsedMp3 {
  frames: Uint8Array;
  durationMs: number;
  frameCount: number;
  sampleRate: number;
}

/**
 * Strip ID3v2/ID3v1 tags and Xing/Info/VBRI header frames, returning raw MPEG audio frames
 * and the exact duration derived from frame sample counts.
 */
export function parseMp3AudioFrames(input: Uint8Array): ParsedMp3 {
  let offset = id3v2Size(input);
  const end = stripId3v1End(input);
  const chunks: { start: number; length: number }[] = [];
  let totalSamples = 0;
  let sampleRate = 0;
  let firstFrameChecked = false;

  while (offset + 4 <= end) {
    const b0 = input[offset]!;
    const b1 = input[offset + 1]!;
    if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) {
      offset++;
      continue;
    }
    const versionId = (b1 >> 3) & 0x03;
    const layer = (b1 >> 1) & 0x03; // 1 = Layer III
    const b2 = input[offset + 2]!;
    const bitrateIdx = (b2 >> 4) & 0x0f;
    const srIdx = (b2 >> 2) & 0x03;
    const padding = (b2 >> 1) & 0x01;
    const channelMode = (input[offset + 3]! >> 6) & 0x03;

    if (versionId === 1 || layer !== 1 || bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) {
      offset++;
      continue;
    }
    const isMpeg1 = versionId === 3;
    const bitrateKbps = BITRATES_L3[isMpeg1 ? 0 : 1]![bitrateIdx]!;
    const sr = SAMPLE_RATES[versionId]![srIdx]!;
    if (!bitrateKbps || !sr) {
      offset++;
      continue;
    }
    const coeff = isMpeg1 ? 144 : 72;
    const frameLength = Math.floor((coeff * bitrateKbps * 1000) / sr) + padding;
    if (frameLength < 24 || offset + frameLength > end) {
      offset++;
      continue;
    }
    if (!firstFrameChecked) {
      firstFrameChecked = true;
      if (isVbrHeaderFrame(input, offset, frameLength, versionId, channelMode)) {
        offset += frameLength;
        continue;
      }
    }
    const samplesPerFrame = isMpeg1 ? 1152 : 576;
    chunks.push({ start: offset, length: frameLength });
    totalSamples += samplesPerFrame;
    sampleRate = sr;
    offset += frameLength;
  }

  if (chunks.length === 0 || sampleRate === 0) {
    // Fallback if upstream returns an unexpected MP3 layout: keep bytes intact rather than failing hard.
    return { frames: input, durationMs: 0, frameCount: 0, sampleRate: 0 };
  }

  // Fast path: contiguous audio region.
  const firstStart = chunks[0]!.start;
  const lastEnd = chunks[chunks.length - 1]!.start + chunks[chunks.length - 1]!.length;
  let totalBytes = 0;
  for (const ch of chunks) totalBytes += ch.length;
  let frames: Uint8Array;
  if (totalBytes === lastEnd - firstStart) {
    frames = input.slice(firstStart, lastEnd);
  } else {
    frames = new Uint8Array(totalBytes);
    let pos = 0;
    for (const ch of chunks) {
      frames.set(input.subarray(ch.start, ch.start + ch.length), pos);
      pos += ch.length;
    }
  }

  return {
    frames,
    durationMs: Math.round((totalSamples / sampleRate) * 1000),
    frameCount: chunks.length,
    sampleRate,
  };
}

/** Losslessly concatenate MP3 segments and return exact per-segment durations in milliseconds. */
export function concatMp3Segments(segments: Uint8Array[]): { audio: Uint8Array; durationsMs: number[]; totalMs: number } {
  const parsed = segments.map(parseMp3AudioFrames);
  let totalBytes = 0;
  let totalMs = 0;
  const durationsMs: number[] = [];
  for (const p of parsed) {
    totalBytes += p.frames.byteLength;
    durationsMs.push(p.durationMs);
    totalMs += p.durationMs;
  }
  const audio = new Uint8Array(totalBytes);
  let pos = 0;
  for (const p of parsed) {
    audio.set(p.frames, pos);
    pos += p.frames.byteLength;
  }
  return { audio, durationsMs, totalMs };
}
