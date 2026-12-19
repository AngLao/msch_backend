export const VOICE_DIALECT_IDS = ['putonghua', 'dongbei', 'shaanxi', 'cantonese'] as const;

export type VoiceDialect = (typeof VOICE_DIALECT_IDS)[number];

export const VOICE_VARIANT_IDS = ['female'] as const;

export type VoiceVariant = (typeof VOICE_VARIANT_IDS)[number];

export const DEFAULT_VOICE_DIALECT: VoiceDialect = 'putonghua';
export const DEFAULT_VOICE_VARIANT: VoiceVariant = 'female';

const VOICE_BY_VARIANT_DIALECT: Record<VoiceVariant, Record<VoiceDialect, string>> = {
  female: {
    putonghua: 'zh-CN-XiaoxiaoNeural',
    dongbei: 'zh-CN-liaoning-XiaobeiNeural',
    shaanxi: 'zh-CN-shaanxi-XiaoniNeural',
    cantonese: 'zh-HK-HiuGaaiNeural',
  },
};

export function isVoiceDialect(value: string): value is VoiceDialect {
  return (VOICE_DIALECT_IDS as readonly string[]).includes(value);
}

export function isVoiceVariant(value: string): value is VoiceVariant {
  return (VOICE_VARIANT_IDS as readonly string[]).includes(value);
}

export function voiceForDialect(
  dialect: VoiceDialect,
  voiceVariant: VoiceVariant = DEFAULT_VOICE_VARIANT,
): string {
  return VOICE_BY_VARIANT_DIALECT[voiceVariant][dialect];
}
