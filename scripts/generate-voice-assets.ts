import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { config } from '../src/config.js';
import {
  FIXED_ASSET_FILES,
  FIXED_ASSET_TEXTS,
  SILENCE_ASSET_FILE,
  assetsVersionDir,
  dialectAssetDir,
  manifestPathFor,
  sha256Hex,
  type FixedAssetKey,
  type ManifestFileEntry,
  type VoiceManifest,
} from '../src/voice-stream/assets.js';
import {
  isVoiceClipBufferValid,
  parseMp3Frames,
  parseSilenceBuffer,
  type ParsedMp3,
} from '../src/voice-stream/mp3.js';
import { trimMp3ToVoiceClip, requestEdgeAudio } from '../src/tts/edge.js';
import {
  VOICE_DIALECT_IDS,
  voiceForDialect,
  type VoiceVariant,
} from '../src/tts/voices.js';

const execFileAsync = promisify(execFile);
const FIXED_KEYS = Object.keys(FIXED_ASSET_FILES) as FixedAssetKey[];
const VARIANT: VoiceVariant = 'female';

function entryFor(
  dialect: string,
  file: string,
  buffer: Buffer,
  parsed: ParsedMp3,
): ManifestFileEntry {
  return {
    dialect,
    file,
    bytes: buffer.length,
    sha256: sha256Hex(buffer),
    frames: parsed.frameCount,
    durationMs: parsed.durationMs,
  };
}

async function generateSilence(): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'moshang-voice-silence-'));
  const output = join(dir, 'silence.mp3');
  try {
    await execFileAsync(
      config.tts.ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=24000:cl=mono',
        '-t',
        '1',
        '-ar',
        '24000',
        '-ac',
        '1',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '8k',
        '-reservoir',
        '0',
        '-write_xing',
        '0',
        '-write_id3v1',
        '0',
        '-id3v2_version',
        '0',
        output,
      ],
      { timeout: 30_000, maxBuffer: 1024 * 1024 },
    );
    const raw = await readFile(output);
    // ffmpeg/libmp3lame 会把 LAME 标记写入静音帧的 ancillary 区；静音帧音频数据全为 0，
    // 这里在严格校验前把标记所在 payload 清零（解码仍是静音），避免流内出现 LAME 头。
    const parsed = parseMp3Frames(raw, {
      allowedBitratesKbps: [8],
      requireAllMainDataBeginZero: true,
      allowFirstFrameTag: true,
    });
    const scrubbed = Buffer.concat(
      parsed.frames.map((frame) => {
        const copy = Buffer.from(frame);
        const hasCrc = (copy[1] ?? 0) & 0x01 ? false : true;
        const sideInfoStart = 4 + (hasCrc ? 2 : 0);
        const sideInfoEnd = sideInfoStart + 9;
        if (sideInfoEnd + 4 <= copy.length) {
          const tag = copy.toString('latin1', sideInfoEnd, sideInfoEnd + 4);
          if (tag === 'LAME' || tag === 'Xing' || tag === 'Info') {
            copy.fill(0, sideInfoEnd);
          }
        }
        return copy;
      }),
    );
    parseSilenceBuffer(scrubbed);
    return scrubbed;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const voiceVersion = config.tts.voiceVersion;
  const versionDir = assetsVersionDir(config.voiceStream.assetsDir, voiceVersion);
  const manifest: VoiceManifest = {
    voiceVersion,
    variant: VARIANT,
    provider: 'edge-tts',
    outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
    texts: { ...FIXED_ASSET_TEXTS },
    silence: {
      dialect: 'all',
      file: SILENCE_ASSET_FILE,
      bytes: 0,
      sha256: '0'.repeat(64),
      frames: 0,
      durationMs: 0,
    },
    dialects: {},
  };

  const silence = await generateSilence();
  const parsedSilence = parseSilenceBuffer(silence);
  await mkdir(versionDir, { recursive: true });
  await writeFile(join(versionDir, SILENCE_ASSET_FILE), silence);
  manifest.silence = entryFor('all', SILENCE_ASSET_FILE, silence, parsedSilence);

  for (const dialect of VOICE_DIALECT_IDS) {
    const dir = dialectAssetDir(config.voiceStream.assetsDir, voiceVersion, dialect);
    await mkdir(dir, { recursive: true });
    const files: Record<string, ManifestFileEntry> = {};
    for (const key of FIXED_KEYS) {
      const text = FIXED_ASSET_TEXTS[key];
      const voice = voiceForDialect(dialect, VARIANT);
      const raw = await requestEdgeAudio(text, voice);
      const trimmed = await trimMp3ToVoiceClip(raw);
      const buffer = trimmed ?? raw;
      if (!isVoiceClipBufferValid(buffer)) {
        throw new Error(`${dialect}/${key} 生成结果未通过严格 MP3 校验`);
      }
      const parsed = parseMp3Frames(buffer, { allowedBitratesKbps: [48] });
      const fileName = FIXED_ASSET_FILES[key];
      await writeFile(join(dir, fileName), buffer);
      files[fileName] = entryFor(dialect, fileName, buffer, parsed);
      console.log(`generated ${dialect}/${fileName} (${buffer.length} bytes, ${parsed.frameCount} frames)`);
    }
    manifest.dialects[dialect] = { dialect, files };
  }

  await mkdir(versionDir, { recursive: true });
  await writeFile(
    manifestPathFor(config.voiceStream.assetsDir, voiceVersion),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  console.log(`wrote manifest ${manifestPathFor(config.voiceStream.assetsDir, voiceVersion)}`);
  const totalFiles = VOICE_DIALECT_IDS.length * FIXED_KEYS.length + 1;
  console.log(`done: ${totalFiles} files for ${voiceVersion}/${VARIANT}`);
}

void main().catch((error: unknown) => {
  console.error('[voice-assets] 生成失败', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
