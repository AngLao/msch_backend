import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { VoiceDialect } from './voices.js';

export function safeClipUserId(userId: string): string {
  const cleaned = userId.replace(/[^A-Za-z0-9_-]/g, '');
  if (!cleaned || cleaned !== userId) throw new Error('无效的用户标识');
  return cleaned;
}

export function voiceClipPath(
  staticDir: string,
  userId: string,
  dialect: VoiceDialect,
): string {
  return join(staticDir, 'voice', dialect, `${safeClipUserId(userId)}.mp3`);
}

export function voiceNameHash(voiceVersion: string, dialect: VoiceDialect, text: string): string {
  return createHash('sha256')
    .update(`${voiceVersion}\n${dialect}\n${text}`)
    .digest('hex');
}
