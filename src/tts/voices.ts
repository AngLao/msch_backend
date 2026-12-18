export const VOICE_DIALECT_IDS = ['putonghua', 'dongbei', 'shaanxi', 'cantonese'] as const;

export type VoiceDialect = (typeof VOICE_DIALECT_IDS)[number];

const VOICE_BY_DIALECT: Record<VoiceDialect, string> = {
  putonghua: 'zh-CN-YunxiNeural',
  dongbei: 'zh-CN-liaoning-XiaobeiNeural',
  shaanxi: 'zh-CN-shaanxi-XiaoniNeural',
  cantonese: 'zh-HK-HiuGaaiNeural',
};

export function isVoiceDialect(value: string): value is VoiceDialect {
  return (VOICE_DIALECT_IDS as readonly string[]).includes(value);
}

export function voiceForDialect(dialect: VoiceDialect): string {
  return VOICE_BY_DIALECT[dialect];
}
