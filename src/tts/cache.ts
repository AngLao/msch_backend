import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { VoiceDialect, VoiceVariant } from './voices.js';

export const VOICE_CLIP_KINDS = ['give', 'receive'] as const;

export type VoiceClipKind = (typeof VOICE_CLIP_KINDS)[number];

export function safeClipUserId(userId: string): string {
  const cleaned = userId.replace(/[^A-Za-z0-9_-]/g, '');
  if (!cleaned || cleaned !== userId) throw new Error('无效的用户标识');
  return cleaned;
}

export function voiceClipPath(
  staticDir: string,
  userId: string,
  dialect: VoiceDialect,
  voiceVariant: VoiceVariant,
  kind: VoiceClipKind,
): string {
  return join(
    staticDir,
    'voice',
    voiceVariant,
    dialect,
    kind,
    `${safeClipUserId(userId)}.mp3`,
  );
}

export function voiceScoreClipPath(
  staticDir: string,
  dialect: VoiceDialect,
  voiceVariant: VoiceVariant,
  score: number,
): string {
  if (!Number.isInteger(score) || score < 1 || score > 99) {
    throw new Error('无效的分值');
  }
  return join(staticDir, 'voice', voiceVariant, dialect, 'score', `${score}.mp3`);
}

export function voiceNameHash(
  voiceVersion: string,
  dialect: VoiceDialect,
  voiceVariant: VoiceVariant,
  text: string,
): string {
  return createHash('sha256')
    .update(`${voiceVersion}\n${voiceVariant}\n${dialect}\n${text}`)
    .digest('hex');
}
