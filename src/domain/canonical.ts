const DECIMAL_PATTERN = /^(0|[1-9][0-9]{0,18})$/;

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
