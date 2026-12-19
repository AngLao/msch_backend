import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from '../config.js';
import {
  MP3_FRAME_MS,
  Mp3ValidationError,
  parseSilenceBuffer,
  parseVoiceClipBuffer,
} from './mp3.js';
import {
  VOICE_DIALECT_IDS,
  type VoiceDialect,
  type VoiceVariant,
} from '../tts/voices.js';

export const FIXED_ASSET_TEXTS = {
  give: '给',
  receive: '收到',
  giveTaiban: '给台板',
  receiveTaiban: '收到台板',
  previewReceive5: '收到5分',
} as const;

export const FIXED_ASSET_FILES = {
  give: 'fallback-give.mp3',
  receive: 'fallback-receive.mp3',
  giveTaiban: 'fallback-give-taiban.mp3',
  receiveTaiban: 'fallback-receive-taiban.mp3',
  previewReceive5: 'preview-receive-5.mp3',
} as const;

export const SILENCE_ASSET_FILE = 'silence-8kbps.mp3';

export type FixedAssetKey = keyof typeof FIXED_ASSET_FILES;

const FIXED_ASSET_KEYS = Object.keys(FIXED_ASSET_FILES) as FixedAssetKey[];

export interface DialectAssets {
  give: Buffer[];
  receive: Buffer[];
  giveTaiban: Buffer[];
  receiveTaiban: Buffer[];
  previewReceive5: Buffer[];
}

export interface FixedAssets {
  version: string;
  variant: VoiceVariant;
  silence: Buffer[];
  byDialect: Record<VoiceDialect, DialectAssets>;
}

export interface ManifestFileEntry {
  dialect: string;
  file: string;
  bytes: number;
  sha256: string;
  frames: number;
  durationMs: number;
}

export interface VoiceManifest {
  voiceVersion: string;
  variant: VoiceVariant;
  provider: string;
  outputFormat: string;
  texts: Record<string, string>;
  silence: ManifestFileEntry;
  dialects: Record<string, { dialect: string; files: Record<string, ManifestFileEntry> }>;
}

export function assetsVersionDir(assetsDir: string, voiceVersion: string): string {
  return join(assetsDir, voiceVersion, 'female');
}

export function dialectAssetDir(
  assetsDir: string,
  voiceVersion: string,
  dialect: VoiceDialect,
): string {
  return join(assetsVersionDir(assetsDir, voiceVersion), dialect);
}

export function manifestPathFor(assetsDir: string, voiceVersion: string): string {
  return join(assetsVersionDir(assetsDir, voiceVersion), 'manifest.json');
}

export function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasFileEntryFields(value: unknown): value is ManifestFileEntry {
  if (!isObject(value)) return false;
  return (
    typeof value['dialect'] === 'string' &&
    typeof value['file'] === 'string' &&
    Number.isInteger(value['bytes']) &&
    typeof value['sha256'] === 'string' &&
    /^[a-f0-9]{64}$/.test(value['sha256']) &&
    Number.isInteger(value['frames']) &&
    Number.isInteger(value['durationMs'])
  );
}

function parseManifest(text: string): VoiceManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Mp3ValidationError('manifest_json');
  }
  if (!isObject(raw)) throw new Mp3ValidationError('manifest_shape');
  if (raw['voiceVersion'] !== config.tts.voiceVersion) {
    throw new Mp3ValidationError('manifest_voice_version');
  }
  if (raw['variant'] !== 'female') throw new Mp3ValidationError('manifest_variant');
  if (typeof raw['provider'] !== 'string' || typeof raw['outputFormat'] !== 'string') {
    throw new Mp3ValidationError('manifest_shape');
  }
  if (!hasFileEntryFields(raw['silence'])) throw new Mp3ValidationError('manifest_silence');
  if (!isObject(raw['dialects'])) throw new Mp3ValidationError('manifest_dialects');
  if (!isObject(raw['texts'])) throw new Mp3ValidationError('manifest_texts');
  return raw as unknown as VoiceManifest;
}

async function readAndVerifyAsset(
  path: string,
  entry: ManifestFileEntry,
  kind: 'voice' | 'silence',
): Promise<Buffer[]> {
  let buffer: Buffer;
  try {
    buffer = await readFile(path);
  } catch {
    throw new Mp3ValidationError('asset_missing');
  }
  if (buffer.length !== entry.bytes) throw new Mp3ValidationError('asset_bytes');
  if (sha256Hex(buffer) !== entry.sha256) throw new Mp3ValidationError('asset_sha256');
  const parsed = kind === 'silence' ? parseSilenceBuffer(buffer) : parseVoiceClipBuffer(buffer);
  if (parsed.frameCount !== entry.frames) throw new Mp3ValidationError('asset_frames');
  if (parsed.durationMs !== entry.durationMs) throw new Mp3ValidationError('asset_duration');
  if (parsed.durationMs !== parsed.frameCount * MP3_FRAME_MS) {
    throw new Mp3ValidationError('asset_duration');
  }
  return parsed.frames;
}

/**
 * 加载并严格校验服务端离线语音流资产与 manifest。任何不一致都只返回失败原因，
 * 由调用方禁用语音流；绝不抛到启动主流程之外。
 */
export async function loadFixedAssets(
  assetsDir: string = config.voiceStream.assetsDir,
  voiceVersion: string = config.tts.voiceVersion,
): Promise<FixedAssets> {
  const versionDir = assetsVersionDir(assetsDir, voiceVersion);
  let text: string;
  try {
    text = await readFile(manifestPathFor(assetsDir, voiceVersion), 'utf8');
  } catch {
    throw new Mp3ValidationError('manifest_missing');
  }
  const manifest = parseManifest(text);
  const silencePath = join(versionDir, typeof manifest.silence.file === 'string'
    ? manifest.silence.file
    : SILENCE_ASSET_FILE);
  if (manifest.silence.file !== SILENCE_ASSET_FILE) {
    throw new Mp3ValidationError('manifest_silence');
  }
  const silence = await readAndVerifyAsset(silencePath, manifest.silence, 'silence');
  const byDialect = {} as Record<VoiceDialect, DialectAssets>;
  for (const dialect of VOICE_DIALECT_IDS) {
    const dialectEntry = manifest.dialects[dialect];
    if (!isObject(dialectEntry) || dialectEntry.dialect !== dialect || !isObject(dialectEntry.files)) {
      throw new Mp3ValidationError('manifest_dialect');
    }
    const dialectAssets = {} as DialectAssets;
    for (const key of FIXED_ASSET_KEYS) {
      const fileName = FIXED_ASSET_FILES[key];
      const fileEntry = dialectEntry.files[fileName];
      if (!hasFileEntryFields(fileEntry) || fileEntry.dialect !== dialect || fileEntry.file !== fileName) {
        throw new Mp3ValidationError('manifest_file');
      }
      const frames = await readAndVerifyAsset(
        join(dialectAssetDir(assetsDir, voiceVersion, dialect), fileName),
        fileEntry,
        'voice',
      );
      dialectAssets[key] = frames;
    }
    byDialect[dialect] = dialectAssets;
  }
  return { version: voiceVersion, variant: 'female', silence, byDialect };
}

export function assetFailureReason(error: unknown): string {
  if (error instanceof Mp3ValidationError) return error.reason;
  return 'asset_invalid';
}
