const DECIMAL_PATTERN = /^(0|[1-9][0-9]{0,18})$/;
const ASCII_KEY_PATTERN = /^[\x20-\x7E]+$/;

export function compareAscii(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function isCanonicalDecimal(value: string): boolean {
  return DECIMAL_PATTERN.test(value);
}

export function compareDecimal(a: string, b: string): number {
  if (!isCanonicalDecimal(a) || !isCanonicalDecimal(b)) {
    throw new Error('invalid canonical decimal');
  }
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return compareAscii(a, b);
}

function encode(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new Error('canonical JSON only supports safe integers');
    }
    return String(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => encode(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort(compareAscii);
    for (const key of keys) {
      if (!ASCII_KEY_PATTERN.test(key)) {
        throw new Error('canonical JSON object keys must be ASCII');
      }
      if (record[key] === undefined) {
        throw new Error('canonical JSON does not allow undefined values');
      }
    }
    return `{${keys.map((key) => `${JSON.stringify(key)}:${encode(record[key])}`).join(',')}}`;
  }
  throw new Error('canonical JSON does not support this value');
}

export function canonicalJson(value: unknown): string {
  return encode(value);
}
