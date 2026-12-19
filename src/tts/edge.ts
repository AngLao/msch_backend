import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { config } from '../config.js';
import { isVoiceClipBufferValid } from '../voice-stream/mp3.js';

const execFileAsync = promisify(execFile);
const OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
const TRIM_FILTER = [
  'silenceremove=start_periods=1:start_duration=0:start_threshold=-45dB',
  'areverse',
  'silenceremove=start_periods=1:start_duration=0:start_threshold=-45dB',
  'areverse',
  'apad=pad_dur=0.03',
].join(',');

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function looksLikeMp3(buffer: Buffer): boolean {
  if (buffer.length < 32) return false;
  if (buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) return true;
  const limit = Math.min(buffer.length - 1, 4096);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0xff && ((buffer[i + 1] ?? 0) & 0xe0) === 0xe0) return true;
  }
  return false;
}

export function mockMp3(): Buffer {
  const frameLength = 144;
  const frames = 2;
  const buffer = Buffer.alloc(frameLength * frames);
  for (let i = 0; i < frames; i += 1) {
    buffer.set([0xff, 0xf3, 0x64, 0xc4], i * frameLength);
  }
  return buffer;
}

export async function requestEdgeAudio(text: string, voice: string): Promise<Buffer> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await fetch(`${config.tts.baseUrl}/api.php?action=generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, voice, outputFormat: OUTPUT_FORMAT }),
        signal: AbortSignal.timeout(config.tts.timeoutMs),
      });
      const data: unknown = await response.json();
      if (typeof data !== 'object' || data === null || !('audio' in data)) {
        throw new Error(`HTTP ${response.status}`);
      }
      const audio = (data as { audio?: unknown }).audio;
      if (typeof audio !== 'string' || !audio) throw new Error('音频内容为空');
      const buffer = Buffer.from(audio, 'base64');
      if (!looksLikeMp3(buffer)) throw new Error('音频格式无效');
      return buffer;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await delay(800);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('语音合成失败');
}

export async function trimMp3ToVoiceClip(buffer: Buffer): Promise<Buffer | null> {
  const dir = await mkdtemp(join(tmpdir(), 'moshang-voice-'));
  const input = join(dir, 'in.mp3');
  const output = join(dir, 'out.mp3');
  try {
    await writeFile(input, buffer);
    await execFileAsync(
      config.tts.ffmpegPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        input,
        '-af',
        TRIM_FILTER,
        '-ar',
        '24000',
        '-ac',
        '1',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '48k',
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
    const trimmed = await readFile(output);
    return isVoiceClipBufferValid(trimmed) ? trimmed : null;
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function synthesizeClip(text: string, voice: string): Promise<Buffer> {
  if (config.tts.mock) {
    const mock = mockMp3();
    if (!isVoiceClipBufferValid(mock)) throw new Error('语音片段格式校验失败');
    return mock;
  }
  const raw = await requestEdgeAudio(text, voice);
  const trimmed = await trimMp3ToVoiceClip(raw);
  if (trimmed) return trimmed;
  if (isVoiceClipBufferValid(raw)) return raw;
  throw new Error('语音片段格式校验失败');
}
