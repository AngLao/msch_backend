import { readFile, stat } from 'node:fs/promises';
import { config } from '../config.js';

export const MP3_FRAME_MS = 24;
export const MP3_SAMPLE_RATE = 24_000;
export const MP3_SILENCE_BITRATE = 8;
export const MP3_VOICE_BITRATE = 48;

// MPEG-2 Layer III 码率表（kbps）；索引 0 与 15 为保留值。
const MPEG2_LAYER3_BITRATES = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
] as const;

export class Mp3ValidationError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`invalid mp3: ${reason}`);
    this.name = 'Mp3ValidationError';
    this.reason = reason;
  }
}

export interface ParsedMp3 {
  frames: Buffer[];
  frameCount: number;
  bytes: number;
  durationMs: number;
  bitrateKbps: number;
}

export interface Mp3ParseOptions {
  allowedBitratesKbps: readonly number[];
  requireAllMainDataBeginZero?: boolean;
  maxBytes?: number;
  maxFrames?: number;
  allowFirstFrameTag?: boolean;
}

function isTextAt(buffer: Buffer, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > buffer.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (buffer[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

/**
 * 严格解析单条 MP3 片段：仅允许 MPEG-2 Layer III / 24000Hz / mono、
 * 指定码率、完整帧到 EOF、无 ID3/Xing/Info/LAME 头，且首帧 main_data_begin=0。
 */
export function parseMp3Frames(buffer: Buffer, options: Mp3ParseOptions): ParsedMp3 {
  const maxBytes = options.maxBytes ?? config.voiceStream.maxClipBytes;
  const maxFrames = options.maxFrames ?? config.voiceStream.maxClipFrames;
  if (buffer.length === 0) throw new Mp3ValidationError('empty');
  if (buffer.length > maxBytes) throw new Mp3ValidationError('too_large');
  if (isTextAt(buffer, 0, 'ID3')) throw new Mp3ValidationError('id3');
  if (buffer.length >= 128 && isTextAt(buffer, buffer.length - 128, 'TAG')) {
    throw new Mp3ValidationError('id3');
  }

  const frames: Buffer[] = [];
  let offset = 0;
  let bitrateKbps = 0;
  while (offset < buffer.length) {
    if (buffer.length - offset < 4) throw new Mp3ValidationError('truncated');
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const b2 = buffer[offset + 2];
    const b3 = buffer[offset + 3];
    if (b0 === undefined || b1 === undefined || b2 === undefined || b3 === undefined) {
      throw new Mp3ValidationError('truncated');
    }
    if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) throw new Mp3ValidationError('sync');
    const version = (b1 >> 3) & 0x03;
    if (version !== 0x02) throw new Mp3ValidationError('version');
    const layer = (b1 >> 1) & 0x03;
    if (layer !== 0x01) throw new Mp3ValidationError('layer');
    const hasCrc = (b1 & 0x01) === 0;
    const bitrateIndex = (b2 >> 4) & 0x0f;
    const bitrate = MPEG2_LAYER3_BITRATES[bitrateIndex] ?? 0;
    if (bitrate <= 0) throw new Mp3ValidationError('bitrate');
    if (!options.allowedBitratesKbps.includes(bitrate)) {
      throw new Mp3ValidationError('bitrate');
    }
    const sampleRateIndex = (b2 >> 2) & 0x03;
    if (sampleRateIndex !== 1) throw new Mp3ValidationError('sample_rate');
    const padding = (b2 >> 1) & 0x01;
    const channelMode = (b3 >> 6) & 0x03;
    if (channelMode !== 0x03) throw new Mp3ValidationError('channel');

    const frameLength = Math.floor((72 * bitrate * 1000) / MP3_SAMPLE_RATE) + padding;
    if (frameLength <= 0) throw new Mp3ValidationError('bitrate');
    if (offset + frameLength > buffer.length) throw new Mp3ValidationError('truncated');
    const frameEnd = offset + frameLength;
    const sideInfoStart = offset + 4 + (hasCrc ? 2 : 0);
    const sideInfoLength = 9;
    const sideInfoEnd = sideInfoStart + sideInfoLength;
    if (sideInfoEnd > frameEnd) throw new Mp3ValidationError('side_info');

    const mainDataBegin = ((buffer[sideInfoStart] ?? 0) << 1) | ((buffer[sideInfoStart + 1] ?? 0) >> 7);
    if (frames.length === 0) {
      if (mainDataBegin !== 0) throw new Mp3ValidationError('first_main_data_begin');
      if (!options.allowFirstFrameTag && sideInfoEnd + 4 <= frameEnd) {
        const tag = buffer.toString('latin1', sideInfoEnd, sideInfoEnd + 4);
        if (tag === 'Xing' || tag === 'Info' || tag === 'LAME') {
          throw new Mp3ValidationError('first_frame_tag');
        }
      }
    }
    if (options.requireAllMainDataBeginZero && mainDataBegin !== 0) {
      throw new Mp3ValidationError('main_data_begin');
    }
    if (frames.length >= maxFrames) throw new Mp3ValidationError('too_many_frames');
    if (bitrateKbps === 0) bitrateKbps = bitrate;
    frames.push(buffer.subarray(offset, frameEnd));
    offset = frameEnd;
  }
  if (offset !== buffer.length) throw new Mp3ValidationError('trailing_bytes');
  if (frames.length === 0) throw new Mp3ValidationError('empty');
  return {
    frames,
    frameCount: frames.length,
    bytes: buffer.length,
    durationMs: frames.length * MP3_FRAME_MS,
    bitrateKbps,
  };
}

export function parseVoiceClipBuffer(buffer: Buffer): ParsedMp3 {
  return parseMp3Frames(buffer, { allowedBitratesKbps: [MP3_VOICE_BITRATE] });
}

export function parseSilenceBuffer(buffer: Buffer): ParsedMp3 {
  return parseMp3Frames(buffer, {
    allowedBitratesKbps: [MP3_SILENCE_BITRATE],
    requireAllMainDataBeginZero: true,
  });
}

export function isVoiceClipBufferValid(buffer: Buffer): boolean {
  try {
    parseVoiceClipBuffer(buffer);
    return true;
  } catch {
    return false;
  }
}

export interface CachedClip {
  path: string;
  bytes: number;
  mtimeMs: number;
  frames: Buffer[];
  frameCount: number;
  durationMs: number;
}

class ClipCache {
  private readonly entries = new Map<string, CachedClip>();
  private readonly pending = new Map<string, Promise<CachedClip>>();
  private totalBytes = 0;

  constructor(private readonly maxBytes: number) {}

  async load(path: string): Promise<CachedClip> {
    let fileStat;
    try {
      fileStat = await stat(path);
    } catch {
      this.remove(path);
      throw new Mp3ValidationError('file_missing');
    }
    if (!fileStat.isFile()) {
      this.remove(path);
      throw new Mp3ValidationError('file_missing');
    }
    const cached = this.entries.get(path);
    if (cached && cached.bytes === fileStat.size && cached.mtimeMs === fileStat.mtimeMs) {
      // 刷新 LRU 顺序
      this.entries.delete(path);
      this.entries.set(path, cached);
      return cached;
    }
    const inflight = this.pending.get(path);
    if (inflight) return inflight;
    const loading = (async () => {
      try {
        let buffer: Buffer;
        try {
          buffer = await readFile(path);
        } catch {
          this.remove(path);
          throw new Mp3ValidationError('file_missing');
        }
        if (buffer.length !== fileStat.size) {
          throw new Mp3ValidationError('file_changed');
        }
        const parsed = parseVoiceClipBuffer(buffer);
        const entry: CachedClip = {
          path,
          bytes: buffer.length,
          mtimeMs: fileStat.mtimeMs,
          frames: parsed.frames,
          frameCount: parsed.frameCount,
          durationMs: parsed.durationMs,
        };
        this.put(path, entry);
        return entry;
      } finally {
        this.pending.delete(path);
      }
    })();
    this.pending.set(path, loading);
    return loading;
  }

  invalidate(path: string): void {
    this.remove(path);
  }

  clear(): void {
    this.entries.clear();
    this.pending.clear();
    this.totalBytes = 0;
  }

  private remove(path: string): void {
    const existing = this.entries.get(path);
    if (!existing) return;
    this.entries.delete(path);
    this.totalBytes -= existing.bytes;
    if (this.totalBytes < 0) this.totalBytes = 0;
  }

  private put(path: string, entry: CachedClip): void {
    this.remove(path);
    this.entries.set(path, entry);
    this.totalBytes += entry.bytes;
    while (this.totalBytes > this.maxBytes && this.entries.size > 0) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.remove(oldest.value);
    }
  }
}

export const voiceClipCache = new ClipCache(config.voiceStream.clipCacheBytes);

export function invalidateClipCache(path: string): void {
  voiceClipCache.invalidate(path);
}

export function clearClipCache(): void {
  voiceClipCache.clear();
}

export async function loadValidatedVoiceClip(path: string): Promise<CachedClip> {
  return voiceClipCache.load(path);
}
