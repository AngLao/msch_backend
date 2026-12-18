export const PROTOCOL_VERSION = 5;

export function nowIso(): string {
  return new Date().toISOString();
}

export function serializeFrame(frame: unknown): string {
  return `${JSON.stringify(frame)}\n`;
}
